# LinuxWebTool (LWT) 插件开发全景规范与工程指南 (Schema v3.1)

> **版本**：v3.1.0 (工业级标准)
> **制定时间**：2026-11-08
> **适用对象**：LWT 插件微服务开发者、平台架构师、跨会话 AI Coding Agent
> **设计哲学**：轻量底座、正交工作负载隔离、纯原生技术栈（零构建包袱）、双轨无停机热更、通用透明互调、零泄漏防御。

---

## 1. 规范体系全景图

LinuxWebTool (LWT) 拥有高度模块化与沙箱隔离的插件微服务系统，将系统底层基础设施（PTY 终端、网络转发、EasyTier 组网、磁盘分析）与高层业务（AI 智能网关、代理穿透、自动化运维、Web 站点托管）进行深度解耦。

本规范体系全面对齐 **Schema v3.1 通用多维架构**（生命周期 `PluginLifecycle`、协议 `InterfaceProtocol`、架构形态 `PluginArchetype`、目录规范 `PluginLayoutSpec`、构建规范 `PluginBuildSpec`、服务接口 `PluginInterfaceSpec`），固化为 10 大标准工程分册：

```mermaid
graph TD
    A["LWT 插件开发规范指南 (README)"] --> B["01. 插件架构、三大分类与元数据契约 (Manifest v3.1)"]
    A --> C["02. UI 模式与 Webview 深度集成 (UI & URL Resolver)"]
    A --> D["03. 网络 Ingress 与隐匿伪装隧道 (Network & Stealth Relay)"]
    A --> E["04. 三维安全防火墙与凭据治理 (Security & Governance)"]
    A --> F["05. 极速研发与在线热更新 (HotUpdate & Pipeline)"]
    A --> G["06. 质量门禁与浏览器验收 (Testing & DevTools)"]
    A --> H["07. 标准打包、导入优先流与实战避坑 (Packaging & Lessons)"]
    A --> I["08. 控制面/数据面双平面端口模型与极速 Ingress (Dual Plane & Sub-1ms)"]
    A --> J["09. Wasm 字节码与 Serverless 弹性微函数开发规范 (Wasm & FaaS)"]
    A --> K["10. 动态服务发现、通用透明互调网关与反射调试 (Discovery & Inter-Call)"]
    A --> L["11. 运行时自准备与外部服务集成 (Runtime Provisioning & Integration)"]
    A --> M["12. 多 Agent 模型端点配置 (Multi-Agent Model Endpoint)"]
    A --> N["15. Orca 插件调研、制作、验收与排障全流程 (Orca Playbook)"]
    A --> O["16. 交互式学习与多后端语音插件工程经验书与门禁 (TTS & Learning)"]
    A --> P["17. AI 故事工坊跨模式联动、隔离架构与全流程真机验收经验书 (Story Studio)"]
    A --> Q["18. 三大基础设施插件防抖、受控代理与真机验收经验书 (Infra Plugins)"]
    A --> R["23. Obsidian 多插件一键绑定与外部 API/MCP 细粒度权限经验书 (./23-obsidian-binding-and-api-mcp-experience-and-gates.md)"]

    B -->|声明网络与UI| C
    B -->|声明路由与端口| D
    B -->|声明弹性范式| J
    B -->|声明导出服务| K
    D -->|集成认证与防护| E
    F -->|无停机代码直更| E
    G -->|自动化阻断缺陷| A
    H -->|解耦开发与极速导入| F
    I -->|双端口感知与纯内存路由| D
    K -->|微服务解耦协同| B
    L -->|运行时自举与外部接入| B
```

---

## 2. 规范分册索引与导航

| 分册编号与文档 | 核心关注领域与核心收益 | 必读场景 |
| :--- | :--- | :--- |
| [**01. 插件架构、三大分类与元数据契约**](./01-architecture-and-manifest-spec.md) | **三大顶级正交工作负载分类**（常驻微服务、弹性微函数、运维指令）、Schema v3.1 `plugin.json` 完整规范块、生命周期状态机、目录规整（`layout`）、声明式构建（`build.command`）与 Revision 版本追踪。 | 新建插件、定义清单、声明构建命令与资源约束 |
| [**02. UI 模式与 Webview 深度集成**](./02-ui-modes-and-webview-integration.md) | 三大 UI 模式（`none` / `web` / `custom`）、Webview iframe 安全沙箱、Token 鉴权穿透、`PluginUrlResolver` URL 策略仲裁、坏死按钮防御与暗黑赛博 UI 规范（`FE-CONTAINER-HEIGHT-LIMIT`）。 | 编写插件前端面板、嵌入 Web 视图、处理 URL 跳转与 Token 传递 |
| [**03. 网络 Ingress 与隐匿伪装隧道**](./03-network-ingress-and-stealth-tunnel.md) | 端口模式 vs 反向代理 vs UDS 零端口、宿主核心保留路由短路守卫、双轨命名空间（`standard` vs `stealth`）、HTTP/TLS 伪装隧道与 WebSocket 防探测主动免疫机制。 | 开发网络服务、内网穿透、SOCKS5/HTTP 代理、防止被主动扫描探测 |
| [**04. 三维安全防火墙与凭据治理**](./04-security-firewall-and-credentials.md) | 三维多层防护网（协议身份认证、入站客户端 CIDR 限制、出站目标网段与域名通配符白名单）、RFC 5737 凭据脱敏规范、Git 预提交安全门禁与香农熵防泄露。 | 暴露网络接口、设计访问控制策略、编写测试用例与开发文档 |
| [**05. 极速研发与在线热更新**](./05-fast-development-and-hotupdate.md) | 开发部署双轨制（`-Mode Dev` vs `-Mode Official`）、5秒在线热更新（`-HotUpdatePlugin` 零容器停机）、原子 Inode 替换防 `ETXTBSY`、LF 换行符跨平台防御与终端控制字符清洗。 | 日常功能迭代、Bug 修复排障、代码推送与部署发布 |
| [**06. 质量门禁与浏览器验收**](./06-testing-and-browser-acceptance.md) | C# 架构测试（`LinuxArch*`）、前端架构与行为门禁（`frontend-gate.cjs`）、Chrome DevTools MCP 内置浏览器自动化无感验收规范。 | 功能交付验收、合并分支、CI/CD 自动化检测 |
| [**07. 标准打包、导入优先流与实战避坑**](./07-packaging-import-and-forwarder-lessons.md) | 标准 Zip 文件布局规范、一键打包工具（`scripts/pack-plugin.ps1`）、Web/API 导入流、数据保护机制及 `socks5-forwarder` 经典踩坑复盘。 | 插件跨平台分发、第三方生态接入、离线部署与日常排障 |
| [**08. 控制面/数据面双平面端口模型与极速 Ingress**](./08-control-plane-ports-metadata-projection-and-sub-1ms-routing.md) | 控制面端口（18090 UI/API）与数据面多端口池（10801~10815）物理分离架构、宿主双端口感知与元数据向下投影（`LWT_*`）、RCU 纯内存路由表将延迟由 412ms 降至 1ms。 | 复合网络中继开发、高并发网关、多入站端口调度、探针延迟性能调优 |
| [**09. Wasm 字节码与 Serverless 弹性微函数开发规范**](./09-wasm-and-serverless-microfunctions.md) | WebAssembly (WasmAbi / WASI / C# NativeAOT / WAT) 与 Node.js Serverless 弹性微函数规范、纳秒/毫秒级冷启动、按需拉起（Scale-to-Zero）、沙箱内存安全隔离。 | 高性能计算、轻量无状态函数计算、跨平台安全执行不受信任代码 |
| [**10. 动态服务发现、通用透明互调网关与反射调试**](./10-dynamic-discovery-and-transparent-gateway.md) | 声明式服务契约导出（`interface.services`）、统一反射互调网关（`GET /api/Plugins/Discovery` & `POST /api/Plugins/Invoke`）、控制台跨微服务一键反射调试抽屉。 | 微服务解耦交互、组件能力对外暴露、跨插件流程编排与动态服务发现 |
| [**16. 交互式学习与多后端语音插件工程经验书与门禁**](./16-tts-and-interactive-learning-plugin-experience-and-gates.md) | 多后端 TTS 解耦、宿主互调 256 KiB 分片红线、三级低延迟语音路由、非侵入式高亮与查词卡片、共性根因静态门禁（`TTS-GATE-01~04`）。 | 开发语音/AI 交互类插件、跨插件大文件互调、划词浮窗交互与热更新排障 |
| [**17. AI 故事工坊跨模式联动、隔离架构与全流程真机验收经验书**](./17-story-studio-linkage-isolation-and-live-acceptance.md) | 小说与 RP 四态人物联动（Local/Pinned/Linked/Override）、字段三方合并、防剧透时间线截点、RP 双文件原子发布、16 项全流程自动化真机验收与共性根因门禁（`STORY-GATE-01~05`）。 | 开发多模式 AI 创作插件、处理跨工作区数据隔离与双向取材、编写全流程真机验收脚本 |
| [**11. 运行时自准备与外部服务集成**](./11-runtime-provisioning-and-external-service-integration.md) | 不改镜像、不增容器依赖的「引导脚本 + 桥接进程 + 自管运行时」形态；异步安装超时规避、版本化原子切换、musl 原生模块补丁、独立端口嵌入式 Web UI、上游「假成功」转码、凭据注入与状态语义拆分。 | 接入第三方运行时/CLI/Web 服务、在线安装依赖、容器无 node 场景、`node-pty`/`better-sqlite3` 在 Alpine 上失败 |
| [**12. 多 Agent 模型端点配置**](./12-multi-agent-model-endpoint-configuration.md) | 一份端点 profile 渲染进 Claude Code / Codex / OpenCode 三种互不兼容格式；Claude 的三个必填点（剥离 `/v1`、`ANTHROPIC_MODEL`、`CLAUDE_CODE_CONTEXT_WINDOW`）、Codex 的文本级 TOML 合并、OpenCode 的 JSON 合并与注释容忍、预览脱敏与密钥分离。 | 接入第三方模型网关、切换 Provider、排查「配置正确但请求 404/被拒」 |
| [**13. 桥接共享库 `lwt-plugin-runtime`**](./13-bridge-shared-runtime-library.md) | 把分册 11 的骨架收敛为一份共享库（`/opt/lwt/lib`）：配置与密钥、版本目录与受管 Node、异步作业与子进程、HTTP 骨架与鉴权、侧车进程监护、引导脚本。插件只写差异（默认值、装什么包、启动参数、上游语义）。含解析器、契约边界与迁移顺序。 | 编写第二个及以后的「装依赖再守护进程」插件、消除桥接代码重复、统一超时与进程树终止行为 |
| [**14. 插件开发经验与平台能力缺口**](./14-plugin-development-lessons-and-platform-gaps.md) | 三个真实桥接插件（cloudcli / web-vscode / dsh）暴露的平台缺口清单与优先级：`customPort` 未实现、裸相对 `Location` 被删、`Fallback` 空引用、subpath 不感知 scope/aliases、热更新双份代码等；「补平台 vs 写插件」判定表；验收经验（静态检查不足以证明可用）。**核心原则：先判断平台是否缺能力，是则优先补平台并征得用户确认，而不是在插件里写桥接或补丁。** | 遇到「插件做不出来」时的第一判据、规划平台优化、复盘插件缺陷 |
| [**18. 三大基础设施插件防抖、受控代理与真机验收经验书**](./18-infra-plugins-anti-jitter-and-remote-broker-experience-and-gates.md) | 状态机/适配器/策略三模式落位、本地设施复用评估、零 CGO 纯 Go 选型（gopsutil / client-go / 纯 Go sqlite）、四层防抖与 `lwtkit` 共享内核；`HotUpdatePlugin` 与 WebHost 热更分离、API 复核与 Playwright 验收范式；五大共性根因（热更分离、本机节点初始化盲区、首次探活与防抖协同、受控 Broker 最小权限零私钥、可视化入口与交互完整）与 `INFRA-GATE-01~05` 门禁。 | 开发探针/服务/集群类基础设施插件、接入 `PluginHostBroker`、治理抖动与告警风暴、跨主机热更验收 |
| [**20. 插件 Webview 路由错配与容器底座依赖漂移排障经验书与门禁**](./20-plugin-webview-routing-and-container-dep-drift-experience-and-gates.md) | 四步排障法、现有门禁基础设施复用与业界主流方案对比、一键只读巡检脚本；两大共性根因（Webview 静态入口与相对 API 404 错配、HotBundle 底座漂移导致 `state=8`）与全仓门禁（`PLUGIN-WEBVIEW-RELATIVE-API-GATE`、`PLUGIN-CONTAINER-DEP-DOCKERFILE-GATE`）。 | 排查插件 Webview 404 静默失效、容器缺失二进制依赖（`state=8`）、新增带反代 UI 或容器依赖的插件 |
| [**21. 故事工坊原生 Markdown 工作区与 ReferenceRAG 跨插件契约治本经验书**](./21-story-studio-markdown-workspace-and-rr-broker-experience-and-gates.md) | 一章一 Markdown 原稿（`private/` 与 `memory/` 分区）与 10/100/1000 章 O(1) 局部读写（p50/p95 12~15ms）；`PluginBroker` 跨插件契约对齐（`pluginId`/`actionOrPath`/string `payload` + 信封解包 + 4xx 不误判 `STOPPED`）；超时预算对齐冷查询 P95（12s/5s/1.5s 分级）消除误熔断；受限 `kbIds` 禁 BM25 越界回退与 `allowedCallers` 收敛；门禁 `STORY-RAG-GATE-01~03`。 | 改造插件本地持久化格式、跨插件 Broker 调用 400/「假停机」排障、RAG 超时与熔断治理、受限检索越界防回归 |
| [**22. 资源 Hub Agent 智能源、视频采集与元信息归档经验书与门禁**](./22-resource-hub-agent-video-summary-experience-and-gates.md) | `resource-hub` Agent 智能源与三站视频采集隔离架构；AI 网关 `deepseek-v4.1-flash-1214` 真机联调根治（代码块剥离、可选 `endMs`、60 行字幕逐字引文行号自动校准与零幻觉拦截）；B 站 `ai-zh` 与受控 `cookiesFile`（`0600`/防软链）；视频标题/作者/时长全链路透传至 `StoredFile`、`manifest.json` 与 `summary.md` 元信息头；门禁 `RHUB-AGENT-GATE-01~05`。 | 为插件接入 Agent/AO 执行器、视频字幕采集与 Cookie 隔离、LLM 严格引文防幻觉校验、归档元信息设计 |
| [**15. Orca 插件调研、制作、验收与排障实战全流程**](./15-orca-plugin-research-build-and-lessons.md) | `stablyai/orca` 源码与 Release 调研、容器直跑 vs 侧车 6 大痛点、`.deb` 提取 Web 客户端技巧、`#pairing=` 前置重写防 HTTPS 混合内容、`remote-browser` `SingletonLock` 双层自愈、`agy` MCP 与测试污染真实 OAuth 根治复盘、四层验收脚本与双节点 SHA256 对齐 SOP。 | 接入新一代无头 Web/Agent 运行时插件、排查 OAuth/MCP/CDP 故障、执行端到端真机验收 |

---

## 3. 三大顶级工作负载分类 (Top-Level Archetypes)

遵循云原生与计算机科学本质，LWT 插件彻底摒弃将“底层技术栈 (Wasm)”与“生命周期 (Resident)”混淆的二元旧分类，重构为三大互斥且穷尽（MECE）的计算范式：

```
+---------------------------------------------------------------------------------------------------+
|                                 LWT Schema v3.1 正交工作负载分类学                                |
+---------------------------------------------------------------------------------------------------+
                                                  |
           +--------------------------------------+--------------------------------------+
           |                                      |                                      |
           v                                      v                                      v
  [ 🌐 常驻微服务与网关 ]                 [ ⚡ 弹性微函数与计算 ]                 [ 🛠️ 运维指令与单次任务 ]
  • 持有网络端口 / 监听套接字              • 无状态、按需冷启动 (Scale-to-Zero)   • 有限生命周期、随调随走
  • 由 Supervisor 守护自愈                • 内存安全沙箱强隔离 (Wasm/FaaS)       • 承载系统运维、巡检与配额探测
  • 提供持续 REST / TCP 服务              • 纳秒级 Wasm / 毫秒级 Node.js 函数    • 典型: caddy-manager,
  • 典型: mcp-bridge, lxc-manager,        • 典型: demo-nativeaot-wasm,           ssh-access-guard,
    socks5-proxy, disk-explorer             demo-dotnet-wasm, serverless-api       sample-healthcheck
```

---

## 4. 插件开发十八项军规 (Eighteen Golden Rules)

在 LWT 插件的设计、编码与维护过程中，所有开发者及 AI Coding Agent 必须时刻牢记以下红线准则：

1. **更新粒度最小化原则**：凡涉及插件微服务逻辑/页面代码修改，**统一强制使用在线热更新 (`-HotUpdatePlugin <id>`)**，耗时 5~8 秒且零容器停机；严禁滥用全量重启容器！
2. **凭据安全绝对零泄露**：文档与测试用例中严禁出现真实公网 IP、密钥、密码或 Token，统一使用标准占位符（如 RFC 5737 示例 IP `192.0.2.1`、测试密钥 `sk-proj-test-secret-key-1234567890`）；真实凭据必须且仅能来自受 `.gitignore` 保护的 `env/.env.dev.70`（或对应节点的 `env/.env.<env>.<node>`）。
3. **HTTP 声明语义保真**：`manifest.network.supportHttp` 仅能用于提供真实 HTTP 控制面或 Web 站点的微服务；**纯 TCP/UDP/SOCKS5 代理服务严禁声明为 true**，防止前端渲染无效外链。
4. **URL 统一策略仲裁**：所有插件卡片按钮与弹窗 URL **必须经由 `PluginUrlResolver` 解析**，严禁在业务组件中直接读取裸 `plugin.gatewayUrl`（违反触发 `FE-PLUGIN-GATEWAY-FALLBACK` 门禁）。
5. **系统核心路由神圣不可侵犯**：插件反代 Ingress 严禁声明或占用宿主系统保留路径（`/api/*`、`/app/*`、`/assets/*`、`/terminal`、`/health` 等），中间件层自动执行绝对短路拦截。
6. **主动探测免疫防御**：暴露于宿主 Web 端口的伪装隧道必须具备“主动探测免疫”机制（Active Probing Immune），非法握手请求必须平滑降级至合法静态页面，坚决杜绝泄露代理指纹。
7. **三维访问防护一体化**：网络类插件必须同时具备三维控制网（身份鉴权、入站 CIDR IP 白名单、出站目标网段与域名白名单），杜绝内网穿透安全放大效应。
8. **跨平台换行符严格归一**：所有 Shell 脚本、HTML、CSS 与 JavaScript 源码必须采用 Unix LF (`\n`) 换行符，严禁携带 Windows CRLF (`\r\n`)。
9. **Linux 静态 ELF 预编译与原子 Inode 替换**：Go 语言插件在本地更新时必须交叉编译 Linux 架构的 ELF 静态二进制（`CGO_ENABLED=0 GOOS=linux GOARCH=amd64`），覆盖运行时使用 `cp -> chmod +x -> mv -f` 原子操作，杜绝 `Text file busy` (ETXTBSY)。
10. **导入优先与零宿主侵入**：生态扩展与新功能插件开发优先遵循独立打包与 ZIP 导入规范（`scripts/pack-plugin.ps1`），严禁非必要侵入宿主 C# 代码；内置插件由目录提供者自适应同步。
11. **Webview 路径自适应与 Localhost 禁令**：插件前端与后端通信必须采用相对反代路径（`/plugins/{id}/api`），严禁向前端直接暴露裸 `http://localhost:<port>` 造成远程客户端拒绝连接。
12. **代码入库双重门禁阻断**：任何改动提交前，必须运行全仓凭据扫描（`node .githooks/security-gate.cjs --full`）与前端架构门禁（`node src/LinuxWebTool.WebHost/wwwroot/frontend-gate.cjs`）。
13. **数据面转发严禁侵入控制面 I/O**：在数据转发与请求拦截 fast path 中，严禁调用全量磁盘扫描或外部子进程探测方法，必须依赖纯内存只读快照（`IIngressRoutingTable`）确保亚毫秒级分发。
14. **控制面与数据面端口严格物理分离**：网络微服务清单的 `manifest.port` 必须明确绑定至微服务的 **控制面端口**（提供 Webview 和 RESTful API）；多入站数据面端口池由服务内部动态管理并按需在宿主端口池中声明。
15. **宿主双端口感知与动态自适应**：严禁在插件后端与 Webview 中硬编码宿主端口。必须动态读取 `LWT_HOST_PORT`（内部直通）与 `LWT_HOST_EXTERNAL_PORT`（外部发布），确保容器内外均能准确通信。
16. **动态监听器热重载防端口泄露**：在支持动态增删端口的微服务中，当配置发生热重载时，必须在释放锁前安全关闭旧 `net.Listener` 句柄，杜绝孤儿监听器导致的 `address already in use` 故障。
17. **持久卷存储与代码目录物理隔离**：插件微服务绝对禁止在当前代码目录（`LWT_CODE_DIR`）中保存持久化状态或业务数据库（热更新会整包覆写代码资产）；持久配置与数据库必须写入受系统保护的独立持久卷（`LWT_VOLUME_DIR` 或 `LWT_STATE_DIR`）。
18. **服务契约显式声明与跨服务互调**：对外提供能力的微服务必须在 `interface.services` 中显式声明方法与描述，优先通过 `POST /api/Plugins/Invoke` 进行通信，严禁在微服务间私下硬编码探测内部未导出的私有端口。

---

## 5. 分册补充登记（持续追加）

| 分册编号与文档 | 核心关注领域与核心收益 | 必读场景 |
| :--- | :--- | :--- |
| [**23. Obsidian 多插件一键绑定与外部 API/MCP 细粒度权限实战经验书**](./23-obsidian-binding-and-api-mcp-experience-and-gates.md) | 零宿主侵入的多插件一键绑定契约（`lwtkit.PluginInvokeClient` + `obsidianbind` 适配器/策略/FSM/注册表）、外部 `/api/ext/v1/*` Fail-Closed + Deny-Overrides + 双维权限（Vault × 子目录前缀 × Capability）与审计脱敏、MCP `tools/list` 动态裁剪、`KeyedMutex` + 单文件增量索引 + `If-Match` 428/412 并发防护，以及 `//go:embed` 漏列静态资源导致真机 404 的根因根治与仓级门禁（`verify-ui-and-agent-contracts.mjs` `[18]` 组）。 | 多插件路径绑定接入、外部 Token/Agent 权限隔离、MCP 工具目录裁剪、插件静态资源嵌入排障 |
