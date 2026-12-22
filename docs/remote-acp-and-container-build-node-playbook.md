# 远程 ACP-HTTP 与全能容器构建节点实战经验书

> 适用范围：LWT `ProdForDev` / `Dev` 多节点接入（如 `pfd71`、`pfd77`）、远程 `acp-http` Agent 调用、三态凭据模式、`container-ssh` 加密隧道、全能容器构建节点固化与契约门禁。
> 安全约定：本文不含任何真实密钥、Token、密码或私钥，全部使用占位符。

---

## 1. 分析与处理流程

### 1.1 双执行域规划：`ID` 只标识执行域，能力全放 `tags`
- **避免组合后缀爆炸**：不把 `sdk`/`docker`/`gpu`/`arm64` 等能力塞进节点 ID；ID 仅区分物理节点与执行域：
  - 宿主机域：`pfd77`、`pfd71`
  - 容器域：`pfd77-container`、`pfd71-container`
- **按能力路由**：调用方统一使用 `node scripts/build-remote-first.mjs --require <tag>` 选节点，而不是记忆节点后缀。
- **默认主构建节点**：`pfd77-container`（`priority: 8`，`dockerCliBaked: true`，同时具备 `sdk-dotnet`/`sdk-go`/`sdk-node`/`sdk-gcc` 与 `docker`）；宿主机 `pfd77`（`priority: 10`）、`pfd71`（`priority: 15`）、`pfd71-container`（`priority: 18`）在线兜底。

### 1.2 远程 ACP-HTTP 一键启用闭环
```text
1. 登录目标 LWT (POST /api/Auth/Login)
2. agents-hub 检查并安装目标 Agent（如 claude），SSH 定位绝对路径（兼顾 /opt/node/bin/<agent>）
3. container-ssh 检查并启动（未装 openssh-server 则触发 install 并轮询，兼容 409 并发安装）
4. acp-http 启动并写入绝对路径 binary、publicEndpointUrl 与 authEnvName
5. SSH 只读读取 secrets.json 的 lwt_acp_* Token（不回显），幂等写入 env/.env.prodfordev.<node>.agent（0600）
6. 对 <WEB_BASE_URL>/plugins/acp-http/acp 执行 4 项 Ingress plugin_bearer 鉴权探针
```
执行入口：`node scripts/setup-remote-acp.mjs --node <71|77> [--ssh-port 2222]`。

### 1.3 三态凭据模式选型与流转
| 模式 | 客户端传入 | 服务端行为 | 传输要求 | 适用场景 |
| :--- | :--- | :--- | :--- | :--- |
| **`ephemeral`** | `acpxEnv`（由 AO `infra/injection.py` `resolve_env_injection()` 解析）→ `params.ephemeralEnv` | 白名单校验 + 独立 `cmd.Env` + 全出口脱敏 + 审计只记键名 | **强制 HTTPS Ingress 或回环/SSH 隧道** | 临时切账号/测试，远端零落盘 |
| **`remote-default`** | 不传任何凭据字段 | 沿用远端默认登录态/Provider | 标准通道鉴权 | 默认继承远端配置 |
| **`remote-profile`** | 仅传具名 `remoteProfile` | `remote_profile.go` 只读解析 `agents-hub` 的 `settings.json` + `provider-secrets.json`（正则防穿越）→ 复用 `ValidateEphemeralEnv` + `BuildChildEnv` | **Key 不出远端**，可直走 Ingress | 远端多账号/多供应商并发不串扰 |

三态严格互斥，非法组合统一返回 `-32602`；`remoteProfile` 未找到返回 `-32015`；`stdio-acp` 后端携带 `ephemeralEnv` 或 `remoteProfile` 统一 fail-closed 返回 `-32011`。

### 1.4 镜像固化与无损重建闭环
- 在 `Dockerfile.prodfordev` 中固化两类易失依赖，避免 `-RecreateOnly` 或镜像重建后丢失可写层：
  - **`openssh-server`**（`Dockerfile.prodfordev:29`，仅 ~650 KB）：使 `container-ssh` 重建后可自动拉起 `sshd`；
  - **静态 `docker-cli 28.5.2`**（`Dockerfile.prodfordev:91-116`）：仅提取 `docker/docker`，软链到 `/usr/bin/docker`（避开宿主机 `/usr/local/bin` 挂载覆盖），直接复用已挂载的 `/var/run/docker.sock`。
- 节点确认具备固化 `docker-cli` 后，在 `scripts/remote-build-nodes.json` 显式标记 `"dockerCliBaked": true`，G3 门禁才会放行其 `docker` 标签。

---

## 2. 经验技巧

1. **单源端口映射 `EXTRA_PORTS`**：与 `EXTRA_MOUNTS`、`DOCKER_EXTRA_ENV` 对称，格式 `hostIp:hostPort:containerPort`（如 `10.126.1.77:2222:2222`），**不要再冗余保存 `ACP_SSH_PORT`**，避免双源漂移。
2. **凭据边界红线**：
   - 通道鉴权 Token（`lwt_acp_*`）与上游模型 API Key 职责分离；
   - **禁止**用同一个 Bearer Token 对请求体做对称加密（请求头明文带 Token 等价于零加密）；
   - `ephemeralEnv` 严禁走非回环明文 HTTP；`allowInsecureHttp: true` 仅放行非 `ephemeral` 探针，**不豁免** `ephemeralEnv`。
3. **跨平台 SSH 工程技巧**：
   - 无 `sshpass` 环境统一用 **OpenSSH 原生 `SSH_ASKPASS` + `SSH_ASKPASS_REQUIRE=force`**（临时 `0700` 脚本，退出即删）；
   - 经 SSH 执行多行容器命令统一走 **`docker exec -i <container> sh -s`（stdin 传入）**，彻底杜绝 `sh -c JSON.stringify(...)` 的 `\n` 与引号转义故障；
   - 解析容器输出 JSON（如 `secrets.json`）时使用正则提取 `{...}`，避免 `setlocale` / shell prompt 污染。
4. **复用现有机制而非另造轮子**：
   - AO 侧复用既有 [`infra/injection.py`](file:///app/data/plugins_data/volumes/paseo/home/.gemini/skills/agent-orchestration/scripts/agentctl_pkg/infra/injection.py) 的 `resolve_env_injection()`（只需把 `"acp-http"` 加入 `ENV_INJECTION_ADAPTERS`）；
   - `remote-profile` 直接只读复用 `agents-hub` 既有 `settings.json` / `provider-secrets.json`，避免新增对外吐明文 Key 的 HTTP 端点。
5. **Security Gate 合规测试数据**：单测中使用 RFC 5737 示例 IP（`192.0.2.1`）与动态拼接密钥占位符（`"sk-ant-" + "test-" + strings.Repeat("a", 16)`），防止误触发凭据扫描门禁。

---

## 3. 通用脚本与门禁

| 资产 | 核心职责 | 常用命令 |
| :--- | :--- | :--- |
| `scripts/setup-remote-acp.mjs` | 一键启用 `claude`/`codex`/`agy`、`container-ssh`、`acp-http`、写入 `0600` `.agent`（含 `EXTRA_PORTS`）并执行 4 项探针 | `node scripts/setup-remote-acp.mjs --node 77 [--ssh-port 2222] [--skip-install] [--skip-ssh] [--skip-probe] [--dry-run]` |
| `scripts/hot-update-bundle.mjs` | 免重建容器 HotBundle 热更 WebHost（已支持密钥与 `DEPLOY_SSH_PASSWORD` 密码认证，默认保活常驻插件） | `node scripts/hot-update-bundle.mjs --target pfd71 --no-restore`<br>`node scripts/hot-update-bundle.mjs --env env/.env.prodfordev.77 --no-restore` |
| `scripts/deploy-remote.ps1` | 镜像构建、`-RecreateOnly`（支持 `EXTRA_PORTS`、`EXTRA_MOUNTS`、可选宿主挂载目录） | `pwsh -NoProfile -ExecutionPolicy Bypass -File scripts/deploy-remote.ps1 -Mode Official -ProdForDev -Node 77 -RecreateOnly` |
| `scripts/build-remote-first.mjs` & `scripts/remote-build-nodes.json` | 多节点远端优先构建路由（`ID=执行域`，`tags=能力`） | `node scripts/build-remote-first.mjs --check-only`<br>`node scripts/build-remote-first.mjs --require docker --check-only` |
| `scripts/check-acp-ingress-contracts.mjs` | 4 组 ACP 共性根因契约门禁（`ingress-auth`、`ephemeral-env-parity`、`redaction`、`credential-mode`） | `node scripts/check-acp-ingress-contracts.mjs`<br>`node --test tests/frontend/acp-remote-contracts.test.mjs` |
| `scripts/check-remote-build-and-deploy-gates.mjs` | 远端构建与部署门禁（G3 已支持 `dockerCliBaked: true` 显式放行） | `node --test tests/frontend/remote-build-deploy-gates.test.mjs` |

---

## 4. 典型问题与解法（按共性根因汇总）

### 根因 A：鉴权前缀与策略边界错位
- **现象**：通过 LWT Ingress 携带合法 `lwt_acp_*` Token 访问 `/plugins/acp-http/acp` 返回 `HTTP 401 无效、已禁用或已过期的 API Key`；或引入 `plugin_bearer` 后有伪造 `Bearer` 绕过插件校验的风险。
- **根因**：
  1. 平台 API Key 真实前缀为 `lwt_live_`（`ApiKeyService.cs:20,76`），但 `ApiKeyMiddleware.cs:298` 与 `PluginAuthGatewayEvaluator.cs:86` 过宽匹配了 `lwt_`，误拦 `lwt_acp_*`；
  2. `PluginOutboundHeaderPolicy.cs:20-34` 若对 `plugin_bearer` 路由继续注入 `X-LWT-Internal-Secret`，会导致上游插件跳过自身 `Authorization` 校验。
- **解法**：前缀判断收紧回 `lwt_live_`；`ResolveInternalSecretForIngress` 对 `none` 和 `plugin_bearer` 均返回 `null`。
- **防复发门禁**：`node scripts/check-acp-ingress-contracts.mjs`（`ingress-auth-contracts`）。

### 根因 B：工具链与模型契约漂移
- **现象**：`agents-hub` 安装 `claude` 成功后列表仍显示 `installed: false`；调用自定义/网关模型 `stable-code-latest` 时 `claude 2.1.354` 报 `[claude-code:unrecognized_model]`。
- **根因**：
  1. `npm` 全局前缀 `/opt/node/bin` 不在容器默认 `PATH`；
  2. Claude Code 使用自定义模型 ID 时必须同时提供 `ANTHROPIC_DEFAULT_{OPUS,SONNET,HAIKU,FABLE}_MODEL`、`CLAUDE_CODE_SUBAGENT_MODEL` 与 `CLAUDE_CODE_CONTEXT_WINDOW`（`plugins/agents-hub/internal/provider/provider.go:348-402`），而初期 `acp-http` 白名单缺少这 5 个非密钥模型变量。
- **解法**：`acp-http` 绑定绝对路径 `/opt/node/bin/claude`；补齐白名单并动态对齐 `ClaudeManagedEnvKeys`。
- **防复发门禁**：`node scripts/check-acp-ingress-contracts.mjs`（`ephemeral-env-parity`）。

### 根因 C：网络、转发与容器生命周期边界
- **现象**：
  1. 宿主机 `sshd` 执行 `ssh -L/-R` 连接重置或被拒绝；
  2. `-RecreateOnly` / 镜像重建后 `127.0.0.1:2222 connection refused`、`/opt/node/bin/claude` 丢失；
  3. 临时注入本机 `127.0.0.1:18096` 时在 `77` 侧命中空网关 `dataPlaneEnabled: false`。
- **根因**：
  1. 宿主机 `sshd` 默认禁用 TCP 转发，而 `container-ssh` 原先仅绑容器内 `127.0.0.1:2222`；
  2. `openssh-server` 与 `npm` 全局包原先位于容器可写层，未固化进镜像；
  3. 客户端把本机回环地址原样透传给了远端。
- **解法**：
  1. `bridge` 容器配置 `EXTRA_PORTS=10.126.1.77:2222:2222` + `container-ssh` 仅公钥监听 `0.0.0.0:2222`（免碰宿主机 `sshd`）；
  2. `Dockerfile.prodfordev` 固化 `openssh-server` 与静态 `docker-cli 28.5.2`，并用 `setup-remote-acp.mjs` 提供一键恢复闭环；
  3. `ephemeralEnv` 必须传入目标节点实际可达的上游 `https://` 地址或通过隧道回环。

### 根因 D：跨平台脚本与自动化健壮性
- **现象**：Linux 下 `hot-update-bundle.mjs` 提示缺少 SSH 私钥；`sshExec` 多行脚本报找不到二进制；`container-ssh /api/v1/install` 并发返回 `409` 中断；`secrets.json` `JSON.parse` 失败。
- **解法**：
  1. `hot-update-bundle.mjs` 补齐 `withSshAuth`（支持 `DEPLOY_SSH_PASSWORD` + `SSH_ASKPASS`）；
  2. `setup-remote-acp.mjs` 改用 `docker exec -i <container> sh -s` stdin 传脚本；
  3. `/api/v1/install` 捕获 `409` 转入轮询 `status.runtime.sshdInstalled`；
  4. 用正则提取 `{[^{}]*"bearerToken"[^{}]*}` 后再 `JSON.parse`。
