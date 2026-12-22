# ACP-HTTP 节点 77 `PONG` 探针双阻塞根因分析与解决方案

> 状态：调研与设计（仅文档，不改业务代码）
> 范围：`plugins/ai-gateway`、`plugins/acp-http`、`plugins/agents-hub`、`plugins/container-ssh`、LWT Ingress 与节点 `77` 宿主机 `sshd` 转发策略。
> 安全约定：本文所有密钥、Token、地址均为占位符，不含任何明文凭据。

---

## 0. 结论摘要

节点 `77` 上新版 `acp-http`（P0+P1，`ephemeralEnv` 注入已实测生效）在调用 `session/prompt` 时未能返回 `PONG`，由 **3 个相互独立的问题** 叠加导致：

| 编号 | 现象 | 精确根因 | 最小修复方案 |
| :--- | :--- | :--- | :--- |
| **1A** | `77` 本机 `127.0.0.1:18096` 返回 `dataPlaneEnabled: false` | `ai-gateway` 默认 `DataPlaneEnabled: false`（`plugins/ai-gateway/internal/config/config.go:32`）；且开启前强制校验至少存在 1 个 active client key（`store.go:383-385`），未开启时数据面直接返回 `404 gateway_disabled`（`proxy.go:173-178`）。 | **最快验证**：直接把 `ephemeralEnv.ANTHROPIC_BASE_URL` 指向可达的 `https://` 上游端点；**长期**：在 `77` 的 `ai-gateway` 配置上游 Channel + Client Key 并开启 `dataPlaneEnabled: true`。 |
| **1B** | `claude 2.1.354` 报 `[claude-code:unrecognized_model] {"model":"stable-code-latest","query_source":"sdk"}` | Claude Code 对自定义模型 ID 不在本地模型目录中时，需要同时注入 tier 模型覆盖变量与 `CLAUDE_CODE_CONTEXT_WINDOW`（详见 `plugins/agents-hub/internal/provider/provider.go:379-401`）；而 `acp-http` 的 P0 白名单缺少 `ANTHROPIC_DEFAULT_*_MODEL` 和 `CLAUDE_CODE_SUBAGENT_MODEL`，且实测请求未传 `CLAUDE_CODE_CONTEXT_WINDOW`。 | 扩展 `plugins/acp-http/internal/backend/ephemeral.go` 白名单，补齐 `ClaudeManagedEnvKeys` 全部非密钥模型变量（与 `agents-hub` 对齐），并在调用端传入 `CLAUDE_CODE_CONTEXT_WINDOW`。 |
| **2** | 宿主机 `sshd`（端口 `2256`）禁用 TCP 转发（`-L` 重置、`-R` 拒绝） | 宿主机 `sshd` 配置了 `AllowTcpForwarding no`（NAS/fnOS 默认安全策略）；这与容器内已开启 `AllowTcpForwarding yes` 的 **`container-ssh` 插件**（`plugins/container-ssh/README.md:9`）相互独立。 | **推荐短期**：在 `77` 宿主机对 `lwt` 用户做 `Match User` 最小放行 `AllowTcpForwarding local`；**推荐长期**：改造 LWT Ingress 支持 `plugin_bearer` 透传，统一走 HTTPS Ingress，免维护 SSH 隧道。 |

---

## 1. 问题 1A：`ai-gateway` `dataPlaneEnabled: false`

### 1.1 源码证据
- **默认值**：`plugins/ai-gateway/internal/config/config.go:11,32` 将 `DataPlaneEnabled` 默认设为 `false`。
- **开启前置条件**：`plugins/ai-gateway/internal/store/store.go:383-385`：
  ```go
  if next.DataPlaneEnabled && old.ActiveClientCount() == 0 {
      return old.Settings, old.Version, fmt.Errorf("%w: data plane requires at least one active client key", ErrConflict)
  }
  ```
  即全新节点若未先创建至少 1 个 active client key，即使调用设置接口也无法开启数据面。
- **数据面拦截**：`plugins/ai-gateway/internal/proxy/proxy.go:173-178`：
  ```go
  if !snap.Settings.DataPlaneEnabled {
      ls.entry.HTTPStatus = http.StatusNotFound
      ls.entry.ErrorCode = "gateway_disabled"
      p.writeError(w, ls, protocol.NewError(http.StatusNotFound, "gateway_disabled", "data plane is disabled"))
      return
  }
  ```
- **健康/状态暴露**：`plugins/ai-gateway/internal/hub/hub.go:73,169` 直接透出 `snap.Settings.DataPlaneEnabled`；设置白名单含 `"dataPlaneEnabled": true`（`hub.go:205`）。

### 1.2 三种处理路线对比

| 路线 | 做法 | 优点 | 缺点 | 推荐度 |
| :--- | :--- | :--- | :--- | :--- |
| **A. 临时注入外部 HTTPS 上游** | `ephemeralEnv` 直接传 `https://<upstream>` + API Key + 真实模型 ID | 零改 `77` 持久化状态，立即可测 `PONG` | 需要调用方持有上游 Key 且 `77` 可访问外网/内网 HTTPS 端点 | **P0 冒烟首选** |
| **B. 开启 `77` 本地 `ai-gateway` 数据面** | 在 `77` 的 `ai-gateway` 创建 Channel（加密存入 Vault）+ Client Key，再把 `dataPlaneEnabled` 设为 `true` | 与 `pfd70`/`pfd71` 架构一致；远端 `acp-http` 仅持虚拟网关 Key，无真实上游 Key | 全新节点需一次初始化（或配置同步） | **P1/P2 目标态首选** |
| **C. 指向已有节点网关（如 `70`/`71`）** | `ANTHROPIC_BASE_URL` 指向内网网关地址 | 免在 `77` 重复配置渠道 | 若走明文 HTTP 会被 `ephemeral.go` 非回环 `*_BASE_URL` HTTPS 校验拦截；引入跨节点单点依赖 | 不推荐作为长期方案 |

---

## 2. 问题 1B：`claude 2.1.354` 报 `unrecognized_model`

### 2.1 源码证据（仓库内已踩过的坑）
`plugins/agents-hub/internal/provider/provider.go:348-402` 的 `ClaudeManagedEnvKeys` 与 `renderClaude` 已经明确记录了 Claude Code 使用自定义/网关模型 ID 时的完整环境变量契约：
- **权威模型与全 Tier 覆盖**（`provider.go:379-394`）：
  ```go
  env["ANTHROPIC_MODEL"] = p.Model
  for _, key := range []string{
      "ANTHROPIC_DEFAULT_OPUS_MODEL", "ANTHROPIC_DEFAULT_SONNET_MODEL",
      "ANTHROPIC_DEFAULT_HAIKU_MODEL", "ANTHROPIC_DEFAULT_FABLE_MODEL",
  } {
      env[key] = p.Model
  }
  env["CLAUDE_CODE_SUBAGENT_MODEL"] = p.Model
  ```
- **自定义模型上下文窗口**（`provider.go:395-401`）：
  > `A gateway model id is unknown to the CLI, so it assumes a window and then rejects the request. Naming the window explicitly is what makes a custom model id usable at all.`
  ```go
  if p.ContextWindow > 0 {
      env["CLAUDE_CODE_CONTEXT_WINDOW"] = fmt.Sprintf("%d", p.ContextWindow)
  }
  ```

### 2.2 当前 `acp-http` 的缺口
- `plugins/acp-http/internal/backend/ephemeral.go` P0 白名单目前只放行了 `ANTHROPIC_API_KEY`、`ANTHROPIC_AUTH_TOKEN`、`ANTHROPIC_BASE_URL`、`ANTHROPIC_MODEL`、`CLAUDE_CODE_CONTEXT_WINDOW`；
- 缺少 `agents-hub` 已验证所需的 5 个非密钥模型变量：
  - `ANTHROPIC_DEFAULT_OPUS_MODEL`
  - `ANTHROPIC_DEFAULT_SONNET_MODEL`
  - `ANTHROPIC_DEFAULT_HAIKU_MODEL`
  - `ANTHROPIC_DEFAULT_FABLE_MODEL`
  - `CLAUDE_CODE_SUBAGENT_MODEL`
- 同时，本次 `77` 实测请求没有传 `CLAUDE_CODE_CONTEXT_WINDOW`（且 `77` 本地网关未开数据面）。

### 2.3 修复方案
1. **复用 `agents-hub` 命名约定**：在 `plugins/acp-http/internal/backend/ephemeral.go` 将上述 5 个非密钥变量加入 `EphemeralEnvWhitelist`（且**不**加入 `secretValues` 脱敏集合）。
2. **可选模型重写（P1/P2）**：
   - 调用方使用自定义网关模型 ID（如 `stable-code-latest`）时，一并传入 `CLAUDE_CODE_CONTEXT_WINDOW` 与 `ANTHROPIC_DEFAULT_*_MODEL`；
   - 或在 `ai-gateway` 侧配置 alias（例如把官方模型名映射到 `stable-code-latest`），让 Claude Code 看到它认识的模型名而无需改客户端配置。

---

## 3. 问题 2：宿主机 `sshd` 禁用 TCP 转发

### 3.1 现象区分
- **`77` 宿主机 `sshd`（端口 `2256`）**：执行 `ssh -N -L 18105:127.0.0.1:18104` 出现 `ConnectionResetError`，`-R` 报 `remote port forwarding failed`，说明宿主机 `sshd_config` 禁用了 TCP 转发（常见于 NAS/fnOS 默认安全基线）。
- **容器内 `container-ssh` 插件**（`plugins/container-ssh/README.md:9`）：默认已开启 `AllowTcpForwarding yes`，专用于建立 `ssh -N -L` 隧道连接 `acp-http`；但当前 `77` 上 `container-ssh` 仅监听容器回环 `127.0.0.1:2222`（未映射到宿主机）。

### 3.2 五种路线对比

| 路线 | 做法 | 优点 | 缺点 / 风险 | 推荐度 |
| :--- | :--- | :--- | :--- | :--- |
| **A. 宿主机 `sshd` 最小放行** | 在 `77` `/etc/ssh/sshd_config`（或 `sshd_config.d/*.conf`）增加 `Match User lwt` + `AllowTcpForwarding local` + `PermitOpen 127.0.0.1:18104` | **改动最小**、只放行指定用户和单个回环端口、不暴露新公网端口 | 需在宿主机具备 `sudo` 修改一次并 reload `sshd` | **P0 推荐** |
| **B. 经 `container-ssh` 建隧道** | 若把容器 `2222` 仅绑到宿主机内网/专用口再 `ssh -L` | 复用插件 `AllowTcpForwarding yes` 与公钥钉扎 | 需改容器端口映射（可能触发容器重建），多一跳维护 | 备选 |
| **C. 改造 LWT Ingress（`plugin_bearer` 透传）** | 为 `IngressAuthStrategies.cs` 增加允许上游插件自行校验 `Authorization: Bearer <lwt_acp_*>` 的策略（并配合 TLS 终止） | **根治架构断层**，彻底免维护 SSH 隧道，统一走 LWT 入口与审计 | 涉及平台 C# Ingress 鉴权代码改动与回归测试；明文 HTTP 下仍不可传 `ephemeralEnv` | **P1/P2 目标态推荐** |
| **D. 复用 `easytier` / `frp` / `socks5-forwarder`** | 通过组网或四层代理打通内网直连 | 复用现有网络插件 | 增加额外组件依赖；若仍走明文 HTTP 依然触发 `acp-http` 的 `-32010` 传输校验 | 仅适合跨网段无直连场景 |
| **E. 业界零信任方案** | Tailscale / WireGuard / Cloudflare Tunnel / mTLS 反向代理 / HTTP over SSH `stdio` proxy | 端到端加密、细粒度 ACL、无长期开放端口 | 在当前局域网内属于引入额外控制面/依赖，过度设计 | 仅在跨公网/多云场景考虑 |

---

## 4. 推荐组合方案与分阶段清单

### P0（最快让 `77` 稳定返回真实 `PONG`）
1. **扩展 `acp-http` 模型白名单**：在 `plugins/acp-http/internal/backend/ephemeral.go` 补充 `ANTHROPIC_DEFAULT_{OPUS,SONNET,HAIKU,FABLE}_MODEL` 与 `CLAUDE_CODE_SUBAGENT_MODEL`（均作为非密钥变量放行），补单测并热更新到 `77`。
2. **打通 `77` 隧道（路线 A 最小权限）**：在 `77` 宿主机执行最小放行（仅 `lwt` + 仅 `127.0.0.1:18104`）：
   ```bash
   sudo tee /etc/ssh/sshd_config.d/99-lwt-acp-forward.conf >/dev/null <<'EOF'
   Match User lwt
       AllowTcpForwarding local
       PermitOpen 127.0.0.1:18104
   EOF
   sudo sshd -t && sudo systemctl reload ssh || sudo systemctl reload sshd
   ```
3. **打通 `77` 上游模型后端（二选一）**：
   - 快检：在 `ephemeralEnv` 注入可达的 `https://` 端点、有效 Key、`ANTHROPIC_MODEL`、`ANTHROPIC_DEFAULT_*_MODEL`、`CLAUDE_CODE_CONTEXT_WINDOW`；
   - 常驻：在 `77` 的 `ai-gateway` 配置上游 Channel + Client Key，然后开启 `dataPlaneEnabled: true`。

### P1（长期免隧道治理）
1. 在平台 `IngressAuthStrategies.cs` 评估新增 `plugin_bearer` 透传模式（或托管同步 `plugin.InternalSecret`），并启用 HTTPS 终结；
2. 把 `pfd70`/`pfd71` 的 `ai-gateway` 渠道与 alias 同步机制沉淀到 `scripts/sync-prodfordev-config.ps1`（密钥仍保持独立加密存储，不明文同步）。

### 交叉影响与验收红线
- 不影响 `pfd70`/`pfd71`、`remote-build`、`agents-hub`、`container-ssh` 既有配置与运行实例；
- `PermitOpen 127.0.0.1:18104` 严格限制转发目标，避免宿主机成为通用跳板；
- 验收命令：
  1. `cd plugins/acp-http && go test ./... -count=1`
  2. `ssh -N -L 127.0.0.1:18105:127.0.0.1:18104 -p 2256 lwt@10.126.1.77`
  3. 携带 `ephemeralEnv` 调 `POST http://127.0.0.1:18105/acp` 返回 `stopReason: "end_turn"` 且文本含 `PONG`，审计记录含 `credentialMode: "ephemeral"` 且无任何明文 secret。
