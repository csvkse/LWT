# Paseo 中 Codex 指令为空时，如何定位、修复和验收

适用于 LinuxWebTool 的 Paseo、CloudCLI 与 agents-hub 共享配置场景。先回答三个问题：进程读了哪份配置？它能解析吗？用户实际看到了什么？

## Checklist

- [ ] 先读项目约束，用 mmx 搜索脱敏报错。记录节点、工作目录、会话类型和复现时间。
- [ ] 从运行进程核实 CODEX_HOME，分别检查技能入口、AGENTS.md、TOML 解析和本次请求的日志。
- [ ] 分开确认只读调查、代码修改、卷内修复与目标节点部署授权。派单后等终态，接手前检查已有变更。
- [ ] 写配置前备份，保留非托管项，校验候选文件再原子替换。验证连续同步两次结果一致。
- [ ] 仅在指定节点热更目标插件，核对产物摘要、进程和健康状态。
- [ ] 在原工作区刷新指令、查找已知技能、恢复线程，核对新增日志。未实测的项目标为待验。

## 1. 从现象建立证据链

2026-12-22 案例中，Paseo 私有 home 缺少 .codex，但共享目录已有 62 个有效技能链接。daemon.log 报 config.toml:22:14: duplicate key。旧 MCP 块丢失开头标记，残留结束标记，后续完整块再次声明同名表。可确认配置加载失败，尚不能断定它解释了全部菜单行为，也没有证据证明哪个写入者删掉了标记。

从仓库根目录追踪调用关系：

| 要核实的事实 | 查阅位置 |
|---|---|
| Paseo 如何组装子进程环境 | plugins/paseo/lib/paseo.js → plugins/_runtime/lib/cmdc-auth.js 的 attachSharedAgentEnv |
| 技能从哪里来 | plugins/agents-hub/internal/store/store.go 的默认目标与 internal/hub/providers.go 的 ensureAgentMirrorLinks |
| 为什么另一个 Agent 有技能 | internal/hub/materialize.go 对隔离 home 的 Gemini 链接逻辑，不能据此推断 Codex 路径 |
| 谁生成 MCP 配置 | plugins/agents-hub/internal/mcp/mcp.go 与同目录 mcp_test.go |

## 2. 只读排查脚本

在目标容器内选择 Paseo 拉起的 Codex 子进程，将其 PID 传给下列脚本。仅提取白名单变量，勿打印完整环境。若进程已退出，按日志中的配置路径与启动代码交叉确认。Python 需 3.11 以上。

```bash
mmx search query --q "Codex config.toml duplicate key mcp_servers TOML" --output json --quiet
python3 - "${CODEX_PID:?请设置目标子进程 PID}" <<'PY'
import os, sys, tomllib
from pathlib import Path
env = Path(f'/proc/{int(sys.argv[1])}/environ').read_bytes().split(b'\0')
home = next((x[11:] for x in env if x.startswith(b'CODEX_HOME=')), None)
if not home:
    sys.exit('未显式设置 CODEX_HOME，请核对启动参数和目标进程 HOME')
root = Path(os.fsdecode(home))
skills = root / 'skills'
print('配置目录', root, '指令文件', (root/'AGENTS.md').is_file())
if skills.is_dir():
    links = [p for p in skills.iterdir() if p.is_symlink()]
    print('软链', len(links), '断链', sum(not p.exists() for p in links),
          '含技能说明', sum((p/'SKILL.md').is_file() for p in links))
else:
    print('技能目录缺失')
with (root/'config.toml').open('rb') as f:
    print('TOML 通过，MCP 服务数', len(tomllib.load(f).get('mcp_servers', {})))
PY
```

- 缺目录或断链时，检查卷挂载、目标目录权限和镜像分发。保留 Codex 管理的 .system，避免整体覆盖 skills。
- 解析失败时，按报错行定位首次声明和重复声明。不要通过反复同步试错。
- 解析通过且技能存在时，比较同一工作目录下 Codex 的技能发现结果和 Paseo 的 list_commands_request 响应。请求失败查服务端，响应为空查适配器及过滤条件，有数据但界面为空查前端。技能数量与斜杠菜单数量不必相等。

## 3. 将任务分给 Agent

先在 30 秒内只读定位，任务单写 workingDirectory、contextFiles、outputs、allowWrites、acceptance.commands 和停止条件。以下是已获指派授权时的命令模板，任务单单独准备，禁止内联卷凭据。

```bash
ao() { python3 -I -B /data/lwt/.agents/skills/agent-orchestration/scripts/agentctl.py "$@"; }
ao advise --task task.json --context-mode micro --no-advisor
ao run --profile claude-code --mode explore --no-advisor --auto-verify \
  --task task.json --books local:projects/paseo-codex-skills --books-view checklist
```

| 阶段 | 任务边界 | 终态后主控复核 |
|---|---|---|
| explore / analyze | allowWrites=false，交付路径、脱敏错误和反证 | 对照同一进程与同一时间窗 |
| slice / diagnose_and_fix | 本例用 claude-code-deep，仅允许 mcp.go 和 mcp_test.go | 查看 diff，独立执行 Go 测试，卷外路径不得填入 outputs |
| deploy / execute_exact | 本例用 codex-write，锁定插件、节点、产物与命令 | 先查是否已经切换，避免重复重启 |

本例调查和修复分别触及 5、8 美元预算，部署执行者返回 AO_BLOCKED: fetch failed。把关键证据和未完成项放在回执前面。派单运行期间不要并行查改同一仓库。失败、超时或明确受阻后再接手，先检查残留差异和权限。网络失败只说明执行通道受阻，不能据此认定目标服务宕机。

## 4. 恢复配置并防止复发

1. 确认写入授权和真实路径，避开并发同步。备份到同目录唯一文件，权限 0600，记录原文件摘要。若为软链，操作解析后的目标。
2. 对比孤立的 # END LWT_AGENTS_HUB_MCP 之前的表与完整 BEGIN/END 块。本例旧段为第 9–19 行，完整段为 21–32 行。行号只用于复盘。仅移除确认重复的旧表、附属子表和孤立标记，保留 web_search、model_providers 和其他服务。值不同或归属不清时停止自动清理。
3. 在同目录生成权限 0600 的临时文件，保持属主。用 tomllib 检查候选，确认服务集合、非托管配置和标记配对。原文件摘要未变才用 os.replace 切换，再次解析。失败时保留现场，备份本身可能损坏，恢复服务应选已验证的可用版本。
4. 改代码前按项目规则暂存并提交基线，排除凭据。写入端处理孤立结束标记、块外同名表及子表，拒绝重复键。轻量检测仍需独立 TOML 解析器复核。

```bash
(cd plugins/agents-hub && go test ./internal/mcp/... -count=1 -v)
```

关注 RepairsOrphanEndMarker、DeduplicatesTablesOutsideManagedBlock、ManagedBlockIdempotent 和 RejectsDuplicateKeys 四组测试。用隔离夹具连续同步两次并比较内容，避免直接在共享卷做破坏性复现。

## 5. 热更和用户验收

仅在明确授权 pfd70 的 agents-hub 热更时使用。先探测远端构建节点，探测成功后走项目远端构建流程，核实产物已放到 plugins/agents-hub/agents-hub 且摘要匹配。缺少匹配产物就停止。历史命令中的 --build 会在执行机编译，不能当作远端构建选项。

```bash
node scripts/build-remote-first.mjs --check-only
node scripts/hot-update-plugin.mjs --plugin agents-hub --target pfd70 --dry-run
# 人工核对目标、已构建产物及随包的 plugin.json 和 ui/ 后单独执行
node scripts/hot-update-plugin.mjs --plugin agents-hub --target pfd70
```

核对 Restart HTTP 状态、PID 变化、运行文件 SHA256 与 /health。异常时停止扩大范围，用上一份已验证插件包按相同通道回退。不要重启承载当前会话的容器。

在目标容器另开终端执行下列命令，然后在 Paseo 原工作区重新打开 Codex 指令列表、查找一个已知技能并恢复线程。记录请求响应和页面结果后按 Ctrl+C 停止。没有新报错还需确认请求确实发出。

```bash
tail -n 0 -F /app/data/plugins_data/volumes/paseo/home/.paseo/daemon.log |
  grep --line-buffered -oE 'duplicate key|failed to load configuration|list_commands_request'
```

**本例历史回执**：配置重新解析通过，Go 测试 26 项通过、1 个辅助用例跳过，pfd70 插件 PID 已切换、摘要一致、健康检查 HTTP 200。Paseo 菜单和原线程仍待界面确认。本次记录不代表当前节点状态。

**交付模板**：节点与时间窗 → 现象 → 已排除假设 → 直接证据 → 备份与差异 → 测试结果 → 运行产物 → 用户操作结果 → 未验证项与回退点。
