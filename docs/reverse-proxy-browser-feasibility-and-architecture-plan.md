# LWT 反向代理浏览器可行性分析与架构方案

> **文档性质**：只读调研 + 可行性判定 + 架构设计。**不修改任何业务源码**，本文件是唯一交付物。
> **基线**：`main` @ `53a1ebc` 加当前工作树（存在未提交的插件平台与前端改动）。
> **方法**：通读 13 篇历史验证文档 + 逐文件核实真实代码与调用链；未部署、未新装引擎、未新增实测。
> **标记约定**：**[事实]** 有文件/行号或历史文档证据；**[推断]** 基于事实的工程判断；**[待验证]** 需要实验闭环。
> **凭据**：全文不含任何真实口令、Token、隧道 ID 或私密域名，统一使用占位符。

---

## 0. 结论摘要

**判定：有条件可行。** 但"在 LWT 里做一个能打开任意公网站点的浏览器"目前**不建议**，原因是三处硬约束同时成立：

1. **同源边界不可跨越**。平台把任意网页放到 `/plugins/{id}/` 或 `/proxy/{host}/` 子路径下，等于把外站脚本提升到管理台同源；而管理台 `lwt_token` Cookie 当前 `HttpOnly = false`（`AuthController.cs:40-46,79-87`），任意同源脚本可直接读取并冒用管理员会话。**[事实]**
2. **隔离边界不存在**。LWT 插件是宿主进程的子进程，运行在同一个 `--privileged --pid=host --user root` 容器里，并挂载了 `/var/run/docker.sock`（`scripts/deploy-remote.ps1:261`）；容器内没有任何浏览器沙箱可依赖的强边界。**[事实]**
3. **出网策略与身份绑定缺失**。Ingress 只证明"请求来自平台网关"（内部密钥 `X-LWT-Internal-Secret`），不证明"是哪一次登录会话"；平台也没有目标侧逐连接出口策略服务。**[事实]**

因此推荐 **分场景、分阶段**：

| 场景 | 判定 | 落地形态 |
| :--- | :--- | :--- |
| 管理员登记过的自有/内网站点，**只读浏览** | **可行（推荐先做）** | `proxy-browser` 可信外壳 + 白名单 + 无同源权限的沙箱视图，复用现有 Gateway 网站代理 |
| 管理员登记过的**信任站点**，**非只读（免独立域折中）** | **可行（L1.5 折中模式）** | 白名单 + **独立端口**（Origin 隔离）+ 插件内显式风险告知 + **切换目标站点二次确认**（含服务端跨站跳转拦截）+ 剥离 LWT 凭据；仅限信任站点 |
| 管理员登记过的站点，**完整隔离登录态** | **有条件可行** | 必须引入**独立可注册域**（不同 host），否则 Cookie 域隔离无法成立 |
| 任意公网站点 | **暂不建议** | 需服务端改写引擎 + 独立域 + 强制出口策略 + 脱敏日志，四项齐备才可试点 |
| 任意站点 + 强隔离（远端真实浏览器帧流） | **否决（当前架构）** | 需独立非特权沙箱容器；在特权宿主容器内跑 Chromium 不可接受 |

**推荐目标架构**：`proxy-browser` 常驻插件（可信外壳，平台源）+ **独立源数据面**（子路径反代或服务端改写引擎，独立 host）+ **独立出口策略检查点**（每次建连）。首期（P1）只交付"白名单 + 只读 + 零新基础设施"的最小闭环。

---

## 1. 调研范围、目标与非目标

### 1.1 目标（Goals）

1. 判断在现有 LWT 架构内新增"反向代理浏览器"是否可行，并给出**明确前提边界**。
2. 判定必须建立在真实代码之上：插件平台底座、Ingress/子路径反代、鉴权、WebSocket/SSE/HTTP 透传、前端路由与工作台、配置持久化、部署与热更新。
3. 给出可分期、可验收、可回退的架构方案，且对**插件热更新友好**（不因新增功能强迫重建容器）。

### 1.2 非目标（Non-Goals，遵循 YAGNI）

- 不做通用开放代理（Open Proxy），不提供"输入任意 URL 即出网"的默认能力。
- 不试图用正则或 AST 完整重写第三方 SPA 的绝对 URL（平台已明确 `BodyRootRelative` 无效，见 `PluginIngressModels.cs:138-152`）。
- 不在本轮引入 Kubernetes、DinD、独立浏览器集群或 WebRTC 基建。
- 不改动 DSH / Web VS Code / SOCKS5 等既有插件的对外契约。
- 不把"绕过目标站点访问限制"当作产品目标。

### 1.3 硬约束（Constraints）

| # | 约束 | 事实来源 |
| :--- | :--- | :--- |
| C1 | 后端 `.NET 10` + **Native AOT**（`IsAotCompatible`、源生成 JSON、禁用反射序列化） | `src/LinuxWebTool.WebHost/LinuxWebTool.WebHost.csproj` |
| C2 | 前端**纯 ESM、零构建**，Vue 3 运行时从 `wwwroot/app/vendor` 直出 | `wwwroot/app/router/index.js`、`package.json` 无打包器 |
| C3 | 插件以**子进程**形式运行在同一特权容器内，非独立命名空间 | `ResidentExecutionStrategy.cs:194-250`、`deploy-remote.ps1:261` |
| C4 | 插件资源限额由 cgroup v2 施加，默认 **2 核 / 512 MiB / 128 pids** | `PluginCgroupManager.cs:109-175` |
| C5 | 平台容器**未内置任何浏览器**（镜像无 chromium/playwright） | `Dockerfile` / `Dockerfile.dev` 全文检索无命中 |
| C6 | 凭据红线：不得写入真实密钥、Token、隧道 ID、私密域名 | `AGENTS.md` §7 |
| C7 | 跨插件的基础设施变更须先经用户确认 | `docs/plugin-development-guide/14-...md` §0 |

---

## 2. 十三篇历史文档的结论归一

### 2.1 文档清单与定位

| 文档 | 类型 | 核心产出 |
| :--- | :--- | :--- |
| `proxy-browser-feasibility.md` | 可行性 | 三条路线比较；推荐隔离远端浏览器；指出工作台 token 广播风险 |
| `web-proxy-engine-review.md` | 引擎评审 | Ultraviolet 已归档；Scramjet 实验性/AGPL；Rammerhead 最接近"服务器代访" |
| `proxy-browser-rewrite-diagnosis.md` | 调用链诊断 | 网关是"子路径应用托管"，不是通用网页代理 |
| `proxy-browser-plugin-plan.md` | 插件方案 | 可信外壳 + 独立站点 + G-01…G-14 门槛 |
| `scramjet-validation-plan.md` / `-results.md` / `-round2.md` / `-e2e.md` | 验证 | 首轮 0 通过；原版模块 SW 初始化失败；官方 Worker 入口的本机链路通过 |
| `rammerhead-validation-plan.md` / `-results.md` / `-round2.md` | 验证 | 两轮累计本地通过 7、失败 1、部分 23、阻塞 4 |
| `proxy-browser-validation-summary.md` / `-round2.md` | 汇总 | 两引擎均未达放行标准；阻断项集中在身份、出口、独立源 |

### 2.2 已确立的事实（可直接复用，不重复实验）

| # | 结论 | 证据 |
| :--- | :--- | :--- |
| H1 | 两款引擎均**未通过**试点门槛：Scramjet 0/35 通过，Rammerhead 7/35 本地通过 | `proxy-browser-validation-round2.md` §决策表 |
| H2 | Scramjet v2.1.0 的模块型 SW 直接导入在初始化处失败（`URL.createObjectURL` 为 `undefined`）；改用官方 Controller Worker 入口后，本机回环链路可通 | `scramjet-validation-round2.md`、`scramjet-validation-e2e.md` |
| H3 | Rammerhead 已跑通"浏览器 → 服务器 → 夹具"的完整链路，含动态 import、Worker、WS、302、新窗口 | `rammerhead-validation-round2.md` §2 |
| H4 | Rammerhead 的**流量日志出现合成口令参数名**，判 RH-04 失败；上线前必须解决日志脱敏 | 同上 §3 |
| H5 | 出口策略从未真正部署：RH-05/G-13 在允许回环的配置下测试，无法证明生产策略 | 同上 §3 |
| H6 | 两引擎都**没有**会话归属、票据与撤销机制（G-09/G-12 阻塞） | 同上 §3 |
| H7 | 平台侧 `plugins/proxy-browser` **从未存在**，验证全部在仓库外的临时目录完成 | `proxy-browser-validation-summary.md` §公共前提 |
| H8 | 跨源沙箱实验：`allow-same-origin` 下 localStorage 可读写，跨站 `SameSite=Lax` Cookie 读不回；SW 注册后需等 `controllerchange` 才真正接管 | `proxy-browser-validation-summary.md` §跨站工作台前提实验 |

### 2.3 历史文档未回答、必须由本次调研补上的问题

1. 平台 Ingress / 子路径反代**真实支持哪些能力**（WS、SSE、控制面、具名端口、鉴权模式）。
2. 管理器会话**是否可被绑定与撤销**（有没有会话标识、有没有撤销通道）。
3. 现有 `/proxy/` 网站代理**是否已经是半个答案**（白名单 + YARP + 正则改写）。
4. 在特权容器内跑浏览器的**真实风险面**有多大。

以下各节逐一回答。

---

## 3. 真实代码核实（只读）

### 3.1 插件平台底座

| 能力 | 事实 | 证据 |
| :--- | :--- | :--- |
| 常驻插件 = 宿主子进程 | `ProcessStartInfo` 直接 `Start()`，无 namespace / chroot / 降权 | `ResidentExecutionStrategy.cs:194-250` |
| 内部密钥注入 | 子进程环境变量 `LWT_INTERNAL_SECRET`；代理请求注入同名头 | 同上 `:241`；`PluginSubpathProxyTransformer.cs:78-90` |
| 标准环境投影 | `LWT_PLUGIN_ID` / `LWT_VOLUME_DIR` / `LWT_STATE_DIR` / `LWT_RUN_DIR` / `LWT_PLUGIN_PORT` / `LWT_PLUGIN_INGRESS_PREFIX` | `PluginStandardEnvBuilder.cs:92-165` |
| 具名额外端口 | `network.extraPorts` + `{port:name}`，平台分配并注入 `PORT_<NAME>` 与 `LWT_PLUGIN_PORT_<NAME>` | `PluginStandardEnvBuilder.cs:26-53`、`PluginPortManager.cs:11-57` |
| 资源限额 | cgroup v2：`cpu.max` / `memory.max` / `pids.max`；默认 2 核 / 512 MiB / 128 pids | `PluginCgroupManager.cs:28-175` |
| 桥接共享库 | `createAuthorizer`（桥接令牌 + 内部密钥，禁用 JWT 外形回退）、`createBridgeServer`（路由表 + 公共 `/health`） | `plugins/_runtime/lib/server.js:98-195` |
| **桥接库不支持 WebSocket** | `server.js` 只有 `http.createServer`，无 `upgrade` 处理 | `plugins/_runtime/lib/server.js` 全文 |

> **[推断]** 帧流/事件流若走 WS，插件侧必须自行 `server.on('upgrade')` 或另起 `ws` 服务；共享库不会代劳。
> **[事实]** 平台 Ingress 支持 WS：`subpath_proxy` 走 YARP 原生 101，`duplex_stream` 走 `DuplexStreamForwarder`（64 KiB `ArrayPool` 双向泵），并有集成测试 `PluginSubpathProxyTests.WebSocket_EchoesThroughProxy`。

### 3.2 Ingress 与子路径反代

| 能力 | 事实 | 证据 |
| :--- | :--- | :--- |
| 保留路由 | `/health`、`/favicon.ico`、`/robots.txt`；前缀 `/api/`、`/app/`、`/assets/`、`/terminal` | `HostReservedRoutes.cs:10-23` |
| 控制面隔离 | `/plugins/{id}/_control/*` → 插件主端口，`stripControlPrefix` 可剥前缀 | `PluginIngressMiddleware.TryForwardControlPlaneAsync` |
| 鉴权模式 | `inherit` / `platform_session` / `secret_token` / `none`；`platform_session` 只信 `IsAuthenticated` | `PluginIngressMiddleware.EvaluateSecurity` |
| 子路径反代 | 剥挂载前缀、Host 策略、`Set-Cookie` 根 Path 与 `Location` 改写 | `PluginSubpathProxyTransformer.cs:64-168` |
| 响应体改写 | **未实现**，`BodyRootRelative` 是无效字段 | `PluginIngressModels.cs:138-152` |
| 出站语义 | `UseProxy=false`、禁自动重定向、`UseCookies=false`、关缓冲 | `PluginSubpathForwarder.cs:28-39` |
| 具名端口路由 | `target.destination = 127.0.0.1:{port:name}`，未分配则显式 `unknown_port` 502 | `PluginGatewayRouteResolver.cs:135-176` |
| 入口引导 | 上游对挂载根 401 时，向控制面 `bootstrapPath` 取一次性入口并 303 | `PluginEntryBootstrapper.cs`、`PluginIngressModels.cs:171-190` |

**关键否定结论 [事实]**：`PluginSubpathProxyTransformer` 只剔除 `X-LWT-*` 内部头与重写两类响应头，**不剔除请求 `Cookie`**。因此任何经平台转发的请求都会把浏览器对平台源的 Cookie（含 `lwt_token`）原样送到上游。对自有插件是设计所需；对**第三方站点**则是凭据外泄。

### 3.3 现有"网站代理"（半个答案）

| 事实 | 证据 |
| :--- | :--- |
| 已存在白名单式 YARP 网站代理：`/proxy/{authority}`、`/s/{alias}`、`/http://{authority}` 三种入口 | `WebsiteProxyTransformProvider.RewriteRequestAsync` |
| 白名单外的 authority 一律 403，明确用于防开放代理 / SSRF | 同上，日志文案即"疑似开放代理/SSRF 探测" |
| 支持三种站点鉴权：`Basic` / `Gateway`（管理员 JWT、API Key、`lwt_token` Cookie）/ `None` | `WebsiteProxyTransformProvider.ValidateWebsiteAuth` |
| 响应体改写仅两条正则：`="` 后接单斜杠、`url('` 后接单斜杠，上限 2 MiB，且遇 `Content-Encoding` 直接跳过 | `RewriteBodyAsync` / `HtmlAttrRootRelativeRegex` |
| 自动注入 `/proxy/{**catchall}` 等 catch-all 路由 | `DatabaseProxyConfigProvider.LoadConfig` |

> **[推断]** 这套能力足以支撑"只读、无登录、根相对路径"的自有站点浏览，但不足以支撑现代 SPA（动态 import、`location.origin`、Worker、绝对 WSS）。
> **[推断]** `/proxy/` 与平台管理台同源，是当前仓库内**已经存在**的高危面，与本次新增功能无关，但任何"代理浏览器"设计都必须先把它纳入威胁模型。

### 3.4 鉴权与会话

| 事实 | 证据 |
| :--- | :--- |
| 单管理员、JWT、`lwt_token` Cookie：`Path=/`、`SameSite=Lax`、**`HttpOnly=false`**、`Secure=false`、7 天 | `AuthController.cs:40-46,79-87` |
| 校验时检查 `sub` 与 `stamp`（安全戳），改密后旧 Token 失效 | `ServiceCollectionExtensions.cs` `OnTokenValidated` |
| **无 `jti` / 黑名单 / 主动撤销** | 全仓检索无撤销中间件 |
| 插件路径下 `?token=` 优先按 `lwt_token` 解释，避免把上游引导令牌当平台 JWT | `ServiceCollectionExtensions.cs:216-245` |
| 插件鉴权另有 `PluginAuthGatewayEvaluator`（管理员 / API Key / PublicPaths） | `PluginAuthGatewayEvaluator.cs:22-70` |

> **[推断]** 因此"平台会话失效通知"必须自建（短 TTL 票据 + 轮询内省 + WS 关闭），不能指望框架提供撤销信号。

### 3.5 前端工作台

| 事实 | 证据 |
| :--- | :--- |
| 工作台路由 `/workbench/:id`，全屏加载 `WorkbenchView.js` | `wwwroot/app/router/index.js:15` |
| iframe `sandbox="allow-scripts allow-forms allow-same-origin allow-downloads allow-modals allow-popups"` | `WorkbenchView.js:214-222` |
| iframe load 后以 `postMessage(..., '*')` 下发 `LWT_PLUGIN_ENV`，含 `token`、端口、hostname | `WorkbenchView.js:126-144` |
| 监听 `LWT_OPEN_WORKBENCH` 时**只校验 `type` 与 `url`**，不校验 `event.source` / `origin` | `WorkbenchView.js:146-152` |
| `PluginWebviewModal.js` 是同模式的第二份实现 | `PluginWebviewModal.js:117-130,152-166` |
| 增强器直接访问 `iframe.contentDocument`，并在同源 iframe 内 `new Function(...)` 执行自定义脚本 | `workbenchEnhancer.js:220,349` |
| 插件 URL 解析：优先独立网关，否则 `Assets` 静态控制台，可附 `?token=` | `pluginUrlResolver.js:80-120` |

> **[事实]** 上述设计成立的前提是"iframe 一定是自家插件页面"。
> **[推断]** 一旦加载外站，`'*'` 广播 + 不校验来源 = 把管理员 JWT 交给任意页面。这是 P1 之前必须先修的**前置条件**。

### 3.6 部署与热更新

| 事实 | 证据 |
| :--- | :--- |
| 生产容器 `--privileged --pid=host --user root`，挂载 `docker.sock`、`/dev/fuse`、`/dev/net/tun` | `scripts/deploy-remote.ps1:261` |
| 插件热更新：宿主目录 → 容器 `/app/data/plugins/<id>` 原子替换 + `POST /api/Plugins/<id>/Restart` | `scripts/deploy-remote.ps1:450-620` |
| 前端热更 `-FrontendOnly`，开发/生产自适应 | `deploy-remote.ps1` 参数 |
| 快速门禁：安全扫描 + 构建 + 架构/单元/集成测试 + 前端门禁 + 冒烟 | `scripts/verify-fast.ps1` |

> **[事实]** 热更新只覆盖"解释型/预编译插件产物"，**不会**同步浏览器二进制或系统包。
> **[推断]** 因此引擎依赖必须落在插件数据卷（如 `dsh` 在卷内安装 runtime 的做法），否则每次引擎升级都要重建镜像。

---

## 4. 可行性判定

### 4.1 判定矩阵

| 维度 | L1 白名单只读反代 | L2 独立源服务端改写 | L3 远端浏览器帧流 |
| :--- | :--- | :--- | :--- |
| 任意站点兼容性 | 低（根相对、无登录） | 中（Rammerhead 已验证动态 import/Worker/WS） | 高（真实浏览器，仅验证码/DRM 受限） |
| 登录态 | 不可用（沙箱无同源） | 可用（服务端会话） | 可用（容器内 profile） |
| 平台同源风险 | 低（无 `allow-same-origin`） | 低（独立 host） | 极低（外站不进客户端） |
| 需要的平台改动 | 无（复用现有 Gateway） | 需独立 host + 票据 + 出口策略 | 需独立沙箱容器 + 帧通道 |
| 资源成本 | 极低 | 中（Node + 会话文件） | 高（Chromium 每会话数百 MB） |
| 现状证据 | 现有 `/proxy/` 可用 | 7 项本地通过 | **零实测** |
| 结论 | **可行，先做** | **有条件可行** | **否决（当前架构）** |

### 4.2 为什么否决 L3（远端浏览器）——不是能力问题，是边界问题

1. 插件进程与宿主同容器、同 PID 命名空间、root、privileged。Chromium 的 setuid/namespace 沙箱在此环境下无法提供"进程被攻破 ≠ 宿主被攻破"的保证。**[事实 + 推断]**
2. 浏览器子进程会继承插件环境变量（含 `LWT_INTERNAL_SECRET`），可通过 `--user-data-dir` 之外的路径读取插件卷。**[推断]**
3. 镜像无浏览器（C5），运行期下载约数百 MB 到插件卷；每会话渲染进程 RSS 通常数百 MB，而插件默认限额 512 MiB。**[事实 + 推断]**
4. 帧流带宽按历史估算 1280×720/10fps/40 KiB 帧 ≈ 3.28 Mbit/s（`proxy-browser-feasibility.md` §7），为**估算值**，无实测。**[待验证]**

> 结论：L3 不是"做不出来"，而是"做出来也无法证明安全"。若未来引入独立非特权容器，可重新评估。

### 4.3 L2 的前置条件（缺一不可）

| # | 条件 | 现状 |
| :--- | :--- | :--- |
| P-1 | 独立可注册域（或至少独立 host）+ 证书 | 无，需运维配置 |
| P-2 | 一次性票据 + 会话归属绑定 | 无，需新建 |
| P-3 | 逐连接出口策略（DNS 解析后 IP 校验） | 无，需新建 |
| P-4 | 日志脱敏（RH-04 失败项） | 无，需新建 |
| P-5 | 引擎会话清理与 SW kill-switch | 部分（Rammerhead R-03/R-04 通过） |

### 4.4 补充模式：L1.5 信任白名单非只读模式（免独立域折中方案）

针对**单管理员自托管、无独立域名/证书资源、但需要对已登记信任站点（如 NAS、路由器、PVE、监控/自建后台）进行登录与写操作**的场景，引入 **L1.5 折中模式**：以“**白名单 + 独立端口 + 插件内显式风险告知 + 切换目标站点二次确认**”替代 L2 的独立域名硬门槛。

> **核心安全认知 [推断]**：风险声明与切换确认解决的是**知情同意与防误跳转**，**不是**技术上的 Cookie 域隔离。同 IP 不同端口在浏览器规范（RFC 6265）下仍共享 Host 级 Cookie 罐，但浏览器同源策略（SOP）将其视为不同 Origin，可直接阻断外站脚本访问 LWT 的 `localStorage`、父窗口 DOM 与跨域管理 API。

#### 1. 四条不可省略的最小技术护栏

| # | 护栏 | 作用 | 实现要点 |
| :--- | :--- | :--- | :--- |
| G1 | **独立端口承载数据面** | 零域名成本获得 Origin 级隔离（阻断外站脚本调 `/api/*` 与读 `localStorage`） | 复用 `network.extraPorts` 分配 `data` 端口（`PROXY_DATA_PORT`），数据面不挂在 LWT 主端口子路径 |
| G2 | **严防 LWT 凭据外泄** | 阻止管理员 JWT 泄露给目标站或被同 Host 脚本读取 | 数据面转发前剥离 `lwt_token`、`Authorization`、`X-LWT-*`；修复工作台 `postMessage('*')`；优先评估 `lwt_token` 改 `HttpOnly=true` |
| G3 | **服务端强制拦截跨站跳转** | 防止 302 重定向、新窗口或页面链接绕过前端确认 | 每次建连/重定向校验目标 authority：非白名单直接 `403`；切向另一白名单站点时拦截并落回“目标切换确认页” |
| G4 | **切站会话隔离与日志脱敏** | 防止 A/B 两站串 Cookie/存储，且不泄露口令 | 确认切换目标站点时自动销毁/隔离上一站点的服务端会话与 Cookie 罐；接入改写引擎时强制脱敏查询串与口令参数（修复 RH-04） |

#### 2. 插件内风险告知与切换确认机制

1. **首次启用与模式切换风险声明**：插件配置页与顶部横幅常驻标注当前模式（`信任白名单 · 非只读`）及明确风险提示——*“同 Host 下存在 Cookie 共享风险，仅限登记您完全信任的自有/内网服务，禁止添加含第三方广告或不可信脚本的公网站点”*；首次开启非只读模式需管理员显式勾选确认（落盘 `riskNoticeAckVersion`）。
2. **目标站点切换二次确认（前端 + 服务端双闸门）**：
   - **手动切换**：在地址栏/站点列表中从站点 A 切换到站点 B 时，弹出确认对话框，展示目标站点别名、目标 Authority、当前是否已存在活跃会话（提示切换将隔离/清理上一站点会话上下文）及风险提示，确认后才调用控制面签发新会话。
   - **被动跳转拦截**：目标站点 A 返回 `302/303/307/308` 或发起指向其他域名的导航时，代理数据面拒绝直接跟随：若目标不在白名单，直接返回 `403 site_not_allowed`；若目标在白名单内但非当前绑定站点，返回待确认中间态（`409 target_switch_required` 或重定向至外壳确认页），必须经管理员确认后才切换目标站点并重建会话。

```mermaid
sequenceDiagram
  participant U as 管理员
  participant S as 插件外壳（平台源）
  participant B as bridge 控制面
  participant D as 数据面（独立端口）
  participant T as 目标站 A / B

  U->>S: 请求切换至白名单站点 B（或 A 返回 302 → B）
  alt 被动跳转（A → B）
    D-->>S: 拦截重定向，返回 409 target_switch_required {from: A, to: B}
  end
  S->>U: 展示切换确认弹窗（目标 Authority + 风险告知 + 清理 A 会话提示）
  alt 管理员取消
    U-->>S: 取消切换，保持当前会话 A
  else 管理员确认
    U->>S: 点击确认切换
    S->>B: POST /_control/sessions/{id}/switch-confirm {targetSiteId: B, ackRiskVersion}
    B->>B: 校验白名单 + 清理/隔离 A 会话 Cookie 罐
    B-->>S: 200 {newSessionId, ticket, dataPortUrl}
    S->>D: 携带一次性票据打开站点 B（剥离 LWT 凭据）
    D->>T: 请求站点 B
  end
```

#### 3. L1.5 适用边界与升级路径

- **底层引擎选择**：白名单站点若均为根相对路径友好的内部管理页，可先复用 YARP 转发（轻量化）；若包含现代 SPA 或复杂登录表单，则将 `engine` 切换为 `rammerhead`（卷内安装 + 日志脱敏）。
- **向 L2 平滑升级**：L1.5 复用与 L2 完全一致的控制面契约、白名单模型与独立数据面监听；未来具备独立域名时，只需把数据面监听绑定至独立 host 并将配置升级为 L2，无需推翻插件架构。

### 4.5 补充能力：受控调试模式（Debug Mode）

为便于排查站点兼容性问题与同时调试多个内网服务，插件支持可选的**受控调试模式**（默认关闭），定位为“**放宽额度与增强观测、不放宽核心凭据安全、带 TTL 自动退出**”。

| 维度 | 调试模式行为 | 安全边界 / 硬底线 |
| :--- | :--- | :--- |
| **额度与限流** | 放宽 `maxSessions` 软上限（如提升至 5–8 或不限软配额）、延长 `idleMinutes`（如 120 min）、豁免切站/创建频率 `429` 限流 | 仍受 `PluginCgroupManager` 内存/PID 硬限额约束，防止 OOM 影响宿主 |
| **内网访问** | 允许切换至 `egressMode = debug-internal`，放行私网段（`10/8`、`172.16/12`、`192.168/16`）并支持临时登记一次性内网诊断目标 | **禁止代理回环指向 LWT 自身管理端口**（防代理死循环）；仍拒绝 `file:`/`chrome:`/`devtools:` 及内嵌凭据 URL |
| **排障观测** | 外壳提供“诊断抽屉”，按会话展示解析 IP、命中/拦截规则、HTTP 状态码与 302 重定向链、改写/剥离的头**字段名**、WS 握手耗时 | **严格脱敏**：只输出字段名、Host/Path 摘要与状态码，**严禁**记录 Cookie 值、`Authorization` 值及查询串口令参数（防 RH-04 复发） |
| **凭据隔离** | 无放宽 | 仍强制剥离发往上游的 `lwt_token`、`Authorization`、`X-LWT-*`，严禁广播管理员 token |
| **生命周期** | 开启时必须指定 TTL（默认 `60 min`，上限 `240 min`），外壳顶部常驻醒目 `DEBUG MODE` 警示条与倒计时 | TTL 到期或插件进程重启后**自动复位为 `false`**，避免忘关长期暴露 |

---

## 5. 逻辑边界分析

### 5.1 现代 SPA 与 Service Worker

- `subpath_proxy` 的适用条件是"上游不存在写死的站点根相对 URL"（`03-network-ingress-and-stealth-tunnel.md` §4.1）。现代打包产物普遍含 `src="/assets/app.js"`、`new Worker('/w.js')`、`import('/chunk.js')`，因此**不能**直接用子路径承载第三方站点。**[事实]**
- Service Worker 只能控制自身 origin 与 scope。挂在 `/plugins/x/` 无法接管别站页面；把外站内容投到平台源则外站脚本进入同源。**[事实]** 历史实验中 SW 注册后还需等 `controllerchange` 才真正接管首个请求（H8）。**[事实]**

### 5.2 Cookie / SameSite / Partitioned

| 问题 | 结论 |
| :--- | :--- |
| 同 host 不同端口 | Cookie 按 host 隔离，**不按端口**；`LWT_HOST:5271` 与 `LWT_HOST:18095` 共享 Cookie 罐 **[事实，浏览器规范]** |
| `SameSite=Lax` | 跨站 iframe 子资源不带 Cookie；同站 iframe 仍会带 **[事实]** |
| `Partitioned` (CHIPS) | 需 `Secure`；LWT 生产为 HTTP，不可用 **[推断]** |
| `HttpOnly=false` | 平台 JWT 对同源脚本完全可读，是最关键的既有弱点 **[事实]** |

### 5.3 CORS / CSP / SRI / COOP-COEP

- 沙箱 iframe（无 `allow-same-origin`）得到不透明源，`document.cookie` 抛错、storage 不可用，跨源 `fetch` 受 CORS 限制；顶层导航与子资源加载仍可用。**[事实，浏览器规范]**
- 目标站 `X-Frame-Options` / `CSP frame-ancestors` 可拒绝被嵌入。**[事实]** 历史文档已将其列为 iframe 直嵌否决理由。
- 平台当前**不注入** CSP / XFO（全仓无相关中间件）。**[事实]** 因此平台自身页面可被任意站点 iframe（点击劫持面），属独立议题。
- SRI 会在资源被改写后失配；`COOP/COEP` 与新源冲突。**[推断]**

### 5.4 WebSocket / SSE

- `subpath_proxy` 经 YARP 支持 101 升级，并有集成测试。**[事实]**
- `duplex_stream` 支持 WS 与裸 HTTP Upgrade，但目标是 **TCP 端口**而非 HTTP URL，适合自建隧道，不适合直接承载第三方 WSS。**[事实 + 推断]**
- YARP `ActivityTimeout` 默认 100 s，纯空闲长连接会被取消；SSE 需心跳。**[事实，见指南 §4.5]**

### 5.5 登录 / OAuth

- OAuth 回调依赖精确的 `redirect_uri` 与 Cookie 域；在子路径代理下必须逐站点改写，通用方案不成立。**[推断]**
- 第三方登录（Google 等）普遍校验来源与 Cookie，Rammerhead 官方自述也承认 Google 登录受限。**[事实，历史文档引上游 README]**

### 5.6 音视频与流媒体

- 服务端改写会破坏 Range 请求与 MSE 分片语义；远端帧流对视频体验差。**[推断]**
- 若目标只是"看页面"，建议对媒体类站点直接排除在允许清单外。**[推断]**

### 5.7 内网站点 vs 公网站点

| 维度 | 内网/自有站点 | 公网站点 |
| :--- | :--- | :--- |
| 内容可信度 | 较高（管理员登记） | 不可信 |
| 出口策略 | 需显式放开内网段 | 必须禁止内网段（SSRF） |
| 登录态 | 常需要 | 常需要，但兼容性差 |
| 推荐形态 | L1（只读）/ L2（需登录时） | L2 或 L3 |

> **关键**：SSRF 方向完全相反。内网站点要"允许私网"，公网站点要"拒绝私网"。同一份配置不能同时满足，必须是**策略模式的两个实现**，而不是一个开关。**[推断]**

---

## 6. 性能分析

### 6.1 已测数据（可引用）

| 指标 | 值 | 来源 |
| :--- | :--- | :--- |
| Rammerhead 冷启动首屏（新会话，复用浏览器上下文） | 中位数 117 ms，P29 = 128 ms，失败 0/30 | `rammerhead-validation-round2.md` §2 P-01 |
| Rammerhead 同会话热加载 | 中位数 75 ms，P29 = 97 ms | 同上 |
| Rammerhead 代理进程 RSS | 单会话峰值 181.4 MB；3 并发 184.5 MB | 同上 P-03 |
| Rammerhead WS 往返 | 中位数 1 ms，最大 2 ms，28 条消息 | 同上 P-04 |
| Scramjet 本机链路 | 文档 + CSS 各一次请求，目标直连计数 0 | `scramjet-validation-e2e.md` §4 |

> 以上均为**本机回环 + Windows Chrome**，不代表生产；两引擎负载不同，不可横向排名。**[事实]**

### 6.2 估算与预算（[推断]，需实测）

| 方案 | 首屏额外开销 | 服务端内存 | 带宽 |
| :--- | :--- | :--- | :--- |
| L1 只读反代 | ≈ 0（只多一跳 YARP） | 桥接 < 64 MiB | ≈ 原站 |
| L2 服务端改写 | 每请求一次改写 CPU；HTML 解析为主 | 单会话 180–250 MiB | ≈ 原站 + 改写后体积 |
| L3 帧流 | 冷启动 5–10 s | 每会话 300 MiB+ | 3.28 Mbit/s @720p10fps（估算） |

### 6.3 对 Alpine 容器的现实约束

- 默认 `memory.max = 512 MiB`：L2 单会话已接近上限，3 并发必然 OOM。**[事实 + 推断]** 必须在 `plugin.json` 显式声明 `resources.limits`。
- 默认 `pids.max = 128`：Chromium 单实例轻松超过（渲染 + GPU + utility）。**[推断]**
- 无 GPU，`ffmpeg`/VA-API 不参与浏览器渲染；纯 CPU 软渲染。**[事实]**

---

## 7. 安全分析

### 7.1 威胁模型与信任边界

| 边界 | 内侧 | 外侧 | 主要风险 |
| :--- | :--- | :--- | :--- |
| TB1 | 平台源（管理台） | 外站内容 | 同源脚本读取 `lwt_token`；CSRF |
| TB2 | 平台源 | 代理数据面 | 内部密钥被外站读取；票据被重放 |
| TB3 | 代理进程 | 公网 | SSRF（回环/私网/元数据）、开放代理滥用 |
| TB4 | 插件进程 | 宿主 | 特权容器逃逸（既有风险，非本功能引入） |

### 7.2 SSRF 防护要求

1. **解析后校验**，不是校验 URL 字符串：对每个 `A/AAAA` 结果做拒绝列表（`127.0.0.0/8`、`10/8`、`172.16/12`、`192.168/16`、`169.254/16`、`::1`、`fc00::/7`、IPv4-mapped）。**[事实：现有白名单是 authority 级，非 IP 级]**
2. **每次建连校验**，覆盖重定向、子资源、WS 子连接、DNS 重绑定。
3. 拒绝 `file:`、`chrome:`、`devtools:`、内嵌凭据 URL。
4. 策略服务不可用时**拒绝连接**，不得静默直连。
5. 平台自身域名与端口必须排除（避免自访形成环路）。

### 7.3 凭据与 Cookie 隔离

| 风险 | 事实 | 缓解 |
| :--- | :--- | :--- |
| 平台 JWT 可被同源脚本读取 | `HttpOnly=false` | 改 `HttpOnly=true`（需评估依赖 `document.cookie` 的插件），并移除 `?token=` 兜底 |
| 代理请求携带平台 Cookie 到上游 | Transformer 不剔除 `Cookie` | 数据面转发前显式移除 `Cookie`/`Authorization`（**平台改动，需批准**） |
| 外站宽域 `Set-Cookie` 污染平台域 | 无 `Domain` 校验 | 独立 host；响应剥离 `Domain` |
| 工作台向任意 URL 广播 token | `WorkbenchView.js:126-152` | 校验 `event.source`/`origin`，改显式 `targetOrigin`，只对插件自身控制台发送 |
| 代理页可触发 `LWT_OPEN_WORKBENCH` | 同上 | 代理内容不得进入平台 iframe；消息来源白名单 |

### 7.4 滥用与审计

- 按主体限并发、限带宽、限空闲时长；超限 429 并释放。
- 审计只记：匿名会话 ID、站点别名、结果、耗时、出口 IP 摘要；**不记**键盘、帧、完整 URL、查询串、Cookie。
- 保留期与清理：会话销毁即删临时目录；不持久化目标站存储。

---

## 8. 架构影响评估

| 对象 | 影响 | 结论 |
| :--- | :--- | :--- |
| 主宿主 AOT 体积 | P1 零新增依赖；仅 `plugin.json` + JS | 无影响 |
| Ingress | 复用 standard 轨 + controlPlane；不改 C# | 无影响 |
| 前端 ESM 路由 | 复用 `/workbench/:id`；可选新增 `/proxy-browser` 视图 | 低 |
| 双轨热更新 | 插件逻辑改动用 `-HotUpdatePlugin proxy-browser`；前端用 `-FrontendOnly` | 友好 |
| 平台安全契约 | P1 需要"前置加固"（消息校验 + Cookie 剥离） | **需用户批准** |
| 镜像 | P1 不需要浏览器；L2 需在卷内安装 Node 依赖；L3 需浏览器 | P1 零影响 |

---

## 9. 候选方案对比

| 方案 | 代表实现 | 代访位置 | 渲染位置 | 任意站点 | 登录态 | 平台风险 | 许可/维护 | 结论 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| A. iframe 直嵌 | — | 客户端直连 | 客户端 | 受 XFO/CSP 限制 | 受三方 Cookie 限制 | 高（同源时） | — | 否决 |
| B. 同源子路径 + HTML 改写 | 平台 `subpath_proxy` + 正则 | 服务器 | 客户端 | 否 | 差 | **极高** | — | 否决 |
| C. 白名单透传反代 | 现有 `/proxy/` + YARP | 服务器 | 客户端 | 否（白名单） | 仅 `Basic/Gateway` | 中（同源） | 自研 | **P1 可用（只读模式）** |
| D. SW 拦截改写 | Scramjet / Ultraviolet | 客户端 SW + Wisp | 客户端 | 理论是，实测未闭环 | 差 | 中（需独立源） | AGPL / 已归档 | 仅实验 |
| E. 服务端改写 | Rammerhead | 服务器 | 客户端 | 中 | 可用 | 中（明文可见） | MIT 声明、无 LICENSE 文件 | **L2 目标形态** |
| F. 远端真实浏览器 | Chromium CDP / noVNC | 服务器 | 服务器 | 高 | 高 | 低（外站不进客户端） | 复杂 | **当前架构否决** |

**为什么选 C → E，而不是 A/B/D/F**：

- A/B 违反同源边界，且平台明确不具备响应体语义改写能力（`BodyRootRelative` 无效）。
- D 在锁定版本下初始化失败，且 AGPL 与分发方式未定；即使修复也需要独立源。
- F 的能力上限最高，但隔离前提在特权单容器内不成立，资源预算也不成立。
- C 是仓库内**已经存在且已验证**的能力；E 是唯一在隔离网络中真正跑通过"服务器代访"的形态。

---

## 10. 架构原则与复用评估

### 10.1 原则

1. **平台缺能力就补平台，插件差异留插件**（`14-...md` §0）：路由、头改写、鉴权属平台；站点语义、引擎选择属插件。
2. **KISS/YAGNI**：首期只做一个引擎位、一个会话、一个白名单来源；不做多引擎热切换、不做通用代理框架。
3. **默认关闭、默认拒绝**：功能开关默认 `false`；白名单默认空；未登记即 403。
4. **零新基础设施优先**：P1 不引入 DNS、证书、新容器。
5. **失败显式**：策略不可用、引擎不可用、票据失效，一律显式错误，禁止降级直连。

### 10.2 复用清单

| 资产 | 复用方式 | 结论 |
| :--- | :--- | :--- |
| `plugins/_runtime/lib/server.js` | 桥接 HTTP、鉴权、`/health`、JSON | 直接复用；WS 需自建 |
| `plugins/_runtime/lib/config.js` | `config.json` / `secrets.json` 分离、原子写 | 直接复用 |
| `plugins/_runtime/lib/runtime.js` | 卷内依赖版本目录 + `current` 软链 | L2 复用（引擎装卷内） |
| `plugins/_runtime/lib/supervisor.js` | 子进程守护、SIGTERM→SIGKILL | L2 复用（引擎进程） |
| Ingress `subpath_proxy` + `controlPlane` | 外壳与控制面 | 直接复用 |
| Gateway `WebsiteAllowList` + YARP | 白名单与转发 | P1 复用（只读模式） |
| `PluginCgroupManager` | CPU/内存/pid 限额 | 直接复用（需显式声明 limits） |
| `tests/smoke` Playwright 1.56.1 | 浏览器验收 | 复用（测试侧） |

### 10.3 第三方库评估

| 库 | 用途 | 结论 |
| :--- | :--- | :--- |
| YARP（已在依赖内） | 反向代理 | 已用，不新增 |
| Rammerhead 1.3.1 + testcafe-hammerhead 31.7.1 | 服务端改写 | L2 候选；须锁版本、补 LICENSE 复核、改日志 |
| Scramjet 2.1.0 | SW 改写 | 不选（初始化失败 + AGPL） |
| Playwright | 仅测试 | 已有；不引入生产 |
| `ws` | 帧/事件通道 | 仅在需要时引入；优先 SSE |

---

## 11. 设计模式取舍

| 模式 | 是否采用 | 收益 | 复杂度 | 说明 |
| :--- | :---: | :--- | :--- | :--- |
| **策略 Strategy** | ✅ | 隔离两个方向相反的出网策略（内网允许 / 公网拒绝） | 低 | 只有两个实现，接口极窄 |
| **适配器 Adapter** | ✅ | 封装引擎（Rammerhead / 直连反代）的启停与状态 | 低 | 一个接口、一个实现起步 |
| **状态机 State** | ✅ | 会话生命周期可测、可回滚 | 中 | `starting→ready→navigating→closing→closed` |
| 工厂 Factory | ⚠️ 延迟 | 第二个引擎真实落地后再引入 | — | 现在引入等于万能 if |
| 责任链 Chain | ✅（窄） | 出网校验：scheme → 凭据 → 解析 → IP → 端口 | 低 | 顺序固定，不可跳过 |
| 装饰器 Decorator | ❌ | 帧通道包装暂无第二个实现 | — | YAGNI |
| 观察者 Observer | ✅（轻） | 会话状态事件推给外壳 | 低 | 单进程内回调即可，不建事件总线 |
| 组合 Composite | ❌ | 路由树由平台负责 | — | 平台已有仲裁 |
| 仓储 Repository | ⚠️ | 仅会话目录读写 | — | 直接用 `fs`，不抽象 |

---

## 12. 推荐架构

### 12.1 分层与容器视图（C4 Container）

```mermaid
flowchart TB
  subgraph Client["客户端浏览器"]
    UI["管理台 SPA /app/"]
    WB["工作台 /workbench/proxy-browser"]
    PX["代理源页面（独立 host，沙箱/独立窗口）"]
  end

  subgraph Host["LWT 宿主（Alpine 容器，privileged）"]
    ING["PluginIngressMiddleware<br/>保留路由 / 双轨 / 仲裁 / 鉴权"]
    SPX["PluginSubpathForwarder<br/>YARP + Transformer"]
    GW["Gateway Website Proxy<br/>白名单 + YARP"]
    subgraph Plug["proxy-browser 插件（子进程）"]
      BR["bridge（控制面 HTTP）"]
      SM["SessionManager（状态机）"]
      AD["EngineAdapter"]
      POL["EgressPolicy（责任链）"]
    end
    subgraph Data["数据面（独立监听/独立 host）"]
      ENG["改写引擎（L2，卷内 Node）"]
    end
  end

  UI --> WB
  WB -->|"platform_session"| ING
  ING --> SPX --> BR
  BR --> SM --> AD
  PX -->|"一次性票据"| Data
  Data --> POL
  GW --> POL
  POL --> NET["公网 / 内网站点"]
  AD --> ENG
  ENG --> POL
```

**要点**：

- 控制面（会话、票据、诊断）走 `/plugins/proxy-browser/_control/*`，由 `platform_session` 保护。
- 数据面（实际网页）**不落在平台源**；P1 用无 `allow-same-origin` 的沙箱视图，L2 用独立 host。
- 出口策略是**唯一**允许建连的出口，引擎与白名单反代都必须经过它。

### 12.2 导航时序（P1 只读模式）

```mermaid
sequenceDiagram
  participant U as 管理员浏览器
  participant W as 工作台 iframe（平台源）
  participant I as Ingress
  participant B as bridge（控制面）
  participant G as 网站代理（白名单）
  participant T as 目标站点

  U->>W: 打开 /workbench/proxy-browser
  W->>I: GET /plugins/proxy-browser/ (Cookie)
  I->>I: platform_session 校验
  I->>B: 转发（注入 X-LWT-Internal-Secret）
  B-->>W: 外壳 HTML（不含任何外站内容）
  U->>W: 地址栏输入 alias
  W->>B: POST /_control/sessions {siteId}
  B->>B: 白名单校验 + 额度校验
  B-->>W: {sessionId, viewUrl, expiresAt}
  W->>G: iframe(sandbox, 无 allow-same-origin) GET /s/{alias}/
  G->>G: 剥离 Cookie / Authorization
  G->>T: 请求（白名单 authority）
  T-->>G: HTML/CSS
  G-->>W: 响应（不改写响应体，只读模式）
```

> 说明：沙箱无 `allow-same-origin` 时，外站脚本拿不到平台 Cookie、storage 与 DOM；代价是目标站登录态不可用——这正是 P1 的边界。

### 12.3 会话生命周期（状态机）

```mermaid
stateDiagram-v2
  [*] --> requested
  requested --> starting: 额度与白名单通过
  requested --> rejected: 403/429
  starting --> ready: 引擎/数据面就绪
  starting --> failed: 启动失败/超时
  ready --> navigating: 收到 navigate
  navigating --> ready: 导航完成/取消
  ready --> closing: 空闲超时/登出/显式关闭
  navigating --> closing: 同左
  failed --> closing: 清理
  closing --> closed: 资源释放
  closed --> [*]
  rejected --> [*]
```

不变式：

- 关闭幂等；`failed` 也走清理路径。
- 登出/撤权后 5 s 内关闭数据面连接。**[推断目标值]**
- 重启不恢复旧会话与旧站点存储。

### 12.4 数据流与信任边界（DFD）

```mermaid
flowchart LR
  subgraph TB1["TB1 平台源"]
    A["外壳 / 地址栏"]
  end
  subgraph TB2["TB2 代理边界"]
    B["bridge 控制面"]
    C["票据签发"]
  end
  subgraph TB3["TB3 数据面"]
    D["沙箱视图 / 独立源页面"]
    E["出口策略<br/>scheme→凭据→DNS→IP→端口"]
  end
  subgraph TB4["TB4 外部"]
    F["目标站点"]
    X["回环/私网/元数据<br/>（必须拒绝）"]
  end
  A -->|"仅 siteId"| B
  B --> C
  C -->|"一次性票据（不入 URL）"| D
  D --> E
  E -->|"允许"| F
  E -.->|"拒绝 403"| X
  A -. "禁止携带 lwt_token" .-> D
```

图中三处必须审计的隔离点：

1. `A → D`：平台凭据**绝不**下发。
2. `C → D`：票据一次性、短 TTL、绑定会话与受众。
3. `E`：唯一建连出口，解析后校验。

### 12.5 配置与会话实体（ER）

```mermaid
erDiagram
  PLUGIN_CONFIG ||--o{ SITE_ENTRY : "declares"
  PLUGIN_CONFIG ||--|| ENGINE_PROFILE : "selects"
  SITE_ENTRY ||--o{ SESSION : "opened as"
  SESSION ||--o{ TICKET : "issues"
  SESSION ||--o{ AUDIT_EVENT : "emits"

  PLUGIN_CONFIG {
    string engine
    string egressMode
    boolean readOnly
    int maxSessions
    int idleMinutes
  }
  SITE_ENTRY {
    string siteId
    string alias
    string authority
    string authType
    boolean allowPrivate
  }
  ENGINE_PROFILE {
    string name
    string version
    string listenMode
  }
  SESSION {
    string sessionId
    string owner
    string state
    datetime expiresAt
  }
  TICKET {
    string ticketId
    string audience
    datetime expiresAt
    boolean used
  }
  AUDIT_EVENT {
    string eventId
    string result
    int latencyMs
    datetime at
  }
```

> `owner` 必须来自平台可信断言，不能来自请求体。当前平台只能提供"已认证"这一布尔事实，因此 P1 用**单管理员**模型：`owner = admin` 固定值；多主体需平台补契约。

### 12.6 路由与降级判定表

| 条件 | 结果 |
| :--- | :--- |
| 路径命中 `/api/`、`/app/`、`/assets/`、`/terminal`、`/health` | 宿主处理，插件不可见 |
| `/plugins/proxy-browser/_control/*` 且未认证 | 401 JSON |
| `/plugins/proxy-browser/_control/*` 且已认证 | 转发到 bridge 主端口 |
| `/plugins/proxy-browser/` 且已认证 | 外壳 HTML |
| 创建会话：站点未登记 | 403 `site_not_allowed` |
| 创建会话：超过并发/额度 | 429 `quota_exceeded` |
| 创建会话：引擎不可用 | 503 `engine_unavailable` |
| 数据面请求：票据缺失/过期/已用 | 401 `ticket_invalid` |
| 数据面请求：目标解析到私网且策略为公网 | 403 `egress_denied` |
| L1.5 数据面请求：重定向/跳转至另一白名单站点 | 409 `target_switch_required`，外壳弹出切换确认（确认后隔离旧会话并建新会话） |
| L1.5 数据面请求：重定向/跳转至非白名单站点 | 403 `site_not_allowed`，拒绝跟随 |
| 调试模式（有效 TTL 内）：创建/并发会话或访问私网诊断目标 | 放宽软额度与 `429` 限流；`debug-internal` 放行私网段但仍阻断 LWT 自环（403 `self_loop_denied`） |
| 调试模式 TTL 到期或插件重启 | 自动复位 `debugMode=false`，立即恢复标准额度与出口策略 |
| 出网策略服务不可用 | 503，**不降级直连** |
| 代理进程崩溃 | 502，外壳显示可读错误与重试 |

---

## 13. 必要契约

### 13.1 `plugin.json`（拟议，未创建）

```jsonc
{
  "manifestVersion": 3,
  "id": "proxy-browser",
  "name": "反向代理浏览器",
  "category": "Network",
  "version": "0.1.0",
  "description": "白名单式网页浏览工作台：平台可信外壳 + 独立数据面 + 逐连接出口策略",
  "profile": "Resident",
  "runtime": "Node",
  "entrypoint": "lib/bridge.js",
  "source": "package",
  "target": "container",
  "network": {
    "mode": "port",
    "port": 18095,
    "portEnv": "PORT",
    "portConflictPolicy": "avoid",
    "extraPorts": [
      { "name": "data", "port": 18096, "env": "PROXY_DATA_PORT" }
    ]
  },
  "ingress": {
    "enabled": true,
    "scope": "standard",
    "controlPlane": {
      "enabled": true,
      "prefix": "/_control",
      "stripControlPrefix": true,
      "auth": "platform_session"
    },
    "routes": [
      {
        "name": "proxy-browser-shell",
        "purpose": "web",
        "match": { "path": "/", "pathType": "Prefix" },
        "target": {
          "type": "allocatedPort",
          "destination": "127.0.0.1:{port}",
          "stripPrefix": true
        },
        "transport": { "mode": "subpath_proxy", "bufferPolicy": "default" },
        "rewrite": { "cookiePath": true, "location": true },
        "security": { "auth": "platform_session" },
        "fallback": {}
      }
    ]
  },
  "storage": { "enableKv": true },
  "resources": {
    "limits": { "cpu": "1500m", "memory": "768Mi", "pids": 256 },
    "requests": { "cpu": "100m", "memory": "128Mi" }
  },
  "permissions": ["network:listen", "process:spawn"],
  "configSchema": {
    "type": "object",
    "properties": {
      "enabled": { "type": "boolean", "default": false, "x-restart-required": true },
      "engine": { "type": "string", "enum": ["passthrough", "rammerhead"], "default": "passthrough" },
      "egressMode": { "type": "string", "enum": ["public-only", "internal-only", "debug-internal"], "default": "public-only" },
      "readOnly": { "type": "boolean", "default": true },
      "confirmOnTargetSwitch": { "type": "boolean", "default": true },
      "riskNoticeAckVersion": { "type": "string", "default": "" },
      "debugMode": { "type": "boolean", "default": false },
      "debugTtlMinutes": { "type": "integer", "minimum": 5, "maximum": 240, "default": 60 },
      "maxSessions": { "type": "integer", "default": 1 },
      "idleMinutes": { "type": "integer", "default": 30 }
    }
  },
  "ui": { "entry": "ui/index.html", "title": "反向代理浏览器", "icon": "🌐" }
}
```

> 注意：`enabled` 默认 `false`；`extraPorts` 仅 L2 需要；P1 不用 `data` 端口，可先省略。
> `resources.limits` 必须显式声明，否则落到默认 512 MiB（`PluginCgroupManager`）。

### 13.2 控制面 REST（拟议）

```yaml
openapi: 3.0.3
info: { title: proxy-browser control plane, version: 0.1.0 }
paths:
  /health:
    get:
      summary: 存活探针（不返回会话或目标信息）
      responses: { "200": { description: "{ok, engine}" } }
  /sites:
    get:
      summary: 列出允许的站点（别名与展示名，不含目标完整 URL）
      responses: { "200": { description: "SiteSummary[]" } }
  /sessions:
    post:
      summary: 创建会话
      requestBody:
        required: true
        content:
          application/json:
            schema:
              type: object
              required: [siteId]
              properties:
                siteId: { type: string, maxLength: 64 }
      responses:
        "201": { description: "{sessionId, state, viewUrl, expiresAt}" }
        "401": { description: 未登录 }
        "403": { description: site_not_allowed }
        "429": { description: quota_exceeded }
        "503": { description: engine_unavailable }
  /sessions/{id}:
    get: { summary: 查询状态, responses: { "200": { description: "{state, title, canGoBack}" } } }
    delete: { summary: 关闭会话（幂等）, responses: { "204": { description: closed } } }
  /sessions/{id}/ticket:
    post:
      summary: 签发一次性数据面票据（30 s，绑定会话与受众）
      responses: { "200": { description: "{ticket, expiresAt}" } }
  /sessions/{id}/switch-confirm:
    post:
      summary: L1.5 目标站点切换确认（清理/隔离旧会话上下文并签发目标站点新会话）
      requestBody:
        required: true
        content:
          application/json:
            schema:
              type: object
              required: [targetSiteId, ackRiskVersion]
              properties:
                targetSiteId: { type: string, maxLength: 64 }
                ackRiskVersion: { type: string, maxLength: 32 }
      responses:
        "200": { description: "{sessionId, state, viewUrl, expiresAt}" }
        "403": { description: site_not_allowed 或 risk_not_acknowledged }
  /sessions/{id}/diagnostics:
    get:
      summary: 调试模式会话诊断视图（仅返回脱敏后的解析 IP、状态码、重定向链、头字段名与拦截原因）
      responses:
        "200": { description: "{debugExpiresAt, events: DiagnosticEvent[]}" }
        "403": { description: debug_mode_disabled }
```

约束：

- 目标地址只存在于会话内，**不写**审计日志、不写历史。
- `viewUrl` 由服务端拼装；客户端不得提交任意 URL。
- 写请求校验 `Origin`；票据不得出现在 URL 查询串。

### 13.3 关键流程伪代码（PDL）

```text
FUNCTION CreateSession(request, platformIdentity):
    IF NOT platformIdentity.authenticated: RETURN 401
    IF NOT config.enabled: RETURN 403 "feature_disabled"
    site = allowList.Find(request.siteId)
    IF site IS NULL: RETURN 403 "site_not_allowed"
    IF sessionCount(owner) >= config.maxSessions: RETURN 429
    IF NOT engine.Healthy(): RETURN 503

    policy = EgressPolicy.For(config.egressMode)
    IF NOT policy.Precheck(site.authority): RETURN 403 "egress_denied"

    session = stateMachine.Create(owner, site)
    session.emit(requested)
    IF NOT engine.Start(session): session.fail(); RETURN 503
    session.emit(ready)
    audit(result=created, site=site.alias, latency)
    RETURN 201 { sessionId, viewUrl, expiresAt }

FUNCTION OpenDataPlane(ticket, requestedTarget):
    t = ticketStore.Redeem(ticket)          # 原子、一次性
    IF t IS NULL OR t.expired OR t.used: RETURN 401 "ticket_invalid"
    IF t.audience != currentListener: RETURN 401
    IF NOT IsAllowedTarget(requestedTarget, t.session.site): RETURN 403

    # 责任链，任一失败即拒绝
    IF scheme NOT IN {http, https}: RETURN 403
    IF url HasUserInfo: RETURN 403
    ips = Resolve(requestedTarget.host)
    IF ips IS EMPTY: RETURN 502
    FOR EACH ip IN ips:
        IF NOT egressPolicy.Allows(ip): RETURN 403 "egress_denied"
    socket = Connect(ips, requestedTarget.port)   # 按已校验 IP 建连，防重绑定
    RETURN stream

FUNCTION OnLogout(sessionOrOwner):
    session.state = closing
    dataPlane.CloseAllConnections(session.id, timeout=5s)
    engine.Stop(session)
    fs.RemoveAll(session.tempDir)
    session.state = closed
```

---

## 14. 建模暴露的结构/行为/数据/契约缺陷

| # | 类型 | 缺陷 | 影响 | 缓解 |
| :--- | :--- | :--- | :--- | :--- |
| D1 | 安全 | 平台转发放行请求 `Cookie`，含 `lwt_token` | 第三方站点可收到并记录管理员 JWT | 数据面转发前显式剥离 `Cookie` / `Authorization`（**平台改动**） |
| D2 | 安全 | `lwt_token` 为 `HttpOnly=false` | 任意同源脚本可读 | 改 `HttpOnly=true`；评估依赖 `document.cookie` 的插件 |
| D3 | 安全 | 工作台向任意 URL `postMessage('*')` 发 token | 外站可获管理员凭据 | 校验 `source`/`origin`，改显式 `targetOrigin` |
| D4 | 安全 | `/proxy/` 与 `/s/` 与平台同源 | 外站脚本进入管理台源 | 独立 host，或只在无 `allow-same-origin` 沙箱中使用 |
| D5 | 结构 | 插件与宿主同容器、root、privileged、挂 docker.sock | 插件被攻破即宿主失守 | 浏览器不在该容器内；最小权限运行；不新增特权挂载 |
| D6 | 契约 | 内部密钥只证明"来自网关"，不证明"哪个会话" | 无法做会话级撤销与归属 | P1 单管理员固定主体；多主体需平台补签名断言契约 |
| D7 | 契约 | 平台无 JWT 撤销/登出通知 | 长连接无法在登出后立即关闭 | 短 TTL 票据 + 5 s 轮询内省 + 主动 `CloseAllConnections` |
| D8 | 行为 | 桥接共享库无 WS | 事件流需另建 | 优先 SSE；确需 WS 时自建 `upgrade` 并独立鉴权 |
| D9 | 数据 | 目标 URL 若入日志即泄露 | 违反 RH-04 | 只记 `siteId`/别名；查询串与路径不入日志 |
| D10 | 性能 | 默认 512 MiB / 128 pids | 引擎或浏览器 OOM/被限 | 显式 `resources.limits`；单会话上限 |
| D11 | 契约 | `BodyRootRelative` 无效 | 无法靠平台补写死根路径 | 白名单只收相对路径站点；否则走 L2 |
| D12 | 部署 | 热更新不同步系统包 | 引擎版本升级需重建镜像 | 引擎装插件卷（`runtime.js` 版本目录） |

> D1–D4 均为**存量问题**，不是本功能引入；但本功能会显著放大其可利用面，因此列为 P0 前置。

---

## 15. 分期实施路线

| 阶段 | 内容 | 交付物 | 前置条件 | 热更新友好性 |
| :--- | :--- | :--- | :--- | :--- |
| **P0** | 平台加固（D1–D3） | 工作台消息校验、`targetOrigin`、Cookie 剥离、`HttpOnly` 评估 | **用户批准**（跨插件基础设施） | 需 `-Mode Dev` 重建；前端部分可 `-FrontendOnly` |
| **P1** | `proxy-browser` 只读浏览 MVP | 插件（bridge + 外壳 + 白名单会话 + 沙箱视图） | 复用现有 Gateway `/s/{alias}` | 插件改动 `-HotUpdatePlugin proxy-browser`（5–8 s）；UI `-FrontendOnly` |
| **P1.5** | 信任白名单非只读模式（L1.5 折中） | 独立端口数据面 + 插件内风险声明 + 前后端双闸门切换确认 + 会话隔离 | 完成 P0 加固；确认仅登记信任站点 | 插件热更新友好（`extraPorts.data` + 卷内引擎） |
| **P2** | 独立源 + 服务端改写 | 独立 host、票据、引擎适配器、出口策略责任链 | 独立 DNS/证书；日志脱敏；R-01…R-05 | 引擎装卷内，插件热更即可升级 |
| **P3** | 多会话/配额/审计/触控 | 配额、审计报表、移动适配 | P2 稳定 | 纯插件改动 |
| **—** | 远端 Chromium 帧流 | 不排期 | 独立非特权沙箱容器 | — |

**P1 的最小闭环（建议首个 PR）**：

1. `plugins/proxy-browser/plugin.json` + `lib/bridge.js` + `ui/index.html`。
2. 会话创建只接受 `siteId`，目标来自白名单（复用 `WebsiteAllowList` 的登记数据，只读）。
3. 外壳 iframe 固定 `sandbox="allow-scripts allow-forms allow-popups"`（**不含** `allow-same-origin`）。
4. 单会话、30 min 空闲回收、默认关闭。
5. 契约测试：`plugins/proxy-browser/tests/contract.test.cjs`（沿用 `_runtime/tests` 的 node:test 风格）。

**P2 的关键顺序**：先做出口策略（没有它一切免谈）→ 再做票据 → 再接引擎 → 最后做日志脱敏复核。

---

## 16. 可测验收标准

### 16.1 功能验收

| ID | 用例 | 判据 |
| :--- | :--- | :--- |
| F-01 | 默认状态 | 功能关闭，创建会话返回 403 `feature_disabled` |
| F-02 | 白名单外站点 | 403，且不产生任何出站连接 |
| F-03 | 白名单内只读页 | 页面可见；`document.cookie` 抛错；无法读取平台 storage |
| F-04 | 关闭会话 | 204，幂等；数据面无残留连接 |
| F-05 | 空闲回收 | 超时后会话 `closed`，临时目录为空 |
| F-06 | 票据重放 | 第二次兑换 401；过期 401 |
| F-07 | 登出 | 5 s 内数据面连接关闭 |
| F-08 | 引擎/数据面不可用 | 显式 503/502，外壳显示可读错误，**无直连** |
| F-09 | L1.5 风险告知未确认 | `readOnly=false` 且 `riskNoticeAckVersion` 不匹配时拒绝创建非只读会话（403 `risk_not_acknowledged`） |
| F-10 | L1.5 切换目标站点确认 | 手动切换或遇 302 跳转至另一白名单站点时必须弹出确认；取消则保持原会话，确认后旧站点 Cookie 罐/会话上下文被清理或隔离；跳转非白名单直接 403 |
| F-11 | L1.5 独立端口 Origin 隔离 | 在数据面端口页面内无法读取 LWT 主端口 `localStorage`，无法直接跨域调用 `/api/*` 管理接口，且目标站收到的请求不含 `lwt_token` |
| F-12 | 受控调试模式 | `debugMode` 默认 `false`；开启后有效 TTL 内放宽软额度并允许内网诊断访问，但阻断 LWT 自环（`403 self_loop_denied`）、诊断输出不含 Cookie/口令明文，TTL 到期或重启后自动复位为 `false` |

### 16.2 兼容性矩阵（P1/P2 分别记录）

| 站点类型 | P1 期望 | P2 期望 |
| :--- | :--- | :--- |
| 静态 HTML + 根相对资源 | 通过 | 通过 |
| 服务端渲染多页 | 通过（无登录） | 通过 |
| 现代 SPA（绝对路径 + 动态 import） | 失败（预期） | 通过（引擎改写） |
| 需要登录 | 失败（无 Cookie） | 通过 |
| WebSocket | 失败（P1 不支持） | 通过 |
| 视频/DRM | 不支持 | 不支持 |
| 验证码/OAuth | 不支持 | 部分 |

### 16.3 性能基线（拟议，需实测）

| 指标 | 门槛 |
| :--- | :--- |
| P1 首屏额外开销（相对直连） | p95 ≤ +15% |
| P1 桥接 RSS（空闲 + 单会话） | ≤ 64 MiB / ≤ 128 MiB |
| P2 冷启动首屏 | p95 ≤ 2 s（本机回环已测 128 ms，生产另计） |
| P2 会话 RSS | ≤ 300 MiB（须与 `memory.max` 匹配） |
| 长稳 | 连续 30 min 无队列增长、无 fd 泄漏 |
| 出口字节 | 记录并与直连基线对比，不作排名 |

### 16.4 安全红线（任一不过即阻断发布）

1. 目标侧日志中**不得**出现平台 Cookie、`Authorization`、`X-LWT-*`。
2. 受限目标（回环/私网/链路本地/元数据）收到连接数必须为 **0**。
3. 策略服务停机时新请求必须**显式失败**。
4. 平台源页面**不得**能读取代理页 DOM/storage。
5. 审计记录中不得出现完整 URL 与查询串。
6. 登出后旧票据与旧连接全部失效。

### 16.5 自动化验证命令

```powershell
# 1) 静态与架构门禁（含凭据扫描、AOT 构建、架构/单元/集成测试、前端门禁）
powershell -ExecutionPolicy Bypass -File scripts/verify-fast.ps1

# 2) 子路径反代 / WS / SSE 回归
dotnet test tests/LinuxWebTool.IntegrationTests/LinuxWebTool.IntegrationTests.csproj `
  --filter "FullyQualifiedName~PluginSubpathProxyTests"

# 3) 插件共享库与契约测试
node --test plugins/_runtime/tests/*.test.cjs
node --test plugins/proxy-browser/tests/*.test.cjs

# 4) 插件热更新（零容器停机）
powershell -ExecutionPolicy Bypass -File scripts/deploy-remote.ps1 -HotUpdatePlugin proxy-browser

# 5) 仅前端改动
powershell -ExecutionPolicy Bypass -File scripts/deploy-remote.ps1 -FrontendOnly
```

浏览器验收按 `AGENTS.md` §5：登录 → `#/plugins` 卡片渲染 → `#/workbench/proxy-browser` → 无未捕获 `pageerror` → 窄屏无横向溢出。

---

## 17. 回退方案

| 层级 | 动作 | 判据 |
| :--- | :--- | :--- |
| 功能开关 | `config.enabled=false` | 新会话 403；存量会话按 TTL 回收 |
| 会话 | `DELETE /sessions/{id}` / 进程退出 | 连接关闭、临时目录删除 |
| 插件 | `POST /api/Plugins/proxy-browser/Stop`，必要时 `Delete` | `/plugins/proxy-browser/*` 404/502，其他插件不受影响 |
| 数据面 | 停止独立监听 | 端口无 LISTEN，旧票据不可兑换 |
| 平台改动 | 回退对应提交 | 工作台消息行为恢复旧版；DSH / VS Code 入口回归通过 |
| 配置兼容 | 旧 `config.json` 缺字段时取默认 | 不因新增字段启动失败 |

回退顺序固定：**停发票据 → 拒绝新会话 → 撤销会话并断连 → 清临时数据 → 停进程/卸载 → 回归既有插件**。
回退后必须复查：`/app/`、`/api/`、`/plugins/dsh`、`/plugins/web-vscode` 均正常；无残留端口与临时目录。

---

## 18. 待验证清单与风险登记

| # | 事项 | 性质 | 验证方式 |
| :--- | :--- | :--- | :--- |
| V1 | 沙箱无 `allow-same-origin` 时目标站资源加载成功率 | 待验证 | 三个自有夹具，统计失败类型 |
| V2 | 平台 Cookie 是否确实随 `/s/{alias}` 转发到上游 | 待验证 | 回显站记录 `Cookie` 头字段名（不记录值） |
| V3 | `HttpOnly=true` 对现有插件的影响面 | 待验证 | 全仓检索 `document.cookie` 与插件 UI |
| V4 | YARP 对长连接（SSE）100 s 空闲的实际表现 | 待验证 | 心跳 vs 无心跳对照 |
| V5 | Rammerhead 日志脱敏改造量 | 待验证 | 源码定位日志点，逐条评估 |
| V6 | 独立 host 的运维可行性（DNS/证书/端口） | 待验证 | 与部署方确认 |
| V7 | cgroup 限额下引擎的实际 RSS 峰值 | 待验证 | 单会话/3 并发采样 |
| V8 | 移动端窄屏交互（地址栏 + 视图） | 待验证 | 390×844 触摸仿真 |

**风险登记**：

- **R-1 高**：平台凭据经代理外泄（D1/D2）。缓解：P0 前置；未修完不得开放任何代理入口。
- **R-2 高**：同源内容导致会话劫持（D3/D4）。缓解：沙箱无同源；独立域。
- **R-3 中**：引擎许可证与分发义务（Rammerhead 快照无 LICENSE 文件；Scramjet AGPL）。缓解：仅内部实验；分发前法务复核。
- **R-4 中**：资源超限导致插件 OOM 影响宿主。缓解：显式 limits + 单会话 + cgroup。
- **R-5 中**：功能被误用为开放代理。缓解：白名单 + 默认关闭 + 审计 + 速率限制。
- **R-6 低**：热更新不同步导致的"改了没生效"。缓解：统一走 `-HotUpdatePlugin`。

---

## 19. 参考

**仓库内**

- `AGENTS.md` §2 双轨部署、§5 浏览器验收、§7 凭据红线
- `docs/proxy-browser-feasibility.md`、`docs/web-proxy-engine-review.md`、`docs/proxy-browser-rewrite-diagnosis.md`、`docs/proxy-browser-plugin-plan.md`
- `docs/scramjet-validation-plan.md` / `-results.md` / `-round2.md` / `-e2e.md`
- `docs/rammerhead-validation-plan.md` / `-results.md` / `-round2.md`
- `docs/proxy-browser-validation-summary.md` / `-round2.md`
- `docs/plugin-development-guide/03-network-ingress-and-stealth-tunnel.md` §4
- `docs/plugin-development-guide/14-plugin-development-lessons-and-platform-gaps.md` §0/§1

**代码**

- `src/LinuxWebTool.WebHost/Features/Plugins/Ingress/PluginIngressMiddleware.cs`
- `src/LinuxWebTool.WebHost/Features/Plugins/Ingress/HostReservedRoutes.cs`
- `src/LinuxWebTool.WebHost/Features/Plugins/Ingress/DuplexStreamForwarder.cs`
- `src/LinuxWebTool.WebHost/Features/Plugins/Gateway/PluginSubpathProxyTransformer.cs`
- `src/LinuxWebTool.WebHost/Features/Plugins/Gateway/PluginSubpathForwarder.cs`
- `src/LinuxWebTool.WebHost/Features/Plugins/Gateway/PluginGatewayRouteResolver.cs`
- `src/LinuxWebTool.WebHost/Features/Gateway/Adapters/WebsiteProxyTransformProvider.cs`
- `src/LinuxWebTool.WebHost/Features/Auth/Routes/AuthController.cs`
- `src/LinuxWebTool.WebHost/wwwroot/app/views/WorkbenchView.js`
- `src/LinuxWebTool.WebHost/wwwroot/app/components/plugins/PluginWebviewModal.js`
- `src/LinuxWebTool.WebHost/wwwroot/app/utils/workbenchEnhancer.js`
- `src/LinuxWebTool.Infrastructure/Features/Plugins/Supervisor/PluginCgroupManager.cs`
- `src/LinuxWebTool.Infrastructure/Features/Plugins/Strategies/ResidentExecutionStrategy.cs`
- `plugins/_runtime/lib/server.js` / `config.js` / `runtime.js` / `supervisor.js`
- `plugins/dsh/plugin.json`（Ingress 模板）
- `scripts/deploy-remote.ps1`、`scripts/verify-fast.ps1`
- `tests/LinuxWebTool.IntegrationTests/PluginSubpathProxyTests.cs`

**外部**

- OWASP SSRF Prevention Cheat Sheet
- MDN：`frame-ancestors`、Service Worker 注册与作用域、`SameSite`
- Playwright Docker 文档（测试镜像不等于生产沙箱）

---

**一句话总结**：LWT 已经具备承载"白名单只读反代浏览器"的全部积木（Ingress、WS、白名单 YARP、端口池、cgroup、热更新），缺的是三样安全前提——剥离平台 Cookie、修工作台消息边界、提供独立源。先补前提、再交付 P1，是唯一既能落地又不制造新同源漏洞的路径。
