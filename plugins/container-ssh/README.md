# 容器 SSH 服务管理 (`container-ssh`)

零依赖 Go 原生常驻插件（控制面端口 `18103`，隔离 `sshd` 默认端口 `2222`），用于在不修改宿主 `/etc/ssh/sshd_config` 与基础 Docker 镜像的前提下，为容器按需提供安全的 OpenSSH 服务，并直接适配 `agent-orchestration` 的 `ssh-cli` 远程适配器。

## 核心特性

- **按需安装**：自动识别 `apk` / `apt-get` / `dnf` / `microdnf`，后台异步安装 `openssh-server`（及 `coreutils`）。
- **完全隔离**：`sshd_config`、`authorized_keys`、`sshd.pid` 与 Host Key 全部存放在插件持久化目录 `{stateDir}`，容器重建后指纹不变（兼容 `StrictHostKeyChecking=yes`）。
- **安全默认**：默认禁用密码登录（`PasswordAuthentication no`），仅允许 `authorized_keys` 公钥认证（单行校验 + SHA256 指纹）；默认开启 `AllowTcpForwarding yes` 以便建立 `ssh -N -L` 隧道连接 `acp-http`。
- **一键导出**：自动生成 `agent-orchestration` `ssh-cli` Profile JSON、`~/.ssh/config` 片段、`known_hosts` 条目、连通性测试命令及 ACP-HTTP 隧道命令。
