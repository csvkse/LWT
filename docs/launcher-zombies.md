# 容器 PID 1 僵尸进程累积诊断报告（lwt-launcher）

- 日期：2026-12-22
- 范围：只读诊断与方案设计；未修改代码、未提交、未部署/重启/远程操作、未访问凭据。
- 证据来源与限制：
  1. 用户提供的容器进程快照：**2916 个 `Z` 状态进程，全部 `PPID=1`，父进程均为 `lwt-launcher`**。主要构成：`sh` 964、`node` 865、`VBCSCompiler` 257、`ssh` 200、`git` 174、`esbuild` 77、`dotnet` 77、`npm` 76、`MSBuild` 67、`python3` 42（前十项合计 2799，其余 117 未细分）。
  2. 仓库静态证据（当前分支 `main`，HEAD `6ef2241`，2026-12-22）与 Git 历史。
  3. Claude 完成源码分析和入口路径核验，主控在实际容器补采二进制指纹与进程数据，见 §4.1.1。

## 1. 结论摘要

- **直接机制**：僵尸是“已退出但父进程未 `wait()`”的子进程。容器内孤儿进程会重挂到 PID 1；若 PID 1（`lwt-launcher`）不调用 `wait4/waitpid` 收割，它们永久保持 `Z`，`SIGKILL` 也无法清除。
- **仓库已有修复**：提交 `39e5823d`（2026-12-20 13:22:53 +0800）已为 `lwt-launcher` 增加 Unix `childReaper`，仅在 `os.Getpid()==1` 时启用（`tools/lwt-launcher/main.go:1085-1092`、`tools/lwt-launcher/reaper_unix.go`）。
- **实测证据高度支持**：目标容器当前运行的 PID 1 `lwt-launcher` 二进制**早于该提交或并非含 reaper 的构建**。`lwt-launcher` 被编译进镜像（`Dockerfile:136-146,196-197,237`、`Dockerfile.dev:140-158`、`Dockerfile.prodfordev:211-229`）；HotBundle / ReleaseBundle / SelfUpdate 只切换 `/app/data/runtime` 下的 WebHost 槽位，不替换正在运行的 PID 1 进程（`AGENTS.md:47,50,174`；`SelfUpdateService.Bundle.cs` 只见槽位/切换逻辑；`release-bundle.yml:141` 虽打包了 `bundle/bin/lwt-launcher`，但 SelfUpdate 代码未将其安装到入口路径）。因此即便已用 HotBundle 更新应用，旧 PID 1 仍无 reaper；且 HotBundle 切槽不重启 PID 1，历史僵尸会继续保留。
- **排除项（在“含 reaper 的新二进制确为 PID 1 且正常运行”前提下）**：静态审阅未发现当前 reaper 必然失效的路径；其单 `wait4(-1, WNOHANG)` 循环、`SIGCHLD` + 5s 兜底与启动注册互斥设计可避免与 WebHost 监督等待竞争，且 `reaper_linux_test.go` 覆盖孤儿收割与退出码 42 保留。若现场日志已出现 `running as PID 1; SIGCHLD orphan zombie reaper enabled` 但僵尸仍增长，则升级为“新版本运行时缺陷/异常”分支，需抓取现场状态复现（见 §3、§4.1）。
- **单独重启不足以解决问题**。当前磁盘入口与运行程序一致，应从宿主或另一节点用含修复的镜像重建目标容器。

## 2. 仓库方案与版本核查

| 位置 | 事实 |
| :--- | :--- |
| `tools/lwt-launcher/reaper_unix.go:19-110` | `childReaper` 用单一 `wait4(-1, WNOHANG)` 统一收割所有子进程；监听 `SIGCHLD` 且每 5s 兜底扫描（注释：防 SIGCHLD 合并/漏收）；`waiters map[int]chan childExit` 将被监督子进程退出码回传；其余计入 `reapedOrphans`。 |
| `tools/lwt-launcher/main.go:808-824` | reaper 模式下列出锁覆盖 `cmd.Start()` + 注册 PID，防止子进程先退出并被 `wait4(-1)` 抢先收割；`cmd.Process.Release()` 避免二次等待。 |
| `tools/lwt-launcher/main.go:826-833` | 非 reaper 模式仍走标准 `cmd.Wait()`。 |
| `tools/lwt-launcher/main.go:1085-1092` | 仅当 `os.Getpid()==1` 创建并启动 reaper，并打印启用日志。 |
| `tools/lwt-launcher/reaper_linux_test.go:13-58` | 测试以 `PR_SET_CHILD_SUBREAPER` 模拟 PID 1，验证孤儿孙进程被收割且被监督子进程退出码 42 不被窃取（生产代码未调用 `prctl`）。 |
| `git 39e5823d`（2026-12-20） | 新增 Unix child reaper 与测试；此前版本的 `lwt-launcher` 无 `wait4(-1)` 收割逻辑。 |
| `Dockerfile:237` / `Dockerfile.dev:158` / `Dockerfile.prodfordev:229` | 容器 `ENTRYPOINT` 为 `lwt-launcher`（路径分别为 `/usr/local/bin` 或 `/opt/lwt/bin`），即镜像构建时固化的 PID 1 二进制。 |
| `docs/self-update-and-in-container-upgrade-architecture-plan.md:154-160` | launcher 作为容器 ENTRYPOINT 负责槽位拉起、信号透传、退出码 42/43 切链与看门狗回滚；HotBundle/ReleaseBundle 的 0 容器重建路径重拉的是 WebHost 子进程。 |
| `AGENTS.md:50,174`；`scripts/hot-update-bundle.mjs:302-305` | 明确 launcher 底座升级需镜像重建/重启容器；HotBundle 仅在 launcherActive 底座上切换 WebHost 槽位。 |

**进程名解读（观察 vs 假设）**：快照仅给 `stat/ppid/comm`，没有启动时间、命令行与祖先链。`sh`/`node`/`git`/`ssh`/`python3` 等符合终端会话、插件或 Agent 工具派生的短生命周期进程树；`VBCSCompiler`/`MSBuild`/`dotnet`/`esbuild`/`npm` 符合构建/开发工具后台进程。它们作为孤儿退出后挂到 PID 1 是 Linux 正常重挂行为；**异常点只在 PID 1 未回收**。具体由哪些插件/会话产生需现场按时间与命令行抽样，不能仅凭 `comm` 断言。仓库 `reaper_unix.go:19-22` 注释提到历史上 `notify-center` defunct 进程，说明该问题在加 reaper 前已存在。

## 3. 风险与机制分析

### 3.1 PID / 资源风险
- 每个僵尸仍占用 PID 与内核 `task_struct` 等任务槽位，计入 cgroup `pids` 限制与全局 PID 分配；2916 个已属显著量级。
- 若容器设置了有限额度，持续增长可能耗尽 `pids.max`，导致 `fork/exec` 返回 `EAGAIN`：新插件无法拉起、PTY 终端/命令失败、WebHost 重启失败、SelfUpdate 切槽或回滚无法拉起新进程，严重时健康检查失败形成重启失败循环。
- 僵尸无法通过 `SIGKILL` 清除；唯一合法途径是父进程 `wait()` 或终止/重建其父进程（即重建容器使 PID 1 退出）。同时会影响宿主 PID 资源（PID 命名空间隔离但底层 PID 分配仍受宿主限制），应检查 `pids.current / pids.max`。

### 3.2 为何不能简单并行加 `wait4(-1)`
- `lwt-launcher` 依赖被监督 WebHost 的精确退出码（`42` 应用升级、`43` 回滚；见自更新文档 §5）。若在保留 `cmd.Wait()` 的同时另起协程 `wait4(-1)`，统一回收者可能抢先回收 WebHost，导致 `cmd.Wait()` 得到 `ECHILD`/丢失状态，退出码被误判为失败，触发错误回滚或容器退出。
- 当前实现通过“**单一 wait4 回路 + Start/register 原子互斥 + waiters 映射**”解决：所有退出只由 reaper 回收，命中已注册 PID 时投递退出码，否则按孤儿计数；`cmd.Process.Release()` 仅释放句柄不重复等待。审阅未发现明显竞态/漏收；`SIGCHLD` 通道溢出也有 5s 定时兜底。

### 3.3 与 tini 方案的关系
- **tini / Docker `--init`**：作为 PID 1 时负责收割所有重挂孤儿并转发信号；此时 `lwt-launcher` 变为非 PID 1，当前代码自动不启用 reaper（`os.Getpid()==1` 判断），继续对直接子进程 WebHost 使用 `cmd.Wait()`，不会与 tini 竞争（WebHost 是孙进程，父仍为 launcher；孤儿重挂到 PID 1 tini）。代价是入口链多一层、需改镜像/容器并重建，且需验证信号透传与退出码语义。
- **不建议**：在 PID 1 为 tini 的同时再让 launcher 调 `wait4(-1)`；或让 launcher 非 PID 1 时无 reaper、又无 subreaper/tini，仍会漏收其自身后代孤儿（`PR_SET_CHILD_SUBREAPER` 目前仅测试使用）。
- **选择建议**：当前已有经过单测覆盖的 launcher reaper，优先通过**重建镜像并重建容器**启用；仅在需要统一 init 语义、存在其他入口或不便持久维护 launcher reaper 时再引入 tini。

## 4. 应急与长期建议（供运维执行，本次未执行）

### 4.1 现场只读核验（先确认版本假设）
以下命令均为只读诊断，不涉及凭据：
```bash
# 1) 确认 PID 1 与僵尸数量/分布（对应报告快照）
ps -eo pid,ppid,stat,comm,args | awk '$3 ~ /^Z/ {c[$4]++; pp[$2]++; z++} END {print "total="z; for (k in pp) print "ppid="k, pp[k]; for (k in c) print c[k], k}'
cat /proc/1/status | grep -E 'Name|Pid|PPid|Threads|SigCgt|SigIgn'   # 关注 SIGCHLD 是否被捕获/忽略语义
# 2) 确认运行中的 launcher 是否为含 reaper 的构建
ls -l /proc/1/exe; sha256sum /proc/1/exe
docker logs <CONTAINER> 2>&1 | grep -F 'zombie reaper enabled'      # 新 launcher 启动必打印
# 3) 镜像/构建时间与资源余量
docker inspect <CONTAINER> --format '{{.Image}} {{.Created}}'
cat /sys/fs/cgroup/pids.current /sys/fs/cgroup/pids.max
```
判定：若日志无 `zombie reaper enabled` 或 `/proc/1/exe` 哈希不等于含 `39e5823d` 源码构建产物，则支持“旧 launcher 二进制”根因；若日志已打印且哈希为新构建，则转查 reaper 是否被意外停止/阻塞（检查容器异常重启历史、launcher 日志 panic、`SigCgt` 与 `strace -f -e wait4,rt_sigaction` 在测试环境复现），不要先直接改代码。

### 4.1.1 本容器实机只读核查记录（2026-12-22）

北京时间 2026-12-22 03:29:49 复核，实际运行的 PID 1 为 `/opt/lwt/bin/lwt-launcher`。

| 项目 | 实测结果 |
| --- | --- |
| PID 1 启动 | 2026-12-20 01:27:39，早于修复提交约 12 小时 |
| 运行文件和磁盘入口 SHA-256 | 均为 `f5de13166b33005473ba1fdca8c83778cccc78a5abd73c20e722da005a280919` |
| `SIGCHLD orphan zombie reaper enabled` | 两个文件均未匹配，grep 返回 1 |
| PPID 为 1 的僵尸 | 用户快照 2916，复采 2933，再次采样 2934 |
| cgroup 任务数 | 3594 / 9472，采样时余量 5878，含线程，不能据此预测耗尽日期 |

启动时间和特征缺失共同支持旧版判断，哈希相同说明当前入口文件也未更新。尚未精确定位旧版提交。以下命令供复核，docker 命令在宿主执行。
```bash
readlink /proc/1/exe
sha256sum /proc/1/exe /opt/lwt/bin/lwt-launcher        # 两者应一致；再对照本次构建产物
grep -a -c -F 'running as PID 1; SIGCHLD orphan zombie reaper enabled' /proc/1/exe
docker logs <CONTAINER> 2>&1 | grep -F 'zombie reaper enabled'   # 启动首行/日志轮转边界
ps -p 1 -o pid,ppid,stat,lstart,etime,comm,wchan:32
ps -eo stat= | grep -c '^Z'
cat /sys/fs/cgroup/pids.current /sys/fs/cgroup/pids.max
docker inspect <CONTAINER> --format '{{.Image}} {{.Created}}'
```

**重启是否足够的判定矩阵**：
| 指纹结果 | 判定 | `docker restart` 是否足够 | 推荐动作 |
| :--- | :--- | :--- | :--- |
| `/proc/1/exe` 无 reaper 字符串，或哈希对应 `39e5823d` 之前的构建 | 旧版 launcher，**无回收器** | **不足**。restart 仍使用容器原镜像 ID 与同一旧入口二进制，只会临时清空存量 Z，之后继续累积 | 用包含 `39e5823d`（建议当前 HEAD，含 `22efbfd` watchdog 修复）的源码**重建基础镜像并重建容器**；HotBundle/ReleaseBundle/SelfUpdate 不能替换 PID 1 |
| 二进制含 reaper、`/proc/1/exe` 与磁盘/镜像一致、启动日志有 `zombie reaper enabled`，但 Z 仍增长 | 新版运行时回收异常（或启动后 SIGCHLD/wait4 被阻塞、进程非 PID 1 等需排除） | **不足**。restart 仅清除当前存量，若缺陷未修会复发 | 保留现场（`wchan`、`/proc/1/status` 的 `SigCgt/Threads`、launcher 日志、`strace -f -e wait4,rt_sigaction` 于测试环境复现），按缺陷修复；紧急时可先重建容器缓解并持续监控 |
| 二进制含 reaper，但日志无启用行 | 需区分日志丢失/轮转与未启用 reaper（`os.Getpid()==1`）；结合 `lstart`、`docker inspect` 创建时间与日志确认 | 未定性前不可依赖 restart | 先补齐日志与 `SigCgt`、进程启动时间证据；若确认新二进制且确为 PID 1 仍无日志，按运行时异常分支处理 |
| 运行中 PID 1 确为旧二进制，但宿主镜像/容器已更新为含 reaper 的新入口（需哈希/镜像 ID 证明） | 运行进程落后于镜像更新 | **仅在此情形有意义**：必须让新 PID 1 从新镜像启动；注意 `docker restart` 不会切换既有容器的镜像 ID，通常仍需按新镜像重建容器 | 按新镜像重建容器并验收；验收前保留旧镜像回滚标签 |

要点：2934 个僵尸只能通过其父进程 PID 1 `wait()` 或 PID 1 退出（容器停止/重建）释放；`SIGKILL` 无效。容器重建会随旧 PID 1 退出清空历史僵尸，但是否不再累积取决于新 PID 1 二进制是否含可用 reaper。若 `pids.current` 已逼近 `pids.max`，应优先安排重建窗口，避免 `fork` 失败导致插件/健康检查/回滚无法拉起新进程。

### 4.2 应急止损
1. 不要对僵尸执行 `kill -9`（无效）；不要只 `docker restart` 期待修复旧镜像（同容器仍加载原镜像入口二进制，只临时清空存量且会继续累积）；也不要误用 HotBundle / ReleaseBundle / SelfUpdate 替代 PID 1 底座更新。如本容器实测已确认二进制含 reaper 而僵尸仍增长，则先按 §4.1.1 异常分支留证，不做无证据的反复重启。
2. **推荐路径（含旧版 launcher 的情形）**：用包含当前 `tools/lwt-launcher`（含 `39e5823d`，建议 HEAD `6ef2241` 含 `22efbfd` watchdog 修复）的源码**重建基础镜像并重建容器**（本容器路径 `/opt/lwt/bin` 对应 `Dockerfile.dev` / `Dockerfile.prodfordev`，正式生产为 `Dockerfile`），走正式基础镜像更新流程（如 `deploy-remote.ps1 -Mode ... -Source Direct`；按环境与节点选择）。**安全实施顺序**：先由宿主/另一节点只读记录旧镜像 ID、入口哈希、Z 与 pids 余量并备份 DB；在宿主或跨节点完成新镜像构建并校验新入口含 reaper 字符串；再从宿主侧切换重建容器，保留数据卷与端口配置；切换后按 §4.3 验收。若 Agent 运行在目标容器内，属于会重建自身容器的场景，严禁同步执行 `docker stop/rm` 自身，应由宿主侧脱离会话执行（或操作另一节点如 pfd71），遵守自宿主防自杀红线（`AGENTS.md` §6.3）。若主控确认仅是“镜像已是新版但运行容器是旧 PID 1”，也需按新镜像重建容器，单纯 restart 不切换既有容器镜像 ID。
3. HotBundle / ReleaseBundle / SelfUpdate 不能替换运行中 PID 1 二进制，不能解决本次僵尸存量；容器重建后原有僵尸随旧 PID 1 退出而消失，持久化卷 `/app/data` 保留（按需确认既有 DB/配置快照流程）。
4. 若 PID 即将耗尽且无法立即重建，优先停止非必要新任务/插件以减缓增长；不可依赖回收僵尸本身。

### 4.3 验收与回滚
- 验收（建议先在 Dev/ProdForDev 验证；本次只读核查未执行任何切换）：
  1. `readlink /proc/1/exe` 指向预期入口（`/opt/lwt/bin/lwt-launcher` 或 `/usr/local/bin/lwt-launcher`）；`sha256sum /proc/1/exe` 与镜像内入口/本次构建产物一致；`grep -a -F 'running as PID 1; SIGCHLD orphan zombie reaper enabled' /proc/1/exe` 命中；`docker logs` 启动行出现 `running as PID 1; SIGCHLD orphan zombie reaper enabled`；`ps -p 1 -o lstart` 为本次重建时间。
  2. 重建后僵尸数立即为 0；记录 `/sys/fs/cgroup/pids.current` 与 `pids.max` 余量；在测试窗口制造无害孤儿（如 `sh -c '(sleep 0.1) & exit 0'`）并等待 >5s，确认无新增 `PPID=1` 的 `Z`；持续观察 24h 正常负载下 `Z` 计数不单调增长。
  3. regression：`go test ./...`（`tools/lwt-launcher`，含 `TestChildReaper_ReapsOrphansAndPreservesSupervisedExitCode`）；Dev 环境验证 HotBundle/SelfUpdate 切链、退出码 42/43 正常激活与自动回滚、`/health` 200、插件与 PTY 终端正常。
- 回滚：保留上一稳定镜像标签/镜像 ID（如 `linuxwebtool:previous`/旧版本记录）与 DB 快照。若新 launcher 出现切链/信号/健康检查问题，恢复旧镜像并**重建容器**（仅 restart 不切换既有容器镜像）；注意若旧镜像无 reaper，会恢复僵尸累积风险，只能作为短时兜底并同步继续修复或评估临时 tini。launcher 本身不改变数据格式，回滚不改写数据卷。

### 4.4 长期改进建议
1. **让 PID 1 版本可观测**：启动日志/`/api/SelfUpdate/status` 增加 launcher 构建标识与 `reaperEnabled`、`reapedOrphans` 周期日志或计数；对缺失 reaper 的 PID 1 给出告警（当前 `reapedOrphans` 仅内部原子变量，无外部观测）。
2. **增加监控**：采集容器内 `Z` 进程数与 `pids.current/pids.max`，阈值告警；验证长期趋势而非仅瞬时值。
3. **补全升级契约**：明确标注自更新/HotBundle 不更新 `lwt-launcher`；发布包内虽含 `bundle/bin/lwt-launcher`，建议要么在文档/清单中注明仅供独立部署、要么移除歧义，避免误以为 ReleaseBundle 可修复 PID 1；CI 增加镜像内 launcher 是否包含 reaper 的构建检查，以及孤儿回收端到端烟测（`PR_SET_CHILD_SUBREAPER` 或真实 PID 1 场景）。
4. **源头治理**：排查高频派生进程的插件/终端/工具链（shell、node、dotnet 构建服务等）是否遗留未等待子进程或异常杀父进程；PID 1 reaper 是兜底而非替代正确的子进程生命周期管理。
5. **平台化决策**：统一规定容器 PID 1 方案——推荐继续由 `lwt-launcher` 作为 PID 1 并启用单一 wait4 reaper；若引入其他入口/多进程编排，则统一使用 tini/`--init` 并保证 launcher 不重复启用 wait4(-1)。避免两套回收器叠加或均缺失。

## 5. 参考出处

- 仓库：`tools/lwt-launcher/reaper_unix.go:19-110`；`tools/lwt-launcher/reaper_linux_test.go:13-58`；`tools/lwt-launcher/main.go:808-834,1085-1092`；`tools/lwt-launcher/reaper_other.go`。
- 镜像/部署：`Dockerfile:136-146,196-201,237`；`Dockerfile.dev:74-85,140-158`；`Dockerfile.prodfordev:142-154,211-229`；`.github/workflows/release-bundle.yml:120-143`；`scripts/hot-update-bundle.mjs:302-305`；`AGENTS.md:47,50,174`；`docs/self-update-and-in-container-upgrade-architecture-plan.md:154-160`。
- 提交：`39e5823d`（2026-12-20 13:22:53 +0800，新增 Unix child reaper 与测试）；当前 HEAD `6ef2241`（2026-12-22）。
- 标准语义：Linux `wait(2)`（父进程须 `wait` 回收退出子进程；仅显式 `SIG_IGN` 的 `SIGCHLD` 会阻止生成僵尸，默认忽略动作仍产生僵尸）、`signal(7)`、`prctl(2)` 的 `PR_SET_CHILD_SUBREAPER`；Docker `--init` 使用 tini 作为 PID 1 回收僵尸并转发信号。上述为通用内核/容器语义，未在本会话联网抓取页面。
- 现场数据来自用户初始快照和两次容器内只读复采，未读取宿主镜像元数据或历史启动日志。
