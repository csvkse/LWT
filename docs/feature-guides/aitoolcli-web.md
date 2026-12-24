# AITool CLI Web 入口（`aitoolcli-web`）使用指南

> **入口**：插件中心 →「AITool CLI Web 入口」（平台挂载 `/plugins/aitoolcli-web/_control/*`，Webview 静态页 `ui/index.html`）
> **状态**：P3 已落地（依赖 P1/P2 的 agents-hub AITool 运行时与 Provider 通道）

提供 AITool CLI 的独立 Web 控制台：复用 agents-hub 已托管的整包运行时与共享 ServiceHost，不重复安装、不裸反代 AITool 管理 API。

---

## 一、aitoolcli-web（端口 18101，控制面 `/_control`）

### 1. 现在有什么用
- **状态总览**：展示运行包版本/RID、共享 ServiceHost 端点与健康、工作区允许根（数据来自 agents-hub `GET /agents/aitoolcli/runtime`）。
- **模型展示**：只读列出 ServiceHost 已同步的 Provider 与模型目录（`GET /agents/aitoolcli/service/providers`），不包含任何密钥引用。
- **受限任务控制**：提交/查询/取消 AITool 任务，全部经 agents-hub `POST /agents/aitoolcli/run` 与 `/jobs/{id}`，托管运行固定 `readonly + no-mcp + no-skills`，拒绝透传任意 CLI 参数。
- **安全边界**：控制面使用 `platform_session` 鉴权，bridge 仅监听 `127.0.0.1`；每次请求经宿主 `/api/Auth/Check` 验证会话；任务按用户名归属，跨用户查询/取消返回 403。

### 2. 怎么使用（4 步上手）
1. **安装运行时**：在「Agent 配置中心 (agents-hub)」安装/升级 `aitoolcli` 完整发行包并同步 Provider（本插件不执行安装）。
2. **打开入口**：插件中心进入该插件 Webview（需管理员登录会话）。
3. **确保宿主就绪**：点击「确保共享宿主就绪」（等价 `POST /_control/start` → hub `runtime/ensure {confirm:true}`）。
4. **提交任务**：填写 `workspace`（如 `/data/lwt/works/<项目>`）、可选 `model`（`providerId/modelId`）、`prompt`、超时（上限 3600s）与审批策略，提交后用「查询任务 / 取消任务」跟踪。

---

## 二、控制面接口（交接）

| 方法 | 路径（平台前缀 `/plugins/aitoolcli-web`） | 说明 |
| :--- | :--- | :--- |
| GET | `/_control/health` | 公共探活 |
| GET | `/_control/status` | 运行时状态 + 模型目录 + 脱敏配置 |
| POST | `/_control/start` | 调 hub `POST /agents/aitoolcli/runtime/ensure` |
| POST | `/_control/stop`、`/_control/restart` | 固定 409 `HOST_NOT_OWNED`（共享宿主归 agents-hub） |
| POST | `/_control/agent/run` | 白名单字段：`prompt/workspace/model/output(jsonl)/timeoutSeconds/approvalPolicy` |
| GET | `/_control/agent/run/{jobId}` | 仅任务提交者本人可查 |
| POST | `/_control/agent/run/{jobId}/cancel` | 仅提交者本人可取消（转发 hub `/jobs/{id}/cancel`） |

Hub 侧 `plugin.json` 通过 `security.allowedCallers` 允许 `aitoolcli-web` 走宿主透明互调网关调用；直连时使用 `X-LWT-Internal-Secret` 或 hub `control.token`。

---

## 三、安全边界与已知缺口
- 默认 `autoStart=false`；共享 ServiceHost 生命周期由 agents-hub 管理，停用 Web 插件不影响共享宿主。
- 递归防护：环境 `AITOOL_CLI_CHILD=1` 时拒绝提交（409）；Hub 侧 `runManaged` 同样拒绝。
- 并发/升级：托管运行并发上限 4；升级/卸载等待在途 Run 排空（最多 30s，超时推迟切换）。子进程环境剥离 `LWT_*`/`AGENTS_HUB_TOKEN` 等平台凭据。
- 审批策略白名单：`Default` / `ApprovalRequired` / `Assisted` / `Plan` / `ReadOnly`，明确拒绝 `FullAccess`。
- 未验证项：真实远端主机/生产登录态浏览器验收不在本阶段范围（本阶段仅做本机模拟身份 Chromium 验收，结果见下节）。

---

## 四、本机真实 Chromium 验收记录（模拟身份，2026-12-24）

> 验收环境：本机 Chromium（`@sparticuz/chromium` + `playwright-core`），真实 `plugins/aitoolcli-web/lib/bridge.js` 进程、真实 `plugins/aitoolcli-web/ui/index.html` 与 `plugins/agents-hub/ui/index.html` 页面，经由本地模拟的平台子路径代理（`/plugins/aitoolcli-web/_control/*`、`/plugins/agents-hub/*`、`/api/Plugins/*/Assets/*`）。agents-hub 为契约级假 Hub，会话与 Hub 令牌均为合成值（`synthetic-*`），无真实凭据、无远端地址、无远端写操作。

### 验收结果（22/22 通过）
- **aitoolcli-web 页面**（截图 [`assets/aitoolcli-web-local-acceptance/aitoolcli-web-running.png`](assets/aitoolcli-web-local-acceptance/aitoolcli-web-running.png)、[`aitoolcli-web-final.png`](assets/aitoolcli-web-local-acceptance/aitoolcli-web-final.png)）：
  - 启动即渲染认证用户、已安装运行时 `0.2.0 / linux-x64`、模型目录 `Local Gateway（gw）` 与 `gw/model-a` / `gw/model-b` 选项、宿主状态 `Hub 在线 · 宿主健康`。
  - 点击「刷新」：经子路径代理再次请求 `GET /status`（请求计数 1→2），页面无变化。
  - 点击「确保共享宿主就绪」：向 Hub 发出 `POST /agents/aitoolcli/runtime/ensure {confirm:true}`；「停止」仍为拒绝提示。
  - 提交任务：表单字段按白名单 `prompt/workspace/model/timeoutSeconds/approvalPolicy` 精确透传至 `POST /agents/aitoolcli/run`，返回并渲染 `job-1`。
  - 查询任务：`GET /agent/run/job-1` 渲染 `running` 状态详情；取消任务命中 Hub `/jobs/job-1/cancel`。
- **agents-hub 页面**（截图 [`assets/aitoolcli-web-local-acceptance/agents-hub-aitool-models.png`](assets/aitoolcli-web-local-acceptance/agents-hub-aitool-models.png)、[`agents-hub-aitool-install.png`](assets/aitoolcli-web-local-acceptance/agents-hub-aitool-install.png)）：
  - 模型配置页选择 `AITool CLI (aitoolcli)`：显示 `已安装 0.2.0 · ServiceHost 健康 · 端点 http://127.0.0.1:5000/`，并列出 ServiceHost 模型目录（`Local Gateway`、2 个模型、`已存密钥`）及本地 Provider 下拉 `AITool Local Provider (model-a)`。
  - Agent 管理页：显示 `AITool CLI (aitoolcli)` 已安装卡片（版本 `0.2.0`、`archive` 包名）、安装版本/离线包路径两个输入口与可用「更新」操作。
- **质量红线**：全程 0 个未捕获 `pageerror`、0 个 Console Error、0 个失败请求；页面可见文本中未出现任何合成 Hub/内部密钥。

### 脱敏与边界说明
- 验收脚本与证据 JSON 仅存在于运行临时目录（未入库），文档与截图仅保留脱敏后的本地模拟结果；无真实管理员密码、无真实 API Key、无真实隧道/组网凭据。
- 本地代理模拟器还原了平台子路径剥前缀、会话 Cookie 透传与内部密钥注入语义，但不等同于真实平台 Ingress 进程；真实平台登录态与远端部署未在本阶段执行。

## 五、隔离真实 LWT 平台登录与插件入口验收记录（2026-12-24）

> 验收环境：使用仓库已有 release 二进制 `src/LinuxWebTool.WebHost/bin/Release/net10.0/LinuxWebTool.WebHost.dll`（.NET 10.0.16），独立临时数据目录、本机回环随机端口、动态随机临时管理员（`Admin__UserName` / `Admin__Password` 环境变量注入，未使用任何现有凭据）；独立 Linux network + mount namespace 阻断外网、遮蔽 `/app/plugins` 模板，`Plugins__Root` 仅放置仓库 `plugins/aitoolcli-web`，禁用局域网发现，不启动 agents-hub 与 AITool ServiceHost。仅本地回环，无远程写操作；证据 JSON 与截图仅保存在运行临时目录（未入库，脱敏）。

### 验收结果（21/21 通过）
- **真实平台鉴权与登录**：
  - 未登录访问 `GET /api/Auth/Check` 返回 401；访问控制面 `GET /plugins/aitoolcli-web/_control/status` 被平台 Ingress 拒绝 401；`/app/` 登录入口 200。
  - 真实 Chromium 打开 `#/login` 输入动态管理员凭据完成 `POST /api/Auth/Login`（200，返回 `userName=admin`），跳转离开登录页；`lwt_token` Cookie 具备 `HttpOnly`、`SameSite=Lax`、`Path=/`；随后 `GET /api/Auth/Check` 返回 200 与管理员身份。
- **插件入口与真实控制面鉴权**：
  - 插件中心经 `/api/Plugins` 仅列出 `aitoolcli-web`；在真实页面点击「启动」→ `POST /api/Plugins/aitoolcli-web/Start` 返回 200，真实监督器将插件拉起至 `Running`（分配端口 `18101`）。
  - 登录态经真实平台 Ingress 与控制面前缀转发到 bridge：`POST /_control/agent/run/validate` 返回 200 且白名单字段为 `prompt/workspace/output`；`POST /_control/stop` 返回 409 `HOST_NOT_OWNED`；`GET /_control/status` 通过平台与 bridge 两层会话校验（隔离环境无 hub，返回 502，上游连接被拒）。
  - 直连 bridge 回环端口：无会话 Cookie 返回 401 `UNAUTHORIZED`；伪造 Cookie 经真实 `/api/Auth/Check` 校验失败返回 401；公共 `/health` 返回 200。
  - 通过真实工作台打开插件入口：iframe 加载 `/api/Plugins/aitoolcli-web/Assets/index.html`，页面标题与静态控制台正常渲染；无 hub 时按预期降级为「状态不可用 / 模型目录不可用」而非未认证拒绝；点击刷新再次经真实平台触发控制面请求。
- **质量红线**：0 个未捕获 `pageerror`；控制台无意外错误（仅允许登录前匿名 `/api/Auth/Check` 的 401 探测提示，以及隔离环境故意不启动 hub 导致的预期 502 提示）。

### 观察与边界
- 插件启动后平台 Ingress 路由表依赖周期心跳/事件同步，本次观察到控制面在约 8.4s 内仍返回 404，待路由表刷新后恢复（属平台路由表最终一致性，非插件实现缺陷；刷新页面即可恢复）。
- 本次隔离环境未启动 agents-hub 与 AITool ServiceHost，因此未验证真实 hub 返回的运行时状态、模型目录与任务提交/查询/取消链路；`/_control/status` 在 hub 不可达时以 502 透出上游连接错误码（`ECONNREFUSED`）供前端降级提示。

## 六、隔离真实 LWT 平台 + 真实源码编译 Hub 联通验收记录（2026-12-24）

> 验收环境：复用上轮隔离平台脚本并适配到独立临时目录；真实 release 槽位 WebHost（.NET 10）、真实从当前源码编译的 `agents-hub`（`CGO_ENABLED=0 go build ./cmd/agents-hub`，statically linked）与真实 `aitoolcli-web` bridge 同时置于隔离 `Plugins__Root`；独立 mount/network namespace 阻断外网并遮蔽 `/app/plugins`；随机动态管理员凭据由环境变量注入，无真实凭据、无远程写操作。

### 验收结果（32/32 通过）
- **真实平台与会话**：未登录访问 `/api/Auth/Check`、`/plugins/aitoolcli-web/_control/status`、`/plugins/agents-hub/agents/aitoolcli/runtime` 均被平台 401 拒绝；真实 Chromium 登录后 Cookie 为 `HttpOnly` + `SameSite=Lax`；`/api/Plugins` 仅列出隔离放置的 `agents-hub` 与 `aitoolcli-web`，`agents-hub` 经真实监督器自动拉起并监听 `18084`，`aitoolcli-web` 由 UI 点击启动并监听 `18101`。
- **离线安装与共享宿主**：经登录态平台 Ingress 调用 `PUT /config`（启用 `allowWrites` 与隔离工作区根）、`POST /agents/aitoolcli/install` 携带本地临时签名公钥（`LWT_AITOOLCLI_TRUST_PUBKEY_FILE` 指定运行期临时 Ed25519 信任根）离线安装 `aitoolcli-linux-x64.tar.gz`，Hub 作业执行签名/摘要/ELF 校验、隔离试跑与服务宿主启动并成功；`GET /agents/aitoolcli/runtime` 返回 `installed=true`、`version=0.2.0`、`rid=linux-x64`、`service.healthy=true`、`managed=true` 且 PID 为真实托管进程。
- **Web `/status` 经 Hub 成功**：登录态访问 `/plugins/aitoolcli-web/_control/status` 经平台 Ingress → bridge `platform_session` 二次校验（宿主 `/api/Auth/Check`）→ Hub 返回 `200`：`userName=admin`、`runtime.installed=true`、`version=0.2.0`、`rid=linux-x64`、`service.healthy=true`、`hub.ok=true`、`providers.ok=true`（无 Provider 时为空数组，而非不可用错误）。经 bridge 调 `POST /start` → Hub `/agents/aitoolcli/runtime/ensure` 返回 `200` 且共享宿主健康；`POST /stop` 返回 `409 HOST_NOT_OWNED`；`POST /agent/run/validate` 白名单字段为 `prompt/workspace/output`。
- **插件工作台 UI**：真实工作台 iframe 加载 `/api/Plugins/aitoolcli-web/Assets/index.html`，控制台渲染 `已认证：admin`、`已安装`、`0.2.0 / linux-x64`、端点 `http://127.0.0.1:5000/`、宿主健康 `健康`、真实 PID 与工作区根、状态徽标 `Hub 在线 · 宿主健康`；模型目录显示「暂无已配置模型…」；点击刷新再次经真实平台返回 200。桥直连回环无会话/伪造 Cookie 均 401，公共 `/health` 200。
- **质量红线**：0 个未捕获 `pageerror`、0 个意外 Console Error（仅登录前匿名 `/api/Auth/Check` 401 探测）；证据 JSON 中不含管理员密码或 Hub 控制令牌；文档与证据仅保留脱敏后的本机结果。

### 真实联通修复
- `plugins/aitoolcli-web/lib/hub.js`：补充平台同级插件端口环境变量别名 `LWT_PORT_AGENTS_HUB`（与 `paseo` / `orca` 约定一致），避免宿主分配/避让端口后 Web 入口仍回退默认 `18084`；新增契约用例 `AITW-08` 覆盖端口别名与通过 `LWT_VOLUME_AGENTS_HUB/state/control.token` 读取 Hub 控制令牌。

### 边界说明
- 未接入真实模型网关，也未执行真实远端任务提交（`providers.items` 为空，模型目录按预期提示未配置 Provider）。
- 验收脚本、临时签名公钥/私钥、动态管理员凭据与运行日志仅存在于运行临时目录（未入库）；文档未记录任何真实凭据、私有地址或私有绝对路径。

## 七、私有 GitHub Release 在线安装（2026-12-24）

AITool 是私有仓库，官方源 `github.com/csvkse/AITool/releases/latest` 对未认证请求只返回 HTML，不能作为版本元数据或资产下载入口。Hub 现在仅对**官方源**改用 GitHub REST API：

- **版本解析**：`GET /repos/csvkse/AITool/releases/latest` 读取 `tag_name`（拒绝 HTML/非 JSON 响应）。
- **资产定位**：`GET /repos/csvkse/AITool/releases/tags/v<version>` 读取 `assets`，按 `id` 通过 `GET /releases/assets/<id>`（`Accept: application/octet-stream`）下载压缩包、`SHA256SUMS`、`SHA256SUMS.sig`。
- **凭据来源（仅服务端）**：
  1. 短期环境变量 `LWT_AITOOLCLI_GITHUB_TOKEN`（优先；仅只读 GitHub Release 凭据）；
  2. 管理员独立只读凭据文件：默认 `<hub stateDir>/secrets/github-release.token`，或用 `LWT_AITOOLCLI_GITHUB_TOKEN_FILE` 指向显式路径。文件必须是普通文件（非符号链接）且权限不超过 `0600`（如 `0400`），缺失默认文件视为未配置。
- **凭据隔离**：GitHub 凭据仅用于 `api.github.com` 请求；下载重定向时剥离 `Authorization`，不会发给 CDN、公开镜像或重定向目标；不会进入 AITool 子进程环境（`filteredAitoolEnv` 剥离所有 `LWT_*`）、CLI 参数、审计/作业结果、错误文本或前端页面。
- **保留能力**：离线安装（`archivePath/sumsPath/sigPath`）不触发网络与凭据读取；公开镜像（非官方 `aitoolReleaseBase`）继续走 `<base>/v<version>/<asset>` 直连下载且不携带凭据；所有来源仍执行签名、摘要、manifest 与 ELF 校验。
- **配置示例**（占位符）：
  ```bash
  # 方式一：短期环境变量（仅注入 Hub 进程）
  export LWT_AITOOLCLI_GITHUB_TOKEN="synthetic-readonly-token"
  # 方式二：管理员只读凭据文件
  install -d -m 0700 <stateDir>/secrets
  install -m 0400 /dev/null <stateDir>/secrets/github-release.token
  ```
- **测试**：`plugins/agents-hub/internal/hub/aitoolcli_github_test.go` 使用本地 `httptest` 假 GitHub API（无联网、无真实凭据）覆盖官方 API 元数据/资产 ID 下载、HTML 拒绝与不泄露、重定向剥离凭据、公开镜像直连不携带凭据、凭据文件/环境变量解析与子进程隔离；`aitoolcli_test.go` 隔离覆盖内嵌公钥缺失（`trust_root_not_configured`）与错误密钥（`signature_invalid`）两条路径，保留真实公开验签公钥。

## 一句话总结
**aitoolcli-web** 负责经平台会话鉴权的状态页与受限任务交互；**agents-hub** 负责运行时安装、共享 ServiceHost 与托管执行，二者共同提供安全可达的 AITool Web 入口。
