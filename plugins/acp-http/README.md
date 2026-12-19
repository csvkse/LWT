# ACP-HTTP 远程 Agent 服务 (`acp-http`)

零依赖 Go 原生常驻插件（默认端口 `18104`），实现兼容 `agent-orchestration` `acp-http` 适配器的 JSON-RPC 2.0 Streamable HTTP/SSE 端点（`POST /acp`）。

## 双后端策略（Strategy Pattern）

1. **`cli-direct`（默认推荐）**：无 Shell 直驱容器内 `claude` / `codex` / `agy` / `custom`，通过 stdin 传入 prompt，流式转换 JSON/NDJSON 为 ACP `session/update` SSE 事件；对 `claude` (`--permission-mode plan`)、`codex` (`-s read-only`)、`agy` (`--mode plan`) 提供真实只读约束。
2. **`stdio-acp`（可选桥接）**：挂载 `opencode acp`、`acpx` 或任意 stdio JSON-RPC 2.0 ACP 子进程。按实测边界默认将只读标记为**不保证**，对 `mode: "plan"` 请求 fail-closed 拒绝（除非显式开启 `allowUnenforcedReadOnly`）。

## 鉴权与安全

- **双通道鉴权**：
  - 直连 / `ssh -N -L` 隧道：校验 `Authorization: Bearer <bearerToken>`（存于 `0600` `secrets.json`，支持控制台轮换）。
  - 经 LWT Ingress：`/acp` 路由使用平台新增的 `bearer_token` 鉴权策略验证后注入 `X-LWT-Internal-Secret`。
- **路径白名单**：`cwd` 必须落在 `allowedRoots` 内，否则返回 403。
- **体积与脱敏**：单次响应上限 8 MiB；错误与审计日志自动脱敏凭据。
