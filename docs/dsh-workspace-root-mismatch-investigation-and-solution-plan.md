# DSH 插件工作区根目录偏离 `/data/lwt/works` 的调研与处置方案

- 日期：2026-12-15
- 范围：`plugins/dsh`、`src/LinuxWebTool.Infrastructure/Features/Plugins/Adapters/PluginStandardEnvBuilder.cs`、`scripts/deploy-remote.ps1`
- 性质：只读调研 + 线上取证，未修改任何业务源码
- 结论摘要：**这不是一个 bug，而是三层语义被混用**——`workspacesRoot`（进程 cwd / headless cwd）、`HOME`（dsh 工作区注册表与目录选择器的搜索起点）、`LWT_WORKSPACES_ROOT`（平台投影的共享目录）三者在 dsh 里本来是三个独立概念，插件只对齐了第一个，第二个指到了卷内兄弟目录，第三个在生产环境根本不存在。

---

## 1. 症状与基线

| 编号 | 观察到的现象 | 取证实例 |
| :--- | :--- | :--- |
| S1 | dsh 进程 cwd 是 `/data/lwt/works`，但 dsh 界面里看到的工作区是 `/app/data/plugins_data/volumes/home/Test` | Dev70 `linuxwebtool-dev`：`/proc/1401840/cwd -> /data/lwt/works`；`storages/workspace.json` 中 `"path": "/app/data/plugins_data/volumes/home/Test"` |
| S2 | 插件卷内 `workspaces/` 目录始终为空 | `/app/data/plugins_data/volumes/dsh/workspaces` 只有 `.`/`..`（2026-12-14 06:27 创建后无内容） |
| S3 | 会话缓存里的 cwd 指向用户目录而非共享工作区 | `session_projcache/sessions/*.json` → `"cwd": "/app/data/plugins_data/volumes/home/test"` |
| S4 | 生产容器（10.126.1.60）根本没有 `/data/lwt`，只有 `/lwt` | `docker exec linuxwebtool ls /data/lwt` → `No such file or directory`；`ls /lwt` → `55/ r7/` |
| S5 | 生产容器内插件进程环境里没有 `LWT_WORKSPACES_ROOT` | `tr '\0' '\n' </proc/<mcp-bridge>/environ \| grep -c '^LWT_WORKSPACES_ROOT='` → `0` |
| S6 | 容器内没有 `xdg-user-dir`，dsh 无法解析系统“文档”目录 | `command -v xdg-user-dir` → rc=127（Dev 与 Prod 一致） |

关键点：**S1 与 S2/S3 并不矛盾**。dsh 的 `cwd` 只影响 `sandbox-policy.workspaceRoot`（沙箱写入边界）与 headless 任务的默认目录；它不决定界面工作区列表，也不决定目录选择器的起点。

---

## 2. 真实调用链与数据流

```
平台 PluginStandardEnvBuilder
  LWT_DATA_ROOT        = /data/lwt            （默认，可被宿主环境覆盖）
  LWT_WORKSPACES_ROOT  = /data/lwt/works      （默认，可被宿主环境覆盖）
        │
        ▼
dsh hooks/boot.sh → _runtime/lib/boot.sh
  VOLUME_DIR = $LWT_VOLUME_DIR = /app/data/plugins_data/volumes/dsh
  mkdir -p $VOLUME_DIR/{runtime,home,workspaces}      ← LWT_BOOT_MKDIRS="home workspaces"
        │
        ▼
lib/config.js  defaultWorkspacesRoot()
  1) LWT_WORKSPACES_ROOT 存在且是目录 → 采用
  2) 否则探测 /data/lwt/works → /workspaces → /var/works
  3) 全都失败 → $VOLUME_DIR/workspaces        ← 静默回退，无告警
  合并规则（共享 config store）：defaults ⊕ config.json，config.json 覆盖默认值
        │
        ├── lib/service.js  cwd: config.workspacesRoot              （进程 cwd）
        ├── lib/headless.js cwd: request.projectPath || config.workspacesRoot
        └── lib/service.js  buildEnv():
              HOME = $DSH_VOLUME_DIR/../home = /app/data/plugins_data/volumes/home
              DSH_HOME = config.dshHome = $VOLUME_DIR/home
        │
        ▼
dsh web（上游 0.2.2-rc.5）
  workspaceController.initializeDefault()
    → defaultWorkspaceDirectory(documentsDirectory?)
    → Linux: run("xdg-user-dir", ["DOCUMENTS"])         ← 容器内不存在，抛错
    → 首用默认工作区 = <Documents>/deepseek-harness/default-workspace  （不会创建）
  directoryPicker.list(path?)  → 未给 path 时列出 homedir() = $HOME
  workspaceRegistry 持久化于 $DSH_HOME/storages/workspace.json
```

上游依据（容器内实读）：

- `@deepseek-ai/dsh-api-workspace-controller/lib/index.js:609-641`：`defaultWorkspaceDirectory()` 走 `xdg-user-dir DOCUMENTS`；`633` 行 `system Documents directory is unavailable on linux`；`641` 行拼 `<Documents>/deepseek-harness/default-workspace`。
- 同文件 `492` 行注释：`List one directory level ... absent lists the home directory`。
- `dsh-sandbox-policy` 的 `workspaceRoot` 来自 `process.cwd()`（`dsh-base/cordis.patch.yml:247`），即只吃 `cwd`，与界面工作区无关。

---

## 3. 因果链（故障树）

```
[结果] dsh 工作区不出现在 /data/lwt/works
├── OR1 平台没有把共享根呈现到该容器
│    └── AND1.1 生产宿主只有 /lwt，没有 /data/lwt                    ← 成立（Prod60）
│        └── deploy-remote.ps1:260 hostMountSources 已改为 /data/lwt
│            start-existing-containers.sh:9 白名单同时接受 /data/lwt 与 /lwt
│            但已运行的 linuxwebtool 容器仍是 /lwt:/lwt 旧挂载
│    └── AND1.2 运行中的 WebHost 早于 env builder 改动，未重新注入
│        LWT_WORKSPACES_ROOT                                          ← 成立（S5）
├── OR2 平台呈现了共享根，但 dsh 工作区不用它
│    └── AND2.1 config.json 已持久化卷内路径，覆盖平台默认值          ← 成立（Dev70）
│    └── AND2.2 上游工作区注册表由用户交互创建，默认落 HOME 下
│        HOME = volumes/home，而不是 /data/lwt/works                  ← 成立（S1/S3）
│    └── AND2.3 无 xdg-user-dir，首用默认工作区根本不生成              ← 成立（S6）
└── OR3 静默回退掩盖了失败
     └── defaultWorkspacesRoot() 探测失败后不报错、不记录、不告警       ← 成立
```

三条分支互相独立，**只修一条都不会让界面工作区落到 `/data/lwt/works`**。

### 判定表：`workspacesRoot` 实际取值

| 平台投影存在 | `/data/lwt/works` 存在 | config.json 有旧值 | 生效值 | 实际环境 |
| :---: | :---: | :---: | :--- | :--- |
| 是 | 是 | 否 | `/data/lwt/works` | 期望基线 |
| 是 | 是 | 是 | config.json 值（卷内） | Dev70 现状 |
| 否 | 否 | 否 | `$VOLUME_DIR/workspaces` | Prod60 装上 dsh 后会走到 |
| 否 | 否 | 是 | config.json 值（卷内） | — |

> 已实测：在 Dev 容器内以临时卷 + `DSH_VOLUME_DIR` 指向临时目录，把 `workspacesRoot` 写进 `config.json` 后 `loadConfig().workspacesRoot` 返回的是**卷内值**，证明持久化值优先于平台默认。

---

## 4. 根因

**根因（R1）：概念错配。** 插件把“共享工作区”实现成了 dsh 进程的 `cwd`，而 dsh 的界面工作区来自 `HOME` 下的交互式注册表（`$DSH_HOME/storages/workspace.json`，目录选择器起点为 `homedir()`）。`plugins/dsh/lib/service.js:32` 把 `HOME` 指向 `$DSH_VOLUME_DIR/../home`，即 `volumes/home`，与 `/data/lwt/works` 无任何关系。

**直接原因（R2）：平台投影在生产缺失。** `PluginStandardEnvBuilder.cs:117-127` 默认 `LWT_DATA_ROOT=/data/lwt`、`LWT_WORKSPACES_ROOT=/data/lwt/works`，而 Prod60 宿主只有 `/lwt`；运行中的容器仍是旧挂载。生产侧因此连“平台投影”这一层都不存在，`defaultWorkspacesRoot()` 静默回退到卷内目录。

**放大因素（R3）：静默回退 + 持久化覆盖。** 探测失败无任何日志（`config.js:19-33`），且 `config.json` 一旦写入就永久压过平台默认，使“改对平台”也不会自愈。

**失效机制横向排查（同类隐患）**

| 位置 | 同类写法 | 风险 |
| :--- | :--- | :--- |
| `plugins/web-vscode/lib/vscode.js:102,173` | `HOME = RUNTIME_DIR/../home` | 同一套 `volumes/home`，IDE 终端里的相对路径写入同一非共享目录 |
| `src/.../PluginStandardEnvBuilder.cs:119` | 硬编码 `/data/lwt` | 任何“宿主用 `/lwt`”的部署都会整体错位（不止 dsh） |
| `scripts/deploy-remote.ps1:260` | `/data/lwt` 与 Prod 实际 `/lwt` 不一致 | 重建容器才会切换，滚动部署前存在长时间双形态 |
| 任意插件 | 把平台投影值写进 `config.json` | 平台改路径后旧值长期生效 |

---

## 5. 最小必要修复（按阶段，不一次性重构）

### 阶段 A：止损（当天可做，零代码改动）

1. **对齐生产宿主目录（拓扑已定稿）**：Prod60 保持 `/lwt:/lwt` 不变，并额外把 `/mnt/disk1/domains/LWT:/data/lwt` 挂入容器，使容器侧 `/data/lwt/works` 在三个环境统一；Dev70 与 ProdForDev70 仍为 `/data/lwt:/data/lwt`（宿主目录可由 `env/.envprodfordev` 的 `LWT_DATA_HOST_DIR` 覆盖）。宿主侧 `LWT_DATA_ROOT` 若仍指向 `/lwt`，可继续依赖 `PluginStandardEnvBuilder` 的环境覆盖，无需改代码。
2. **重建生产容器**使新挂载与投影生效：
   ```powershell
   powershell -ExecutionPolicy Bypass -File scripts/deploy-remote.ps1 -Mode Official -Source Direct
   ```
   重建后用 `-RemoteExec "docker exec linuxwebtool printenv | grep LWT_WORKSPACES_ROOT"` 复核。
3. **清理被覆盖的配置**：把生产/开发 dsh 卷 `config.json` 中的 `workspacesRoot` 删除（保留其余键），使其回到平台默认。这是可逆的普通配置编辑，先备份：
   ```powershell
   powershell -ExecutionPolicy Bypass -File scripts/deploy-remote.ps1 -Mode Dev -RemoteExec "docker exec linuxwebtool-dev cp /app/data/plugins_data/volumes/dsh/config.json /app/data/plugins_data/volumes/dsh/config.json.bak"
   ```

> 阶段 A 只能让 **headless / 沙箱 cwd** 回到 `/data/lwt/works`；界面工作区仍是卷内路径，因为注册表是用户态数据，必须走阶段 B。

### 阶段 B：最小代码修复（一个文件、约 20 行）

在 `plugins/dsh/lib/service.js` 的 `buildEnv()` 中把 `HOME` 与工作区根对齐共享目录，并保留 `DSH_HOME` 指向插件卷（凭据、profile 仍属插件私有）：

```js
// 现状
const home = path.join(process.env.DSH_VOLUME_DIR || runtime.RUNTIME_DIR, '..', 'home');
// 建议
const home = config.workspacesRoot;   // 目录选择器起点 = 共享工作区
```

配套两点，避免“改了一半”：

- `plugins/dsh/lib/config.js` 的 `defaultWorkspacesRoot()` 在回退到 `VOLUME_DIR/workspaces` 时写一条 `console.warn`（含 `LWT_WORKSPACES_ROOT` 与探测结果），让静默失败变成可观测事件。
- 在 `plugin.json` 的 `configSchema` 中为 `workspacesRoot` 声明 `x-restart-required: true`（当前仅存在于 `bridge.js:143` 的软判定里），使 UI 改值有明确提示。

不建议的做法：把 `workspacesRoot` 直接映射成 dsh 的 `documentsDirectory`。那只是“首次默认工作区”的父目录，且仍需 `xdg-user-dir` 之外的显式配置，属于阶段 C 的可选项。

### 阶段 C：可选增强（非本次必须）

- 在 `writeModelPatch` 旁再生成一个 `--patch` 覆盖，显式给 `workspace-controller` 配置 `documentsDirectory`，让“首次默认工作区”落到 `<workspacesRoot>/deepseek-harness/default-workspace`，从而无需 `xdg-user-dir`。
- 统一 `web-vscode` 的 `HOME` 策略（与 dsh 同源），避免两套插件对 `volumes/home` 各自读写。

---

## 6. 验收标准

| 编号 | 验收项 | 判定 |
| :--- | :--- | :--- |
| A1 | 生产容器内 `printenv LWT_WORKSPACES_ROOT` | 输出 `/data/lwt/works`（或宿主覆盖后的等价路径） |
| A2 | `ls -ld /data/lwt/works` 在容器内可读可写 | 存在，且与宿主同一 inode |
| B1 | `docker exec <c> node -e "require('/app/data/plugins/dsh/lib/config').loadConfig().workspacesRoot"`（带 `DSH_VOLUME_DIR`） | 返回共享根，不再是卷内路径 |
| B2 | dsh 子进程 `readlink /proc/<pid>/cwd` | 等于共享根 |
| B3 | dsh 子进程 `HOME` | 等于共享根（阶段 B 后） |
| B4 | 浏览器在 `#/plugins` 打开 dsh，新建工作区 | 新建目录出现在共享根下；`storages/workspace.json` 中 `path` 以共享根开头 |
| B5 | 插件卷 `workspaces/` | 保持为空（不再被当作工作区） |
| C1 | 回退场景 | 手工去掉投影后启动，日志出现一条明确的“回退到卷内目录”告警 |

回退方式：`plugins/dsh` 为插件，任何阶段都可 `scripts/deploy-remote.ps1 -HotUpdatePlugin dsh` 回滚上一份代码；配置改动保留 `.bak` 可秒级还原；容器级回退用 `-Mode Official -Rollback`。

---

## 7. 防回归门禁设计（建议写入 `plugins/dsh/tests/contract.test.cjs`，正负例成对）

1. `DSH-10`（正例）：设置 `DSH_VOLUME_DIR` 与 `LWT_WORKSPACES_ROOT` 指向已存在目录 → `loadConfig().workspacesRoot === LWT_WORKSPACES_ROOT`。
2. `DSH-11`（负例）：`workspacesRoot` 已被写入 `config.json` 时，**必须**仍然等于平台投影值，或至少返回 `config.json` 值时同时暴露“被覆盖”标志——二选一，先定契约再实现，不允许继续静默覆盖。
3. `DSH-12`（正例）：`buildEnv()` 的 `HOME` 必须等于 `config.workspacesRoot`；`DSH_HOME` 必须仍在插件卷内（防止把凭据写进共享目录）。
4. `DSH-13`（负例）：投影目录不存在时，`defaultWorkspacesRoot()` 返回卷内路径且**写出一次告警**（用 `process.stderr` 捕获断言）。
5. `DSH-14`（门禁）：`node scripts/verify-ui-and-agent-contracts.mjs` 增加“插件 HOME 不得指向 `volumes/home` 兄弟目录”的静态检查，覆盖 `dsh` 与 `web-vscode` 两个已知实例。

---

## 8. 证据缺口

- 未在 Prod60 上安装 dsh 插件，因此“生产装上后确会回退到卷内目录”是**基于代码路径与宿主事实的推断**，不是生产实测；判定表第 3/4 行据此标注为“预测”。
- 未取得上游对 `documentsDirectory` 覆盖的官方文档示例，阶段 C 的 patch 片段需在实现时以 `dsh-api-workspace-controller` 的 `Config` schema（`documentsDirectory?: string`，`documentsLookupTimeoutMs`）为准逐项验证。
- Dev70 上 `linuxwebtool-dev` 与 `linuxwebtool-prodfordev` 共享同一宿主 `/data/lwt`，二者 dsh 卷互相独立但注册表内容不同；本文所有“Dev70 现状”均标注了具体卷，避免混淆。
