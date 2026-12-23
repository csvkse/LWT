# Web 终端、远程主机与硬件监控工程指导经验书

> 定位：可复用的跨模块调研、架构拆分、异构远端兼容、热更新验收与结构化门禁实战手册（非过程流水账）。
> 适用范围：LinuxWebTool (LWT) 原生 ESM Vue 3 前端 + .NET 10 Native AOT 后端 + 异构 SSH 远端（标准 Linux / Docker 容器 / Android Termux / BusyBox）。

---

## 1. 分析与处理流程

### 1.1 外部项目借鉴评估流程（模式借鉴 vs 代码复用）
1. **核实许可证与仓库真相**：先读 `README.md`、`LICENSE`、`package.json` / 构建入口，确认是否存在闭源组件或构建链冲突（如 `next-terminal` v2.0+ 后端闭源且前端为 React 19 + Vite + AntD SPA，与 LWT 零构建原生 ESM + .NET 10 AOT 冲突）。
2. **能力映射矩阵**：将目标项目拆解为「协议语义 / 交互模式 / 状态机 / 数据建模 / 第三方库」五层，逐层判定：
   - **直接复用**：仅限与现有技术栈完全兼容的底座（如既有 `xterm.js`、`SSH.NET`、`uPlot`、`TerminalKeyBar`、`SystemStatusProvider`）。
   - **模式借鉴**：交互范式、状态机与契约形状（如终端搜索、Ping RTT 徽标、主机工具抽屉、告警迟滞与确认态）。
   - **明确否决**：破坏零构建、引入重型构建链或与产品定位无关的子系统。
3. **交叉影响前置扫描**：在写代码前逐项核对 6 条红线——`frontend-gate.cjs` 行数与存储门禁、WS 协议版本兼容与并发写、KeepAlive 失活清理、.NET 10 AOT 源生成上下文（`AppJsonSerializerContext`）、SSH 连接池/会话生命周期、API Key 作用域与凭据脱敏。

### 1.2 大视图拆分与低耦合挂载流程
当视图接近 `FE-FILE-SIZE-LIMIT`（views ≤ 2000 行，非 views ≤ 400 行）时，**禁止在原文件继续堆砌**：
1. 先按职责边界拆出薄编排视图（目标 300–400 行）+ 独立子组件（`components/<domain>/*`）+ 状态/传输 composable（`composables/use*.js`）+ 纯函数工具（`utils/*.js`）。
2. 纯函数（搜索、阈值判定、帧编解码、告警文案映射、上传队列状态机）必须零 DOM/网络依赖，直接用 `node --test` 单测覆盖全分支。
3. 所有模板绑定变量必须显式从 `setup()` 返回，并由静态门禁校验一致性。

### 1.3 异构远端环境排障流程（Linux / 容器 / Android Termux / BusyBox）
1. **分层隔离故障**：先通过只读接口/日志确认「TCP 连通 → SSH 认证 → SFTP 子系统 → Shell Exec → 业务路径权限」，避免把路径权限错误误归因为网络或协议故障。
2. **最小 POSIX 公共子集**：远端采集与文件回退脚本不得假设 GNU `find -printf`/`stat -c`、`/bin/sh` 绝对路径、root 权限或完整 `/proc` 可读性；按可用性分段采集，单段失败记录结构化 `warnings` 而非整体失败。
3. **错误语义分层透出**：区分「真错误（超时/断连/认证失败/权限拒绝）」与「正常诊断信息（耗时/超时配置）」以及「部分指标不可读（SELinux 限制）」，前端分别以错误条、悬浮提示、温和提示呈现，严禁静默返回空数组。

### 1.4 变更交付与真机验收闭环
1. **本地门禁**：`frontend-gate.cjs` → `verify-ui-and-agent-contracts.mjs` → `token-lint.cjs` → `node --test`。
2. **远端/容器热更新**：优先使用 `node scripts/hot-update-bundle.mjs --target pfd70|pfd71`（零容器重建，常驻插件保活，自动校验 `[WWWROOT-SYNC]`）。
3. **浏览器真机验收**：登录目标节点，强刷后检查目标路由、核心交互弹窗/抽屉、真实接口返回码与数据结构，确认 **0 Console Error / PageError**。

---

## 2. 经验技巧

- **Vue 模板防白屏**：`setup()` 返回对象不要省略被模板引用的外层对象或计算属性（如 `monitor.lastError` 漏导出 `monitor` 会直接导致渲染崩溃白屏）；在 composable 内部函数中使用参数字段时显式解构或赋值（如 `const hostId = snapshot.hostId`），避免隐式自由变量 `ReferenceError`。
- **SSH/SFTP 异常精确分类**：`SftpPermissionDeniedException`、`SftpPathNotFoundException` 均继承自 `SshException`；任何 `catch (SshException)` 降级逻辑必须先显式排除权限与路径不存在异常，否则一次越权访问就会污染主机 10 分钟的 SFTP 状态。
- **默认起始路径用 `~` 不用 `/`**: 远程文件面板首次打开统一传 `~`（让后端使用 `fs.WorkingDirectory`），天然适配 Android Termux（`/data/data/com.termux/files/home`）与普通非 root Linux 用户。
- **网络延迟与 SSH 握手双口径**：SSH.NET `client.Connect()` 包含 TCP 握手 + 密钥交换 + 加解密认证 + 断开，局域网下通常 80–200 ms；应先用轻量 TCP Connect 测真实网络 RTT（`latencyMs`），再测 SSH 认证耗时（`handshakeMs`），卡片与 Toast 分开展示。
- **WS 双向并发写保护**：向已有 WebSocket 推送循环新增 `ping/pong` 控制帧时，必须通过单写锁（`SemaphoreSlim(1,1)`）或单写通道串行化 `SendAsync`，且仅在 `v=2` 生效、保持 `v=1` 与既有关闭码时序不变。
- **异步加载防布局抖动**：列表卡片的健康指标行使用单行不换行（`whitespace-nowrap overflow-x-auto no-scrollbar`），列表批量拉取指标改为非阻塞后台执行，打开监控弹窗时保留已有缓存快照不闪白。
- **错误与诊断分离**：`diagnostics`（如 `command_timeout:8s; duration_ms:537`）属于可观测元信息，仅在存在真实 `errorCode` 时附带展示；正常采集成功时归入悬浮提示，原始英文 `warnings` 经纯函数去重映射为中文说明。

---

## 3. 通用脚本

优先复用现有基础设施脚本，避免重复造轮子：

```bash
# 1. 前端全量架构门禁（含行数、导入导出、存储、WS 鉴权、Vue 模板绑定一致性）
node src/LinuxWebTool.WebHost/wwwroot/frontend-gate.cjs

# 2. UI 与 Agent/后端跨端契约门禁（含远程异常分类、默认路径、TCP/SSH 双口径等）
node scripts/verify-ui-and-agent-contracts.mjs

# 3. 设计令牌门禁
node scripts/token-lint.cjs

# 4. 前端纯函数与契约单元测试（含 vm-modules 视图测试）
node --test tests/frontend/remote-hosts-enhancements.test.mjs \
            tests/frontend/terminal-search.test.mjs \
            tests/frontend/hardware-health.test.mjs
node --experimental-vm-modules --test tests/frontend/system-status.test.mjs \
                                      tests/frontend/route-transition-stability.test.mjs

# 5. ProdForDev 零容器重建热更新（自动校验 wwwroot 一致性，常驻插件保活）
node scripts/hot-update-bundle.mjs --target pfd70
node scripts/hot-update-bundle.mjs --target pfd71

# 6. 远端优先构建节点探测（遵守 REMOTE-BUILD-FIRST，禁止静默本地构建）
node scripts/build-remote-first.mjs --check-only
```

---

## 4. 典型问题与解法（按共性根因合并）

### 根因 A：Vue 模板 / Composable 作用域与未导出绑定缺陷
- **典型表现**：点击「监控」页面白屏（模板引用 `monitor.lastError` 而 `setup()` 未返回 `monitor`）；监控面板顶部报 `hostId is not defined` 且健康徽标恒为「不可用」（`applySnapshot` 内漏声明 `hostId`）。
- **共性根因**：原生 ESM 零构建模式没有 Vite/TypeScript 编译期模板类型检查，未导出绑定或自由变量错误会延迟到用户点击交互时才在浏览器爆发。
- **通用解法与门禁**：
  - 在 `frontend-gate.cjs` 新增 **Vue 模板绑定与 `setup()` 返回值静态一致性门禁**（全仓扫描，已顺带捕获并修复 `ExtraFormatPreview.js`、`ImagePreviewPane.js` 中的潜伏缺陷）。
- **业界方案对比**：主流前端工程通过 `vue-tsc` / Volar 在构建期捕获；在 LWT 零构建约束下，利用 Node 静态 AST/正则门禁在 `frontend-gate.cjs` 中实现零依赖等效防护是性价比最高的方案。

### 根因 B：宽泛异常捕获与错误 / 诊断语义混淆
- **典型表现**：S8 访问 `/` 触发 `SftpPermissionDeniedException` 却被误判为协议污染并降级 10 分钟；降级后的 `SshExec` 吞掉 `stderr` 返回 `200 + entries: []`；采集成功时 `diagnostics` 被拼进红色错误条；采集失败时前端空态隐藏 `warnings`。
- **共性根因**：用基类异常（`SshException`）做粗粒度降级、用 `200 + 空数组` 掩盖权限/执行错误、把调试诊断字段与业务错误字段混用。
- **通用解法与门禁**：
  - 后端新增显式异常类型（`RemoteFilePermissionDeniedException`、`RemoteFileNotFoundException`），`ResilientRemoteFileSystem` 仅对真实传输/超时异常降级，控制器返回明确 `403` + `RemoteFileErrorResponse`；
  - 前端 `describeRemoteSnapshotIssue` 仅在存在真实 `errorCode` 时返回错误文案，正常 `warnings` 通过 `formatRemoteWarnings` 去重转中文；
  - 在 `verify-ui-and-agent-contracts.mjs` 与 `remote-hosts-enhancements.test.mjs` 固化上述契约。
- **第三方库与业界对比**：复用现有 `SSH.NET 2026.0.0` 原生 `SftpPermissionDeniedException` / `SftpPathNotFoundException` 即可完成精确分类，无需引入额外 SSH 库。

### 根因 C：异构远端环境假设过强与单体采集超时
- **典型表现**：Android 16 / Termux（`u:r:untrusted_app_27`）下默认打开 `/` 权限拒绝；单体监控脚本因多进程 fork 与全量 `df` 扫描超过 4 秒硬超时；局域网 SSH 测速显示 100–180 ms（实为 SSH 握手认证耗时而非网络 RTT）。
- **共性根因**：默认远端一定是标准 root Linux，未考虑 SELinux/非特权/无 GNU 扩展环境，且未将网络探测与协议认证解耦。
- **通用解法与门禁**：
  - 文件会话默认起始路径改为 `~`；
  - 监控脚本改为轻量 POSIX 分段采集 + 合理超时（8s）+ 缓存装饰器 + 负缓存，允许部分指标受 SELinux 限制不可读时仍正常返回其余指标；
  - `TestById` 先用 `RemoteHostStatusService.ProbeTcpAsync` 测 TCP RTT（`latencyMs`），再执行 SSH 认证记为 `handshakeMs`，在 `verify-ui-and-agent-contracts.mjs` 固化契约。
- **业界方案对比**：业界多采用远端安装 Agent（如 `node_exporter`、Beszel Agent）规避 shell 差异；在 LWT「零侵入、无 Agent」定位下，轻量 POSIX 分段脚本 + 明确能力降级是 KISS/YAGNI 最优解。

### 根因 D：前端行数红线与 .NET 10 AOT / 静态编译约束
- **典型表现**：`RemoteHostsView.js` 达 1900 行逼近红线；`DbSetup.cs` 调用不存在的 `SqliteConnection.Execute`；`RemoteHostFilesController.cs` 局部 `denied` 变量遮蔽；`StatusCode(403, customDto)` 与 `MessageResponse` 重载不匹配。
- **共性根因**：跨层多文件迭代时缺乏前置拆分与本地静态契约校验。
- **通用解法与门禁**：
  - 大视图先拆分为薄编排视图 + ≤400 行组件/composable（`RemoteHostsView.js` 1900 → 326 行）；
  - 所有新增契约 DTO 强制登记 `AppJsonSerializerContext`；非 `MessageResponse` 错误体统一使用 `Results.Json(..., statusCode: ...)`；
  - 由 `frontend-gate.cjs`（`FE-FILE-SIZE-LIMIT`）与 `hot-update-bundle.mjs` 增量发布门禁双重兜底。
