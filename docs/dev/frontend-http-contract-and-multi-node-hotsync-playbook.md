# 前端 HTTP 契约、容器限高与多节点热更验收经验书

> 沉淀自 `NodeConfigSyncPanel.js` 报错（`http.get is not a function`）→ 信封契约排查 → 冲突列表无界高度修复 → `pfd70`/`pfd71` 双节点热更与真机验收 → `frontend-gate.cjs` 共性根因门禁加固。
> 详细单次故障 RCA 见 [node-config-sync-http-get-rca.md](file:///data/lwt/works/csharp/web/WebToolForLinux/docs/troubleshooting/node-config-sync-http-get-rca.md)。

---

## 1. 分析与处理流程

遇到前端运行时异常、渲染异常或多节点热更验收问题时，按以下 7 步闭环推进（严禁跳过步骤直接打单点补丁）：

1. **现象定界（前端同步异常 vs 网络/后端故障）**
   - 先查 Toast 文案与抛出点，判断请求是否实际发出。像 `TypeError: http.get is not a function` 在参数求值阶段即同步抛错，后端与网络均为无辜方。
2. **契约核对（查第二层隐性失配）**
   - 修正调用形状时，**必须同时核对返回信封与错误语义**。本项目 `api/client.js` 统一 `resolve({ ok, data, status, message })`，**非 2xx 永不 reject**；只改方法名不解包 `res.data` 或保留 `.catch(() => [])`，会制造更隐蔽的静默失败。
3. **全仓同类排查（先甄别再收敛）**
   - 用正则在 `wwwroot/app`、`plugins/*/ui` 与测试中全量检索同类写法，同时明确剔除不属于浏览器请求层的同名 API（如 Node.js `node:http` 的 `http.get`、DOM `NamedNodeMap.get`）。
4. **渲染与容器边界复核**
   - 真实数据打通后（如 310 新增 / 78 冲突），立即检查所有 `v-for` 列表是否被**真实祖先容器**限高滚动或分页，防止小样本正常、大样本撑爆抽屉。
5. **现有基础设施复用与业界方案评估**
   - 零构建原生 ESM 项目优先复用单一请求门面 `api/client.js` + 零依赖 `frontend-gate.cjs` + 可选 JSDoc/TS `checkJs`，避免为单一调用形状问题引入 `axios`/`ky`/`ofetch`（需 vendor + importmap + 重写代理/401/Toast 逻辑，收益不抵成本）。
6. **最小修复 + 共性根因门禁加固**
   - 修完业务文件后，同步检查**原门禁为何漏拦**，在门禁层根治共性盲区（禁扩充基线），并用单测覆盖正例与负例。
7. **多节点角色核验与热更验收**
   - 先确认浏览器访问的 URL 属于**主控节点**还是**被管节点**：前端 JS 由访问入口所在节点提供。纯前端改动一律走 `-FrontendOnly` 秒级热更（零容器停机），完成后同时校验线上 JS 文件与真实 API 返回。

---

## 2. 经验技巧

- **区分「导出名存在」与「成员/调用形状合法」**：`FE-IMPORT-EXPORT` 只能保证 `import { http }` 符号存在；方法名失配（`http.get`）与非拒绝型 Promise 反模式（`http(...).catch(...)`）需要独立契约规则（`FE-API-CLIENT-SHAPE`）拦截。
- **甄别同名 API 避免误伤**：排查 `http.get` 时，`plugins/**/lib/*.js` 与 `tests/frontend/*-contract.test.mjs` 中的命中几乎都是 Node.js 内置 `node:http`，`el.attributes.get(...)` 是 DOM `NamedNodeMap.get`，不要纳入前端整改。
- **静态模板门禁不要用大窗口正则回溯**：`FE-CONTAINER-HEIGHT-LIMIT` 原本用 `tpl.slice(matchIdx - 1800, ...)` 判断是否存在 `max-h-*`，结果被**兄弟元素**上的 `max-h-40` 掩盖了无界的 `conflictItems`。改为**引号感知的标签栈解析 + 真实祖先链判定**后，才能精准识别漏限高容器且避免误报。
- **守住 `FE-FILE-SIZE-LIMIT`（非视图模块 ≤ 400 行）**：给贴近 400 行的模块（如 `api/client.js` 392 行、`NodeConfigSyncPanel.js` 384 行）补充 JSDoc 或修复代码时，优先使用紧凑单行 `@typedef`/`@param`，或同步拆分，避免门禁最后一步才超限。
- **Node VM 组件测试必须带 `--experimental-vm-modules`**：本仓库 `tests/frontend/*.test.mjs` 使用 `vm.SourceTextModule` 加载原生 ESM，裸跑 `node --test` 会报 `vm.SourceTextModule is not a constructor`（不是业务代码 bug）。
- **多节点 `ProdForDev` 热更口诀**：`pfd70`（`10.126.1.70:5272`）常作为管理 `pfd71`（`10.126.1.71:5272`）的主控入口；若截图在节点运维抽屉里显示的是 `pfd71`，浏览器实际加载的仍是 `pfd70` 的 `wwwroot`，验收前先确认 `/api/Nodes` 归属。

---

## 3. 通用脚本

```bash
# 1. 全仓排查前端 http.<verb> 与无效 .catch 反模式（排除 vendor）
grep -rnE "\bhttp\.(get|post|put|delete|patch)\s*\(" src/LinuxWebTool.WebHost/wwwroot/app
grep -rnE "\b(http|httpGet|httpPost)\s*\([^)]*\)\s*\.\s*catch\s*\(" src/LinuxWebTool.WebHost/wwwroot/app

# 2. 运行前端架构门禁 + 目标测试（注意 --experimental-vm-modules）
node src/LinuxWebTool.WebHost/wwwroot/frontend-gate.cjs
node --experimental-vm-modules --test \
  tests/frontend/api-client-shape.test.mjs \
  tests/frontend/api-signatures-and-callability.test.mjs \
  tests/frontend/esm-import-integrity.test.mjs \
  tests/frontend/node-config-sync-panel.test.mjs

# 3. 双节点前端秒级热更（零容器重建/停机）
pwsh -NoProfile -ExecutionPolicy Bypass -File scripts/deploy-remote.ps1 -Mode Official -ProdForDev -Node 70 -FrontendOnly
pwsh -NoProfile -ExecutionPolicy Bypass -File scripts/deploy-remote.ps1 -Mode Official -ProdForDev -Node 71 -FrontendOnly

# 4. 线上 JS 模块状态与语法核验（确认改动已真实下发）
for h in 10.126.1.70 10.126.1.71; do
  echo "=== $h ==="
  curl -fsS -o /tmp/check.mjs -w "HTTP %{http_code} %{content_type} %{size_download}B\n" \
    "http://$h:5272/app/components/nodes/NodeConfigSyncPanel.js"
  node --check /tmp/check.mjs
  grep -n "http\.get\|http\.post\|max-h-72" /tmp/check.mjs || true
done
rm -f /tmp/check.mjs

# 5. 宿主在线声明式验收（SYS-* 只读探活）
pwsh -NoProfile -ExecutionPolicy Bypass -File scripts/accept-live.ps1 -Target ProdForDev -Node 71 -Mode AutoOnly -CaseFilter "SYS-*"
```

---

## 4. 典型问题与解法

| 现象 | 共性根因 | 原门禁为何漏拦 | 标准解法 | 新增/加固门禁 | 既有设施与业界方案对照 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `读取配置同步目录失败: http.get is not a function` | 误按 axios 风格调用可调用函数 `http`，且同文件 6 处混用 `.get/.post` | `FE-IMPORT-EXPORT` 只查导出名；`FE-API-METHOD` 正则只匹配 `http(` 不匹配 `http.get(` | 改为 `http(url, { method, body })` 或 `httpGet/httpPost` | `FE-API-CLIENT-SHAPE`（拦截点访问、方括号、解构、导入别名）+ 扩展 `FE-API-METHOD` + ESLint `no-restricted-properties` | 复用 `api/client.js` + `frontend-gate.cjs`；业界推荐「单一 fetch 门面 + 静态契约/checkJs」，零构建场景不引入 `axios`/`ky`/`ofetch` |
| 仅改方法名后目录/快照仍为空、`res.message` 为 `undefined`、`.catch(() => [])` 不生效 | `api/client.js` 返回 `{ ok, data, status, message }` 信封且非 2xx 永不 reject | 门禁未检查信封解包与 `.catch` 反模式 | 显式判 `res.ok`、解包 `res.data`、移除业务兜底 `.catch`，目录失败传 `suppressErrorToast: true` | `FE-API-CLIENT-SHAPE` 新增 `findClientCatchAntiPatterns`（拦截非拒绝型请求链式 `.catch`） | 与 React/Vue 社区统一 Result/Envelope 封装实践一致；中期可加 `tsc --noEmit --checkJs` 在编辑期报错 |
| 78 条冲突裁决把抽屉拉成无限瀑布流 | `v-for` 宿主缺少 `max-h-* overflow-y-auto` | `FE-CONTAINER-HEIGHT-LIMIT` 使用前 1800 字符正则回溯，被**兄弟** `max-h-40` 容器掩盖 | 标题固定在滚动区外并显示数量，列表包 `max-h-72 overflow-y-auto pr-1`；`affectedPlugins` 加 `max-h-20 overflow-y-auto` | `FE-CONTAINER-HEIGHT-LIMIT` 升级为引号感知标签栈 + 真实祖先链判定（`parseTemplateElements` + `isElementBoundByAncestor`） | 零依赖 AST-lite 判定，替代易误放行的文本窗口扫描 |
| `api/client.js` 与组件加完 JSDoc/修复后超 400 行 | 接近 `FE-FILE-SIZE-LIMIT` (400 行) 红线的模块未控行数 | 仅在完整跑完门禁时暴露 | 使用紧凑单行 JSDoc `@typedef`/`@param`，或拆分子模块 | 沿用 `FE-FILE-SIZE-LIMIT`（不得扩充基线） | 与主流 lint `max-lines` 原则一致 |
| 热更 `pfd71` 后原页面仍报旧错 | 主控/被管角色混淆：浏览器从主控 `pfd70` 加载 JS，但运维抽屉展示 `pfd71` | 部署脚本只操作显式指定节点，无自动拓扑提醒 | 核验访问入口节点的 `/api/Nodes` 并对主控与被管双节点同步 `-FrontendOnly` | SOP 固定双节点核验与线上 `curl + node --check` 校验 | 与多节点控制面/数据面分离的常规运维检查一致 |
| `node --test` 报 `vm.SourceTextModule is not a constructor` | 缺少 `--experimental-vm-modules` 启动参数 | 直接命令未携带 Node 实验标志 | 统一用 `node --experimental-vm-modules --test ...` | 验收命令模板固化参数 | Node 22 原生 ESM 测试标准做法 |
