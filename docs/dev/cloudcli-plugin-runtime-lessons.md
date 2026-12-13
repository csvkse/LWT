# 插件运行时自准备与外部服务集成：CloudCLI 实证复盘

> 本文沉淀 `plugins/cloudcli`（LWT 内置 CloudCLI 自托管插件）从零开发、Dev 部署到浏览器验收全过程中**只有真实运行才暴露**的问题与做法。
> 规范层已沉淀为 [11. 运行时自准备与外部服务集成](../plugin-development-guide/11-runtime-provisioning-and-external-service-integration.md)，本文只记录「当时是怎么发现、怎么判定的」。
> 方案与决策背景见 [CloudCLI 插件可行性与架构方案](../cloudcli-remote-agent-plugin-feasibility-and-architecture-plan.md)。

---

## 一、起始假设与真实环境的偏差

调研阶段的两个前提，在实施第一天就被推翻。

| 假设 | 实测事实 | 影响 |
| :--- | :--- | :--- |
| 「生产镜像里有 node，插件可以直接 `node xxx.js`」 | `docker exec linuxwebtool sh -c 'node -v'` → `node: not found`；`/usr/local/bin/node` 存在但执行报 `sh: /usr/local/bin/node: not found`（只读挂载的是宿主同路径，里面是指向容器内不存在路径的坏链） | 所有入口必须走「先下载受管 Node」分支，不能用 `command -v node` 判断可用性 |
| 「npm 生态装包是常规操作，`npm install` 即可」 | 容器内 `github.com:443` 超时，`objects.githubusercontent.com` 也失败；`better-sqlite3` 的 `prebuild-install` 拉包失败后回退 `node-gyp`，因容器无 `python3` 直接失败 | 必须配 npmmirror 二进制镜像；必须验证「断 GitHub 仍能装」 |

**教训**：调研阶段的「镜像里应该有 X」这类判断，一定要在目标容器里用 `command -v` + 实际执行双重验证，并检查 `/usr/local/bin` 这类挂载目录里是否有坏链。

---

## 二、`node-pty` 的静默 SIGSEGV：最费时间的一个坑

### 现象

在 Alpine 探测容器里：

```bash
node -e "require('node-pty'); console.log('OK')"      # → OK
node probe.mjs                                          # spawn 一次 pty → Segmentation fault
```

`require` 成功，`spawn` 崩溃。退出码 139，无任何 JS 栈。

### 定位过程

1. `readelf -d node_modules/node-pty/prebuilds/linux-x64/pty.node` → `NEEDED libc.so.6`（glibc），无 musl 变体。
2. 读包内 `scripts/prebuild.js`：只按 `${process.platform}-${process.arch}` 找 `prebuilds/linux-x64`，**永远不看 musl**。
3. 于是加载了 glibc 版 `.node`，musl 动态加载器在首次调用 `forkpty` 系路径时崩。

### 修复与验证

`@homebridge/node-pty-prebuilt-multiarch@0.15.0` 的 tarball 同时带 `prebuilds/linux-musl-x64/pty.node`，覆盖后 spawn 正常：

```bash
cp cache/package/prebuilds/linux-musl-x64/pty.node \
   versions/<ver>/node_modules/node-pty/prebuilds/linux-x64/pty.node
node probe.mjs    # → {"out":"PTY_RUN_OK\r\nx86_64\r\n"}
```

**经验**：原生模块的校验必须包含「真实调用一次」，`require` 成功不代表可用。安装流水线里的 `verify` 步骤因此固定为「require 三个原生模块 + 真实 spawn 一次」。

---

## 三、超时是平台强加的，不是我们选的

第一版把安装做成 `hooks/install.sh` 自定义动作，Dev 上点一次就失败。查代码才发现 `PluginManager.Actions.cs` 用 `PluginResiliencePipeline.GetOrCreate(manifest.Id)` 包住动作，默认 **30 秒**超时。

同一时间段还有两个隐含时限：

- `PluginReadinessProber`：15 秒内探针不通 → `Degraded`。
- `PluginOperationCoordinator`：并发 4、排队 2 秒。

**改为**：`POST /install` 返回 `202 + jobId`，后台跑 `npm → patch → verify → activate`，UI 轮询 `/install`。Dev 实测安装约 5 分钟，全程插件不退出、探针不抖动。

**经验**：写插件前先确认所有「会被平台包一层超时」的位置（自定义动作、启动探针、操作协调器），把长任务挪到自己的 HTTP 端点里。

---

## 四、代码改了但行为没变：两份插件目录

Dev 部署只更新 `/app/plugins/<id>`，而运行时 `PluginManager._pluginsRoot` 是 `<contentRoot>/data/plugins`。改完 `lib/*.js` 后插件仍是旧行为，日志里也看不到新字符串，排查了半小时。

**正确做法**（每次 Dev 重建后）：

```bash
cp -rf /app/plugins/cloudcli/. /app/data/plugins/cloudcli/
chmod -R +x /app/data/plugins/cloudcli
```

**同类问题**：Webview iframe 会缓存 `index.html`。验收时必须给 `src` 加时间戳参数，或点弹窗里的「刷新」。

**通用判据**：改完代码先 `grep` 容器内目标文件确认新字符串存在，再去点 UI。

---

## 五、`window.open` 被 sandbox 拦掉

验收「打开 CloudCLI」时，点按钮无反应，Console 只有：

```
Blocked opening 'http://10.126.1.70:18086/' in a new window because the request was made in a
sandboxed frame whose 'allow-popups' permission is not set.
```

查 `PluginWebviewModal.js`：

```html
sandbox="allow-scripts allow-forms allow-same-origin allow-downloads allow-modals"
```

无 `allow-popups`。

**决策**：不改宿主 sandbox（影响所有插件，属于全局安全面变更），改为插件页内自建全屏 iframe 工作区。外部服务与插件页不同源，跨域 iframe 不受影响，只有 `window.open` 受限。

---

## 六、状态语义合并导致的假故障

控制台顶部徽标显示「运行时缺失」，可 CloudCLI 明明在跑、`/health` 200、进程 `state=running`。

根因：UI 用 `data.runtime.nodeInstalled`（受管 Node 是否在数据卷）驱动「运行时」徽标，而 Dev 镜像自带 `node`，走的是系统 Node 兜底分支——受管 Node 确实没装，但运行时**可用**。

**修复**：拆成三个独立量对外暴露。

```js
runtime: {
  nodeInstalled,      // 受管 Node 在不在数据卷
  nodeAvailable,      // 有没有可用 Node（含系统）
  nodeSource,         // 'managed' | 'system'
  cloudcliInstalled,  // 外部服务依赖树是否就位
  activeVersion,
}
```

按钮可用性也随之分档：`安装` 看 `nodeAvailable`；`启动` 看 `nodeAvailable && cloudcliInstalled`；`打开` 看进程 `state === 'running'`。

**经验**：任何「就绪」判断只要涉及两个以上独立前置条件，就别用一个布尔量表达。

---

## 七、上游「200 假成功」

`POST /api/agent` 在未登录时返回：

```json
{
  "success": true,
  "messages": [{ "kind": "text", "content": "Not logged in · Please run /login" }],
  "tokens": { "totalTokens": 0 }
}
```

HTTP 200。直接透传会让调用方以为成功却拿不到任何结果。

**桥接层转码**：

```js
const producedNothing = messages.length === 0 && !tokens.totalTokens;
const providerError = messages.find((m) => m.kind === 'error')
  || (/not logged in|unauthori[sz]ed|not authenticated/i.test(JSON.stringify(messages)) ? messages[0] : null);
if (producedNothing || providerError) {
  return json(res, 502, {
    ok: false,
    error: providerError?.content,
    hint: 'authenticate the provider CLI first (claude /login or ANTHROPIC_API_KEY)',
    sessionId,
  });
}
```

**通用原则**：代理层不能默认「2xx 就等于成功」。要按业务语义判定「有无实际产出」，并给出可操作的 hint。

---

## 八、凭据注入的验证方法

密钥存 `secrets.json`（0600），由桥接 `spawn` 时注入子进程环境。验证不靠「看代码」，而看进程环境：

```bash
# 写入密钥并重启后
cat /proc/<child-pid>/environ | tr '\0' '\n' | grep -c ANTHROPIC_API_KEY   # → 1

# 清空密钥并重启后
cat /proc/<child-pid>/environ | tr '\0' '\n' | grep -c ANTHROPIC_API_KEY   # → 0
```

另外确认接口不回显：

```python
d = put('/config', {'secrets': {'anthropicApiKey': 'sk-ant-test-placeholder'}})
assert d['secrets']['anthropicApiKey'] is True          # 只返回是否已设置
assert 'sk-ant-test-placeholder' not in json.dumps(d)   # 原文不外泄
```

最后跑全仓门禁：

```bash
node .githooks/security-gate.cjs --full   # 扫描 1313 文件通过
```

---

## 九、Dev 容器里做 API 冒烟的正确姿势

三个细节反复踩：

1. **没有 `curl`**，只有 `wget`。复杂请求用 Python `urllib`。
2. **`-RemoteExec` 走 SSH 单引号包裹**，嵌套的 `sh -c 'docker exec … sh -c "…"'` 引号会被吃掉，甚至整条命令 127/2 退出。稳妥做法：本地写脚本 → `base64 -w0` → 远端 `base64 -d` 落地 → 执行。
3. **登录凭据在数据卷**：`/app/data/admin.json` 的 `generatedPassword`。不要用 `env/.envdev` 的 `WEB_ADMIN_PASSWORD`（该项可能为空）。

```python
pw = json.load(open('/app/data/admin.json')).get('generatedPassword') or ''
```

---

## 十、端口选择：先看发布区间

LWT 端口池是 `18000~18999`，但 Dev 容器只发布了：

```
-p 18080-18090:18080-18090
-p 10801-10815:10801-10815
```

如果按设计文档随手选 `18185`，CloudCLI 起来了但浏览器连不上。最终 CloudCLI 用 `18086`（区间内），桥接由平台分配 `18085`。

**经验**：`network.port` 只是「期望值」，实际可用区间取决于部署脚本的 `-p` 映射；选之前先读 `deploy-remote.ps1`。

---

## 十一、时间线（便于复现）

| 阶段 | 关键动作 | 结果 |
| :--- | :--- | :--- |
| 调研 | 三个临时 Alpine 探测容器验证 Node/npm/原生模块 | 确认 musl 问题与镜像源要求，探测容器已删除 |
| P0 | 清单 + `boot.sh` + 最小 `bridge.js` | 本机 `PORT=18099` 跑通 `/health` `/status`（401 鉴权生效） |
| P1 | `installer.js` 异步安装 | 本机装成；Dev 上首次因「旧代码仍在内存」误报 musl 解包失败，重启桥接后通过 |
| P2 | 子进程守护 + UI | Dev 上 `npm install` 成功、`current` 软链建立、CloudCLI `/health` 200 |
| P3 | Agent 代理 | 发现 `claude` 二进制未定位（`Claude Code native binary not found at claude`），改为探测 `@anthropic-ai/claude-agent-sdk-linux-<arch>-musl/claude` 后正常启动 |
| 验收 | 浏览器 | 插件卡片运行中；控制台三徽标正确；CloudCLI 内嵌可完整操作；密钥生命周期与不回显验证通过 |

---

## 十二、可复用的检查顺序

遇到「插件装好了但用不了」时，按此顺序排查，通常三步内定位：

1. **代码到没到容器**：`grep` 目标字符串 in `/app/data/plugins/<id>`（不是 `/app/plugins`）。
2. **进程与端口**：`/health` 直连桥接；`ss -ltnp` 看外部服务是否在发布区间内监听。
3. **上游语义**：直接打上游端点看原始响应，别只看桥接封装后的结果。

再往下才是原生模块、凭据、沙箱这类深层原因。
