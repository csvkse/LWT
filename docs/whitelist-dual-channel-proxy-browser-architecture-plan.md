# LWT 白名单双通道反向代理远程浏览器插件（`proxy-browser`）架构与分期落地方案

> **文档性质**：正式架构设计与分期实施蓝图（只读调研落盘，不修改任何业务源码）。  
> **编写日期**：2026-12-18  
> **适用范围**：LinuxWebTool (LWT) 全系列容器（Alpine/musl 正式/开发容器 + Ubuntu 24.04/glibc `prodfordev` 容器）。  
> **关联历史资产**：
> - `docs/reverse-proxy-browser-feasibility-and-architecture-plan.md`（原单通道反代浏览器调研，含 L1/L1.5/L2 判定与十三篇历史验证归一）
> - `docs/remote-browser-plugin-feasibility-and-architecture-plan.md`（已落地的 `remote-browser` Sidecar 方案）
> - `docs/web-proxy-engine-review.md`、`docs/proxy-browser-validation-summary.md`  
> **凭据声明**：全文严禁包含任何真实口令、API Key、JWT、隧道 ID 或私密域名，统一使用占位符。

---

## 0. 核心决策摘要

在 LWT 平台上构建**白名单、支持目标网站完整操作（登录、表单、SPA、WebSocket、上传下载）、可选后端登录态持久化与固定浏览器指纹**的反向代理远程浏览器插件，**可行且无需推翻现有基础设施**。

结合真实代码核实与业界主流方案对比，最终确立 **“统一白名单入口 + 按站点三维度正交配置 + 双通道适配器”** 架构：

| 维度 | 决策结论 | 核心依据 |
| :--- | :--- | :--- |
| **入口形态** | 新建 `plugins/proxy-browser/` 常驻插件，提供统一白名单导航、会话控制、切站确认与诊断抽屉 | 复用 `manifestVersion: 3`、`platform_session` 鉴权与 `-HotUpdatePlugin` 秒级热更新 |
| **双通道执行** | 站点按需选择 **`proxy`（Rammerhead）** 或 **`browser`（复用现有 `remote-browser` Sidecar）** | 轻量内网/常规站走本地渲染省资源（~180 MiB）；高风控/强 OAuth/需真实固定指纹站走真实有头 Chromium（Zero-Hook 物理固化） |
| **登录态持久化** | 站点按需选择 **`ephemeral`（默认·退出销毁）** 或 **`persistent`（后端持久化·跨端免重复登录）** | 兼顾“临时访问不留痕”与“多设备/多浏览器打开自动复用已登录态”两类诉求 |
| **指纹防误封** | `proxy` 通道固定出口 IP + HTTP 头；`browser` 通道物理级固定有头 Chromium 环境 + 防自动化/WebRTC 泄露 | 不在本地渲染反代层强行 JS Hook 伪造 Canvas/WebGL，避免因“UA 与内核不自洽”反而触发风控误封 |
| **安全红线** | **P0 安全前置未完成前禁止开放外站交互**：收紧 `usePluginIframeBridge.js` 广播源、数据面剥离 `lwt_token`、逐连接 DNS 解析后 IP 校验、日志脱敏 | 阻断平台管理员 JWT 泄露、SSRF、跨站 302 逃逸与历史 `RH-04` 口令入日志缺陷 |

---

## 1. 目标、非目标与硬约束

### 1.1 目标（Goals）
1. **统一白名单入口**：管理员在一处登记与管理目标站点（同时覆盖内网自建后台与公网账号站），按站点独立选择访问通道、登录态持久化策略、出口策略与指纹预设。
2. **完整网站操作能力**：支持目标站点的登录、Cookie/Storage 会话保持、表单提交、现代 SPA 动态路由、WebSocket/SSE 实时通信、文件上传下载。
3. **可选跨端免重复登录**：开启 `persistent` 的站点，在后端持久化登录态，用户从不同电脑/手机/浏览器打开时自动复用，无需重复登录；未开启的站点（`ephemeral`）退出或超时即销毁。
4. **防风控误封的固定指纹**：对有账号风控要求的公网站点，提供物理真实且长期稳定的出口 IP、TLS、HTTP 头与运行时环境指纹。
5. **高复用与热更新友好**：最大限度复用现有 `plugins/_runtime`、`plugins/remote-browser`、`WebsiteAllowList` 与 `ai-gateway` 的 SSRF 守卫设计；不污染 LWT 主镜像，支持插件秒级热更新。

### 1.2 非目标（Non-Goals，遵循 YAGNI）
- 不做开放代理（Open Proxy），默认拒绝一切未登记域名与未授权资源域。
- 不在 `proxy-browser` 中重写第二套 Chromium / noVNC / Docker Sidecar 管理逻辑（直接复用 `plugins/remote-browser`）。
- 不尝试在客户端重写引擎（Scramjet/Ultraviolet）或本地渲染层伪造跨内核硬件指纹。
- 不以绕过验证码（CAPTCHA）、DRM 版权保护或目标站访问控制作为产品目标。
- 不在首期引入 Kubernetes、多租户计费或分布式浏览器集群。

### 1.3 硬约束（Constraints）

| # | 约束项 | 真实代码事实来源 |
| :--- | :--- | :--- |
| C1 | 宿主 `.NET 10` Native AOT + 纯 ESM 零构建前端 | `src/LinuxWebTool.WebHost/LinuxWebTool.WebHost.csproj`、`wwwroot/app/router/index.js` |
| C2 | 端口规划避开既有常驻插件（`remote-browser`: 18091–18095，`ai-gateway`: 18096，`ui-assistant`: 18097） | `plugins/remote-browser/plugin.json`、`plugins/ai-gateway/plugin.json`、`plugins/ui-assistant/plugin.json` |
| C3 | 插件 cgroup 默认 2 核 / 512 MiB / 128 pids，需显式声明 `resources.limits` | `PluginCgroupManager.cs:28-175` |
| C4 | 宿主容器同时存在 Alpine (musl) 与 Ubuntu 24.04 (glibc) 双形态 | `AGENTS.md` §2、`plugins/remote-browser/plugin.json` |
| C5 | 凭据红线：严禁在日志、审计、文档、测试中输出真实密码/Token/Cookie 值 | `AGENTS.md` §7 |

---

## 2. 当前代码库真实基线核实（2026-12-18）

相较早期调研基线（`53a1ebc`），仓库现状已发生两项关键变化，同时有 3 项存量安全缺口仍需在 P0 收口：

### 2.1 可直接复用的成熟资产（新增与既有）
1. **`plugins/remote-browser/` 已完整落地**：
   - `lib/bridge.js`（控制面 `:18091`，支持 `/health`、`/status`、`/config`、`/start`、`/stop`、`/restart`、`/lock`、`/web/*` + WS Upgrade，CDP 代理 `:18093` 仅绑 `127.0.0.1`）。
   - `lib/docker.js`（零第三方依赖直连 `/var/run/docker.sock`，自动适配 `--net=host` 与 `--network container:<lwt>`，并支持持久化卷 `profileVolume` 挂至 `/data/agent-profile`）。
   - `docker/entrypoint.sh`（已运行**有头真实 Chromium** + `Xvfb` 固定 `1440x900x24` + `x11vnc` + `websockify/noVNC`，无 `--headless`、无 `--enable-automation`）。
2. **逐连接 SSRF 守卫参考实现已落地**：`plugins/ai-gateway/internal/ssrf/ssrf.go` 已验证“DNS 解析后校验全量 A/AAAA（含 IPv4-mapped）、阻断元数据域名、按已校验 IP 建连防重绑定、10s DNS 超时”的完整范式，可直接迁移至 `proxy-browser` 出口检查点。
3. **插件运行时公共库成熟**：`plugins/_runtime/lib/{server,config,runtime,supervisor}.js` 提供鉴权、配置/密钥分离、卷内按版本安装依赖（`current` 软链）与子进程守护。
4. **白名单与 Ingress 底座就绪**：`WebsiteAllowList` 已存储站点白名单基础元数据；`PluginIngress` 支持 `platform_session`、`controlPlane` 与 `network.extraPorts` 具名额外端口分配。

### 2.2 仍存在的 3 项存量安全缺口（P0 必须前置修补）

| # | 现状事实（已逐行核实） | 风险 | P0 修补措施 |
| :--- | :--- | :--- | :--- |
| S1 | `AuthController.cs:40-45,80-86` 中 `lwt_token` Cookie 仍为 `HttpOnly = false`、`SameSite = Lax` | 同源脚本可直接读取管理员 JWT | 数据面严禁与管理台同源（采用独立端口/独立域）；同步评估并推进 `HttpOnly = true` |
| S2 | `wwwroot/app/composables/usePluginIframeBridge.js:11-21` 虽已校验 `event.source`，但仍用 `postMessage({ ..., token }, '*')` 广播且未校验 `event.origin` | 非平台源 iframe 若被加载，可能收到管理员 `token` | 限定 `targetOrigin = window.location.origin`，仅对插件自身可信控制台发送 `LWT_PLUGIN_ENV`，并在 `isTrustedMessage` 增加 `event.origin` 校验 |
| S3 | `PluginSubpathProxyTransformer.cs:61-161` 转发时不剥离请求 `Cookie` | 若经平台子路径转发外站，会把 `lwt_token` 泄露给上游 | `proxy-browser` 数据面独立监听并在转发上游前强制剥离 `lwt_token`、`Authorization`、`X-LWT-*` |

---

## 3. 业界主流方案对比与技术选型

### 3.1 网页代理引擎与远程浏览器路线对比

| 候选技术 | 类型 | 许可与维护（2026 核实） | 登录态持久化 | 固定指纹防误封 | 服务端资源 | 选型判定 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **Rammerhead**（基于 `testcafe-hammerhead`） | 服务端内容重写 | `testcafe-hammerhead` 活跃维护；Rammerhead 包标 **MIT** | **原生支持**（服务端 Cookie Jar + LocalStorage 同步，缺 IndexedDB） | 仅能稳定固定**出口 IP + HTTP 头**；跨异构浏览器 JS/Canvas 指纹易不一致 | **低~中**（单会话 ~180 MiB） | **选为 `proxy` 通道引擎**（不强制 HTTPS/SW，服务端集中控白名单） |
| **Scramjet**（OXC WASM + Wisp） | 客户端 SW 重写 | **AGPL-3.0-only**（v2 稳定 / v3 alpha） | 客户端为主，跨端同步需自建 | 客户端直出，跨设备指纹完全不一致 | 极低 | **不选**（AGPL 网络交互源码义务 + 强制 HTTPS 安全上下文 + 跨站 iframe Cookie 受限） |
| **Ultraviolet** | 客户端 SW 重写 | **已归档**（官方声明由 Scramjet 取代） | 同上 | 同上 | 极低 | **否决**（仅历史参考） |
| **noVNC / KasmVNC + 独立 Chromium Sidecar** | 远端真实浏览器 | GPLv2 / MPL 等；**LWT `remote-browser` 已落地 noVNC 栈** | **100% 完整**（完整 `--user-data-dir` 卷，含 IndexedDB/扩展） | **100% 物理真实固定**（零 JS Hook、真实 Chrome TLS/WebGL/字体） | **高**（1~2 GiB/实例） | **选为 `browser` 通道引擎**（直接复用并增强现有 `remote-browser`） |
| **neko / Selkies** | WebRTC 远端桌面 | Apache 2.0 / 社区维护 | 完整 | 完整 | 高 | **暂不引入**（WebRTC ICE/STUN 与子路径嵌入复杂度高，现阶段 noVNC 足够） |
| **Steel / Browserless** | 无头自动化底座 | 开源/源码可用 | 完整 | 面向脚本抓取 | 中~高 | **不选**（偏 Agent 自动化，缺乏人类交互桌面 UI；LWT 已有 CDP Proxy） |

### 3.2 为什么必须采用“双通道”而非单押某一种？
1. **单押 `proxy`（Rammerhead）无法覆盖强风控公网站**：现代强风控站依赖 IndexedDB 存凭据、强校验 Chrome TLS JA4、检测 Canvas/WebGL 与 UA 一致性或强制第三方 OAuth `Origin` 校验，内容改写存在物理天花板。
2. **单押 `browser`（Chromium Sidecar）资源成本过高**：仅浏览内网 NAS / PVE / 路由器 / 文档站时，每个独立环境都拉起 1.5 GiB 的浏览器容器对低功耗宿主机（N100 / R7 5825U）过重，且像素流清晰度与滚动手感不如本地原生渲染。
3. **双通道按站点分流**：同一套白名单 UI 管理，轻量站点走 `proxy`，高风控/复杂站点走 `browser`，且 `proxy` 页顶部提供**“兼容异常？一键转真浏览器打开”**平滑兜底。

---

## 4. 核心架构设计

### 4.1 分层容器视图（C4 Container）

```mermaid
flowchart TB
  subgraph Client["客户端（任意设备 / 任意浏览器）"]
    UI["LWT 管理台 /app/"]
    SH["proxy-browser 可信外壳<br/>/plugins/proxy-browser/"]
    DP["独立数据面视图<br/>独立端口 L1.5 / 独立域 L2"]
    RBV["远程浏览器画面视图<br/>noVNC / Workbench"]
  end

  subgraph Host["LWT 宿主容器"]
    ING["PluginIngressMiddleware<br/>platform_session 鉴权"]
    subgraph PB["plugins/proxy-browser（主控插件 :18098 / 数据面 :18099）"]
      CTL["Control API & Site Registry"]
      SM["SessionManager（状态机）"]
      RHA["RammerheadAdapter（proxy 通道）"]
      RBA["RemoteBrowserAdapter（browser 通道）"]
      EGR["EgressGuard（白名单 + DNS 后 IP 校验）"]
      SST["Encrypted Session Vault（persistent / ephemeral）"]
    end
    subgraph RB["plugins/remote-browser（既有插件 :18091）"]
      RBB["Bridge + ControlLock + WebProxy"]
    end
  end

  subgraph Sidecar["独立 Browser Sidecar 容器"]
    CHR["有头 Chromium（固定指纹参数）<br/>persistent 卷 / ephemeral 临时目录"]
  end

  UI --> SH
  SH -->|"platform_session"| ING --> CTL
  CTL --> SM
  SM --> RHA
  SM --> RBA
  DP -->|"一次性票据（剥离 lwt_token）"| RHA
  RHA --> SST
  RHA --> EGR --> NET["白名单目标站点（内网 / 公网）"]
  RBA -->|"127.0.0.1:18091 内部协调"| RBB
  RBV -->|"platform_session"| ING --> RBB --> CHR
  CHR -->|"可选白名单出口代理"| EGR
```

### 4.2 统一白名单与会话实体模型（ER）

```mermaid
erDiagram
  PLUGIN_CONFIG ||--o{ SITE_POLICY : "manages"
  SITE_POLICY ||--o| FINGERPRINT_PRESET : "binds"
  SITE_POLICY ||--o{ BROWSER_SESSION : "opens"
  SITE_POLICY ||--o| PERSISTENT_STATE : "owns_when_persistent"
  BROWSER_SESSION ||--o{ TICKET : "issues"
  BROWSER_SESSION ||--o{ AUDIT_LOG : "records"

  PLUGIN_CONFIG {
    boolean enabled
    string isolationMode "port_l1_5 | domain_l2"
    string dataPlaneOrigin
    boolean confirmOnTargetSwitch
    string riskNoticeAckVersion
    int maxProxySessions
    int idleTimeoutMinutes
    boolean debugMode
    int debugTtlMinutes
  }

  SITE_POLICY {
    string siteId
    string name
    string entryUrl
    string authority
    string channel "proxy | browser"
    string persistence "ephemeral | persistent"
    string egressMode "internal-allow | public-only"
    string allowedResourceHosts "JSON array"
    string upstreamProxyUrl "optional fixed egress proxy"
    string fingerprintPresetId "optional"
    boolean enabled
  }

  FINGERPRINT_PRESET {
    string presetId
    string userAgent
    string secChUa
    string acceptLanguage
    string timezone "e.g. Asia/Shanghai"
    string viewport "e.g. 1440x900"
    boolean antiAutomationFlags
    boolean blockWebRtcLeak
  }

  PERSISTENT_STATE {
    string stateId
    string siteId
    string channel "proxy | browser"
    string storageRef "encrypted session dir or docker volume/subdir"
    datetime lastUsedAt
    int sizeBytes
  }

  BROWSER_SESSION {
    string sessionId
    string siteId
    string channel
    string persistence
    string state "requested|starting|ready|switching|closing|closed"
    datetime expiresAt
  }

  TICKET {
    string ticketId
    string sessionId
    string audience
    datetime expiresAt
    boolean used
  }

  AUDIT_LOG {
    string eventId
    string siteId
    string channel
    string action
    string result
    int latencyMs
    datetime at
  }
```

### 4.3 会话生命周期与持久/临时分支（状态机）

```mermaid
stateDiagram-v2
  [*] --> requested
  requested --> starting: 白名单 + 风险确认 + 额度通过
  requested --> rejected: 403 / 429
  starting --> ready: 通道适配器就绪（挂载持久态或建临时态）
  starting --> failed: 引擎/Sidecar 启动失败
  ready --> switching: 手动切站或拦截跨白名单 302
  switching --> ready: 取消切换（保持原会话）
  switching --> closing: 确认切换（隔离并关闭旧会话）
  ready --> closing: 空闲超时 / 用户关闭 / 平台登出
  failed --> closing: 清理残留
  closing --> closed: ephemeral 彻底销毁存储；persistent 仅落盘封存并断连
  closed --> [*]
  rejected --> [*]
```

### 4.4 跨端打开持久化站点的时序（双通道统一流程）

```mermaid
sequenceDiagram
  participant U as 用户（电脑/手机任意浏览器）
  participant S as proxy-browser 外壳（平台源）
  participant C as proxy-browser 控制面
  participant A as ChannelAdapter（Rammerhead / RemoteBrowser）
  participant T as 白名单目标站

  U->>S: 点击白名单站点卡片（siteId）
  S->>C: POST /_control/sessions {siteId}
  C->>C: 校验白名单、persistence、egressMode、风险确认版本
  alt channel == "proxy"
    C->>A: Prepare(site, persistence)
    Note over A: persistent → 解密/挂载固定 Session ID<br/>ephemeral → 创建全新临时 Session ID
    C-->>S: 201 {sessionId, channel:"proxy", ticket, dataOrigin}
    S->>A: 独立端口兑换一次性票据（剥离 lwt_token）
    A->>T: 固定出口/固定 HTTP 头访问（携带持久化 Cookie Jar）
    T-->>U: 返回已登录页面（免重复登录）
  else channel == "browser"
    C->>A: PrepareSidecar(site, persistence, fingerprintPreset)
    Note over A: persistent → 挂载持久化 Profile 目录<br/>ephemeral → 挂载临时 Profile（关闭即删）<br/>注入固定 TZ/LANG/分辨率/出口代理
    C-->>S: 201 {sessionId, channel:"browser", workbenchUrl}
    S->>U: 内嵌或跳转 remote-browser 画面（已自动打开目标页并复用登录态）
  end
```

---

## 5. 关键能力专项设计

### 5.1 登录态持久化与隔离（`persistent` vs `ephemeral`）

| 策略 | `proxy` 通道（Rammerhead）实现 | `browser` 通道（`remote-browser`）实现 | 清理/撤销方式 |
| :--- | :--- | :--- | :--- |
| **`ephemeral`（默认）** | 每次打开生成随机 `rhSessionId`，存放在 `run/ephemeral/<sessionId>`；关闭/超时/重启即 `rm -rf` | 使用临时目录 `/tmp/lwt-ephemeral-<id>` 或无痕上下文启动；关闭会话立即清理 | 自动销毁，不落持久卷 |
| **`persistent`** | 站点绑定固定 `stateId`，Cookie Jar 与 LocalStorage 快照落在插件卷 `storage/sessions/<stateId>`，静态落盘采用 **AES-256-GCM（复用 `ai-gateway` 密钥库模式，权限 `0600`）** 保护 | 挂载持久化卷 `lwt-browser-<env>-profile` 下按站点/分组隔离的目录（如 `/data/profiles/<profileKey>`），或共享默认受控 Profile；跨设备打开直接连接同一活跃实例 | 外壳提供**「清除登录态」**按钮：先断连、停会话，再彻底删除对应目录/卷数据并记审计 |

> **并发写冲突保护**：同一 `persistent` 站点在两个浏览器同时打开时：
> - `browser` 通道天然共享同一个 Sidecar 实例（通过现有 `ControlLock` 协调操作权，无 Profile 文件锁冲突）。
> - `proxy` 通道对同一 `stateId` 复用同一个服务端内存 Session 实例，定时节流落盘，避免多进程写坏会话文件。

### 5.2 固定浏览器指纹防误封设计

1. **`browser` 通道（强风控站首选，物理级真实固定）**：
   - 在 `plugins/remote-browser/lib/docker.js` 与 `docker/entrypoint.sh` 增加可选指纹固化环境变量：
     - `TZ`（默认 `Asia/Shanghai`，按 Preset 固定）与 `LANG`（默认 `zh_CN.UTF-8`）。
     - `SCREEN_GEOMETRY`（固定如 `1440x900x24`，避免随客户端窗口反复触发分辨率指纹跳变）。
     - `CHROME_EXTRA_FLAGS`：支持开启 `--disable-blink-features=AutomationControlled`、`--force-webrtc-ip-handling-policy=disable_non_proxied_udp`。
     - 出口代理：`HTTP_PROXY` / `HTTPS_PROXY` / `NO_PROXY` 支持按 Preset 绑定固定出口代理，锁定公网出口 IP/ASN。
   - **关键原则**：坚持使用有头真实 Chromium（非 headless），不注入可被反爬脚本探测的第三方魔改 Hook，保持 TLS/HTTP2/WebGL/字体 100% 物理自洽。
2. **`proxy` 通道（轻量站固定头策略）**：
   - 仅固定**出口 IP（服务器或绑定上游代理）**与**HTTP 请求头（`User-Agent`、`Sec-CH-UA`、`Sec-CH-UA-Platform`、`Accept-Language`）**。
   - **显式告知边界**：在 UI 配置项中注明“`proxy` 通道仅固定出口与 HTTP 头，若目标站存在严格设备指纹/风控误封风险，请将通道切换为 `browser`”。

### 5.3 安全护栏与防逃逸机制

1. **白名单与资源域双层校验**：
   - 每个 `SITE_POLICY` 声明主 `authority` 与 `allowedResourceHosts`（支持精确域名与受限通配如 `*.cdn.example.com`，禁止 `*` 全放行）。
   - 任何出站连接（主文档、XHR/fetch、子资源、WebSocket、302 重定向）必须先通过 `EgressGuard` 责任链：`scheme 校验 (http/https) → 拒绝内嵌凭据 → 白名单/资源域匹配 → DNS 解析 → 全量 IP 校验（按 internal-allow / public-only）→ 阻断 LWT 自身管理端口自环 → 按已校验 IP 建连`。
2. **跨站跳转双闸门**：
   - 跳转至**非白名单站点**：服务端直接返回 `403 site_not_allowed`，严禁自动跟随。
   - 跳转至**另一白名单站点**：服务端拦截返回 `409 target_switch_required`，外壳弹出确认框（展示目标站点、通道与是否清理旧会话），管理员确认后才切换。
3. **凭据隔离与日志脱敏**：
   - 数据面转发上游前无条件剔除 `Cookie` 中的 `lwt_token`、以及 `Authorization`（除非站点显式配置）与全部 `X-LWT-*` 头。
   - 包装 Rammerhead 日志流：所有请求日志仅记录 `siteId`、状态码、耗时与脱敏后路径前缀，**严禁记录查询参数、Cookie、Authorization 与表单体**（根治历史验证 `RH-04`）。
4. **独立端口（L1.5）与独立域名（L2）平滑演进**：
   - 默认零域名成本运行在 **L1.5 模式**（独立端口 `18099` 实现 Origin 隔离，阻断外站脚本读 LWT `localStorage` 与调 `/api/*`），首次开启非只读模式需管理员确认风险声明（`riskNoticeAckVersion`）。
   - 具备独立域名 + HTTPS 时，只需配置 `isolationMode = domain_l2` 与 `dataPlaneOrigin`，无需改动代码即可升级至完整 Cookie 域隔离。

---

## 6. 核心契约定义（拟议）

### 6.1 `plugins/proxy-browser/plugin.json` 关键字段

```jsonc
{
  "manifestVersion": 3,
  "id": "proxy-browser",
  "name": "白名单反代浏览器",
  "category": "Network",
  "version": "0.1.0",
  "profile": "Resident",
  "runtime": "Bash",
  "entrypoint": "hooks/boot.sh",
  "network": {
    "mode": "port",
    "port": 18098,
    "portEnv": "PORT",
    "portConflictPolicy": "avoid",
    "extraPorts": [
      { "name": "data", "port": 18099, "env": "PROXY_BROWSER_DATA_PORT" }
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
        "target": { "type": "allocatedPort", "destination": "127.0.0.1:{port}", "stripPrefix": true },
        "transport": { "mode": "subpath_proxy", "bufferPolicy": "default" },
        "security": { "auth": "platform_session" },
        "rewrite": { "cookiePath": true, "location": true }
      }
    ]
  },
  "resources": {
    "limits": { "cpu": "1500m", "memory": "768Mi", "pids": 256 },
    "requests": { "cpu": "100m", "memory": "128Mi" }
  },
  "permissions": ["network:listen", "process:spawn"],
  "ui": { "entry": "ui/index.html", "title": "白名单反代浏览器", "icon": "🧭" }
}
```

### 6.2 控制面核心 REST API（`/_control/*`，均受 `platform_session` 保护）

| 方法与路径 | 用途 | 关键请求/响应约定 |
| :--- | :--- | :--- |
| `GET /health` | 存活探针 | `{ ok, engines: { rammerhead, remoteBrowser } }`（不含站点/会话敏感信息） |
| `GET /sites` / `POST /sites` / `PUT /sites/{siteId}` / `DELETE /sites/{siteId}` | 白名单站点管理 | 含 `channel`、`persistence`、`egressMode`、`allowedResourceHosts`、`fingerprintPresetId`、`upstreamProxyUrl` |
| `GET /presets` / `PUT /presets/{presetId}` | 指纹预设管理 | 管理固定 UA/语言/时区/分辨率/防自动化开关 |
| `POST /sessions` | 打开站点会话 | 入参 `{ siteId, overrideChannel? }`；按 `channel` 返回 `proxy` 一次性票据或 `browser` 画面入口 |
| `DELETE /sessions/{id}` | 关闭会话（幂等） | `ephemeral` 销毁临时存储；`persistent` 仅断连并封存 |
| `POST /sessions/{id}/switch-confirm` | 跨白名单站点切换确认 | 校验目标站与风险确认版本，隔离旧会话后签发新会话 |
| `DELETE /sites/{siteId}/persistent-state` | 清除站点后端持久化登录态 | 强制断开关联活跃会话并安全删除持久会话目录/Profile 数据 |
| `GET /sessions/{id}/diagnostics` | 调试模式诊断抽屉 | 仅 `debugMode=true` 可用；输出脱敏后的解析 IP、拦截原因、重定向链与头字段名 |

---

## 7. 分期实施路线

| 阶段 | 目标与交付物 | 依赖与前置 | 部署方式 |
| :--- | :--- | :--- | :--- |
| **Phase 0：平台安全前置** | 1. 收紧 `usePluginIframeBridge.js` 的 `targetOrigin` 与 `event.origin` 校验<br>2. 补充前端单测回归，确认 DSH / Web VS Code / Paseo / Remote Browser 入口不受影响<br>3. 评估 `lwt_token` 改 `HttpOnly=true` 的全仓兼容性清单 | 无 | `-FrontendOnly`（~5s） |
| **Phase 1：统一白名单 + `proxy` 通道 MVP** | 1. 新建 `plugins/proxy-browser/`（白名单 CRUD + 指纹预设 + 状态机 + 统一外壳 UI）<br>2. 卷内按版本安装锁定版 `rammerhead` + `testcafe-hammerhead`<br>3. 实现独立数据面端口（`:18099`）、一次性票据、`lwt_token` 剥离、`EgressGuard`、切站二次确认、日志脱敏<br>4. 实现 `ephemeral` 与加密 `persistent` 双模式及「清除登录态」 | 完成 Phase 0 | `-HotUpdatePlugin proxy-browser`（~8s） |
| **Phase 2：打通 `browser` 通道 + 指纹固化** | 1. 增强 `plugins/remote-browser/`：`entrypoint.sh` / `docker.js` 支持固定 `TZ`/`LANG`/`SCREEN_GEOMETRY`/防自动化与 WebRTC 策略、`persistent`/`ephemeral` 目录切换、可选固定上游代理<br>2. `proxy-browser` 实现 `RemoteBrowserAdapter`，按站点 `channel: browser` 一键拉起并导航至目标站，支持 `proxy` 通道一键转 `browser` 打开 | 完成 Phase 1 | 插件热更 + `remote-browser` Sidecar 镜像重建 |
| **Phase 3：高隔离出口与 L2 域名升级（按需）** | 1. `remote-browser` 可选独立 Docker bridge 网桥 + 白名单出口代理（严格限制 Sidecar 不可触达宿主机其他端口）<br>2. 支持 `isolationMode = domain_l2` 独立 HTTPS 域名接入，实现完整浏览器 Cookie 域隔离 | 运维提供独立域名/证书（L2） | 纯配置/插件热更 |

---

## 8. 可测验收标准与安全红线

### 8.1 核心功能验收矩阵

| ID | 验收场景 | 通过判据 |
| :--- | :--- | :--- |
| **PB-01** | 白名单拦截 | 未登记域名与非 `allowedResourceHosts` 资源请求一律 `403`，服务端抓包/诊断确认零出站连接 |
| **PB-02** | `proxy` 通道完整操作 | 目标 SPA 夹具（含登录表单、Cookie/LocalStorage、动态 import、WS）可完整登录并执行功能 |
| **PB-03** | `persistent` 跨浏览器复用 | 在浏览器 A 登录某 `persistent` 站点后，换全新无痕浏览器 B 打开同一站点，无需重新登录即可直接访问受保护页面（`proxy` 与 `browser` 通道分别验证） |
| **PB-04** | `ephemeral` 阅后即焚 | 登录某 `ephemeral` 站点并关闭会话后，临时目录为空；再次打开处于未登录状态 |
| **PB-05** | 一键清除持久化登录态 | 点击「清除登录态」后，活跃连接断开，磁盘持久态删除，重开需重新登录 |
| **PB-06** | `browser` 通道固定指纹 | 分别从桌面 Chrome 与移动端仿真访问 `browser` 通道目标站，观测到出口 IP、UA、`navigator.webdriver`、`Intl` 时区、屏幕分辨率与 WebGL 渲染器完全一致 |
| **PB-07** | 跨站跳转双闸门 | 目标站 302 跳非白名单返回 `403`；跳另一白名单站点触发 `409` 并弹出切换确认，取消保持原会话，确认后隔离旧上下文 |
| **PB-08** | 一键通道切换 | 在 `proxy` 通道页面点击「转真浏览器打开」，可自动拉起 `remote-browser` 并导航至当前白名单站点 |

### 8.2 安全红线（任一不通过即阻断放行）
1. **零管理员凭据泄露**：目标站点收到的请求头中严禁出现 `lwt_token`、平台 `Authorization` 或 `X-LWT-*`。
2. **零 SSRF 旁路**：`public-only` 模式下访问回环/私网/链路本地/云元数据（含 302 跳转与 DNS 重绑定模拟）出站连接数必须为 **0**；`internal-allow` 模式下禁止回环访问 LWT 自身管理端口。
3. **零明文口令入日志**：所有插件日志与诊断输出中不得出现查询串口令、Cookie 值、Authorization 值（彻底关闭历史 `RH-04`）。
4. **Origin 隔离成立**：在独立数据面端口内无法读取 LWT 主端口 `localStorage`，无法跨域调用管理台 `/api/*`。
5. **自动化门禁全绿**：`scripts/verify-fast.ps1`、`frontend-gate.cjs`、`verify-ui-and-agent-contracts.mjs` 与新增插件契约测试全部通过；后续可按 `AGENTS.md` §5.1 追加 `PB-*` 声明式真机验收用例至 `scripts/acceptance-cases.json`。

---

## 9. 回退方案

回退顺序固定为：**停发票据 → 关闭活跃会话并断连 → 停止 `proxy-browser` 插件（必要时禁用/卸载） → 清理 `ephemeral` 临时目录 → 回归既有插件**。

- `proxy-browser` 默认 `enabled: false`，停用或卸载不影响 `/app/`、`/api/`、`/plugins/remote-browser`、`/plugins/dsh`、`/plugins/web-vscode` 等既有服务。
- Phase 0 的 `usePluginIframeBridge.js` 改动为纯前端静态加固，若出现兼容性回退可直接回退单文件并 `-FrontendOnly` 秒级恢复。
- Phase 2 对 `remote-browser` 的指纹参数与出口选项全部采用**默认向后兼容开关**，未配置时 100% 保持原行为不变。
