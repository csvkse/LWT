# 多 Agent RSS 与 Swap 分析报告

日期：2026-12-22｜范围：只读分析，不修改代码配置、不提交部署、不停止进程、不读凭据。`mmx` 不可用；原始数据采用用户快照，另附独立复采，源码来自仓库静态核对，Playwright MCP 形态参考官方 README「Standalone MCP server」。

## 1. 事实与总体判断

用户快照：`agy acp` 6 个共 1.83 GiB（均值约 312 MiB）；Playwright MCP 相关 `node` 18 个与 `npm exec @playwright/mcp` 8 个合计 1.37 GiB；Paseo Daemon 1 个 322 MB；`dotnet LinuxWebTool` 2 个 268 MB；`claude.exe` 2 个 168 MB；`command-code` 1 个 167 MB。Swap 占用：Paseo 512 MB、MainThread 331 MB、node 281 MB、obsidian-vault 190 MB。本地 `free -h` 为 Mem 7.8Gi/已用 4.6Gi/available 3.2Gi，Swap 5.0Gi/已用 3.1Gi，处于同量级内存压力。

结论：最大压力来自 Agent 会话侧重复拉起的外部 CLI/MCP 进程，而非 LWT 主服务（2 个仅 268 MB）。`agy acp` 单项最高；Playwright MCP 为第二大项，两组合计约 3.20 GiB RSS，共享页可能重复计数，不能直接当作可释放量。Swap 多数体现内存压力下的换出，单次快照不足以认定泄漏。

### 独立复采（同日，当前 PID 命名空间）

按进程名和参数关键词筛选，仅汇总父子关系。发现 10 条完整的 `npm exec → sh → node` Playwright 链。其中 5 条属于 Paseo 下的 agy acp，2 条属于 Claude，2 条属于 Codex，另 1 条来自其他 Node 父进程。此次每个匹配的 Node 服务都有 npm 祖先进程。应先检查哪些会话需要浏览器，再查残留。原快照的 18 和 8 不能直接相减认定有 10 个孤儿。

复采时 available 约 3.6 GiB，Swap 已用 3.2 GiB。系统 memory PSI full avg60 为 6.71%，表示过去一分钟平均约 6.71% 的时间所有非空闲任务同时因内存受阻。vmstat 两个一秒区间的 so 分别为 0 和 10920 KiB/s，有短时换出，尚不足以证明持续抖动或定位到具体进程。

## 2. 启动链与重复来源

- `plugins/agents-hub/internal/mcp/mcp.go:230-250`：内置预设 `lwt-browser-playwright` 为 `npx -y @playwright/mcp@latest --cdp-endpoint http://127.0.0.1:18093`（stdio）。[官方 README](https://github.com/microsoft/playwright-mcp#standalone-mcp-server) 的独立服务通过 `--port` 启用 HTTP，客户端改用 URL。可在单一信任域内试点回环服务，先验证客户端兼容性、并发隔离、标签页和登录态互不干扰，失败即恢复 stdio。当前预设未指定端口，`--cdp-endpoint` 仅连接已有 Chrome CDP，不消灭进程数；一次 `npx` 通常产生 npm 包装进程与 Node 服务进程。
- `plugins/agents-hub/internal/mcp/mcp.go:167-225,841-960`：统一目录把同一服务器渲染写入 `claude/codex/opencode/cmdc/gemini/agy/qwen/dsh` 各配置，并把 `agy` 配置额外镜像到 Paseo/Orca 卷。启用该绑定的 Agent 会话可按各自配置独立启动 stdio MCP，因此数量随活跃会话数增长，而非全机共享一份。
- `plugins/paseo/lib/paseo.js:299-307`：Paseo 桥接以 `spawn(node.bin,[entry,'daemon','run'])` 启动 Daemon；`:348-365` 停止只杀直接子进程，不按进程组回收，其派生会话依赖 Paseo 内部清理（仓库外，未验证）。
- `plugins/acp-http/internal/backend/cli_direct.go:116`、`stdio_acp.go:36` 可按请求启动外部 CLI；`agy acp` 的 6 个实例可能来自 Paseo/Orca/CloudCLI/终端，仓库无法单独证明来源，需现场 PPID 确认。

## 3. 残留风险（代码事实与假设）

`plugins/agents-hub/internal/mcp/probe.go:928-1008` 的 `probeStdio` 用 `exec.Command` 启动 stdio 命令；结束时关闭 stdin，最多等 2 秒，然后仅 `cmd.Process.Kill()` 直接子进程，未使用 `Setpgid`/进程组杀。`plugins/agents-hub/internal/hub/mcp.go:252-345` 的单次/全量 probe（并发上限 4）都会走此路径。假设：当探测超时、取消或 `npx` 外层先退出时，内层 Node/Playwright MCP 可能成为孤儿；频繁 probe 会放大残留，可能解释 18 个 node 与 8 个 npm exec 的差值，但仍需 PPID 与审计日志验证。对照 `plugins/_runtime/lib/jobs.js:171-183` 已采用 POSIX 进程组强杀，probe 未采用。

## 4. 压力与泄漏判别

需空闲状态下间隔 10–15 分钟连续 2–3 次只读采样：若同类 PID 数量与 RSS 持续单调上升且不回落，判泄漏嫌疑；若 PID 稳定、随请求波动后回落，则属多会话驻留或内存压力。Paseo 322 MB 且 Swap 512 MB 符合常驻 Node 守护进程在 7.8 GiB 宿主下的换出表现，不能据此定性泄漏；`MainThread` 名称通用，归属（Paseo/浏览器/运行时）需 PPID/可执行路径确认；`obsidian-vault` 为 Go 常驻插件，其 190 MB Swap 更可能是被动换出。

## 5. 优先级方案（建议，不在本次执行）

- P0 取证：按 PID/PPID 树、启动时间与父进程角色分类 18 node、8 npm exec、6 `agy acp`，核对 agents-hub `audit` 中 `mcp-probe`/`mcp-probe-all` 频率；不打印 cmdline 敏感参数。
- P1 降低放大：仅向确实需要的 Agent 绑定浏览器 MCP；减少全量探测频率/并发；评估固定 Playwright MCP 版本并使用已安装本地包替代每次 `npx` 解析（需验证离线镜像）。
- P2 清理与加固：确认无父会话的孤儿后，在维护窗口由用户按精确 PID 处理，优先优雅退出最外层会话；后续代码任务中将 `probeStdio` 改为 `CommandContext` + 进程组清理并补测试；评估 Agent/Paseo 会话 idle timeout 与 cgroup 内存/swap 限额。
- P3 长期：agents-hub 增加脱敏的 MCP 进程/绑定可观测性与回收机制，系统监控告警 Swap/available。

## 6. 隔离与风险

禁止批量 `pkill node/agy`（会误伤插件桥接、构建、终端与 LWT 自身）；必须区分活跃父会话与孤儿；`/proc/<pid>/environ`、完整 cmdline 可能含密钥，采样严禁输出；停 Paseo/重启插件会中断 Agent 会话，且自宿主容器禁止执行会切断自身的容器重启；不要强制 `swapoff`，可用内存不足会引发 OOM。Swap 不等同泄漏，优先减少驻留与观察自然回落。

## 7. 只读脱敏复测命令（由用户在宿主/容器侧执行）

```bash
free -h; cat /proc/pressure/memory 2>/dev/null || true
vmstat 1 5  # 忽略首行开机以来的平均值，观察 si/so
ps -eo pid,ppid,rss,etimes,comm --forest
# 每个 PID 一行，单位 KiB，缺权限时跳过
for f in /proc/[0-9]*/smaps_rollup; do
  awk '/^(Pss|SwapPss):/{printf "%s %s %s ",FILENAME,$1,$2} END{print ""}' "$f" 2>/dev/null
done
# 间隔 10–15 分钟重复，记录 PID、PSS、SwapPss 和压力趋势
```

若需审计日志，仅查询 agents-hub 的 `audit` 动作与时间，不读取 `mcp_secrets.json`、`env/` 或 `plugins/*/storage/secrets.json`。

## 8. 验收与回退

验收：空闲 10–15 分钟后，按绑定统计 MCP 服务实例，排除 npm 和 sh 包装层，关闭测试会话后实例数回到基线，PPID=1 仅作排查线索；`agy acp` 数量与活跃会话一致；`Mem available` 相对同负载基线保持稳定，Swap 稳定或下降，LWT 健康检查及插件核心功能正常；连续采样无单调增长。

回退：若收紧 MCP 绑定/探测并发导致浏览器工具不可用，仅恢复本次治理的绑定与同步配置并重启对应插件重新渲染；若清理后 Paseo 会话异常，按既有插件热更新/重启流程恢复，不重建自宿主容器；变更前保留配置与审计记录，先单节点验证。

## 9. 未验证项

未读取审计日志；原始快照中6 个 `agy acp`、2 个 `claude.exe`、1 个 `command-code` 的精确来源与父进程未实测；18 node 与 8 npm exec 的差额是否全部源于 probe 残留需现场验证；已核查上游 README，未验证现场安装版本的 HTTP 行为。
