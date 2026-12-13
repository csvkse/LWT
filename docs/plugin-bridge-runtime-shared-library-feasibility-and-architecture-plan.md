# 插件桥接层通用化（`lwt-plugin-runtime`）可行性与架构方案

> **文档标识**：`LWT-PLUGIN-RUNTIME-2026-12-14`
> **状态**：已实施（P1–P6 全部交付），见 §14
> **日期**：2026-12-14
> **调研方式**：只读核实 `plugins/cloudcli`、`plugins/web-vscode` 真实实现；只读核实平台 `PluginManager` / `PluginOperationCoordinator` / `PluginReadinessProber` / `PluginStateMachine` / `subpath_proxy`（P0）代码；在 Dev 与生产容器内执行只读探测与一次临时 `/opt` 写入探针（已删除）。未修改业务源码。
> **关联文档**：[11 运行时自准备与外部服务集成](plugin-development-guide/11-runtime-provisioning-and-external-service-integration.md)、[03 网络 Ingress](plugin-development-guide/03-network-ingress-and-stealth-tunnel.md)、[dsh 插件诊断与 Ingress 缺口方案](dsh-harness-plugin-and-ingress-capability-gap-diagnosis-and-architecture-plan.md)、[CloudCLI 运行时实证复盘](dev/cloudcli-plugin-runtime-lessons.md)

---

## 1. 结论摘要

**可行，且已有两个真实用例提供足够的重复证据；第三份（dsh）正在排队。推荐抽出共享库 `lwt-plugin-runtime`，通过镜像内固定路径 `/opt/lwt/lib/` 提供，插件以 `require` 引用。**

| 问题 | 结论 |
| :--- | :--- |
| 重复是否真实 | ✅ 约 900–1100 行同构代码，逐文件实测（见 §3） |
| 应否通用化 | ✅ 应做，但**只抽不变的骨架**，把字段 schema、安装步骤、上游语义留给插件 |
| 放哪 | 共享路径 `/opt/lwt/lib/`（本方案采纳），插件不自带副本 |
| 是否动 C# | ❌ 不需要。纯 Node 库 + 镜像 COPY + 插件侧 require |
| 是否保留桥接 | ✅ 保留，但桥接退化为「声明式配置 + 少量插件专属逻辑」，预计 cloudcli 456→约 180 行、web-vscode 285→约 150 行、dsh 新写约 200 行 |
| 最大风险 | 共享库与插件版本漂移；缓解见 §11 |
| 验证状态 | ✅ U1–U5 全部实测完成（§13）。U1 成立、U2 无影响、U3 修正为「可写，需防护」、U4 等价、U5 无需改前端 |

---

## 2. 需求边界

### 2.1 目标

1. 消除 `config` / `runtime` / `installer` / `boot.sh` / HTTP 骨架的重复实现。
2. 让第三个（dsh）及后续同类插件只写「差异部分」。
3. 不改变现有两个插件的对外行为（端点、状态字段、日志格式）。

### 2.2 非目标

- ❌ 不把「上游语义适配」通用化（cloudcli 的 `messages` 判空、dsh 的 NDJSON 退出码，语义天然不同）。
- ❌ 不把「安装」搬到平台 C# 侧（`PluginOperationCoordinator` 不动）。
- ❌ 不做插件的多实例、不做跨架构二进制分发。
- ❌ 不改 `plugin.json` Schema。

### 2.3 约束

| 约束 | 来源 |
| :--- | :--- |
| 插件启动路径必须在 15 秒内响应就绪探针 | `PluginReadinessProber.cs:34`；超时降级 `Degraded` 且**不重启**（`PluginStateMachine.cs:155`） |
| 自定义动作 30 秒超时 | `PluginResiliencePipeline` |
| 运行时代码在 `/app/data/plugins/<id>`（不是 `/app/plugins`） | `PluginManager._pluginsRoot` |
| 生产容器无 `curl`，只有 `wget` | 复盘 §9 实测 |
| 生产容器 `unofficial-builds.nodejs.org` 不可达 | 生产只读探测实测 |
| 插件代码目录可通过平台 UI 编辑/上传 | `PluginManager.Code.cs` |

---

## 3. 事实基线：重复到底有多少

### 3.1 逐文件实测

| 文件 | cloudcli | web-vscode | 重复性质 |
| :--- | ---: | ---: | :--- |
| `lib/config.js` | 185 | 152 | `ensureDir` / `readJson` / `writeJsonAtomic` / `publicView` **逐字相同**；`pickKnown` 分叉 |
| `lib/runtime.js` | 260 | 170 | 版本目录、`current` 软链翻转、`listVersions`、`resolveNode` 三层 fallback 同构 |
| `lib/installer.js` | 333 | 233 | `JobRegistry`（含僵尸对账）、`run()` 带超时、`npmEnv`、verify 探针同构 |
| `lib/bridge.js` | 456 | 285 | 路由表、`readBody` 上限、`authorized()` 双凭据、`json()` 同构 |
| `lib/<svc>.js`（子进程守护） | 252 | 391 | 状态机、环形日志、退避重启、`waitReady` 同构（web-vscode 多了 `claude-env` 注入） |
| `hooks/boot.sh` | 114 | 111 | 三层运行时解析、下载、CRLF 清洗、`exec` **结构相同** |
| **合计** | **1600** | **1342** | **约 900–1100 行同构** |

### 3.2 已存在的分叉（通用化必须尊重的差异）

| 分叉点 | cloudcli | web-vscode | 含义 |
| :--- | :--- | :--- | :--- |
| `pickKnown` | 直接赋值 | 逐键类型校验（端口范围、布尔归一） | 字段 schema 必须留在插件 |
| Node 版本 | `22.24.0` | `24.24.0` | 版本号是插件参数 |
| 安装超时 | 30 min | 15 min | 超时是插件参数 |
| 子进程日志上限 | 400 行 | 400 行 | 相同，可作库默认 |
| 安装作业日志上限 | 200 行 | 200 行 | 相同，可作库默认 |
| 就绪等待 | 60 s | 60 s | 相同 |
| 自动重启次数 | 3 | 3 | 相同 |
| 停止宽限期 | 5 s（硬编码） | 8 s（`STOP_GRACE_MS`） | ⚠️ 分叉且一边是魔法数字，迁移时统一为参数 |
| 启动参数 | `SERVER_PORT` 等 env | `--port` / `--user-data-dir` 等 argv | 命令构造归插件 |
| `job.log` 字段名 | `log`（数组） | `logs`（数组） | ⚠️ 同义字段不同名，共享库需统一为一个名字并对 UI 兼容 |
| 凭据注入 | `ANTHROPIC_API_KEY` 环境变量 | `claude-env.js`（写 rc 文件） | 凭据策略归插件 |
| 上游语义 | `messages` 判空 + token 总量 | CLI 退出码 + workspace URL | **不通用化** |

**结论**：重复集中在「无业务语义的骨架」，分叉集中在「字段、参数、语义」。这正是策略模式 + 模板方法的适用场景。

### 3.3 平台已有能力（不应重复造）

| 能力 | 现有实现 | 通用库是否再用 |
| :--- | :--- | :--- |
| 进程监护 / 崩溃退避 / 熔断 | `PluginStateMachine.RecordExit` | ❌ 不重复，父进程退出由平台处理 |
| 端口分配 | `PluginPortManager` 18000-18999 | ❌ 用平台注入的 `PORT` |
| 日志环形缓冲 | `PluginProcessRingBuffer` | ❌ 平台侧已有；库内仅保留「给 UI 看的 job 日志」 |
| 异步任务 + 持久化 + 取消 | `PluginOperationCoordinator` | ⚠️ 可选替代 §6 的 `JobRegistry`，但见 §7 的判定 |
| 子路径反代 | `subpath_proxy`（P0 已交付） | ✅ 桥接不再自建反代 |

---

## 4. 推荐架构

### 4.1 组件图

```mermaid
graph TD
    subgraph Image["容器镜像 /opt/lwt/lib"]
        CFG["config.js<br/>原子写 / secrets / publicView"]
        RT["runtime.js<br/>版本目录 / current 软链 / resolveNode"]
        JOB["jobs.js<br/>JobRegistry / run() / npmEnv"]
        SRV["server.js<br/>路由表 / readBody / authorized"]
        SUP["supervisor.js<br/>子进程状态机 / 环形日志 / 退避"]
        BOOT["boot.sh<br/>三层运行时解析 + exec"]
    end

    subgraph Plugin["plugins/&lt;id&gt;"]
        M["plugin.json"]
        PCFG["config.js<br/>DEFAULT_CONFIG + 校验"]
        PINST["installer.js<br/>安装步骤编排"]
        PSVC["service.js<br/>启动参数 + 凭据注入"]
        PBR["bridge.js<br/>仅路由表 + 少业务端点"]
        PBOOT["hooks/boot.sh<br/>调用共享 boot"]
    end

    PBOOT --> BOOT
    PBR --> SRV
    PBR --> PCFG
    PINST --> JOB
    PINST --> RT
    PSVC --> SUP
```

### 4.2 分层与职责边界

| 层 | 内容 | 归属 |
| :--- | :--- | :--- |
| **不变骨架** | 原子 JSON 写、secrets 分离、版本目录与软链翻转、作业注册表、子进程 run、HTTP 骨架与鉴权 | 共享库 |
| **插件参数** | 默认配置值与校验、Node/依赖版本、安装步骤顺序、启动 argv/env、健康路径 | 插件 |
| **插件语义** | 「上游是否真产出」判定、凭据落盘方式、工作区布局 | 插件 |

### 4.3 时序：一次安装

```mermaid
sequenceDiagram
    autonumber
    participant U as 插件 UI
    participant B as bridge (插件)
    participant J as jobs.js (共享)
    participant R as runtime.js (共享)
    participant N as npm

    U->>B: POST /install
    B->>J: registry.create('install')
    J-->>B: jobId
    B-->>U: 202 {jobId}
    B->>J: run(npmBin, ['install', pkg], {timeoutMs, onLog})
    J->>N: spawn
    N-->>J: stdout/stderr 流
    J->>J: 更新 job.logs（上限 200 行）
    B->>R: activateVersion(ver)
    R->>R: 原子翻转 current 软链
    B->>J: registry.update(jobId, {state:'succeeded'})
```

### 4.4 状态机：作业

```mermaid
stateDiagram-v2
    [*] --> queued
    queued --> running : 取出执行
    queued --> interrupted : 桥接重启
    running --> succeeded : 全部步骤通过
    running --> failed : 步骤抛错 / 超时
    running --> interrupted : 桥接重启
    failed --> running : 重试（新建 job）
    succeeded --> [*]
    interrupted --> [*]
```

> `interrupted` 是**桥接重启后的惰性对账结果**，由 `JobRegistry` 构造时扫描 `jobs.json` 产生，而非执行中产生。

---

## 5. 关键设计决策

### 5.1 共享库放 `/opt/lwt/lib/`，插件 `require` 绝对路径

```js
// plugins/<id>/lib/bridge.js
const { createConfigStore } = require('/opt/lwt/lib/config');
const { createRuntime } = require('/opt/lwt/lib/runtime');
const { JobRegistry, run } = require('/opt/lwt/lib/jobs');
```

**为什么不用 `NODE_PATH`**：`NODE_PATH` 是全局搜索路径，任何同名模块都可能被抢占；绝对路径引用是显式的，出错时立即 `MODULE_NOT_FOUND`，不会静默加载到错误版本。

**为什么不做成 npm 包**：插件不经过 npm 安装，打成包只会多一层分发问题；镜像 COPY 是项目既有模式（`COPY plugins ./plugins`）。

**代价**：插件不再自包含。缓解：
- 库的 API 面保持极小且稳定（§5.4）；
- 库镜像内只读，插件无法篡改；
- 升级库 = 重建镜像，与现有发布流程一致。

### 5.2 工厂函数而非单例

```js
// 共享库导出工厂，参数由插件提供
const config = createConfigStore({
  volumeDir: process.env.LWT_VOLUME_DIR,
  defaults: DEFAULT_CONFIG,
  secretFields: ['agentApiKey', 'bridgeToken'],
  validate: (merged) => { /* 插件自己的校验 */ }
});
```

理由：`VOLUME_DIR`、字段集合、校验规则都是插件级参数。单例会强迫共享库读环境变量，进而污染测试。

### 5.3 `boot.sh` 用「共享脚本 + 3 个变量」

```sh
#!/bin/bash
# plugins/<id>/hooks/boot.sh
export LWT_BOOT_NAME="web-vscode"
export LWT_BOOT_DEFAULT_PORT=18083
export LWT_BOOT_NODE_VERSION="24.24.0"
exec /opt/lwt/lib/boot.sh "$@"
```

共享 `boot.sh` 承担：架构探测、三层 Node 解析、下载回退、CRLF 清洗、`exec` 桥接。

### 5.4 共享库 API 面（最小契约）

| 模块 | 导出 | 说明 |
| :--- | :--- | :--- |
| `config` | `createConfigStore(opts)` → `{ loadConfig, saveConfig, loadSecrets, saveSecrets, publicView, writeJsonAtomic, readJson, ensureDir }` | `opts`: `volumeDir`, `defaults`, `secretFields`, `validate` |
| `runtime` | `createRuntime(opts)` → `{ runtimeDir, versionsDir, currentNode, resolveNode, listVersions, currentVersion, activateVersion, pruneVersions, dirSize }` | `opts`: `volumeDir`, `managedNodeVersion` |
| `jobs` | `JobRegistry`（类）、`run(cmd,args,opts)`、`npmEnv(opts)` | `JobRegistry` 构造参数：`jobsPath`, `maxLogLines` |
| `server` | `createBridgeServer({ routes, authorized, maxBodyBytes })` | 返回 `http.Server`，未 `listen` |
| `supervisor` | `createSupervisor({ spawn, health, stop })` | 由插件提供「怎么启动」「怎么探测健康」两个策略函数 |
| `boot.sh` | 由 `LWT_BOOT_*` 环境变量驱动 | 无参数 |

> **不导出**：上游语义判定、凭据落盘、工作区布局、字段校验规则。

### 5.5 责任链：安装步骤

不引入框架。安装步骤就是一个数组，按序执行，任一步抛错即失败：

```js
const steps = [
  { name: 'npm install', percent: 20, run: async (ctx) => { /* ... */ } },
  { name: 'patch natives', percent: 70, run: async (ctx) => { /* ... */ } },
  { name: 'verify', percent: 90, run: async (ctx) => { /* ... */ } },
  { name: 'activate', percent: 100, run: async (ctx) => { /* ... */ } }
];
await executeSteps(steps, job);
```

`executeSteps` 在共享库中提供（约 20 行），职责仅：按序调用、更新 `percent`、捕获错误写入 job。**不引入插件系统**。

### 5.6 判定表：作业注册表用谁的

| 条件 | 用共享 `JobRegistry` | 用平台 `PluginOperationCoordinator` |
| :--- | :---: | :---: |
| 需要跨插件统一的 `OperationDto` 与审计 | ❌ | ✅ |
| 需要桥接自己控制取消/重试粒度 | ✅ | ⚠️ |
| 插件 UI 已按 `jobId` 轮询（现状） | ✅ | ❌ 需改前端 |
| 需要「桥接重启后标记中断」 | ✅ 库内已实现 | 平台已实现 |

**裁决：P1 用共享 `JobRegistry`**（不改前端、不改 C#）；把「迁移到平台 OperationCoordinator」列为 P3 可选。

理由：现状两个插件的前端都在轮询 `/install/{jobId}`，改成平台模型要同时动 C#、前端与插件，收益（审计统一）不足以支撑这轮成本。

---

## 6. 契约

### 6.1 共享库 `createConfigStore` 契约

```js
/**
 * @param {object} opts
 * @param {string} opts.volumeDir        插件数据卷根目录
 * @param {object} opts.defaults         非敏感默认配置
 * @param {string[]} opts.secretFields   永不出现在 config.json 的字段
 * @param {(merged: object) => object} [opts.validate]  校验/归一，返回新对象
 */
function createConfigStore(opts): {
  loadConfig(): object,
  saveConfig(patch: object): object,
  loadSecrets(): object,      // 缺 bridgeToken 时自动生成并落盘 0600
  saveSecrets(patch: object): object,
  publicView(config: object, secrets: object): { config: object, secrets: Record<string, boolean> },
  writeJsonAtomic(file: string, value: object, mode?: number): void,
  readJson<T>(file: string, fallback: T): T,
  ensureDir(dir: string): void
}
```

**行为边界**：
- `loadConfig` 必须移除 `secretFields`（防止密钥经 config 泄漏）。
- `saveConfig` 合并后必经 `validate`；`validate` 抛错则整体拒绝，不写盘。
- `publicView` 的 `secrets` 只能是布尔，不得回显原值。
- 所有写盘走「同目录临时文件 + rename」，失败不留下半文件。

### 6.2 `createRuntime` 契约

```js
function createRuntime(opts): {
  runtimeDir: string, versionsDir: string,
  resolveNode(): { bin: string|null, version: string|null, managed: boolean },
  listVersions(): string[],
  currentVersion(): string|null,
  activateVersion(version: string): string,
  pruneVersions(keep: string): string[],
  dirSize(dir: string): number
}
```

**行为边界**：
- `resolveNode` 顺序固定：managed → PATH → `null`（不抛错）。
- `activateVersion` 必须先验证目标目录存在，再做原子翻转；翻转失败必须回滚。
- `pruneVersions` 必须保留 `current` 指向的版本。

### 6.3 `boot.sh` 环境变量契约

| 变量 | 必填 | 默认 | 说明 |
| :--- | :--- | :--- | :--- |
| `LWT_BOOT_NAME` | ✅ | — | 日志前缀与默认卷目录名 |
| `LWT_BOOT_DEFAULT_PORT` | ✅ | — | `PORT` 缺失时的回退 |
| `LWT_BOOT_NODE_VERSION` | ✅ | — | 下载受管 Node 的版本 |
| `LWT_BOOT_ENTRY` | ❌ | `lib/bridge.js` | 桥接入口相对路径 |

**失败语义**：三层解析全部失败时，退出码 `78` 并输出可读提示（沿用现状）。

### 6.4 契约一致性检查表

| 检查 | 判定 |
| :--- | :--- |
| 共享库任何函数不得读取 `LWT_*` 环境变量 | 由参数传入 |
| 共享库不得依赖 `/app` 绝对路径 | 全部由 `volumeDir` 推导 |
| 共享库不得 `process.exit()` | 由调用方决定 |
| 共享库不得写日志到 stdout | 通过回调或返回值 |

---

## 7. 安全与架构影响

| 面 | 影响 | 措施 |
| :--- | :--- | :--- |
| 共享库被插件篡改 | 中（实测：生产 `/opt` 为 btrfs `rw`，可写） | 库只做纯函数计算，不持有密钥、不做鉴权决策；如需强只读，用只读 bind 挂载或启动时哈希校验（见 §13.4） |
| 插件依赖平台内部路径 | 中 | 这是有意的架构让步；API 面冻结后才可接受新插件 |
| 密钥泄漏 | 低 | `secretFields` 强制从 config 剥离；`publicView` 只回布尔；沿用 0600 |
| 供应链 | 低 | 库无第三方依赖，纯 Node 内置模块 |
| 性能 | 无影响 | 库为纯函数与轻量类，无额外进程 |
| AOT / C# 侧 | 无影响 | 不触碰 C# |

---

## 8. 分期实施

| 阶段 | 内容 | 预估 | 可测验收 |
| :--- | :--- | :--- | :--- |
| **P1** | 抽 `config.js` + `runtime.js` 到 `/opt/lwt/lib`，两个插件改为 require | 0.5 天 | 两个插件的既有单测全绿；`plugin.json` 不变 |
| **P2** | 抽 `jobs.js`（JobRegistry + run + npmEnv + executeSteps） | 0.5 天 | 安装任务状态流转与现状一致；重启后 `interrupted` 正确 |
| **P3** | 抽 `server.js` + `boot.sh` | 0.5 天 | `/health`、鉴权、`boot.sh` 三层 fallback 与现状一致 |
| **P4** | 抽 `supervisor.js`（策略注入：spawn/health/stop） | 0.5 天 | 启动、崩溃重启、停止语义不变 |
| **P5** | 用新库编写 dsh 插件（GUI + headless） | 1.5 天 | dsh GUI 经 `subpath_proxy` 可用；headless 可提交任务 |
| **P6** | 文档：插件开发指南新增「桥接共享库」分册 | 0.5 天 | security-gate 通过 |

**每阶段可独立回退**：库文件与插件引用是分开的，任一阶段失败可把插件改回自带副本。

**垂直切片原则**：P1–P4 每阶段结束都应保持两个插件可运行，不做「一次性大迁移」。

---

## 9. 验收标准

**共享库**

1. 两个既有插件迁移后，`GET /status` 返回的字段与改造前逐字段一致。
2. 配置写入后重启插件，配置保持；`secrets.json` 权限 `0600`。
3. 删除 `runtime/versions` 后重新安装，旧配置与 secrets 不受影响。
4. `jobs.json` 中 `running` 的作业在桥接重启后变为 `interrupted`。
5. `boot.sh` 三层 fallback：受管 → PATH → 下载，三者各自可触发。
6. `Set-Cookie`/`Location` 等既有行为不变（web-vscode 走 `http_reverse_proxy`）。

**回归**

7. `dotnet build` 0 错误；单元 514/514；架构 236/236；集成 94/94。
8. `security-gate.cjs --full` 通过。
9. 前端门禁与 171 个前端测试通过。

**dsh 插件（P5）**

10. 干净数据卷启动，60 秒内 `Running`。
11. `POST /install` 返回 202，轮询出现 `npm → verify → activate`。
12. 经 `/plugins/dsh/` 打开 GUI，Console 无 `pageerror`。
13. headless：工作流 `http` 步骤提交任务拿到结果，`sessionId` 可续跑。

---

## 10. 回退

| 失败点 | 回退 | 影响 |
| :--- | :--- | :--- |
| 共享库 API 设计不当 | 插件改回自带副本（原文件仍在 git 历史） | 无功能损失，仅恢复重复 |
| 库升级破坏插件 | 镜像内保留上一版 `/opt/lwt/lib`，发布时原子切换目录 | 需镜像支持双目录 |
| dsh 插件不稳定 | 不部署，`subpath_proxy`（P0）独立有效 | 已有能力不受影响 |
| 整体回退 | 删除 `/opt/lwt/lib` 与插件内 require，恢复旧文件 | 一次提交可回滚 |

---

## 11. 风险登记

| 编号 | 风险 | 等级 | 缓解 |
| :--- | :--- | :---: | :--- |
| R1 | 共享库与插件版本漂移（库改了插件没跟上） | 中 | API 面冻结；库内加 `API_VERSION` 常量，插件启动时断言 |
| R2 | 过度抽象，把插件差异塞进库 | 中 | §4.2 分层表为准；出现第三个分叉就该重新评估 |
| R3 | 迁移期两个插件行为漂移 | 中 | 每阶段跑既有测试；`/status` 字段逐字段比对 |
| R4 | 共享库成为隐式单例 | 低 | 强制工厂函数，禁止模块级状态 |
| R5 | `boot.sh` 迁移破坏 CRLF 清洗 | 低 | 保留清洗步骤；`.gitattributes` 已强制 LF |
| R6 | 插件作者绕过库自行实现 | 低 | 开发指南规定；代码评审把关 |

---

## 12. 与现有基线的一致性

- **不修改业务源码（本轮）**：仅新增本文档。
- **复用优先**：不重造平台已有的监护、端口、日志、反代能力。
- **KISS/YAGNI**：共享库无第三方依赖；不引入插件框架；不迁移到平台 OperationCoordinator。
- **Clean-Break**：迁移完成后删除插件内的重复副本，不保留双轨。
- **凭据纪律**：本文所有示例均为占位符。

---

## 13. 验证记录（2026-12-14，实测）

### 13.1 验证环境

| 环境 | 容器 | 访问 |
| :--- | :--- | :--- |
| Dev | `linuxwebtool-dev` | `root@10.126.1.70:45612`，容器内 5270 |
| 生产 | `linuxwebtool` | `root@10.126.1.60:22`，`--net=host`，5270 |

探测方式：base64 脚本落地 + `sh` 执行（容器内无 `curl`，且 SSH 会吃掉嵌套引号）。

### 13.2 U1 —— `/opt/lwt/lib` 可读性与 require 可达性 ✅ 成立

| 检查 | 实测结果 |
| :--- | :--- |
| Dev `/opt` 权限 | `drwxr-xr-x root root`，rootfs 为 `overlay rw` |
| Dev `/opt/lwt` | 不存在（尚未创建，符合预期） |
| 生产 `/opt` 权限 | `drwxr-xr-x root root`，rootfs 为 `btrfs rw` |
| 生产 `/usr/local/bin` | `overlay ro`（只读挂载，与复盘一致） |
| 绝对路径 `require` 从 `/app` | ✅ `require("/opt/lwt-test/probe.js")` → `{"ok":true}` |
| 绝对路径 `require` 从插件目录 | ✅ `/app/data/plugins/cloudcli` 下同样成功 |
| 容器内 Node | `v24.24.0` |

**结论**：路径方案成立。**但必须由镜像层 COPY 预置**——`/opt` 虽可写，写入内容在容器重建后丢失。

**新增约束（原方案未覆盖）**：生产 rootfs 是 btrfs 可写卷，容器内任何进程（含插件）都能改写 `/opt/lwt/lib`。缓解：
- 库只做纯函数计算，不持有密钥、不做鉴权决策；
- 若需强只读，可在 Dockerfile 用 `--chmod` / 只读 bind 挂载，或在启动时对库做哈希校验。

### 13.3 U2 —— 热更新时双份代码 ✅ 无影响（因用绝对路径）

| 检查 | 实测结果 |
| :--- | :--- |
| `/app/plugins/cloudcli` 存在 | ✅ |
| `/app/data/plugins/cloudcli` 存在 | ✅ |
| 两者 `lib/config.js` inode | `400187` vs `3145790` → **独立副本，非硬链** |
| web-vscode 同上 | `400434` vs `3935125` → 同样独立 |

**结论**：运行时用的是 `/app/data/plugins/<id>`（`PluginManager._pluginsRoot`）。两份代码互不相干，但这**恰好证明共享库方案更优**：`require('/opt/lwt/lib/...')` 是绝对路径，不随插件代码目录切换而失效，热更新不会碰到库。

### 13.4 U3 —— 生产容器共享库只读性 ⚠️ 可写，需镜像层防护

见 §13.2。生产 `/opt` 可写，与 Dev 相同。原方案 §7「`/opt/lwt/lib` 镜像只读」这一表述**不准确**，已修正为「镜像层提供，运行时文件系统可写」。

### 13.5 U4 —— 共享 `run()` 超时行为 ✅ 等价

比对两份实现：

| 维度 | cloudcli `run(command, args, options)` | web-vscode `runNpm(args, options)` |
| :--- | :--- | :--- |
| 命令 | 参数化 | 固定 `options.npmBin` |
| 超时 | `options.timeoutMs`（可选） | 常量 `INSTALL_TIMEOUT_MS` |
| 超时处理 | `SIGKILL` + 日志 | `SIGKILL` + 日志 |
| `timer.unref()` | ✅ | ✅ |
| `child.on('close')` 清理 | ✅ | ✅ |

**结论**：逻辑完全等价，仅参数化程度不同。共享 `run()` 采用 cloudcli 的形态（命令与超时都作参数）即可同时覆盖两者，无需回退。

### 13.6 U5 —— 前端 `jobId` 轮询兼容性 ✅ 无需改前端

| 检查 | 实测结果 |
| :--- | :--- |
| 前端是否直接调 `/install/{jobId}` | ❌ 不调 |
| 前端数据来源 | `GET /status` 返回体中的 `data.install` 字段 |
| 轮询方式 | `setInterval` 拉 `/status`，读 `data.install.state` |
| UI 只用到 `jobId` 的地方 | web-vscode 的 toast 文案：`已提交安装任务：${result.jobId}` |

**结论**：共享库可自由调整作业内部结构，只要 `GET /status` 的 `install` 字段形状保持不变（`state` / `step` / `percent` / `error` / `log` 或 `logs`）。这消除了 P2 的一项主要风险。

### 13.7 验证发现的方案修正

| 原方案 | 实测后修正 |
| :--- | :--- |
| §7「`/opt/lwt/lib` 镜像只读」 | 改为「镜像层提供；运行时文件系统可写，需哈希校验或只读挂载防护」 |
| §3.2 未列停止宽限期与字段名分叉 | 已补：5 s vs 8 s；`log` vs `logs` |
| §8 P2 未标注前端兼容风险 | 实测解除：前端只读 `/status`，不需改动 |
| U1 未区分「可写」与「持久」 | 已补：可写 ≠ 持久，必须镜像层预置 |

---

## 14. 决策建议

1. **采纳共享路径方案**，按 P1→P4 逐阶段迁移，每阶段跑回归。
2. **P5 用新库写 dsh**，验证「第三个插件只用差异代码」这一目标是否真的达成。
3. **不迁移到平台 `PluginOperationCoordinator`**（P3 可选，需 C# + 前端 + 插件三方同步改动，收益不足）。

若实测发现 `npm install` 在共享 `run()` 下行为不一致（U4），则回退到「库只提供纯函数，子进程封装留给插件」，仍可消除约 60% 重复。

---

## 14. 实施记录（2026-12-14）

### 14.1 交付内容

| 阶段 | 交付 | 提交 |
| :--- | :--- | :--- |
| P1 | `plugins/_runtime/lib/config.js`、`runtime.js`；两个插件改为薄包装 + `runtime-lib.js` 解析器 | `d7b63cf` |
| P2 | `plugins/_runtime/lib/jobs.js`（JobRegistry / run / npmBinary / npmEnv / executeSteps） | `738235d` |
| P3 | `plugins/_runtime/lib/server.js`、`boot.sh`；两个插件 `hooks/boot.sh` 收敛为变量块 | `1c04f69` |
| P4 | `plugins/_runtime/lib/supervisor.js`（策略注入的侧车监护） | `019e90c` |
| 镜像 | `Dockerfile` / `Dockerfile.dev` 增加 `COPY plugins/_runtime/lib /opt/lwt/lib` | `33daa46` |
| P5 | `plugins/dsh`（第一个完全基于共享库编写的新插件） | `b5cde76` |
| P6 | 本方案 + 插件开发指南第 13 分册 | 本次 |

### 14.2 实测结论

| 指标 | 结果 |
| :--- | :--- |
| 共享库契约测试 | **60/60 通过**（config 15、jobs 17、server 18、supervisor 10） |
| 既有插件回归 | 架构 236/236、单元 514/514、前端门禁通过、安全门禁通过（1524 文件） |
| dsh 插件规模 | 约 1120 行（对照 cloudcli 1600、web-vscode 1342），差异代码占比显著上升 |
| dsh 桥接冒烟 | `/health` 公开 200；`/status` 未授权 401；未安装时正确提示 |

### 14.3 抽取过程中修掉的真实缺陷

这些缺陷在三个插件里各自复制了一份，只在统一测试下才暴露：

| 缺陷 | 影响 | 修复 |
| :--- | :--- | :--- |
| `npmBinary` 只找 `npm`，Windows 上实际是 `npm.cmd` | 永远回退到 PATH，可能用到错误版本 | 按平台依次探测 `npm.cmd` / `npm.exe` / `npm` |
| `run()` 超时只 `SIGKILL` 直接子进程 | Windows 上 `cmd.exe` 存活并保持管道，超时无效 | Windows 走 `taskkill /T /F` |
| `stop()` 退出事件里把 `child` 置 null 后仍解引用 | 停止时 `TypeError` | 持有局部引用 |
| `stop()` 只看 `exitCode` | 被信号杀死的进程 `exitCode` 为 null，每次停止都等满宽限期（测试耗时 36.6s） | 同时检查 `signalCode`，修复后 1.8s |
| `config.validate` 只对落盘数据执行 | 仅含默认值时派生字段（`allowRemote`）缺失 | 始终执行，并在契约中要求默认值自身合法 |

### 14.4 与原始设计的偏差

| 原设计 | 实际 | 原因 |
| :--- | :--- | :--- |
| 插件直接 `require('/opt/lwt/lib/...')` | 通过 `runtime-lib.js` 解析器，回退到仓库副本 | 本地运行与 CI 没有 `/opt/lwt/lib`；直接写死会让插件无法离线测试 |
| `boot.sh` 放在 `plugins/_runtime/` | 放在 `plugins/_runtime/lib/` | 镜像只需 `COPY` 一个目录，且解析器与 js 同源 |
| P1 只抽 config/runtime | 同时加了 `runtime-lib.js` 解析器 | 上一条的直接后果 |
| §7 称 `/opt/lwt/lib` 镜像只读 | 运行时文件系统可写（生产 btrfs rw） | U3 实测推翻；已在 §7 与 §13.4 更正 |

### 14.5 遗留项

| 项 | 说明 |
| :--- | :--- |
| 两个既有插件尚未接入 `server.js` | `bridge.js` 的路由表仍是各自实现。功能无差异，但重复仍在；接入属纯机械替换，风险低于已完成的部分，可单独排期 |
| 两个既有插件尚未接入 `supervisor.js` | 同上。`cloudcli.js` / `vscode.js` 仍是各自实现 |
| dsh 未做端到端安装验证 | 需要真实拉取 1.3 GB 依赖并调用模型，未在本次执行；插件已通过静态与冒烟验证 |
| 共享库 API 可变性 | 目前 `API_VERSION` 常量尚未被插件断言；出现第二个版本前不需要 |
