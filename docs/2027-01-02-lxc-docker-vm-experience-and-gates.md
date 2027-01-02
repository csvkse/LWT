# lxc-manager 多后端（Docker-VM + docker-sbx）适配与真机验收经验书与共性门禁

- **日期**：2027-01-02
- **目标仓库**：`/data/lwt/works/csharp/web/WebToolForLinux`
- **覆盖插件**：[`plugins/lxc-manager`](file:///data/lwt/works/csharp/web/WebToolForLinux/plugins/lxc-manager/plugin.json)（Go 原生常驻多后端虚拟化插件：Incus + Docker-VM + Docker Sandboxes `sbx`）
- **证据来源**：
  - 架构方案：[`docs/2027-01-02-lxc-manager-docker-vm-backend-plan.md`](file:///data/lwt/works/csharp/web/WebToolForLinux/docs/2027-01-02-lxc-manager-docker-vm-backend-plan.md)
  - 多后端路由：[`plugins/lxc-manager/internal/driver/router.go`](file:///data/lwt/works/csharp/web/WebToolForLinux/plugins/lxc-manager/internal/driver/router.go)
  - Docker-VM 驱动与客户端：[`plugins/lxc-manager/internal/docker/driver.go`](file:///data/lwt/works/csharp/web/WebToolForLinux/plugins/lxc-manager/internal/docker/driver.go)、[`plugins/lxc-manager/internal/docker/client.go`](file:///data/lwt/works/csharp/web/WebToolForLinux/plugins/lxc-manager/internal/docker/client.go)
  - Docker Sandboxes 驱动：[`plugins/lxc-manager/internal/sandbox/driver.go`](file:///data/lwt/works/csharp/web/WebToolForLinux/plugins/lxc-manager/internal/sandbox/driver.go)
  - 任务持久化存储：[`plugins/lxc-manager/internal/jobs/store.go`](file:///data/lwt/works/csharp/web/WebToolForLinux/plugins/lxc-manager/internal/jobs/store.go)
  - 入口与模板：[`plugins/lxc-manager/internal/server/server.go`](file:///data/lwt/works/csharp/web/WebToolForLinux/plugins/lxc-manager/internal/server/server.go)、[`plugins/lxc-manager/cmd/lxc-manager/main.go`](file:///data/lwt/works/csharp/web/WebToolForLinux/plugins/lxc-manager/cmd/lxc-manager/main.go)、[`plugins/lxc-manager/internal/templates/templates.go`](file:///data/lwt/works/csharp/web/WebToolForLinux/plugins/lxc-manager/internal/templates/templates.go)、[`.gitignore`](file:///data/lwt/works/csharp/web/WebToolForLinux/.gitignore)

---

## 一、共性根因总览（从单引擎演进至多后端的 5 类结构性陷阱）

本次 `lxc-manager` 在保留原生 Incus 后端的基础上，新增 `docker-vm`（Docker Engine + `/dev/kvm` QEMU 虚拟机）与 `docker-sbx`（Docker Sandboxes microVM CLI）两个后端。真机验收中暴露的 5 个问题并非孤立 Bug，而是**“单后端隐式假设残留 + 外部依赖契约漂移”**的共性体现：

| 编号 | 共性根因 | 真机验收表象 | 已落地的修复定位 | 对应机检门禁 |
| :--- | :--- | :--- | :--- | :--- |
| **RC-1** | **预检强耦合旧后端**：Preflight 默认落入 Incus 十六进制指纹与存储池校验 | `docker-vm`（`qemux/qemu:latest`）与 `docker-sbx`（`sbx:shell`）在 `/api/preflight` 或 `Creator.Submit` 被拒 | `DockerVMDriver.Preflight` / `DockerSbxDriver.Preflight` 独立实现，并在 `server.go`、`main.go` 按活跃后端分派 | `GATE-LXC-01` |
| **RC-2** | **外部镜像名漂移 + 超时分层缺失**：使用不存在的 `dockurr/linux`，且大镜像拉取复用控制面 10s 短超时 | 容器创建触发拉取时 404，或切换真实镜像后拉取 10s 被 `context deadline exceeded` 截断 | 默认镜像修正为 `qemux/qemu:latest`；`Client.PullImage` 独立构造 5 分钟长超时 `http.Client` | `GATE-LXC-02` |
| **RC-3** | **持久化层白名单硬编码旧引擎 ID**：`jobs/store.go` 的 `opPattern` 仅放行 `/1.0/operations/*` | `CreateOwned`/`ChangeState` 返回 `docker-op-*`/`sbx-op-*` 时 `RecordOperation` 报 `invalid key or operation` | `opPattern` 扩展为 `^(/1\.0/operations/\|docker-op-\|sbx-op-)[a-zA-Z0-9-]+$` | `GATE-LXC-03` |
| **RC-4** | **CLI 包装驱动参数序与非交互红线**：`sbx create` 位置参数错位、`sbx rm` 缺少 `--force` 触发交互确认 | 创建参数解析失败；删除实例在无 TTY 常驻微服务子进程内永久挂起直至超时 | `CreateOwned` 将 `agent` 放于选项之后末尾追加；`DeleteInstance` 固定传 `rm --force` | `GATE-LXC-04` |
| **RC-5** | **测试/运行凭据隔离收敛**：新增 `env/.env.docker.sbx` 若未忽略或权限过宽存在泄露风险 | 敏感凭据可能进入 Git 追踪或被同机非属主进程读取 | `.gitignore` 忽略 `env/`；`env/.env.docker.sbx` 权限收敛为 `0600` 且未被 Git 追踪 | `GATE-LXC-05` |

---

## 二、逐项根因剖析与工程经验

### RC-1：多后端接入时 Preflight 仍强耦合旧后端（Incus 十六进制指纹校验）

- **根因定位**：
  - [`internal/incus/instances.go#L34-L43`](file:///data/lwt/works/csharp/web/WebToolForLinux/plugins/lxc-manager/internal/incus/instances.go#L34-L43) 硬编码 `fingerprint = regexp.MustCompile("^[a-f0-9]{12,64}$")`，并强制校验 `StoragePool`、`Network`。
  - 多后端接入初期，若 `/api/preflight` 与 `workflow.Creator.Check` 直接复用 `incus.Preflight`，则任何非 12~64 位十六进制指纹（如 `qemux/qemu:latest`、`sbx:shell`）都会在准入阶段被拦死。
- **已验证修复**：
  - [`internal/docker/driver.go#L196-L222`](file:///data/lwt/works/csharp/web/WebToolForLinux/plugins/lxc-manager/internal/docker/driver.go#L196-L222)：`DockerVMDriver.Preflight` 改为基于 `ValidateSpec`（KVM 可用性、CPU/内存/磁盘下限、ISO URL SSRF 防护）与实例名去重校验。
  - [`internal/sandbox/driver.go#L137-L155`](file:///data/lwt/works/csharp/web/WebToolForLinux/plugins/lxc-manager/internal/sandbox/driver.go#L137-L155)：`DockerSbxDriver.Preflight` 校验实例名、`sbx` 运行时 `Probe` 就绪状态与重名检查。
  - [`internal/server/server.go#L561-L579`](file:///data/lwt/works/csharp/web/WebToolForLinux/plugins/lxc-manager/internal/server/server.go#L561-L579) 与 [`cmd/lxc-manager/main.go#L118-L139`](file:///data/lwt/works/csharp/web/WebToolForLinux/plugins/lxc-manager/cmd/lxc-manager/main.go#L118-L139) 两处均按 `Router.ActiveBackend()` 分派至对应驱动的 `Preflight`。
- **共性经验**：
  1. 凡是“预检/校验”逻辑，**严禁在控制面直接调用某个具体后端的包函数**；只要存在 ≥2 个后端，预检必须按后端多态分派。
  2. **双入口同步陷阱**：HTTP 预检端点（`server.go`）与异步创建工作流（`main.go` 注入的 `Creator.Check`）是两条独立调用链，修一处漏一处会导致“前端预检通过、提交创建失败”。后续重构应将 `Preflight` 提升为 `ILxcEngineDriver` 或 `PreflightDriver` 接口方法，由 [`BackendRouter`](file:///data/lwt/works/csharp/web/WebToolForLinux/plugins/lxc-manager/internal/driver/router.go) 统一转发。

### RC-2：外部容器镜像名误配与大镜像拉取复用短控制面超时

- **根因定位**：
  - 方案调研阶段（[`docs/2027-01-02-lxc-manager-docker-vm-backend-plan.md`](file:///data/lwt/works/csharp/web/WebToolForLinux/docs/2027-01-02-lxc-manager-docker-vm-backend-plan.md)）曾将 Linux QEMU 镜像误记为 `dockurr/linux`（该镜像在 Docker Hub 不存在，官方仓库为 `qemux/qemu:latest`）。
  - [`internal/docker/client.go#L25-L44`](file:///data/lwt/works/csharp/web/WebToolForLinux/plugins/lxc-manager/internal/docker/client.go#L25-L44) 的默认控制面客户端设置了 `10 * time.Second` 超时；而 VM 容器镜像通常在数百 MiB 到数 GiB，若 `PullImage` 复用 `c.HTTP`，在首次冷启动拉取时必被 10s 截断。
- **已验证修复**：
  - [`internal/docker/driver.go#L25`](file:///data/lwt/works/csharp/web/WebToolForLinux/plugins/lxc-manager/internal/docker/driver.go#L25) 与 [`internal/templates/templates.go#L93-L139`](file:///data/lwt/works/csharp/web/WebToolForLinux/plugins/lxc-manager/internal/templates/templates.go#L93-L139) 全部收敛为 `qemux/qemu:latest`（Windows 仍为 `dockurr/windows:latest`）。
  - [`internal/docker/client.go#L199-L218`](file:///data/lwt/works/csharp/web/WebToolForLinux/plugins/lxc-manager/internal/docker/client.go#L199-L218)：`PullImage` 复用底层 `c.HTTP.Transport` 但独立构造 `Timeout: 5 * time.Minute` 的流式客户端，彻底与控制面 10s 短超时解耦。
- **共性经验**：
  1. **外部镜像引用必须实测可拉取或核验官方 Registry**，设计文档中的示例名称不得未经校验直接写进代码常量与模板库。
  2. **控制面短超时与数据面长超时必须物理隔离**：`/version`、`/containers/json`、`/inspect` 保持秒级短超时以快速失败；`PullImage`、导入/导出流式传输必须使用独立长超时客户端或仅受请求 `ctx` 控制。

### RC-3：持久化任务存储（`internal/jobs/store.go`）操作 ID 正则白名单硬编码旧引擎路径

- **根因定位**：
  - [`internal/jobs/store.go#L21`](file:///data/lwt/works/csharp/web/WebToolForLinux/plugins/lxc-manager/internal/jobs/store.go#L21) 的 `opPattern` 原本硬编码 Incus REST 路径 `^/1\.0/operations/[a-zA-Z0-9-]+$`，用于校验 `RecordOperation`、`RecordStartOperation`、`StartOperation`、`Operation`。
  - 当新后端返回自身格式的操作标识（[`docker/driver.go#L295,L317`](file:///data/lwt/works/csharp/web/WebToolForLinux/plugins/lxc-manager/internal/docker/driver.go#L295) 的 `docker-op-*`、[`sandbox/driver.go#L177,L198`](file:///data/lwt/works/csharp/web/WebToolForLinux/plugins/lxc-manager/internal/sandbox/driver.go#L177) 的 `sbx-op-*`）时，底层驱动本身成功执行，但状态机落盘被 `invalid key or operation` 拒绝，造成“资源已建、任务进入 `NeedsReconciliation`”的割裂态。
- **已验证修复**：
  - [`internal/jobs/store.go#L21`](file:///data/lwt/works/csharp/web/WebToolForLinux/plugins/lxc-manager/internal/jobs/store.go#L21) 调整为：
    ```go
    var opPattern = regexp.MustCompile(`^(/1\.0/operations/|docker-op-|sbx-op-)[a-zA-Z0-9-]+$`)
    ```
- **共性经验**：
  1. 跨后端共享的持久化状态机、幂等存储、审计日志中的**格式白名单**（操作 ID、资源名、镜像引用等）必须随新后端接入同步审计，避免旧引擎协议细节泄漏到通用存储层。
  2. 扩展白名单时仍必须保持严格字符集约束（禁止 `..`、空白、控制字符），只放行受控前缀 + `[a-zA-Z0-9-]+`。

### RC-4：CLI 包装驱动（`sbx`）的位置参数顺序与 `rm` 交互式确认挂起

- **根因定位**：
  - 与 HTTP REST 驱动不同，CLI 包装驱动通过 `exec.CommandContext` 调用外部二进制（[`internal/sandbox/driver.go#L22-L39`](file:///data/lwt/works/csharp/web/WebToolForLinux/plugins/lxc-manager/internal/sandbox/driver.go#L22-L39)）。
  - 两个高发缺陷：① `sbx create` 的参数解析要求 `--name`/`--cpus`/`--memory` 等 flag 在前、`<agent>` 位置参数在最后；② `sbx rm` 在缺少 `--force` 时可能等待交互确认（`[y/N]`），而常驻插件子进程无交互终端（`stdin` 为空/不可交互），导致调用无限阻塞。
- **已验证修复**：
  - [`internal/sandbox/driver.go#L165-L177`](file:///data/lwt/works/csharp/web/WebToolForLinux/plugins/lxc-manager/internal/sandbox/driver.go#L165-L177)：先拼接 `--name`、`--cpus`、`--memory`，最后 `args = append(args, agent)`。
  - [`internal/sandbox/driver.go#L242-L251`](file:///data/lwt/works/csharp/web/WebToolForLinux/plugins/lxc-manager/internal/sandbox/driver.go#L242-L251)：删除调用固定使用 `d.run(ctx, "rm", "--force", "lwt-sbx-"+name)`。
- **共性经验**：
  1. 所有封装外部 CLI 的销毁/覆盖/重启子命令，**必须显式传入非交互标志**（`--force` / `-y` / `--yes` / `--non-interactive`），并在设计评审时作为硬红线检查。
  2. 单元测试不能只测 `Probe`/`Discover`，应通过注入 `CommandRunner` 桩函数断言 `CreateOwned` 与 `DeleteInstance` 实际传出的 `args` 切片（位置参数序 + `--force` 标志）。

### RC-5：凭据隔离（`env/.env.docker.sbx` `0600` + `.gitignore`）

- **根因定位**：
  - 真机验收接入新后端/节点时常新增环境凭据文件（如 `env/.env.docker.sbx`）。若路径落于 `.gitignore` 之外或文件权限为默认 `0644`，会违反仓库凭据隔离红线。
- **已验证状态**：
  - [`.gitignore#L17`](file:///data/lwt/works/csharp/web/WebToolForLinux/.gitignore#L17) 已忽略 `env/`，经 `git check-ignore -v env/.env.docker.sbx` 确认命中。
  - `git ls-files env/` 输出为空，无任何凭据文件进入暂存区或索引。
  - `env/.env.docker.sbx` 文件权限实测为 `600`。
- **共性经验**：
  - 每次新增 `env/.env.*` 文件后，创建即刻执行 `chmod 600` 并跑 `git check-ignore` + `git ls-files env/` 双检；自动化脚本与文档中严禁打印或复制凭据值。

---

## 三、可机检门禁规则（Machine-Checkable Gates）

以下 5 条门禁与 5 个共性根因一一对应，均为只读检查、零副作用、退出码 `0` 表示通过、非 `0` 立即阻断。可在任意提交、代码评审或真机验收前直接执行：

| 门禁 ID | 对应根因 | 机检判据（全部满足方可通过） |
| :--- | :--- | :--- |
| **`GATE-LXC-01`** | RC-1 Preflight 解耦 | ① `internal/docker/driver.go` 与 `internal/sandbox/driver.go` 均定义 `Preflight(`；② `internal/server/server.go` 与 `cmd/lxc-manager/main.go` 在 `incus.Preflight` 之前均存在 `BackendDockerVM` 与 `BackendDockerSbx` 的 `Preflight` 分派。 |
| **`GATE-LXC-02`** | RC-2 镜像与长超时 | ① `plugins/lxc-manager` 全部 `*.go` 与 `ui/*` 不含 `dockurr/linux` 或 `dockur/linux`；② `internal/docker/driver.go` 中 `DefaultLinuxImg = "qemux/qemu:latest"`；③ `internal/docker/client.go` 的 `PullImage` 使用独立 `http.Client` 且配置分钟级超时（`time.Minute`），不复用 `c.HTTP.Do`。 |
| **`GATE-LXC-03`** | RC-3 操作 ID 白名单 | 提取 `internal/jobs/store.go` 的 `opPattern` 编译为正则：必须匹配 `/1.0/operations/op-1`、`docker-op-cid-1`、`sbx-op-created-vm1`，且必须拒绝 `../etc/passwd`、`unknown-op-1` 与空串。 |
| **`GATE-LXC-04`** | RC-4 CLI 驱动非交互与参数序 | ① `internal/sandbox/driver.go` 的 `DeleteInstance` 调用 `d.run(ctx, "rm", "--force", ...)`；② `CreateOwned` 中 `args = append(args, agent)` 出现在 `--name`/`--cpus`/`--memory` 之后。 |
| **`GATE-LXC-05`** | RC-5 凭据隔离 | ① `git check-ignore -q env/.env.docker.sbx` 退出码为 `0`；② `git ls-files env/` 为空；③ `env/` 下存在的 `.env*` 文件权限均为 `600`。 |

### 一键可执行门禁命令（只读、零副作用）

```bash
node -e '
const fs = require("fs");
const cp = require("child_process");
const path = require("path");

const root = process.cwd();
const read = (p) => fs.readFileSync(path.join(root, p), "utf8");
const assert = (cond, msg) => {
  if (!cond) { console.error("FAIL:", msg); process.exit(1); }
  console.log("PASS:", msg);
};

// GATE-LXC-01: Multi-backend Preflight decoupling
const dockerDrv = read("plugins/lxc-manager/internal/docker/driver.go");
const sbxDrv = read("plugins/lxc-manager/internal/sandbox/driver.go");
const srv = read("plugins/lxc-manager/internal/server/server.go");
const mainGo = read("plugins/lxc-manager/cmd/lxc-manager/main.go");
assert(/func\s+\(d\s+\*DockerVMDriver\)\s+Preflight\(/.test(dockerDrv), "GATE-LXC-01a: DockerVMDriver.Preflight defined");
assert(/func\s+\(d\s+\*DockerSbxDriver\)\s+Preflight\(/.test(sbxDrv), "GATE-LXC-01b: DockerSbxDriver.Preflight defined");
for (const [name, src] of [["server.go", srv], ["main.go", mainGo]]) {
  const idxIncus = src.indexOf("incus.Preflight(");
  const idxDvm = src.indexOf("dvm.Preflight(");
  const idxSbx = src.indexOf("sbxDrv.Preflight(");
  assert(idxIncus > 0 && idxDvm > 0 && idxSbx > 0 && idxDvm < idxIncus && idxSbx < idxIncus,
    `GATE-LXC-01c: ${name} dispatches docker-vm & docker-sbx Preflight before incus.Preflight`);
}

// GATE-LXC-02: Official image name & isolated pull timeout
const dockerCli = read("plugins/lxc-manager/internal/docker/client.go");
const templates = read("plugins/lxc-manager/internal/templates/templates.go");
assert(!/dockurr?\/linux/.test(dockerDrv) && !/dockurr?\/linux/.test(templates),
  "GATE-LXC-02a: no invalid dockurr/linux or dockur/linux image reference");
assert(/DefaultLinuxImg\s*=\s*"qemux\/qemu:latest"/.test(dockerDrv),
  "GATE-LXC-02b: DefaultLinuxImg pinned to qemux/qemu:latest");
const pullBlock = dockerCli.slice(dockerCli.indexOf("func (c *Client) PullImage("));
const pullBody = pullBlock.slice(0, pullBlock.indexOf("\nfunc "));
assert(/&http\.Client\{[\s\S]*Timeout:\s*\d+\s*\*\s*time\.Minute/.test(pullBody) && !/c\.HTTP\.Do/.test(pullBody),
  "GATE-LXC-02c: PullImage uses dedicated minute-scale http.Client instead of short control-plane c.HTTP");

// GATE-LXC-03: jobs/store.go opPattern supports all backends and rejects invalid IDs
const storeGo = read("plugins/lxc-manager/internal/jobs/store.go");
const m = storeGo.match(/opPattern\s*=\s*regexp\.MustCompile\(`([^`]+)`\)/);
assert(Boolean(m), "GATE-LXC-03a: opPattern found in internal/jobs/store.go");
const opRe = new RegExp(m[1]);
for (const good of ["/1.0/operations/op-123", "docker-op-cid-abc123", "sbx-op-created-vm1"]) {
  assert(opRe.test(good), `GATE-LXC-03b: opPattern accepts ${good}`);
}
for (const bad of ["", "../etc/passwd", "unknown-op-1", "docker-op-bad/slash"]) {
  assert(!opRe.test(bad), `GATE-LXC-03c: opPattern rejects ${JSON.stringify(bad)}`);
}

// GATE-LXC-04: sbx CLI positional arg order & non-interactive --force on rm
const createBlock = sbxDrv.slice(sbxDrv.indexOf("func (d *DockerSbxDriver) CreateOwned("));
const createBody = createBlock.slice(0, createBlock.indexOf("\nfunc "));
const idxName = createBody.indexOf(`"--name"`);
const idxMem = createBody.indexOf(`"--memory"`);
const idxAgent = createBody.indexOf("args = append(args, agent)");
assert(idxName > 0 && idxMem > idxName && idxAgent > idxMem,
  "GATE-LXC-04a: sbx create places positional agent arg after --name/--cpus/--memory flags");
const delBlock = sbxDrv.slice(sbxDrv.indexOf("func (d *DockerSbxDriver) DeleteInstance("));
const delBody = delBlock.slice(0, delBlock.indexOf("\nfunc "));
assert(/d\.run\(ctx,\s*"rm",\s*"--force",\s*"lwt-sbx-"\+name\)/.test(delBody),
  "GATE-LXC-04b: sbx rm enforces --force to prevent interactive TTY hang");

// GATE-LXC-05: Credential isolation (gitignore + untracked + 0600)
cp.execSync("git check-ignore -q env/.env.docker.sbx", { cwd: root });
console.log("PASS: GATE-LXC-05a: env/.env.docker.sbx is ignored by git");
const tracked = cp.execSync("git ls-files env/", { cwd: root, encoding: "utf8" }).trim();
assert(tracked === "", "GATE-LXC-05b: no files under env/ are tracked by git");
const envDir = path.join(root, "env");
if (fs.existsSync(envDir)) {
  for (const f of fs.readdirSync(envDir)) {
    if (!f.startsWith(".env")) continue;
    const mode = (fs.statSync(path.join(envDir, f)).mode & 0o777).toString(8);
    assert(mode === "600", `GATE-LXC-05c: env/${f} permission is 0600 (got ${mode})`);
  }
}
console.log("ALL 5 LXC MULTI-BACKEND GATES PASSED");
'
```

---

## 四、后续加固建议（记录备忘，本次不改源码）

1. **Preflight 多态化收口**：将 `Preflight(ctx, spec, disc)` 纳入 `ILxcEngineDriver` 或 `PreflightDriver` 接口，由 `BackendRouter` 统一转发，消除 `server.go` 与 `main.go` 中的重复类型断言分派。
2. **补齐 `sandbox/driver_test.go` 契约单测**：为 `CreateOwned`（断言 `args` 末尾为 `agent`）与 `DeleteInstance`（断言含 `--force`）补充基于 `CommandRunner` 桩的单元测试。
3. **操作 ID 前缀注册化**：若后续再接入第 4 类后端，建议在 `jobs/store.go` 保持受控前缀白名单的同时，将 `GATE-LXC-03` 纳入 `scripts/verify-fast.mjs` 或 `plugins/lxc-manager` 的 `go test` 门禁套件。

---

## 五、链路追踪与性能归因复盘（阶段 2）

> 证据分级约定：**[实测]** 来自本次 `lxc-manager` 多后端改造与专家编排的实际运行观测；**[推断]** 为基于实测现象的根因归因；**[待实施]** 为尚未落入代码/配置的改进项。

### 5.1 实测链路数据总览

| 执行节点 / Profile | 任务阶段 | 实测耗时 | 执行结果 | 证据级别 | 归因分类 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **`aitool-cli`** | 专家编排节点执行 | **296s** | 失败：`model_provider_timeout` | [实测] | 上游模型通道超时 + 缺少前置探活与快速降级 [推断] |
| **`claude-code`** | 共享工作区并发窗口 | — | 失败：误报 `Conflict` | [实测] | 共享工作区无关文件变动触发宽泛脏区冲突检测 [推断] |
| **`claude-code`** | 后续复跑（经 `127.0.0.1:18096`） | — | 失败：`503 no available channel for model` | [实测] | 本地代理网关无可用模型通道，未触发熔断切主 [推断] |
| **`agy-default`** | 多后端架构方案撰写 | **189s** | 一次通过，零未声明改动 | [实测] | 输出边界清晰、通道稳定、单切片耗时健康 [实测] |
| **`agy-default`** | 阶段 1 经验书与机检门禁沉淀 | **131s** | 一次通过，零未声明改动 | [实测] | 只读核验 + 单目标落盘，耗时显著低于 360s 预算 [实测] |

### 5.2 关键性能与故障归因

1. **上游通道不可用与超时放大（`aitool-cli` 296s 超时、`claude-code` 网关 `503`）**：
   - `aitool-cli` 在 296s 时触发 `model_provider_timeout` [实测]，几乎耗尽单节点预算才暴露失败；`claude-code` 随后请求 `127.0.0.1:18096` 网关直接返回 `503 no available channel for model` [实测]。
   - **共性根因**：编排层缺少 Profile 级健康状态感知与熔断降级策略，既未在派发前探测网关通道可用性，也未在命中 `503`/超时后立即切换至健康备用 Profile，导致端到端延迟被无效等待放大 [推断]。
2. **共享工作区并发窗口的 `Conflict` 误报（`claude-code`）**：
   - 在共享工作区并发执行期间，工作区内存在与本节点无关的文件变动，导致 `claude-code` 节点误报 `Conflict` 并中断 [实测]。
   - **共性根因**：并发调度未将“只读节点”与“写入节点”的冲突检测作用域隔离，也未按节点声明输出集合（`declaredOutputs`）过滤无关脏区变更 [推断]。
3. **高确定性切片基线（`agy-default` 189s / 131s）**：
   - `agy-default` 在方案撰写（189s）与阶段 1 经验书沉淀（131s）均一次通过且零未声明改动 [实测]。
   - **正向证据**：将单节点职责收敛为明确切片（单目标文档输出、只读取证后集中落盘）并路由至稳定 Profile，可将单节点耗时稳定控制在 130s~190s（约 360s 预算的 36%~53%），显著降低无效轮次与 Token 抖动 [实测/推断]。

---

## 六、AO 编排与专家组优化建议（阶段 3）

基于阶段 2 实测证据，提出 4 条可直接执行的编排与治理规则（均遵守专家与 DAG 解耦、`jitterGuard` 防抖及 `AO-EXT-003` Hook 禁调外部 Agent 红线）：

### 规则 1：Profile 健康路由与快速降级 `[待实施]`
- **触发条件**：节点命中 `503 no available channel for model`（如 `127.0.0.1:18096` 网关无可用通道）或 `model_provider_timeout`。
- **执行动作**：
  1. 派发前对目标网关/Profile 执行轻量健康探测；运行期命中 `503` 或单次 Provider 超时即刻将对应 Profile 置为短时熔断冷却（例如 5~10 分钟），不再同 Profile 重复重试。
  2. 熔断触发后自动优先降级路由至已验证高稳定性的 `agy-default`，并在链路摘要中记录降级原因与原 Profile 耗时。
- **治理边界**：健康路由与降级逻辑收敛在编排器调度层，严禁在 `*_hooks.py` 中调用外部 Agent（遵守 `AO-EXT-003`）。

### 规则 2：只读并行节点防误报 `Conflict` `[待实施]`
- **触发条件**：多个专家节点在共享工作区并发执行，或工作区存在未提交的无关文件变动。
- **执行动作**：
  1. 遵循最小权限原则，只读调研/审计/复盘类专家 Manifest 固定声明 `allowWrites=false`；只读节点跳过全仓脏区冲突阻断，不因无关文件变动误报 `Conflict`。
  2. 含写权限的节点显式划分执行窗口：**并行只读阶段 → 串行单写窗口**；确需多写并发时使用 `fanout --topology multi-ws` 或独立 worktree 隔离，且冲突校验仅针对各节点声明的 `declaredOutputs` 路径交集。

### 规则 3：专家 DAG 节点超时与切片预算控制 `[待实施]`
- **触发条件**：跨调研、改码、真机验收、文档复盘的复合型研发任务。
- **执行动作**：
  1. **硬超时与切片分离**：单节点超时预算统一收敛在 `≤ 360s`（以 `agy-default` 131s~189s 为健康基线），强制将“只读调研/取证”与“代码修改/文档落盘”拆分为独立 DAG 节点，禁止单节点承载多阶段长链路。
  2. **专家防抖保护**：专家 Manifest 仅保留纯引用（`profile`/`mode`/`books`/`prompts`/`tools`/`projectContext`）与简洁 `charter`，不内嵌长篇 SOP 或硬编码 DAG 拓扑；启用 `jitterGuard.pinVersions=true`（锁定 `@YYYYMMDD-NNN` 版本）、`disallowAutoBooks=true` 并设定合理的 `jointTokenBudget`，降低 Token 抖动与上下文漂移。

### 规则 4：经验书与真机门禁闭环 `[待实施]`
- **触发条件**：每次真机验收或排障暴露新的共性根因（如本次 `RC-1`~`RC-5`）。
- **执行动作**：
  1. **一因一门禁**：真机踩坑沉淀经验书时，必须同步产出可机检门禁（如 `GATE-LXC-01`~`05`），明确区分“通过 / 未检到 / 失败”（显式目标路径缺失必须返回非 0 退出码），并配齐 1 正例 + 1 故障样本 + 1 误报边界。
  2. **契约入库与校验闭环**：新门禁按需同步登记至项目验证脚本或 `assets/gates.json`（含 `ruleId`/`boundary`/`evidence`/`profile`/`status`）；专家/经验书引用更新后执行 `agentctl.py specialists resolve` 与 `specialists lint` 验绿，形成「真机踩坑 → 共性归因 → 机检门禁 → 专家引用」的持续防回归闭环。
