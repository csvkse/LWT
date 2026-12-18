# CloudCLI × agents-hub 全局 PATH 归属决策记录

## 背景与现场证据

- 历史行为：`plugins/cloudcli/lib/agents.js` 的 `publishToPath()` 会依次尝试 `/usr/local/sbin`、`/usr/local/bin`、`~/.local/bin` 发布 `claude` / `codex` shim（含 `CLAUDE_CONFIG_DIR` / `CODEX_HOME` 回退），并在插件退出时 `unpublish()` 删除这些条目。
- 冲突来源：`agents-hub` 的 Agent 管理通过 `npm install -g @anthropic-ai/claude-code` / `@openai/codex` 向 `~/.local/bin` 写入 npm 全局符号链接；CloudCLI 的补丁又会覆盖 `~/.local/bin/<agent>`，形成双方争抢同一全局路径的漂移。
- 现场（ProdForDev）实测 PATH：平台 PTY 的 `PATH` 不含 `/root/.local/bin`，终端实际命中的是 CloudCLI 发布到 `/usr/local/sbin/claude` 的 shim；而 web-vscode / paseo / cmdc 会主动把 `/root/.local/bin` 前置。`/root/.local/bin` 同时承载 `agy`、`cmdc`、`command-code` 等 agents-hub 管理的条目。
- 消费方：
  - **CloudCLI 自身**：`lib/cloudcli.js` 启动时已设置 `CLAUDE_CONFIG_DIR` / `CODEX_HOME` / `CLAUDE_CLI_PATH`，并自行拼接子进程 PATH。
  - **agents-hub**：负责 `npm install -g` 安装与 `~/.local/bin` 条目探测。
  - **web-vscode / paseo / cmdc-auth**：只读地把 `~/.local/bin`、`/usr/local/sbin` 等前置到各自子进程 PATH。
  - **平台 PTY 终端**：通过容器默认 PATH 查找 `claude` / `codex`。

## 选项比较

| 选项 | 描述 | 结论 |
| :--- | :--- | :--- |
| O1 | CloudCLI 使用插件卷内私有 bin 目录（`runtime/agent-bin`），仅注入自身子进程 PATH，不全局发布、退出不删除 | **采用** |
| O2 | 单一所有者：agents-hub 独占全局条目（`~/.local/bin`），CloudCLI 只检测不写入 | **采用（与 O1 组合）** |
| O3 | 共享全局 shim + 所有权标记、永不覆盖外来文件 | 不采用：仍需争抢同一全局路径，所有权仍模糊 |

## 决策

1. **CloudCLI（O1）**
   - `publishToPath()` 只写 `<cloudcli 卷>/runtime/agent-bin`，并预置到 CloudCLI 子进程 `PATH`（含内置 Shell 页签）；`CLAUDE_CONFIG_DIR` / `CODEX_HOME` / `CLAUDE_CLI_PATH` 语义不变。
   - 不再写入 `/usr/local/sbin`、`/usr/local/bin`、`~/.local/bin`，不再修改 `~/.bashrc` / `~/.profile`；插件停止时不再清理私有目录。
   - 升级迁移：`cleanupLegacyShims()` 只删除**普通文件**且内容包含 `# managed by lwt-cloudcli-agents` 标记的旧 shim；符号链接与无标记的外部文件绝不触碰。启动、发布、停止时均幂等执行。
   - `agentShimDir` 配置项保留但被忽略并清空，避免旧持久化配置（`/usr/local/sbin`）继续生效。
2. **agents-hub（O2）**
   - agents-hub 作为 `~/.local/bin` 的单一全局所有者：在 npm Agent 安装/更新后发布自有包装 shim（标记 `# managed by lwt-agents-hub`），指向 npm 包真实入口；`claude` / `codex` 附带与 CloudCLI 等价的 `CLAUDE_CONFIG_DIR` / `CODEX_HOME` 卷目录回退。
   - 发布规则：可替换 npm 自己创建的符号链接或带自有标记的包装文件；目录或外来普通文件一律跳过。卸载时只删除带自有标记的包装文件。
   - 插件启动时 `WarmCaches()` 会为已安装的 npm Agent 重新发布 shim，用于修复历史上被 CloudCLI 覆盖的 `/root/.local/bin/claude`。

## 迁移与部署顺序

1. 先热更新/重启 **agents-hub**：启动即重写 `/root/.local/bin/claude`（及已安装的 `codex`）为 agents-hub 标记 shim。
2. 再热更新/重启 **cloudcli**：清理 `/usr/local/sbin/{claude,codex}` 与旧 `/root/.local/bin/claude` 中带 CloudCLI 标记的普通文件；私有 shim 写入插件卷 `runtime/agent-bin`。
3. 验收：`CLI-01`（`scripts/acceptance-cases.json`）继续检查 `/root/.local/bin/claude` 含 `CLAUDE_CONFIG_DIR` 回退且 `--version` 正常；未安装 agents-hub npm `claude` 的环境（如 Dev）自动因 `requiresPath` 缺失而 `SKIP`。契约未变，无需调整用例。

## 验证

- `node --test plugins/cloudcli/tests/agents.test.cjs`
- `go -C plugins/agents-hub vet ./... && go -C plugins/agents-hub test ./... && go -C plugins/agents-hub build ./cmd/agents-hub`
- Alpine（musl）与 Ubuntu（glibc）均不依赖全局目录写权限；私有目录与 `~/.local/bin` 都是普通可写目录。
