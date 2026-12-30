# 安全进程外资源适配器样例 (`sample-oop-adapter`)

仅本地管理员可在宿主机/容器磁盘预配置 `stateDir/adapters/allowlist.json` 并放置已编译的固定可执行文件；网页端**不可**指定命令、参数、脚本或任意路径，仅能通过 `options.adapterId` 引用白名单中已登记的适配器。

## 安全约束
1. **无 Shell 执行**：`resource-hub` 直接 `exec.CommandContext(ctx, resolvedAbsPath, fixedArgs...)`，环境变量仅保留 `PATH`、`LANG`、`LC_ALL`。
2. **限时限输出**：强制受 `timeoutSec`（默认 10s，上限 30s）与 `maxOutputBytes`（默认 1 MiB，上限 4 MiB）约束。
3. **下载网络策略强制复核**：适配器返回的 `DownloadPlan` 禁止 `local-file`；若为 `http`，强制校验 HTTPS、公网 IP 绑定及 `cfg.allowedHosts ∩ allowlist.allowedHosts`。

## 协议（stdin / stdout JSON）
请求：`{"op":"health|search|detail|resolve","sourceId":"...","query":{...},"externalId":"...","formatId":"..."}`
响应：`{"ok":true,"health":{...}|"search":{...}|"detail":{...}|"plan":{...}}`
