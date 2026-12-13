# 13. 插件桥接共享库 `lwt-plugin-runtime`（运行时自准备插件通用骨架）

> **文档标识**：`LWT-GUIDE-PLUGIN-013`
> **所属体系**：[LinuxWebTool 插件开发全景规范与工程指南](./README.md)
> **前置依赖**：[11. 运行时自准备与外部服务集成](./11-runtime-provisioning-and-external-service-integration.md)、[03. 网络 Ingress](./03-network-ingress-and-stealth-tunnel.md)
> **核心目标**：把「引导脚本 + 桥接进程 + 托管运行时」里与业务无关的骨架收敛成一份共享库，插件只写差异。
> **实证来源**：`plugins/cloudcli`、`plugins/web-vscode`、`plugins/dsh` 三个真实插件；方案见 [`plugin-bridge-runtime-shared-library-feasibility-and-architecture-plan.md`](../plugin-bridge-runtime-shared-library-feasibility-and-architecture-plan.md)。

---

## 1. 什么时候用

分册 11 描述的是「运行时自准备插件」这一形态：镜像里没有目标运行时，插件在数据卷内自己装、自己守护。那个形态里有两类代码：

| 类别 | 例子 | 是否共享 |
| :--- | :--- | :--- |
| **骨架** | 原子写 JSON、secrets 分离、版本目录软链翻转、作业注册表、子进程封装、HTTP 路由与鉴权、侧车进程监护 | ✅ 共享 |
| **差异** | 默认配置与校验、装哪个包、启动 argv/env、健康路径、上游是否真产出 | ❌ 插件自己写 |

本分册只讲共享那一半。差异那一半，参考 `plugins/dsh`：它是最小的完整示例。

**判断准则**：如果你正在写第二个「装 npm 包再守护一个进程」的插件，用这个库；如果只需要一个静态二进制，用分册 01 的 `build` 块即可。

---

## 2. 库的位置与引法

镜像内固定路径 **`/opt/lwt/lib`**，由 `Dockerfile` / `Dockerfile.dev` 的 `COPY plugins/_runtime/lib /opt/lwt/lib` 提供。

插件通过一个 6 行的解析器引用，**不要**直接写死 `/opt/lwt/lib`：

```js
// plugins/<id>/lib/runtime-lib.js（从 plugins/dsh 或 plugins/cloudcli 复制）
const { resolveLib } = require('./runtime-lib');
const { createConfigStore } = resolveLib('config');
```

解析顺序：

1. `LWT_RUNTIME_LIB`（显式覆盖，测试与调试用）
2. `/opt/lwt/lib`（容器布局）
3. `<repo>/plugins/_runtime/lib`（源码检出，本地与 CI）

**找不到就报错，不静默回退到插件内副本**——回退会重新制造这个库要消除的重复。

### 2.1 为什么不用 `NODE_PATH`、不做成 npm 包

- `NODE_PATH` 是全局搜索路径，任何同名模块都可能被抢占，出错时是静默的错误版本。
- 绝对路径引用显式、可读，缺失时立刻 `MODULE_NOT_FOUND`。
- 插件不经过 npm 安装，打成包只会多一层分发问题；镜像 `COPY` 是项目既有模式。

**代价**：插件不再自包含。缓解见 §6。

---

## 3. 可用模块

### 3.1 `config` — 配置与密钥

```js
const store = createConfigStore({
  volumeDir,          // 插件数据卷根目录
  defaults,           // 非敏感默认值
  secretFields,       // 永不写进 config.json 的字段
  pick,               // 可选：把传入补丁投影到已知键
  validate            // 可选：归一化/校验，抛错则拒绝写入
});
store.loadConfig();     store.saveConfig(patch);
store.loadSecrets();    store.saveSecrets(patch);
store.publicView(cfg, secrets);   // 密钥只回 <field>Set: true
store.writeJsonAtomic(file, value, mode);
store.readJson(file, fallback);
store.ensureDir(dir);
```

**行为边界**：

- `loadConfig` 每次都跑 `validate`，包括只有默认值的情况——派生字段（如 `allowRemote`）因此总是存在。**这意味着默认值本身必须合法**。
- `validate` 抛错时 `saveConfig` 不写盘，旧文件保持原样。
- `secretFields` 里的字段会被强制从 config 中剥离，无论调用方传了什么。
- `publicView` 只返回布尔，永远不回显原值。
- 所有写盘都是「同目录临时文件 + rename」，失败不留半个文件。

### 3.2 `runtime` — 版本目录与受管 Node

```js
const rt = createRuntime({ volumeDir });
rt.resolveNode();        // { bin, version, managed }  managed 优先，缺失返回 null，不抛错
rt.listVersions();
rt.currentVersion();     // '1.2.3' 或 null
rt.currentModulesDir();
rt.versionDir(v);
rt.activateVersion(v);   // 原子翻转 current 软链；目标不存在则抛错
rt.pruneVersions(keep);  // 保留 keep 与 current
rt.readState(); rt.writeState(patch);
rt.dirSize(dir);
```

**行为边界**：

- `resolveNode` 顺序固定：受管副本 → PATH 中的 `node` → `null`。
- `activateVersion` 先验证目标目录存在，再做两步 rename（overlay 与 Windows 不能直接覆盖已有软链）。
- `pruneVersions` 永远保留 `current` 指向的那一版。

### 3.3 `jobs` — 异步作业与子进程

```js
const registry = createJobRegistry({ jobsPath, maxLogLines, successState });
registry.create(kind); registry.update(id, patch); registry.log(id, text);
registry.get(id); registry.latest(kind); registry.active(); registry.persist();

jobsLib.run(cmd, args, { cwd, env, onLog, timeoutMs });   // 永不 reject
jobsLib.npmBinary(nodeBin);
jobsLib.npmEnv({ registry, cacheDir, mirrors, extraEnv });
jobsLib.executeSteps(steps, registry, jobId, ctx);
```

**行为边界**：

- 构造时把磁盘上残留的 `running` / `queued` 作业标为 `interrupted`（桥接重启后的惰性对账），UI 不会永远转圈。
- `run` 失败时 resolve `{ code: -1, error }`，不 reject；超时用 `SIGKILL`，**Windows 走 `taskkill /T /F` 杀整棵进程树**。
- `npmBinary` 在 Windows 上会找 `npm.cmd`。
- `npmEnv` 的 `extraEnv` 最后应用，插件据此设置 `HOME` / `PATH`。

### 3.4 `server` — HTTP 骨架

```js
const authorized = serverLib.createAuthorizer({
  getBridgeToken: () => store.loadSecrets().bridgeToken,
  bridgeTokenHeader: 'x-lwt-<id>-token'
});
const { server } = serverLib.createBridgeServer({
  routes,                 // { 'GET /health': (req,res) => ... }
  resolve,                // 可选：动态路径，如 /install/{id}
  authorized,
  publicPaths: ['/health'],
  maxBodyBytes
});
serverLib.json(res, 200, body);
serverLib.readBody(req, maxBytes);
```

**行为边界**：

- 默认鉴权接受二选一：匹配的桥接令牌，或平台会话（`Authorization` / `X-LWT-Token` / `lwt_token` cookie 中的 JWT）。
- 未匹配路由返回 **JSON 404**，不是 HTML。
- 处理器抛错时返回 `{ ok: false, error }`，不泄漏堆栈；`err.status` 会被采用。

### 3.5 `supervisor` — 侧车进程监护

```js
const sup = createSupervisor({
  name: 'my sidecar',
  port: () => config.port,      // 也可传数字，或省略
  healthPath: '/health',
  strategy: {
    spawn: () => ({ command, args, cwd, env, port }) || { error: '为何不能启动' },
    health: async () => true,   // 可选，覆盖默认的端口探测
    stop: async () => {}        // 可选，SIGTERM 前的优雅关闭
  }
});
await sup.start(); await sup.stop(); await sup.restart();
sup.describe();   // { state, pid, port, url, startedAt, lastError, logTail }
```

**行为边界**：

- 就绪判定是「HTTP 探测通过」，不是「进程还活着」。
- 自动重启有上限（默认 3 次），用线性退避。
- 停止时先 SIGTERM，宽限期后 SIGKILL。
- **终止判定同时看 `exitCode` 与 `signalCode`**：被信号杀死的进程 `exitCode` 是 `null`。

### 3.6 `boot.sh` — 引导脚本

插件的 `hooks/boot.sh` 只需要一个变量块：

```bash
#!/bin/bash
set -eu
SELF_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PLUGIN_DIR="$(cd "$SELF_DIR/.." && pwd)"

BOOT_LIB="${LWT_RUNTIME_LIB:-/opt/lwt/lib}"
if [ ! -f "$BOOT_LIB/boot.sh" ]; then
  BOOT_LIB="$(cd "$SELF_DIR/../../_runtime/lib" && pwd)"
fi

# 必填：共享脚本位于 /opt/lwt/lib，它自己的位置无法推断是哪个插件在启动
export LWT_BOOT_PLUGIN_DIR="$PLUGIN_DIR"
export LWT_BOOT_NAME="my-plugin"
export LWT_BOOT_DEFAULT_PORT=18081
export LWT_BOOT_NODE_VERSION="24.24.0"
export LWT_BOOT_ENTRY="lib/bridge.js"
export LWT_BOOT_VOLUME_ENV="MY_PLUGIN_VOLUME_DIR"
export LWT_BOOT_PLUGIN_DIR_ENV="MY_PLUGIN_PLUGIN_DIR"
export LWT_BOOT_NODE_ENV="MY_PLUGIN_NODE_VERSION"
export LWT_BOOT_MKDIRS="home workspaces"
exec /bin/bash "$BOOT_LIB/boot.sh"
```

共享脚本负责：架构探测、三层 Node 解析（受管 → PATH → 下载）、npmmirror 回退、CRLF 清洗、`exec` 桥接。解析全部失败时退出码 **78**。

> `LWT_BOOT_PLUGIN_DIR` 是必填项。共享脚本不能把自己的 `$0` 当作插件目录——它在镜像里位于 `/opt/lwt/lib/boot.sh`。

---

## 4. 一个最小插件长什么样

`plugins/dsh` 是参照实现。它的文件分工：

| 文件 | 内容 |
| :--- | :--- |
| `plugin.json` | 清单；`transport.mode = "subpath_proxy"` |
| `hooks/boot.sh` | 上面那 14 行 |
| `hooks/status.sh` | 卡片诊断，输出单行 JSON |
| `lib/runtime-lib.js` | 解析器（从别的插件复制） |
| `lib/config.js` | 默认值 + 校验 + `createConfigStore` |
| `lib/runtime.js` | `createRuntime` + dsh 专属查找（CLI 路径） |
| `lib/installer.js` | 作业适配 + 装 dsh 的步骤 |
| `lib/service.js` | supervisor 的两个策略：怎么 spawn、怎么探健康 |
| `lib/headless.js` | **不通用化的部分**：判断上游是否真产出 |
| `lib/bridge.js` | 路由表 + 少量业务端点 |
| `ui/index.html` | 零构建控制台 |

---

## 5. 不该共享的东西

以下三类**必须留在插件里**，硬抽象会变成万能 if：

| 类别 | 为什么 |
| :--- | :--- |
| **上游语义** | CloudCLI 的「成功」是 `messages` 非空且 token > 0；dsh 的是退出码 0 且有最终 assistant 文本。语义天然不同。 |
| **字段 schema 与校验** | 每个插件的配置项、范围、默认值都不同。 |
| **启动参数与凭据落盘方式** | `--port` 与 `SERVER_PORT`；`ANTHROPIC_API_KEY` 与 rc 文件注入。 |

库只提供「怎么跑」，不提供「跑什么算成功」。

---

## 6. 版本纪律

共享库是镜像的一部分，插件是分发物。两者会漂移，所以：

1. 每个模块导出 `API_VERSION`；插件启动时可断言。
2. **不删导出、只增**；语义变更用新函数名。
3. 库内禁止：读 `LWT_*` 环境变量（参数传入）、依赖 `/app` 绝对路径（由 `volumeDir` 推导）、`process.exit()`、写 stdout。
4. `/opt/lwt/lib` 在运行时文件系统是可写的（生产 rootfs 是 btrfs rw），所以库必须只做纯计算：不持有密钥、不做鉴权决策。

`plugins/_runtime/tests/` 是这份契约的可执行版本，改动库后必须全绿。

---

## 7. 迁移已有插件

按层推进，每层结束都要保持插件可运行：

| 顺序 | 抽什么 | 验收 |
| :--- | :--- | :--- |
| 1 | `config` + `runtime` | `/status` 字段逐字段不变 |
| 2 | `jobs` | 安装作业状态流转一致；重启后 `interrupted` |
| 3 | `server` + `boot.sh` | `/health`、鉴权、三层 fallback 不变 |
| 4 | `supervisor` | 启动、崩溃重启、停止语义不变 |

回退方式：插件改回自带副本（原文件在 git 历史），库文件可留可删。
