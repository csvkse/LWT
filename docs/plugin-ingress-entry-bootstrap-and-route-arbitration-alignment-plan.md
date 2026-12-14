# 插件 Ingress 平台能力补齐方案：入口引导与路由仲裁一致性

> **文档标识**：`LWT-PLUGIN-INGRESS-GAPS-2026-12-14`
> **状态**：已实现并验证（P1 入口引导、P2 解析器复用中间件仲裁）
> **日期**：2026-12-14
> **关联**：[14 插件开发经验与平台缺口](../plugin-development-guide/14-plugin-development-lessons-and-platform-gaps.md)、[03 网络接入与伪装隧道](../plugin-development-guide/03-network-ingress-and-stealth-tunnel.md)、[子路径反代方案](./dsh-harness-plugin-and-ingress-capability-gap-diagnosis-and-architecture-plan.md)

---

## 0. 结论摘要

`14-plugin-development-lessons-and-platform-gaps.md` §1.2 列出的 6 项剩余缺口，本轮处理其中**能在不改变既有插件语义的前提下补齐的两项**，其余 4 项给出结论与不做的理由。

| 缺口 | 结论 | 处理 |
| :--- | :--- | :--- |
| ① `subpath_proxy` 不感知 `scope: stealth` 与 `match.aliases` | **已修复** | 解析器不再自拼 `/plugins/{id}`，改用中间件的 `ResolveEffectivePaths` 与胜出路由的 `MatchedPath` |
| ①b 控制面/数据面同前缀无声明式分流 | **不改契约** | 现有「多路由 + Exact 优先」已能表达，解析器一致性修好后不再需要额外语法 |
| ② 无「插件声明内部第二端口」正规表达 | **本轮不做** | 需改端口池与 Schema，属独立立项；`customPort` 已可用 |
| ③ 无通用上游产出校验契约 | **确认不该进平台** | 语义天然因上游而异，属插件正当差异 |
| ④ 桥接控制面无平台抽象 | **本轮不做** | 共享库已缓解；等第四个桥接插件再评估 |
| ⑤ 作业模型双轨 | **不做** | 收益不抵三方同步改造成本 |
| **新发现：上游一次性引导令牌导致裸访问必然 401** | **已修复** | 新增 `entry` 契约 + `PluginEntryBootstrapper` |

**新发现项的严重性高于 ①**：它不是"配置对了却 502"，而是"插件本身能用、平台入口却永远进不去"。dsh 的实测现象即为用户报告的 `dsh web authentication required; reopen the URL printed by dsh web.`

---

## 1. 事实基线（只读核实）

| # | 事实 | 证据 |
| :--- | :--- | :--- |
| F1 | dsh web 的 `GET /` 在无 `?token=<launch token>` 时返回 401 文本 | 容器内 `wget http://127.0.0.1:18082/` → `HTTP/1.1 401 Unauthorized` |
| F2 | 该令牌每进程随机生成，不可配置、不可关闭 | `@deepseek-ai/dsh-client-connection/src/browser-auth.ts` 的 `processLaunchToken()` / `authorizeIndex()` |
| F3 | 令牌仅通过 stdout 一行 `dsh web: http://…/?token=…` 暴露，且每次重启轮换 | 桥接日志实测；`dsh-web-app/lib/index.js:162` |
| F4 | 平台 `subpath_proxy` 为透明转发，不注入任何令牌 | `PluginSubpathProxyTransformer` 仅做剥前缀、Host、Cookie/Location 改写 |
| F5 | 因此浏览器裸访问 `/plugins/dsh/` 得到的 401 是**上游真实语义**，不是平台故障 | 端到端复现 |
| F6 | 解析器过去自行拼 `/plugins/{id}` 作为剥前缀基准，忽略 `scope` 与 `aliases` | 旧 `PluginGatewayRouteResolver.TryResolve` |
| F7 | 中间件已用 `ResolveEffectivePaths` 正确展开 stealth 与别名，并算出 `MatchedPath` | `PluginIngressMiddleware` / `ReactiveIngressRoutingTable` |
| F8 | 二者不一致时，stealth/别名 subpath 路由必然解析失败并合成 502 | 解析器 `no_route_match` 分支 |

**推断（已由 F1–F5 支撑）**：任何"用一次性令牌保护首页"的上游（不只 dsh）都会在子路径反代下无法进入。这是通用平台缺口，不是 dsh 特例。

**未验证**：是否还有第三方上游以同样方式保护首页。当前仅 dsh 一例实测，但机制不依赖 dsh 细节。

---

## 2. 缺口 ①：解析器与中间件的仲裁不一致

### 2.1 问题

中间件按 `EffectivePath` 做 Prefix/Exact 仲裁，解析器却按 `Match.Path` 拼 `/plugins/{id}` 重新计算。两条规则在两种情况下必然分叉：

- `scope: "stealth"`：生效路径是插件声明的全局路径（如 `/stream/live`），不含 `/plugins/{id}`。
- `match.aliases`：别名是独立挂载路径（如 `/telemetry/metrics`）。

### 2.2 修复

解析器新增一个以「胜出路由 + 生效路径」为输入的入口，中间件直接调用它；旧的按请求路径自算的入口保留（供单测与未来调用），但内部改为复用 `ResolveEffectivePaths`，因此两条入口口径一致。

```
中间件仲裁 winner(route, MatchedPath)
        │
        ▼
PluginGatewayRouteResolver.TryResolve(plugin, route, effectivePath, port, …)
        │  mountPrefix = effectivePath
        ▼
PluginProxyPolicy(PluginId, MountPrefix, Destination, UpstreamHost, Rewrite, Entry)
```

**关键不变量**：`MountPrefix` 恒等于中间件仲裁出的生效路径。剥前缀、Cookie Path、Location 前缀化三处同时受益，不再各自推断。

### 2.3 契约影响

- 新增重载 `TryResolve(PluginInstanceDto, PluginIngressRoute, string effectivePath, int, out policy, out reason)`。
- `rejectReason` 新增取值 `transport_mismatch`（仅该重载）。
- 旧重载的 `no_ingress` / `unknown_port` / `no_route_match` 语义不变。

---

## 3. 新缺口：上游一次性引导令牌（Entry Bootstrap）

### 3.1 问题

上游只接受带令牌的首页请求。令牌：

- 每进程随机生成，重启轮换（F2、F3）；
- 不可配置、不可关闭（F2）；
- 只出现在子进程 stdout（F3）。

平台若只做透明转发，浏览器永远拿不到令牌 → 裸访问永久 401（F4、F5）。

**为什么不能由插件自己解决**：插件无法在平台的反向代理链路里插入重定向——它只能返回自己的响应，不能改写平台对 `/plugins/{id}/` 的转发结果。这正是"平台缺能力"的判据。

### 3.2 设计

平台在**观察到上游对挂载根返回 401** 时，做一次入口引导：

```
浏览器 GET /plugins/dsh/
        │
        ▼ 平台转发（透明）
   dsh web 401
        │
        ▼ 转换器观察到 401 且为挂载根
PluginEntryBootstrapper
        │ GET http://127.0.0.1:<plugin port>/entry   （带 X-LWT-Internal-Secret）
        ▼
   插件控制面返回 { "url": "/?token=…" }
        │
        ▼ 平台拼挂载前缀
浏览器 303 → /plugins/dsh/?token=…
        │
        ▼ 平台转发
   dsh web 303 → ./  + Set-Cookie（平台改写 Path）
        │
        ▼ 浏览器进入干净地址 /plugins/dsh/
```

### 3.3 关键设计决策

| 决策 | 理由 |
| :--- | :--- |
| **由"观察到 401"触发，而非"请求前预判"** | 预判需要平台知道上游是否会 401（无法可靠得知）；观察 401 是唯一的事实来源，且对不需要引导的上游零成本 |
| **失败即放行原始 401** | 平台故障不得伪装成鉴权失败。控制面未实现、超时、格式非法，全部回落到上游响应 |
| **只引导挂载根，且仅 GET** | 非根路径的 401 是真实接口鉴权结果；引导它会破坏正常错误语义 |
| **已带 `token` 的请求不再引导** | 防无限重定向环：若上游拒绝了刚签发的令牌，再次引导会把浏览器钉在一条 URL 上 |
| **目标与当前请求完全相同时不重定向** | 第二道防环 |
| **`/entry` 留在鉴权内** | 它返回的令牌就是 dsh web 的唯一凭据；放进 `publicPaths` 等于把工作台对外开放 |
| **平台用内部密钥调用，不读 `bridgeToken`** | 平台spawn时已注入 `LWT_INTERNAL_SECRET`；共享库新增接受该头，避免平台去读数据卷里的持久令牌 |
| **契约缺省关闭（`entry.enabled` 默认 false）** | 老清单行为逐字节不变 |

### 3.4 契约

```jsonc
// plugin.json → ingress.routes[]
"entry": {
  "enabled": true,          // 缺省 false
  "bootstrapPath": "/entry",// 相对插件分配端口
  "timeoutMs": 3000         // 超时按不可用处理
}
```

控制面响应契约（最小化，避免为一次性交互引入强类型模型）：

```jsonc
{ "ok": true, "url": "/?token=<launch token>" }
```

平台只读取 `url`；`url` 必须是相对路径（拼挂载前缀后即为浏览器地址）。

### 3.5 为什么放在转换器而不是中间件前置

前置判断需要"预判上游会 401"，而事实只能从上游响应得知。放在 `PluginSubpathProxyTransformer.TransformResponseAsync` 中：

- 天然只在上游已返回时生效；
- 返回 `false` 即可阻止 YARP 复制上游响应，避免 303 与 401 争抢同一响应；
- 不引入额外的一次上游往返（对健康上游零开销）。

---

## 4. 共享库影响

| 模块 | 变更 | 兼容性 |
| :--- | :--- | :--- |
| `supervisor.js` | 新增可选 `onLog(line)` 观察器 | 可选参数，缺省行为不变 |
| `server.js` | `createAuthorizer` 新增可选 `getInternalSecret` / `internalSecretHeader` | 未提供时期望值为空，空头不被当作凭据 |

已为 `LWT_INTERNAL_SECRET` 环境变量在 `ResidentExecutionStrategy` 中注入（既有行为），无需改动。

---

## 5. 验收

### 5.1 自动化验收（已运行）

| 层 | 用例 | 结果 |
| :--- | :--- | :--- |
| 单元 | `Resolver_StealthScope_ResolvesDeclaredGlobalPath_NotThePluginPrefix` | 通过 |
| 单元 | `Resolver_AliasRoute_MatchesTheAliasPath` | 通过 |
| 单元 | `Resolver_FromWinningRoute_UsesTheMiddlewareEffectivePath` | 通过 |
| 单元 | `Resolver_FromWinningRoute_RejectsNonSubpathTransport` | 通过 |
| 集成 | `BareMountRoot_IsRedirectedToTheTokenEntry` | 通过 |
| 集成 | `EntryUrl_WithToken_IsForwardedAndExchangesForACookie` | 通过 |
| 集成 | `RequestThatAlreadyCarriesToken_IsNeverBootstrappedAgain` | 通过 |
| 集成 | `NonRootPath_IsNeverBootstrapped` | 通过 |
| JS | `supervisor: onLog observes every child line` | 通过 |
| JS | `supervisor: a throwing onLog observer does not break supervision` | 通过 |
| JS | `authorizer accepts the platform-injected internal secret` | 通过 |
| JS | `authorizer ignores the internal secret when the platform never supplied one` | 通过 |
| 契约 | `DSH-14 / DSH-15`（entry 声明与 `/entry` 非公开） | 通过 |

### 5.2 端到端（需部署后验收）

1. 重建开发镜像并部署 `dsh`（插件代码与平台代码均变更）。
2. 浏览器访问 `http://10.126.1.70:5271/plugins/dsh/`：
   - 期望：一次 303 跳转后进入 dsh 工作台，URL 收敛为 `/plugins/dsh/`；
   - 期望：不再出现 `dsh web authentication required`。
3. `GET /plugins/dsh/status` 仍为桥接 JSON（控制面未被入口引导影响）。

---

## 6. 回退

- **契约**：删除 `entry` 块即可完全回到旧行为（缺省关闭）。
- **平台**：`PluginEntryBootstrapper` 是独立可选依赖，移除注册与转换器回调即可；`PluginSubpathForwarder.ForwardAsync` 的 `onUnauthorized` 为可选参数。
- **解析器**：旧重载签名保留，行为改为与中间件一致；如需回退只需恢复 `PathMatches` 的自算逻辑。

---

## 7. 后续已补齐（第二轮）

| # | 缺口 | 处理 |
| :--- | :--- | :--- |
| 2 | 插件内部第二端口无正规表达 | **已补齐**：`network.extraPorts` 声明具名端口，平台端口池分配并注入 `PORT_<NAME>`；Ingress 用 `{port:名称}` 引用。全有或全无回滚，未分配时显式 `unknown_port` |
| — | `manifest.webmanifest` 401 | **已修复**：根因不是上游，而是浏览器按规范以 `credentials: omit` 抓取 manifest，平台 `platform_session` 栅栏因此 401。用既有契约加 Exact 子路由 `auth: "none"` 即可，不需改平台 |
| 4 | 桥接控制面无平台抽象 | 不做 |
| 5 | 作业模型双轨 | 不做 |

### 7.1 具名端口设计要点

- 与主端口共用 `PluginPortManager` 分配表（键 `id#name`），天然互斥。
- 分配失败整组释放，避免「一半端口已占、插件没起来」。
- 环境变量默认 `PORT_<NAME>`，可声明 `env` 改名；稳定别名 `LWT_PLUGIN_PORT_<NAME>`。
- 占位符未展开时显式拒绝：回落到主端口会把数据面流量打到控制面，比 502 更糟。

### 7.2 webmanifest 的证据

| 观测 | 结论 |
| :--- | :--- |
| 容器内直连 `18082/manifest.webmanifest` 无 cookie → **200** | 上游不要求凭据 |
| 浏览器请求头只有 `user-agent`、`referer`，**无 cookie** | 符合 Manifest 规范的匿名抓取 |
| 平台 `/plugins/dsh/manifest.webmanifest` → **401**（平台 JSON） | 是平台 `platform_session` 栅栏，不是上游 |

因此修复在插件清单而非平台：新增 `/manifest.webmanifest` Exact 路由、`auth: "none"`，精确匹配优先于 `"/"` Prefix 路由。
