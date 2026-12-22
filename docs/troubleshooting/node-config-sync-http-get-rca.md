# 节点运维页 `http.get is not a function` 根因分析与整改报告

- **故障现象**：节点运维页（`prodfordev71` · `http://192.0.2.71:5272`）弹出 Toast：`读取配置同步目录失败: http.get is not a function`
- **故障组件**：`src/LinuxWebTool.WebHost/wwwroot/app/components/nodes/NodeConfigSyncPanel.js`
- **请求客户端**：`src/LinuxWebTool.WebHost/wwwroot/app/api/client.js`
- **结论性质**：静态代码与调用链已实证（确定性根因）；未改动任何业务代码，未提交 Git。
- **日期**：2026-12-22

---

## 1. 根因分析

### 1.1 直接根因（已证实）

`NodeConfigSyncPanel.js` 按 **axios 风格**调用了 `http.get(...)` / `http.post(...)`，但本项目 `api/client.js` 导出的 `http` 是一个 **可调用的异步函数**，并未挂载 `.get` / `.post` / `.put` / `.delete` / `.patch` 方法。

证据链：

| 位置 | 实际内容 | 说明 |
| :--- | :--- | :--- |
| `app/components/nodes/NodeConfigSyncPanel.js:2` | `import { http } from '../../api/client.js';` | 导入的是命名函数 `http` |
| `app/api/client.js:101-108` | `export async function http(url, { method = 'GET', params, body, timeoutMs, suppressErrorToast, skipUnauthorizedRedirect } = {})` | 唯一请求函数，通过第 2 参数 `method` / `body` 表达动词与请求体 |
| `app/api/client.js` 全文 | 仅导出 `http`、`httpGet`、`httpPost`、`streamPost`、`httpUpload`、`httpDownload`、`fetchTextAsset` 等独立函数 | **没有** `http.get = ...`、`http.post = ...` 或默认 axios 实例 |
| `NodeConfigSyncPanel.js:77-78` | `http.get(catUrl)`、`http.get(API.nodes.configSyncSnapshots(...)).catch(() => [])` | 访问函数对象不存在的属性 `get` → 立即抛出 `TypeError: http.get is not a function` |
| `NodeConfigSyncPanel.js:82-83` | `catch (err) { toast.error('读取配置同步目录失败: ' + err.message); }` | 捕获到该 `TypeError` 并拼接前缀，与线上 Toast 文案逐字吻合 |
| `NodeConfigSyncPanel.js:222-226` | `watch(() => [nodeId.value, direction.value], () => { ... loadCatalogAndSnapshots(); }, { immediate: true })` | 组件挂载/节点切换即触发，因此打开节点运维页立即报错 |
| `NodeOpsDrawer.js:7,383` | `import NodeConfigSyncPanel` / `<NodeConfigSyncPanel v-if="node?.id" :node="node" />` | 该面板被直接嵌入节点运维抽屉 |

**完整调用链**：

```
打开节点运维抽屉（NodeOpsDrawer，node.id 存在）
  └─ 渲染 <NodeConfigSyncPanel :node="node" />
       └─ setup() 注册 watch([nodeId, direction], ..., { immediate: true })
            └─ loadCatalogAndSnapshots()
                 ├─ 计算 catUrl（push → API.nodes.configSyncLocalCatalog / pull → API.nodes.configSyncRemoteCatalog(id)）
                 ├─ Promise.all([ http.get(catUrl), http.get(snapshotsUrl).catch(...) ])
                 │    └─ 求值参数时访问 http.get → 属性不存在，同步抛 TypeError
                 │        （尚未发出任何网络请求，后端接口与网络均非根因）
                 └─ catch (err) → toast.error('读取配置同步目录失败: ' + err.message)
                      └─ 页面出现 Toast：读取配置同步目录失败: http.get is not a function
```

补充：`NodeConfigSyncPanel.js` 中同源缺陷共 **6 处**：

| 行号 | 错误写法 | 预期语义 |
| :--- | :--- | :--- |
| 77 | `http.get(catUrl)` | GET 读取目录 |
| 78 | `http.get(API.nodes.configSyncSnapshots(...)).catch(() => [])` | GET 读取快照列表 |
| 110 | `await http.post(API.nodes.configSyncPreview(nodeId.value), { ... })` | POST 预检 |
| 174 | `await http.post(API.nodes.configSyncRollback(nodeId.value), { ... })` | POST 回滚 |
| 184 | `await http.post(API.nodes.configSyncRuntimeStream(nodeId.value), { ... })` | POST 流式同步 |
| 194 | `await http.post(API.nodes.configSyncApply(nodeId.value), { ... })` | POST 执行同步 |

### 1.2 隐藏的第二层缺陷：返回结构契约不匹配（已证实）

即使仅把 `http.get` 改为 `httpGet`、`http.post` 改为 `httpPost`，该面板仍不能正确工作，因为它同时假设了 axios 的“直接返回响应体”语义，而本项目 `http` 系列统一返回信封结构 `{ ok, data, status, message }`（`api/client.js:184`、`httpGet`/`httpPost` 位于 `187-193`，均透传该信封）：

- 第 80 行 `catalog.value = catRes || null;` 会把整个信封对象当作目录对象，导致模板中 `catalog.domains`（第 274 行）、`catalog.pluginVolumes`（第 43-44 行）全部为空。
- 第 81 行 `snapshots.value = Array.isArray(snapRes) ? snapRes : [];` 中 `snapRes` 是对象，永远得到 `[]`。
- 第 120 行 `preview.value = res;` 会把信封当成预览结果，`preview.planDigest` / `preview.domains` 等失效。
- 第 180/191/209 行 `res.message` 读到的是信封顶层错误消息（成功时通常为 `undefined`），而不是业务响应体里的 `message`；正确路径应为 `res.data?.message`。
- 第 78 行 `.catch(() => [])` 对该客户端无效：`http()` 对网络/非 2xx 是 **resolve** `{ ok:false, ... }` 而不是 reject（`client.js:133-141, 165-173`），必须显式判断 `res.ok`。
- `http()` 默认 `method = 'GET'`，因此所有 POST 必须显式传 `{ method: 'POST', body }`，否则会退化为 GET（也规避 `FE-API-METHOD` 对路由方法不匹配的检查）。

同时，后端配置同步接口返回的是 **裸 JSON 业务对象**，而非信封（例如 `NodeConfigSyncController.cs:130-259` 的 `Results.Json(engine.GetCatalog(...))`、`Results.Json(preview)`、`Results.Json(result)`、`Results.Json(list)`），信封仅由 `api/client.js` 在客户端统一包装。因此修复时必须在调用侧解包 `res.data`。

### 1.3 引入背景（Git 历史，已证实）

- `NodeConfigSyncPanel.js` 首次出现于提交 `af14ebd`（`feat(media,nodes,remote-browser,ops): add HLS video suite, node config sync, CDP recovery, and HotBundle/self-container guards`，2026-12-20），为新增文件，整文件一次性写入即包含 axios 风格调用。
- `git log -S "http.get" -- src/LinuxWebTool.WebHost/wwwroot` 只命中 `af14ebd`；`api/client.js` 历史中从未导出或挂载过 `http.get`。说明该写法属于新组件“凭惯例手写”而非既有 API 被破坏。
- 同批次相邻组件 `NodeOpsDrawer.js` 使用的是正确写法：`await http(API.nodes.opsSummary(id), { method: 'GET', ... })` 并访问 `res.data`（`NodeOpsDrawer.js:66-68` 等），可见规范本身明确，只是在新增面板中未被遵守。

### 1.4 为什么既有门禁/测试未拦截（已证实）

| 门禁/测试 | 为什么没报 |
| :--- | :--- |
| `frontend-gate.cjs` → `FE-API-SIGNATURE`（静态扫描，`316-340`）及 `tests/frontend/api-signatures-and-callability.test.mjs` | 只扫描 `API.xxx` 是否存在于 `config.js`、以及非函数是否被当函数调用；不解析 `http` 客户端的成员属性 |
| `frontend-gate.cjs` → `FE-API-METHOD`（`860-907`） | 调用点正则为 `\b(httpUpload\|httpDownload\|http)\s*\(`，仅匹配 `http(`，**不匹配** `http.get(` / `http.post(`，因此既不校验动词也未触发任何错误 |
| `frontend-gate.cjs` → `FE-NO-FETCH` | 只禁止业务文件直接出现 `fetch(`；`http.get` 不含 `fetch`，不违规 |
| `frontend-gate.cjs` → `FE-IMPORT-EXPORT` 及 `tests/frontend/esm-import-integrity.test.mjs` | 只校验 `import { http }` 的目标模块确实导出了 `http`。`http` 确实导出了，但**未校验其成员/调用签名** |
| ESLint（`wwwroot/eslint.config.mjs` + `verify-fast.mjs:79-83`） | 规则仅为 `js.configs.recommended` 等语法级规则，`http.get` 属于合法 JS 属性访问，`no-undef` 也不会报（`http` 已定义）；且当前环境 `wwwroot/node_modules` 未安装，`verify-fast.mjs` 直接走 `SKIP: [5/7] ESLint (node_modules 未安装...)` |
| 无 TypeScript / `checkJs` | 仓库无 `tsconfig.json`/`jsconfig.json`，纯原生 ESM 无类型检查，函数对象上不存在的方法只能在运行时报错 |
| `scripts/verify-ui-and-agent-contracts.mjs` | 只覆盖 popover/增强器/CloudCLI shim 等特定契约，不涉及 HTTP 客户端调用 |
| 前端单测 | `tests/frontend/node-ops-batch1.test.mjs` 仅测试 `config.API`、`DangerConfirmModal` 与 `NodeOpsDrawer`，未加载/未覆盖 `NodeConfigSyncPanel`；`NodeOpsDrawer` 测试以同步对象 mock `api/client.js`，即使被测也不会暴露 `http.get` |

结论：该缺陷落在“导出名存在但成员不存在 + 调用形状错误”的静态门禁盲区，且缺少对应组件行为测试。

---

## 2. 全仓同类隐患排查

排查范围：`src/LinuxWebTool.WebHost/wwwroot/`（含 `app/` 下全部 js/html/css，排除 `vendor/`）、`plugins/**/ui`（插件前端页面）、`tests/frontend`（仅作对照）。搜索模式覆盖 `http.get/post/put/delete/patch`、`http['get']`、`const { get } = http`、其他 axios-like 客户端对象（`api.`/`client.`/`request.`/`fetchClient.` 等）调用。

### 2.1 前端业务代码中的同类误用（需清理）

| 文件 | 行号 | 误用 | 说明 |
| :--- | :--- | :--- | :--- |
| `src/LinuxWebTool.WebHost/wwwroot/app/components/nodes/NodeConfigSyncPanel.js` | 77 | `http.get(catUrl)` | 当前线上报错点 |
| 同上 | 78 | `http.get(API.nodes.configSyncSnapshots(...)).catch(() => [])` | 同上，且 `.catch` 语义不成立 |
| 同上 | 110 | `http.post(API.nodes.configSyncPreview(id), {...})` | 同文件 |
| 同上 | 174 | `http.post(API.nodes.configSyncRollback(id), {...})` | 同文件 |
| 同上 | 184 | `http.post(API.nodes.configSyncRuntimeStream(id), {...})` | 同文件 |
| 同上 | 194 | `http.post(API.nodes.configSyncApply(id), {...})` | 同文件 |

**结论：这是全仓 `wwwroot/app` 中唯一存在 `http.<verb>(` 误用的文件**（grep 命中 6 处，全部在同一文件）。但该文件同时存在“返回信封未解包”的契约误用（见 1.2），应作为同一批整改对象。

### 2.2 排查中命中但**不属于**本缺陷的位置（已甄别）

| 位置 | 命中模式 | 结论 |
| :--- | :--- | :--- |
| `plugins/cloudcli/lib/cloudcli.js:139`、`plugins/paseo/lib/paseo.js:47,242`、`plugins/dsh/lib/service.js:320`、`plugins/caddy-server-manager/hooks/status.js:6`、`plugins/web-vscode/lib/vscode.js:286`、`plugins/orca/lib/orca.js:119`、`plugins/_runtime/lib/supervisor.js:93` | `http.get(...)` | Node.js 服务端内置模块 `node:http`（`http.get(options, cb)`），与浏览器 `api/client.js` 无关，不是缺陷 |
| `plugins/*/ui/*.js`、`plugins/*/ui/index.html` | 无 `http.<verb>` / `api.<verb>` 命中 | 插件 webview 未发现同类误用 |
| `tests/frontend/orca-plugin-contract.test.mjs:100`、`paseo-plugin-contract.test.mjs:80`、`remote-browser-plugin-contract.test.mjs:33` | `http.get(...)` | Node 测试中探测本地端口的 `node:http`，非前端请求封装 |
| `src/LinuxWebTool.WebHost/wwwroot/app/assistant/AssistantScreenshot.js:41`、`registry-dom.js:31` | `el.attributes.get(...)` | DOM `NamedNodeMap.get`，正常 API |
| `src/LinuxWebTool.WebHost/wwwroot/app/**` 其余文件 | 统一使用 `http(url, { method, body })` 或 `httpGet/httpPost/httpUpload/httpDownload/streamPost` | 与 `api/client.js` 契约一致 |

**补充风险观察（非本次运行时错误，但建议纳入后续契约守护）**：
- 全仓存在 `httpGet`/`httpPost` 26 处引用，其返回同样是信封结构，调用侧需统一 `res.ok` / `res.data` 解包；目前未见第二份 `NodeConfigSyncPanel` 那样直接假设裸响应体的新增组件（除本文件外），但静态门禁未对“解包”做统一约束。
- `api/client.js` 不存在默认导出（`export default`），默认导入也会被 `FE-IMPORT-EXPORT` 拦截，已覆盖。

---

## 3. 现有基础设施与第三方库复用性评估

### 3.1 现有基础设施盘点

| 能力 | 现状 | 对本问题的适用性 |
| :--- | :--- | :--- |
| `app/api/client.js` | 零依赖原生 `fetch` 封装；导出 `http`（可调用，选项式）、`httpGet`、`httpPost`、`streamPost`、`httpUpload`、`httpDownload`、`fetchTextAsset`；统一信封 `{ ok, data, status, message }`、同源 Cookie、401 跳转、错误 Toast、节点代理 URL 改写（`requestUrl.js`） | **已是唯一正确入口**，无需引入库；只需修正调用方式并按信封解包 |
| `app/api/requestUrl.js` | `buildUrl` / `isProxiedRequest`，处理 `/api/Nodes/{id}/proxy/` 透明改写与活跃节点路由 | 任何替换客户端都必须保留此能力；直接复用最稳 |
| `frontend-gate.cjs` | 1670 行零依赖 Node 静态门禁，已含 `FE-NO-FETCH`、`FE-API-OWNERSHIP`、`FE-API-SIGNATURE`、`FE-API-METHOD`、`FE-IMPORT-EXPORT` 等 60+ 规则，支持 baseline（只减不增）与内嵌 `node --test` 行为门禁 | **最佳扩展点**：新增一条针对 `api/client.js` 导出形状的规则即可在毫秒级拦截 |
| `tests/frontend/*.test.mjs` | Node `vm.SourceTextModule` 无构建组件测试框架，已有 `api-signatures-and-callability.test.mjs`、`esm-import-integrity.test.mjs`、`node-ops-batch1.test.mjs` 等 | 可直接新增/扩展静态门禁测试与 `NodeConfigSyncPanel` 行为测试，无需新框架 |
| `scripts/verify-ui-and-agent-contracts.mjs` | 929 行零依赖契约脚本（popover/增强器/CloudCLI 等专项） | 可在其中追加客户端调用契约，或保持职责聚焦由 `frontend-gate.cjs` 承担 |
| ESLint | `wwwroot/package.json` devDependency（eslint 9 + @eslint/js + globals），仅用于门禁 lint；`eslint.config.mjs` 只有推荐规则与一条时间格式限制；`verify-fast.mjs` 在 `node_modules` 缺失时直接 SKIP；当前环境未安装 | 可作为可选增强（如 `no-restricted-properties` / 自定义规则），但不可作为唯一防线（依赖安装且当前被跳过） |
| TypeScript / JSDoc `checkJs` | 无 `tsconfig.json` / `jsconfig.json`，无 typescript 依赖 | 可选增量引入（仅 `tsc --noEmit --allowJs --checkJs`，零运行时/零打包），但需新增 dev 依赖与基线收敛 |
| 第三方运行时库 | `wwwroot/index.html:25-30` 使用原生 `<script type="importmap">` 映射 `vendor/vue...`；`app/vendor/` 仅本地化 vue/vue-router/xterm/hls/monaco 等，**无 axios/ky/ofetch** | 引入新库需 vendor 化或 importmap，且必须解决与 `FE-NO-FETCH`、401、代理重写、错误弹窗的去重整合 |

### 3.2 第三方库复用性评估（零构建原生 ESM 约束下）

| 库/方案 | 能否原生 ESM 直接加载 | 与现有封装关系 | 关键成本/风险 | 评估结论 |
| :--- | :--- | :--- | :--- | :--- |
| 原生 `fetch` 门面（现有 `api/client.js`，可补充 JSDoc） | 是（零依赖、零构建） | 直接复用；保持 `FE-NO-FETCH` 单一出口 | 需补调用侧正确用法与门禁；无非目标成本 | **首选，成本最低** |
| 给 `http` 挂载 `.get/.post/...` 兼容别名 | 是 | 需同时决定返回值是信封还是裸 `data`，与 `httpGet/httpPost` 及现有 100+ 调用站点语义冲突；隐藏“解包”问题，易造成二次误用 | 需改动 `client.js` 公共契约并回归全站；违背“单一调用形状” | **不推荐作为默认方案**（除非只做短期限时兼容且明确返回信封） |
| `axios` | 需 vendor 其浏览器 ESM/UMD 构建并接入 importmap；零构建可跑但体积最大 | 与现有同源 Cookie、401 跳转、节点代理 URL 改写、错误 Toast 全部重复实现或需重写 adapter；所有调用点需迁移 | 体积约 13KB+ gzip，新增依赖维护与门禁豁免面，错误模型与现有 `{ok,data}` 不同 | **不推荐**（为修一个调用形状问题引入整套运行时过重） |
| `ky` | ESM 原生可用，但需 vendor/importmap；依赖浏览器 fetch | 返回 `Response` 并在非 2xx reject，需绕/改现有统一错误与 401 处理；`FE-NO-FETCH` 需放宽或改造 | 小体积（数 KB），但仍需全站迁移+双封装清理；零构建下需手工 vendor 更新 | **不推荐**（收益不抵迁移成本） |
| `ofetch` | ESM 可用，但依赖 `destr`/`ufo` 等子依赖，零构建需逐个 vendor 或打包 | 返回解析后数据，同样与现有信封/401/Toast/代理重写重叠 | 依赖树与控制面增大，需处理非 JSON/流式接口适配 | **不推荐** |
| `openapi-fetch` + 代码生成 | 需 TypeScript 类型生成与构建/类型检查链路，与零构建原生 JS 方向冲突 | 需后端 OpenAPI 产物与 CI 生成步骤 | 引入构建依赖与生成物同步成本 | **不推荐（当前阶段）** |
| JSDoc + TypeScript `checkJs`（仅 `tsc --noEmit` 门禁，不打包） | 运行时零影响、零构建不变 | 给 `api/client.js` 增加 `@typedef HttpResult` / `@param` JSDoc，对 `app/**/*.js` 开启 `checkJs`（可先 `noImplicitAny: false` 增量收敛） | 需新增 typescript devDependency 与首次存量告警收敛；CI 需执行 `tsc` | **推荐作为第二阶段增强**（在静态规则之后） |
| ESLint 规则（`no-restricted-properties` 或自定义规则） | 仅开发期 | 针对 `http.get/post/...` 精确报错，配置成本低 | 当前 `node_modules` 未安装且 `verify-fast.mjs` 会跳过，单独依赖会漏拦 | **推荐作为补充，不替代 frontend-gate** |

---

## 4. 业界主流方案对比

针对“原生 JS/ESM 前端请求封装误用（方法别名不存在/返回契约不一致）”场景，对比以下四类主流治理方案：

| 维度 | 方案 A：统一原生 fetch 门面 + 调用点规范（含现有 `httpGet/httpPost`） | 方案 B：兼容 axios-like 方法别名（给 `http` 挂 `.get/.post/...`） | 方案 C：JSDoc + TypeScript `checkJs` 静态类型检查（+ ESLint 规则） | 方案 D：引入轻量库（`ky` / `ofetch`，或 `axios`） |
| :--- | :--- | :--- | :--- | :--- |
| **兼容性** | 完全兼容现有 `api/client.js`、代理改写、401、Toast；所有旧调用零改动 | 对 axios 写法源码兼容，但返回信封 vs 裸数据的语义必须二选一，易与现有 `httpGet` 调用者产生不一致 | 不改运行时；需兼容现有无类型代码，可通过 `noImplicitAny:false` 渐进 | `ky/ofetch` 需改写所有调用点与错误处理；`axios` 亦需全量迁移或并行双栈 |
| **零构建约束** | 完全满足（零依赖、零构建） | 完全满足 | 满足（`tsc` 仅 dev/CI 检查，不进入运行时与打包） | `ky/ofetch` 需手工 vendor 及 importmap/子依赖管理；`axios` 需 vendor 浏览器构建；均破坏“纯源码直出”简洁性 |
| **包体积** | 0 增量 | 0 增量（仅方法引用） | 运行时 0 增量；devDependency 仅开发机 | `ky` 约数 KB、`ofetch` 含子依赖更大、`axios` 约 13KB+ gzip |
| **错误发现时机** | 运行时报错（本次根因），除非配合门禁/测试 | 运行时不再报 `is not a function`，但返回结构误用仍可能运行时暴露 | **编写/提交/CI 阶段**即可发现：`http.get` 报 `Property 'get' does not exist on type ...`；`checkJs` 还能发现 `res.domains` 不存在、`res` 未按信封解包 | 若未接入类型/门禁，仍为运行时；库本身不解决误用调用形状问题 |
| **维护成本** | 极低：修 1 个文件 6 处 + 1 条门禁规则 + 1 个组件测试 | 中：扩展公共契约、明确返回值、回归全站并更新文档；后续仍可能出现 `.delete`/`.put` 语义歧义 | 中：新增 typescript/ESLint 依赖、首次存量收敛、维护 JSDoc 与 CI 步骤 | 高：vendor 更新、全站迁移、双栈清理、与现有门禁规则协调 |
| **对既有门禁的适配** | 与 `FE-NO-FETCH`/`FE-API-METHOD`/`FE-API-SIGNATURE` 天然一致，只需新增导出形状检查 | 需调整门禁对 `http.*` 的认知 | ESLint 可补充 `no-restricted-properties`；TS 检查独立于 `frontend-gate.cjs` | 需豁免或重写 `FE-NO-FETCH` 与 `api/client.js` 单一出口原则 |
| **结论** | **立即采用（止血 + 长期主路径）** | 可作极短期过渡但会固化歧义，不建议 | **中期增强（与门禁并行）** | **不采用** |

行业常见实践是“**单一 fetch 封装 + 类型/JSDoc 契约 + CI 静态规则**”，而不是为了统一调用形状引入额外 HTTP 库；尤其在零构建 ESM 项目中，vendor 第三方库的长期升级与体积成本高于收益。

---

## 5. 推荐整改方案与预防门禁

> 以下仅为方案建议，本次未修改任何业务代码。

### 阶段 1：最小止血修复（仅修 `NodeConfigSyncPanel.js`）

将 6 处 axios 风格调用改为项目统一的 `http(url, options)`，并**按信封契约解包与判错**（建议显式 `method`，保证 `FE-API-METHOD` 可识别 POST 路由）：

1. `loadCatalogAndSnapshots()`：
   - 目录：`const catRes = await http(catUrl, { method: 'GET' }); if (!catRes.ok) throw new Error(catRes.message || '读取配置同步目录失败'); catalog.value = catRes.data || null;`
   - 快照：`const snapRes = await http(API.nodes.configSyncSnapshots(nodeId.value, direction.value), { method: 'GET', suppressErrorToast: true }); snapshots.value = snapRes.ok && Array.isArray(snapRes.data) ? snapRes.data : [];`
   - 注意：去掉对 `http()` 的 `.catch(() => [])` 依赖（不会 reject）；若目录请求失败，`http` 默认已弹一次错误 Toast，上层 catch 再弹一次会重复提示，可对目录请求传 `suppressErrorToast: true` 或直接复用 `catRes.message` 仅在非 `http` 错误时提示。
2. `runPreview()`：`const res = await http(API.nodes.configSyncPreview(nodeId.value), { method: 'POST', body: { ... } }); if (!res.ok) throw new Error(res.message || '预检失败'); preview.value = res.data;`
3. `onDangerConfirm()` 三个分支（rollback / runtime-stream / apply）：
   - `const res = await http(url, { method: 'POST', body: { ... } }); if (!res.ok) throw new Error(res.message || '执行失败');`
   - 文案改为 `const message = res.data?.message || '回滚完成' / '流式同步完成' / '配置同步完成';`
   - 注意 `expectedPlanDigest` 仍取 `preview.value?.planDigest`（此时 `preview.value` 已是裸业务对象，语义恢复）。
4. 保持 `API.nodes.configSync*` 路径引用方式不变（`config.js:170-171`），不触碰后端。

**验收标准（阶段 1）**：
- 节点运维页加载不再出现 `http.get is not a function` Toast；Network 面板可见 `GET /api/Nodes/config-sync/local-catalog`（push）或 `GET /api/Nodes/{id}/config-sync/remote-catalog`（pull）及 `GET .../snapshots?direction=...`；
- 切换推送/拉取方向后目录与快照正确刷新，领域复选框/插件列表由真实 `catalog.domains` / `pluginVolumes` 驱动；
- Dry-Run 预览展示汇总、域列表与冲突项，`planDigest` 可生成；L2/L3 确认后的 apply/rollback/runtime-stream 成功与失败文案正确，失败时不出现“未定义”或重复弹窗；
- 新增 `tests/frontend/node-config-sync-panel.test.mjs`（`vm.SourceTextModule` + mock `api/client.js`），断言：仅调用可调用 `http` 且 GET/POST 方法、body 正确、信封解包后写入 `catalog/snapshots/preview`、`res.ok=false` 时不覆盖业务状态。

### 阶段 2：同类清理

- 全仓复核已完成：`wwwroot/app` 仅 `NodeConfigSyncPanel.js` 存在 6 处；无其他 `http.<verb>` 或平行客户端误用。
- 建议顺带在 `wwwroot/app` 做一次“返回信封使用规范”抽检：重点检查 `httpGet`/`httpPost` 调用点是否直接使用返回值当业务对象（可用简单脚本或人工抽查），并将 `NodeOpsDrawer.js` 作为参考范式写入前端开发文档。
- 明确插件 `plugins/**/lib` 中的 `http.get` 属于 `node:http`，不纳入前端整改，避免误改。

### 阶段 3：静态门禁防复发

1. **在 `frontend-gate.cjs` 新增规则 `FE-API-CLIENT-SHAPE`（或 `FE-HTTP-CALLABLE`，同步写入文件头规则清单）**：
   - 解析各业务文件对 `api/client.js` 的导入（含 `import { http }`、`import { http as req }`），确认 `http`、`httpGet`、`httpPost` 等为函数导出；
   - 禁止在导入符号上访问未导出/未定义的成员方法：正则/轻量 AST 检测 `\b<alias>\.(get|post|put|delete|patch|head|options)\s*\(` 以及 `\b<alias>\s*\[['"](get|post|...)\1\]`、`const { get } = <alias>`；
   - 报错文案明确指出应使用 `http(url, { method, body })` 或 `httpGet/httpPost`，并提示返回值为 `{ok,data,status,message}`。
2. **扩展现有 `FE-API-METHOD`**：
   - 将调用点识别从 `http(` 扩展到 `httpGet(`（GET）、`httpPost(`（POST）及带 `.get/.post` 的错误形态（错误形态由新规则报错，避免双重误报），确保修复后的 `http(url, { method: 'POST', body })` 接受后端路由方法校验；并为 `httpGet/httpPost` 纳入 `API.*` 路径解析。
3. **增加静态回归测试**：
   - 新增 `tests/frontend/api-client-shape.test.mjs`（或扩展 `api-signatures-and-callability.test.mjs`）：断言当前仓库 0 处 `http.<verb>` 误用，并构造临时样例验证新规则能拦截 `http.get(...)`、`http.post(...)` 及别名场景；
   - 将该测试接入 `frontend-gate.cjs` 的 `spawnSync` 行为门禁段（与 `FE-API-SIGNATURE` 同级），确保 `node frontend-gate.cjs` 与 `scripts/verify-fast.mjs` 自动执行。
4. **中期可选增强**：
   - 为 `api/client.js` 补充 JSDoc `@typedef`（`HttpResult = { ok: boolean, status: number, data: any, message?: string }`）与各导出函数签名；
   - 引入 devDependency `typescript` 与 `jsconfig.json`（`checkJs: true`、`noEmit: true`、`noImplicitAny: false`，仅检查 `app/**/*.js`，排除 `vendor`），在 CI 增加 `tsc -p wwwroot/jsconfig.json` 步骤；同时可在 `eslint.config.mjs` 增加 `no-restricted-properties` 针对 `http.get/post/put/delete/patch` 的兜底规则，但不依赖其单独拦截（因 `node_modules` 缺失时会 SKIP）。

**验收标准（阶段 3）**：
- 在未修复 `NodeConfigSyncPanel.js` 的基线上运行 `node src/LinuxWebTool.WebHost/wwwroot/frontend-gate.cjs` 能以新规则明确报出第 77/78/110/174/184/194 行的违规（证明门禁有效）；
- 完成阶段 1 修复后 `frontend-gate.cjs`、`verify-ui-and-agent-contracts.mjs`、`tests/frontend/api-signatures-and-callability.test.mjs`、新增行为测试与 `verify-fast.mjs` 前端段全部通过；
- 若接入 `checkJs`，`tsc --noEmit` 对 `api/client.js` 及新增/改动组件零错误，且不改变零构建运行方式（`index.html` 无构建产物依赖）。
