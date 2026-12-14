# UI 细节优化方案技术审核报告（Iframe 滚动条条件化/模板化、模态框遮罩关闭门禁、检查器补齐与卡片重构）

> **文档性质**：独立只读技术审核报告（不修改原方案与任何业务源码）  
> **审核对象**：针对 4 项 UI 优化提议的工程审核——① 工作台/Webview 滚动条统一样式（及条件执行/模板化/切换改造）；② `PluginInspectorSheet` 功能完整性；③ 全站模态框/抽屉点击非内容区自动隐藏 + `FE-MODAL-BACKDROP-DISMISS` 门禁；④ `PluginCard` 卡片模式重构  
> **审核结论**：**有条件通过（Approve with Required Revisions）**。原提议方向正确，但直接落地存在 **2 个高危兼容/误伤缺陷（P0/P1）**：① 无条件向所有同源 `iframe` 注入暗色滚动条 CSS 会破坏 VS Code/Monaco/xterm.js 虚拟滚动、浅色第三方页面及严格 CSP 站点；② 一刀切强制所有 `role="dialog"` 开启遮罩点击关闭会误伤含未保存代码/表单的编辑弹窗及全屏工作台路由。本文给出修订后的条件化/模板化方案、判定表、门禁防误报规范与回退策略。

---

## 1. 核实事实与假设区分（Facts vs. Assumptions）

### 1.1 已核实的代码事实（Verified Facts）
1. **宿主滚动条体系**：[foundations.css](file:///e:/Works/CSharp/PrivateProject/Web/WebToolForLinux/src/LinuxWebTool.WebHost/wwwroot/app/design-system/foundations.css#L62-L75) 定义了 `::-webkit-scrollbar`（8px 宽、透明轨道、`--border-default` 滑块），但浏览器安全边界天然隔离 `iframe` 文档，导致 `plugins/agents-hub` 等未自写暗色滚动条的插件在 Windows Chrome 下渲染刺眼白色原生滚动条。
2. **全站模态框/抽屉遮罩关闭现状（实测 25 个 `role="dialog"` 组件）**：
   - **已支持 `@click.self`（6/25）**：`ActionSheetHost.js`、`CommandPalette.js`、`PluginCustomizeModal.js`、`PluginGroupManagerModal.js`、`PluginInspectorSheet.js`、`PluginInvokeDrawer.js`。
   - **未支持 `@click.self`（19/25）**：`PluginInstallGuideModal.js`、`PluginWebviewModal.js`、`PluginConfigDrawer.js`、`PluginKvDrawer.js`、`PluginLogsDrawer.js`、`PluginCreateModal.js`、`PluginCodeModal.js`、`PluginActionModal.js`、`PluginImportModal.js`、`PluginPortSwitchModal.js`、`ModalHost.js`、`CredentialDialog.js`、`FilePicker.js`、`ExcludeRuleEditor.js`、`DockerExecModal.js`、`DockerPrunePanel.js`、`DockerSubmodule.js`、`SambaShareModal.js`、`SambaUsersPanel.js`、`SystemdSubmodule.js`。
   - **支持 `Escape` 键关闭（仅 2/25）**：`CommandPalette.js`、`PluginWebviewModal.js`。
   - **特殊全屏路由**：[WorkbenchView.js](file:///e:/Works/CSharp/PrivateProject/Web/WebToolForLinux/src/LinuxWebTool.WebHost/wwwroot/app/views/WorkbenchView.js#L125) 使用了 `fixed inset-0 ... role="dialog"`，但它本身占满 100% 视口，**不存在可点击的非内容遮罩区**。
3. **`PluginInspectorSheet.js` 能力核查**：[PluginInspectorSheet.js](file:///e:/Works/CSharp/PrivateProject/Web/WebToolForLinux/src/LinuxWebTool.WebHost/wwwroot/app/components/plugins/PluginInspectorSheet.js#L10-L33) 已涵盖 `概览 / 配置 / 日志 / 运维`（代码、KV、互调、端口切换），**确实缺失**：依赖引导弹窗（`open-guide`）、自定义动作（`customActions` 如「运行时诊断」）、自启/启用切换、以及“控制台 Webview vs 独立网页网关”双入口区分。
4. **`PluginCard.js` 缺陷核查**：仍存在 `settings Native` / `terminal Bash` 纯文本图标渲染、底栏 10 按钮挤压折行（`停/止`、`重/启`）及 3 条全宽 CTA 堆叠问题。

### 1.2 待验证假设（Assumptions to Verify）
- **假设 A**：第三方上游（如 `dsh`、`coderaft`/`web-vscode`、`cloudcli`）的响应头是否可能携带禁止 `'unsafe-inline'` 的 `Content-Security-Policy`（若携带，直接插入 `<style>` 会触发控制台 CSP 报错）。
- **假设 B**：未来是否会有采用浅色主题的第三方插件挂入 `/plugins/{id}/`。

---

## 2. 按严重程度分级的问题与审核发现

| 编号 | 严重度 | 问题 | 证据与根因 | 潜在影响 | 改进建议 |
| :---: | :---: | :--- | :--- | :--- | :--- |
| **F1** | **P0** | 无条件向所有同源 `iframe` 注入 `::-webkit-scrollbar` 样式存在高兼容风险 | 第三方 IDE/终端（Monaco / VS Code / xterm.js）自行测量滚动条宽度（如 14px）并绘制虚拟滚动条；浅色页面配暗色滑块会失真；严格 CSP 会报 `Refused to apply inline style` | 第三方工作台布局错位、双滚动条、浅色界面滑块不可见、违反 `0 console error` 红线 | **改为条件执行 + 模板化 + 运行时可切换**（详见 §3 完整契约与判定表） |
| **F2** | **P1** | 强制所有 `role="dialog"` 默认点击遮罩关闭会误伤编辑类弹窗与全屏视图 | 19 个缺失组件中包含 `PluginCodeModal`（代码编辑器）、`PluginCreateModal`、`PluginConfigDrawer`、`CredentialDialog` 等含未保存输入态的表单，以及无遮罩区的全屏 `WorkbenchView` | 用户误点外部导致刚写的代码/表单瞬间丢失；全屏视图误触门禁报错 | 将弹窗分为 **3 类契约（只读默认开 / 表单脏态保护 / 全屏豁免）**，门禁校验 `data-dialog-dismiss` 显式声明（详见 §4） |
| **F3** | **P1** | `PluginInspectorSheet` 缺失 4 项既有功能，若直接裁掉 `PluginCard` 旧按钮会造成功能回退 | `PluginInspectorSheet.js:32` 无 `open-guide`、`action`、`toggle-enabled` 与双入口区分 | 用户在卡片精简后找不到「依赖引导」和「运行时诊断」 | 必须**先补齐 Inspector 4 项能力，再精简 `PluginCard`**（严格顺序依赖） |
| **F4** | **P2** | `PluginCard.js` 与 `PluginInspectorSheet.js` 均可能触碰 `FE-FILE-SIZE`（≤ 400 行）门禁 | `PluginInspectorSheet.js` 当前已 242 行，再加 4 项功能易逼近阈值 | 触发 `frontend-gate.cjs` 失败 | 将卡片元信息与动作判断下沉到既有 `pluginStateMachine.js` / `pluginVisualAdapter.js`，保持单组件高内聚 ≤ 320 行 |

---

## 3. 重点方案修订：条件化、模板化、可切换的 Iframe 滚动条治理

### 3.1 设计模式选型（KISS / YAGNI）
- **Strategy + Template Registry（策略模板表）**：新增单一轻量模块 `wwwroot/app/utils/iframeThemeBridge.js`（~80 行，零外部依赖），内置 4 套滚动条模板，严禁在各组件内散落硬编码 CSS 字符串。
- **Chain of Responsibility（五重安全守卫链）**：执行任何注入前必须逐级通过 5 道门禁，任何一道不满足即静默跳过（零异常、零控制台报错）。

### 3.2 内置滚动条模板注册表（Templates）

| 模板 ID | 行为 | 适用场景 | 侵入度 |
| :--- | :--- | :--- | :---: |
| **`lwt-dark`** *(受管静态 Webview 默认)* | 注入 `color-scheme: dark` + 8px 细暗色滚动条（对齐 `foundations.css` `--border-default` / 透明轨道） | LWT 自研/内置插件静态控制台（如 `agents-hub`、`dsh/ui`、`cloudcli/ui`、`web-vscode/ui`） | 中（仅作用于标准滚动条） |
| **`lwt-minimal`** | 注入 6px 超细半透明悬浮感暗色滚动条（hover 显现） | 高密度面板、双栏日志/表格视图 | 中 |
| **`native-dark`** *(第三方工作台安全默认)* | **仅**在 `:root` 声明 `color-scheme: dark`（不覆写 `::-webkit-scrollbar` 尺寸），让浏览器原生滚动条自动切为暗色且不改变宽度计算 | 第三方复杂 Web 应用 / IDE（`dsh`、`cloudcli`、含自定义虚拟滚动的页面） | **极低（零布局破坏）** |
| **`off`** | 移除已注入的 `<style data-lwt-scrollbar>`，完全还原上游原始样式 | VS Code (`coderaft`)、浅色主题插件或用户手动关闭 | **零** |

### 3.3 条件执行判定表（Decision Table）

| 条件组合 | 路径类型 | `manifest.ui.scrollbar` | 用户偏好覆盖 (`pluginPrefs`) | 页面自带 `::-webkit-scrollbar` 或 `<meta name="lwt-scrollbar" content="off">` | 最终生效模板 |
| :---: | :--- | :--- | :--- | :---: | :--- |
| S1 | 跨域 (`contentDocument` 不可访问) | 任意 | 任意 | — | **跳过（`off`，静默）** |
| S2 | 同源 | 任意 | 显式指定（如 `lwt-minimal` / `off`） | 任意 | **用户偏好胜出** |
| S3 | 同源 | 显式指定 `"off"` | 未覆盖 | 任意 | **`off`** |
| S4 | 同源 | 显式指定具体模板 | 未覆盖 | 否 | **按 `manifest.ui.scrollbar`** |
| S5 | 同源 `/api/Plugins/{id}/Assets/*`（内置静态 Webview） | 未指定 (`auto`) | 未覆盖 | 是（已自管） | **`off`（不覆写插件自绘）** |
| S6 | 同源 `/api/Plugins/{id}/Assets/*`（内置静态 Webview） | 未指定 (`auto`) | 未覆盖 | 否 | **`lwt-dark`** |
| S7 | 同源 `/plugins/{id}/*`（第三方反代工作台） | 未指定 (`auto`) | 未覆盖 | 是 | **`off`** |
| S8 | 同源 `/plugins/{id}/*`（第三方反代工作台） | 未指定 (`auto`) | 未覆盖 | 否 | **`native-dark`（仅暗色 `color-scheme`，零宽度侵入）** |

### 3.4 注入与实时切换时序图（支持不刷新 iframe 热切换）

```mermaid
sequenceDiagram
  autonumber
  actor User as 用户
  participant Host as PluginWebviewModal / WorkbenchView
  participant Bridge as iframeThemeBridge.js
  participant Doc as iframe.contentDocument

  Host->>Bridge: applyIframeScrollbar(iframe, plugin, userPref)
  Bridge->>Doc: try 访问 contentDocument (跨域则静默返回 skipped)
  Bridge->>Doc: 检测 <meta name="lwt-scrollbar" content="off"> 与既有 ::-webkit-scrollbar
  Bridge->>Bridge: 按判定表 S1-S8 计算 effectiveTemplate
  alt effectiveTemplate == "off"
    Bridge->>Doc: 移除已有 style[data-lwt-scrollbar]
  else 需注入模板
    Bridge->>Doc: try 更新/插入 <style data-lwt-scrollbar="templateId"> (CSP 拒绝则静默降级)
  end
  Note over User,Doc: 用户在顶栏切换滚动条模板 (自动 / LWT暗色 / 极简 / 原生暗色 / 关闭)
  User->>Host: 切换模板下拉
  Host->>Bridge: 保存至 pluginPrefs 并原地热替换 style 标签（无需重载 iframe）
```

---

## 4. 模态框遮罩关闭契约与 `FE-MODAL-BACKDROP-DISMISS` 门禁审核

### 4.1 弹窗分类契约（避免误伤编辑态与全屏路由）

| 弹窗类别 | 代表组件 | `closeOnBackdrop` 默认值 | `Escape` 键行为 | 备注 |
| :--- | :--- | :---: | :---: | :--- |
| **A. 只读 / 引导 / 检查器 / 日志 / 选择器** | `PluginInstallGuideModal`、`PluginLogsDrawer`、`PluginInspectorSheet`、`PluginKvDrawer`、`PluginInvokeDrawer`、`PluginWebviewModal`、`FilePicker` | **`true`** | 关闭 | 点击遮罩立刻隐藏，符合用户直觉 |
| **B. 表单 / 代码编辑 / 敏感凭据** | `PluginCodeModal`、`PluginCreateModal`、`PluginConfigDrawer`、`PluginActionModal`、`PluginImportModal`、`PluginPortSwitchModal`、`CredentialDialog`、`SambaShareModal`、`DockerExecModal` | **`true`（仅当 `!isDirty`）或默认 `false`** | `!isDirty` 时关闭 | 有未保存改动时拦截误点，防止数据丢失 |
| **C. 全屏沉浸路由** | `WorkbenchView` | **豁免（无遮罩区）** | 不适用 | 建议移除 `WorkbenchView` 上易引起歧义的 `role="dialog"`，改用 `role="region" aria-label="应用工作台"` |

### 4.2 `FE-MODAL-BACKDROP-DISMISS` 门禁防误报设计
在 `src/LinuxWebTool.WebHost/wwwroot/frontend-gate.cjs` 新增规则时，必须遵守以下精确判定逻辑：
1. **扫描目标**：所有包含 `role="dialog"` 且包含遮罩容器（`fixed inset-0`）的 `.js` 组件文件。
2. **合规判定（满足其一即通过）**：
   - 遮罩元素绑定了 `@click.self=`（如 `@click.self="handleBackdropClick()"`）；或
   - 显式声明了 `data-backdrop-dismiss="locked"`（并附注释说明原因，如“防未保存代码丢失”），使**刻意禁止**与**开发遗漏**在代码层清晰可区分。
3. **防误报**：避免用脆弱正则要求固定函数名 `handleClose`，只校验 `@click.self` 或显式 `data-backdrop-dismiss="locked"` 契约。

---

## 5. `PluginInspectorSheet` 与 `PluginCard` 修订实施顺序与验收标准

### 5.1 强制实施顺序（防依赖倒置与功能回退）
1. **Step 1（基础工具与门禁先行）**：
   - 新建 `wwwroot/app/utils/iframeThemeBridge.js`（4 套模板 + 5 重守卫 + 热切换）；
   - 接入 `PluginWebviewModal.js` 与 `WorkbenchView.js`（含顶栏模板切换控件 + `pluginPrefs` 持久化）。
2. **Step 2（全站模态框遮罩关闭 + 门禁）**：
   - 补齐 19 个弹窗的 `closeOnBackdrop`（A 类默认 `true`，B 类支持脏态保护/可配置）与 `Escape` 支持；修正 `WorkbenchView` 的 ARIA 角色；
   - 在 `frontend-gate.cjs` 注册 `FE-MODAL-BACKDROP-DISMISS` 并全量通过。
3. **Step 3（先补齐 `PluginInspectorSheet`，再重构 `PluginCard`）**：
   - `PluginInspectorSheet.js` 补齐 4 项入口（`open-guide` 依赖引导、`customActions` 自定义动作、`SetEnabled`/自启状态、Webview vs 独立工作台双入口）；
   - 重构 `PluginCard.js`：修复 `<AppIcon :name="runtimeMeta.icon" :size="12" />`，收敛为 **1 行紧凑元信息 + 1 主 CTA + 1 详情按钮 + 运行态最多 2 个图标（停/重启）**，消除按钮折行。

### 5.2 可测验收标准与回退方式
- **验收标准**：
  1. `agents-hub` Webview 自动命中 `lwt-dark`（白色滚动条消失）；`dsh` / `web-vscode` / `cloudcli` 自动命中 `native-dark`（无双滚动条、无布局错位、0 CSP 报错）；顶栏可实时在 4 套模板间无刷新切换。
  2. 点击 `PluginInstallGuideModal`、`PluginLogsDrawer`、`PluginWebviewModal` 遮罩区自动关闭；`PluginCodeModal` 在编辑代码后误点遮罩不会丢代码。
  3. `PluginCard` 零纯文本图标名、零竖排折行按钮；`PluginInspectorSheet` 可直达依赖引导与「运行时诊断」。
  4. `frontend-gate.cjs`（含 `FE-MODAL-BACKDROP-DISMISS`）、`token-lint.cjs`、`security-gate.cjs --full` 全部通过。
- **回退方式**：
  - 滚动条模板在 UI 顶栏一键切回 `off` 即可秒级恢复原生样式；
  - 全部改动位于 `wwwroot/app/` 前端静态层，异常时可通过 `git checkout` + `scripts/deploy-remote.ps1 -FrontendOnly` 在 5 秒内零停机回退。
