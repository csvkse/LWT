# 工作台可组合增强引擎（CSS/HTML/JS）、模态框遮罩门禁与插件 UI 深度打磨实施规格书

> **文档性质**：整合审核结论与讨论共识后的可执行架构与详细设计规格书（只写文档，不改业务源码）  
> **关联前置文档**：  
> - [lwt-nextgen-ui-and-plugin-interaction-design-plan.md](./lwt-nextgen-ui-and-plugin-interaction-design-plan.md)  
> - [ui-polish-and-iframe-scrollbar-audit-review.md](./ui-polish-and-iframe-scrollbar-audit-review.md)  
> **核心范围**：① 可组合、模板化、支持全局与插件自定义的 **工作台增强引擎（CSS / 内置行为 / 管理员授权的自定义 HTML & JS）**；② 彻底去除 `cloudcli` / `web-vscode` 丑陋的二级 `.workspace` 嵌套顶栏；③ 全站 25 个弹窗遮罩关闭分级治理 + `FE-MODAL-BACKDROP-DISMISS` 门禁；④ `PluginInspectorSheet` 4 项功能补齐 + `PluginCard` 卡片模式 Rule-of-One 重构。

---

## 1. 目标、非目标与约束

### 1.1 目标（Goals）
1. **统一且零破坏的工作台增强引擎**：把滚动条统一治理抽象为可扩展的 **三层可组合工作台增强引擎（`workbenchEnhancer.js`）**，支持多原子组合、用户保存/切换自定义方案、插件在 `plugin.json` 声明默认增强与自定义资产，以及**管理员显式授权下的全局/插件自定义 CSS、HTML、JS 注入**。
2. **消灭嵌套套娃顶栏**：去除 `cloudcli/ui/index.html` 与 `web-vscode/ui/index.html` 内部的 `.workspace` 嵌套 `iframe` 顶栏，通过 `LWT_OPEN_WORKBENCH` 协议交由宿主单层承载。
3. **模态框交互一致且防误伤**：全站 25 个 `role="dialog"` 弹窗按「只读 / 表单脏态 / 全屏路由」分级落地点击非内容区关闭与 `Esc` 支持，并用 `FE-MODAL-BACKDROP-DISMISS` 门禁永久固化。
4. **插件中心视图体验闭环**：先补齐 `PluginInspectorSheet` 缺失的 4 项能力（依赖引导、自定义动作、自启状态、双入口），再重构 `PluginCard` 消除 `settings Native` 纯文本图标与底栏 10 按钮竖排折行。

### 1.2 非目标（Non-Goals）
- **不**引入第三方前端构建链或重型 UI 组件库（保持零构建 Vue 3 ESM + CSS Tokens）。
- **不**允许未经管理员显式信任的第三方导入插件静默执行自定义 JS/HTML。
- **不**直接篡改第三方应用（React/Vue/Monaco）的 `#app`/`#root` Virtual DOM 内部节点。

### 1.3 约束（Constraints）
- 后端新增 `PluginUiConfig.Workbench` 字段必须 100% 兼容 **.NET 10 Native AOT**（`System.Text.Json` 源生成，无反射）。
- 前端所有新/改文件须通过 `frontend-gate.cjs`（含 `FE-FILE-SIZE` ≤ 400 行与新增 `FE-MODAL-BACKDROP-DISMISS`）、`token-lint.cjs` 与 `security-gate.cjs --full`。

---

## 2. 核心架构：三层可组合工作台增强引擎（`workbenchEnhancer.js`）

### 2.1 架构组件与四层配置合并链

```mermaid
flowchart LR
  subgraph Layers["四层声明式配置合并链（低 → 高）"]
    L1["1. 平台安全默认<br/>(auto 策略)"]
    L2["2. 插件清单声明<br/>plugin.json ui.workbench<br/>+ custom*Asset"]
    L3["3. 用户全局方案<br/>pluginPrefs.workbenchProfiles<br/>(matchPlugins: ['*'])"]
    L4["4. 用户单插件覆写<br/>pluginPrefs.perPluginWorkbench[id]<br/>(顶栏实时切换 / off 熔断)"]
    L1 --> M["WorkbenchPolicyResolver"]
    L2 --> M
    L3 --> M
    L4 --> M
  end

  M --> E["workbenchEnhancer.js<br/>(五重安全守卫 + 原子组合执行器)"]
  E --> A1["L1 CSS 模板原子<br/>scrollbar / safe-area / density / customCss"]
  E --> A2["L2 具名内置行为原子<br/>hotkey-bridge / mobile-viewport-fix"]
  E --> A3["L3 授权自定义 HTML/JS<br/>独立 body 隔离容器 + try/catch + onCleanup"]
  A1 & A2 & A3 --> IF["同源 iframe.contentDocument<br/>(支持不刷新热替换与一键 off 卸载)"]
```

### 2.2 原子能力清单（支持任意多选组合）

| 层级 | 原子 ID | 能力说明 | 默认策略 | 安全与卸载机制 |
| :--- | :--- | :--- | :--- | :--- |
| **L1 (CSS)** | `scrollbar:lwt-dark` | `color-scheme: dark` + 8px 暗色细滚动条（对齐 `foundations.css`） | 内置 `/api/Plugins/*/Assets/*` 静态 Webview 默认 | `<style data-lwt-enhancer="scrollbar">` 原地热替换 |
| **L1 (CSS)** | `scrollbar:lwt-minimal` | 6px 超细悬浮感暗色滚动条（hover 显现） | 可选切换 | 同上 |
| **L1 (CSS)** | `scrollbar:native-dark` | **仅**设 `:root { color-scheme: dark }`，不改滚动条宽度 | 第三方 `/plugins/{id}/*` 工作台安全默认 | 零宽度侵入，兼容 Monaco/xterm.js |
| **L1 (CSS)** | `scrollbar:off` | 卸载全部滚动条注入，100% 还原上游原样 | 熔断选项 | 移除 `<style>` 标签 |
| **L1 (CSS)** | `layout:safe-area` | 注入移动端 `env(safe-area-inset-*)` 底部/顶部安全区兜底 | 可选组合 | `<style data-lwt-enhancer="layout:safe-area">` |
| **L1 (CSS)** | `layout:compact` | 紧凑间距与小屏字号兜底 | 可选组合 | `<style data-lwt-enhancer="layout:compact">` |
| **L2 (内置 JS)** | `behavior:hotkey-bridge` | 将 iframe 内 `Ctrl+K` / `Escape` 透传给宿主（命令面板 / 返回） | 可选组合 | 注册 `keydown` 并在 `onCleanup` 移除 |
| **L2 (内置 JS)** | `behavior:mobile-viewport` | 移动端 `100dvh` / 软键盘视口高度同步 | 可选组合 | 注册 `visualViewport` 监听并在 `onCleanup` 移除 |
| **L3 (自定义)** | `custom:css` | 全局或插件 `customCssAsset` / 内联 CSS（清洗 `@import`/`javascript:`） | 插件 CSS 默认允许；用户全局默认允许 | `<style data-lwt-enhancer="custom:css">` |
| **L3 (自定义)** | `custom:html` | 全局或插件 `customHtmlAsset` / 内联 HTML 片段 | **插件来源默认关闭**，需管理员显式勾选信任；全局默认允许 | 挂载于 `body` 末尾独立 `<div data-lwt-enhance-html="<id>">`，绝不改动 `#app`/`#root` |
| **L3 (自定义)** | `custom:js` | 全局或插件 `customJsAsset` / 内联 JS 脚本 | **插件来源默认关闭**，需管理员显式勾选信任；全局默认允许 | 在 `try/catch` 内通过 `new Function('ctx', code)` 运行，传入 `{ plugin, window, document, onCleanup }` |

### 2.3 条件执行判定表（五重安全守卫）

| 场景 | 同源可访问 | 页面含 `<meta name="lwt-scrollbar" content="off">` 或自带 `::-webkit-scrollbar` | 注入来源 | 管理员已信任插件 JS/HTML | 执行结果 |
| :---: | :---: | :---: | :--- | :---: | :--- |
| S1 | 否（跨域） | — | 任意 | — | **静默跳过**（面板标注「跨域只读」，0 报错） |
| S2 | 是 | 是 | `scrollbar:auto` | — | **跳过滚动条注入**（尊重上游自绘） |
| S3 | 是 | 否 | 内置静态 Webview (`Assets/*`) + `auto` | — | 启用 `scrollbar:lwt-dark` |
| S4 | 是 | 否 | 第三方工作台 (`/plugins/{id}/*`) + `auto` | — | 启用 `scrollbar:native-dark`（仅 `color-scheme`） |
| S5 | 是 | 任意 | 用户显式选择模板/方案 | — | **强制按用户方案热替换**（用户显式覆盖优先） |
| S6 | 是 | 任意 | 插件 `customCssAsset` | — | 清洗危险 URL 后注入 `<style>` |
| S7 | 是 | 任意 | 插件 `customHtmlAsset` / `customJsAsset` | **否** | **拦截不执行**（面板提示「检测到插件自定义脚本，点击信任启用」） |
| S8 | 是 | 任意 | 插件 `customHtmlAsset` / `customJsAsset` | **是** | 隔离容器挂载 HTML + `try/catch` 执行 JS（CSP 阻断时静默降级提示） |
| S9 | 是 | 任意 | 管理员全局自定义方案（命中 `matchPlugins`） | —（管理员自建） | 按组合顺序叠加执行，支持一键 `off` 卸载 |

### 2.4 契约定义（后端 + `plugin.json` + 前端 `pluginPrefs`）

#### A. 后端 `PluginUiConfig`（[PluginModels.cs](file:///e:/Works/CSharp/PrivateProject/Web/WebToolForLinux/src/LinuxWebTool.Contracts/Features/Plugins/Contracts/PluginModels.cs#L89-L94)）
```csharp
public sealed record PluginUiConfig
{
    public string? Entry { get; init; }
    public string? Title { get; init; }
    public string? Icon { get; init; }
    /// <summary>可选工作台增强声明（scrollbar/enhancers/custom*Asset），AOT 透传至前端。</summary>
    public System.Text.Json.JsonElement? Workbench { get; init; }
}
```

#### B. 插件清单 `plugin.json` 声明示例
```json
"ui": {
  "entry": "ui/index.html",
  "title": "DeepSeek Harness 控制台",
  "workbench": {
    "scrollbar": "auto",
    "enhancers": ["behavior:hotkey-bridge", "behavior:mobile-viewport"],
    "customCssAsset": "ui/workbench-override.css",
    "customHtmlAsset": "",
    "customJsAsset": ""
  }
}
```

#### C. 用户自定义方案持久化结构（`pluginPrefs` / `localStorage`）
```json
{
  "workbenchProfiles": [
    {
      "id": "my-compact-dark",
      "name": "超紧凑暗色",
      "scope": "global",
      "matchPlugins": ["*"],
      "scrollbar": "lwt-minimal",
      "enhancers": ["layout:safe-area", "behavior:hotkey-bridge"],
      "customCss": "",
      "customHtml": "",
      "customJs": "",
      "enabled": true
    }
  ],
  "activeGlobalWorkbenchProfileId": "auto",
  "perPluginWorkbench": {
    "agents-hub": { "profileId": "my-compact-dark", "trustPluginCustomScripts": false },
    "web-vscode": { "profileId": "off", "trustPluginCustomScripts": false }
  }
}
```

---

## 3. 消除 `cloudcli` / `web-vscode` 丑陋二级嵌套顶栏

### 3.1 `LWT_OPEN_WORKBENCH` 宿主协作协议
- **现状问题**：`plugins/cloudcli/ui/index.html`（第 295–303 行）与 `plugins/web-vscode/ui/index.html`（第 235–243 行）点击「打开工作台」后，在 iframe 内部又盖了一层带 `http://10.126.1.70:18086 | ⟳ 重新载入 | × 关闭` 的 `.workspace` 嵌套 iframe，造成三层套娃。
- **改造方案**：
  1. 删除两份 `ui/index.html` 中的 `.workspace` 遮罩 DOM、CSS 与内嵌 `#workspace-frame` 逻辑；
  2. 点击「打开工作台」时：
     - 若处于 LWT 宿主 iframe 内（`window.parent && window.parent !== window`），发送：
       ```js
       window.parent.postMessage({ type: 'LWT_OPEN_WORKBENCH', pluginId: 'cloudcli', url, title: 'CloudCLI 工作台' }, '*');
       ```
     - 若独立浏览器标签页打开，则直接 `window.location.href = url`；
  3. 宿主 `PluginWebviewModal.js` 与 `WorkbenchView.js` 监听 `LWT_OPEN_WORKBENCH`：直接在**当前单层宿主壳**切换 `iframe` 地址（并支持在顶栏一键「← 返回控制台」切回 `ui/index.html`），彻底消灭双层顶栏。

### 3.2 改造前后对比（Txt 预览）
```text
【改造前（三层套娃）】
┌─────────────────────────────────────────────────────────────────┐
│ CloudCLI - Webview 视图                      [全屏][刷新][新页][×]│ <- 宿主顶栏
├─────────────────────────────────────────────────────────────────┤
│ http://10.126.1.70:18086                      [⟳ 重新载入][×关闭]│ <- 丑陋的二级顶栏 ❌
├─────────────────────────────────────────────────────────────────┤
│ CloudCLI [项目][对话] ...                                       │ <- CloudCLI 自身界面
└─────────────────────────────────────────────────────────────────┘

【改造后（单层极简 + 可折叠 + 增强切换）】
┌─────────────────────────────────────────────────────────────────┐
│ [← 控制台] 🛰️ CloudCLI 工作台  [🎨增强: 自动 v] [刷新][全屏][×] │ <- 唯一极简顶栏（可收起）
├─────────────────────────────────────────────────────────────────┤
│ CloudCLI [项目][对话] ...                                       │ <- 100% 纯净工作台
└─────────────────────────────────────────────────────────────────┘
```

---

## 4. 全站模态框遮罩关闭治理与 `FE-MODAL-BACKDROP-DISMISS` 门禁

### 4.1 三级弹窗分类（覆盖全站 25 个 `role="dialog"`）

| 类别 | 组件清单 | `closeOnBackdrop` 默认 | `Escape` 键 | 门禁契约 |
| :--- | :--- | :---: | :---: | :--- |
| **A. 只读 / 引导 / 检查器 / 日志 / 选择器** | `PluginInstallGuideModal`、`PluginLogsDrawer`、`PluginKvDrawer`、`PluginInvokeDrawer`、`PluginInspectorSheet`、`PluginWebviewModal`、`PluginCustomizeModal`、`PluginGroupManagerModal`、`ActionSheetHost`、`CommandPalette`、`FilePicker`、`ModalHost`、`DockerPrunePanel`、`DockerSubmodule`、`SambaUsersPanel`、`SystemdSubmodule` | `true` | 关闭 | 遮罩层绑定 `@click.self="closeOnBackdrop && handleClose()"` |
| **B. 表单 / 代码编辑 / 敏感输入** | `PluginCodeModal`、`PluginCreateModal`、`PluginConfigDrawer`、`PluginActionModal`、`PluginImportModal`、`PluginPortSwitchModal`、`CredentialDialog`、`ExcludeRuleEditor`、`DockerExecModal`、`SambaShareModal` | `true`（仅当 `!isDirty`）或显式 `locked` | `!isDirty` 关闭 | 绑定 `@click.self="handleBackdropClick()"`（内含脏态保护）或声明 `data-backdrop-dismiss="locked"` |
| **C. 全屏沉浸路由** | `WorkbenchView` | 无遮罩区 | 收起/返回 | 改为 `role="region" aria-label="应用工作台"`（不参与弹窗门禁） |

### 4.2 `FE-MODAL-BACKDROP-DISMISS` 门禁规则（写入 `frontend-gate.cjs`）
- 扫描 `wwwroot/app/` 下所有包含 `role="dialog"` 且包含遮罩定位（`fixed inset-0`）的组件文件；
- 必须包含 `@click.self` 或显式 `data-backdrop-dismiss="locked"`，否则门禁直接失败并精准定位文件路径。

---

## 5. `PluginInspectorSheet` 补齐与 `PluginCard` 重构（严格顺序依赖）

### 5.1 先补齐 `PluginInspectorSheet.js` 4 项功能
1. **依赖引导入口**：在「概览」Tab 展示依赖状态摘要（若缺失依赖标琥珀色警示），并提供「依赖与安装指引」按钮（`emit('open-guide', plugin)`）。
2. **自定义动作区**：若 `plugin.manifest.customActions` 非空，在「概览」渲染快捷动作按钮（如 `🩺 运行时诊断`，`emit('action', { plugin, action })`）。
3. **自启/启用状态**：在「概览」清晰展示 `自启 / 手动` 标识并支持一键切换（`emit('toggle-enabled', plugin)`）。
4. **双入口区分**：主 CTA 进入全屏工作台（`open-workbench`）；当插件同时拥有静态控制台 `ui/index.html` 与独立网页网关时，次级入口保留「控制台视图」（`open-webview`）。

### 5.2 再重构 `PluginCard.js`（Rule of One + 消除折行）
```text
┌──────────────────────────────────────────────┐
│ 🧬 DeepSeek Harness 工作台     ● 运行中  ★  │  <- 标题 + 单状态徽章 + 收藏
│ 自托管 dsh：子路径反代工作台与 headless      │  <- 2 行省略描述
│ [>_ Bash] · :18081 · PID 250492 · 手动       │  <- 修复 AppIcon，1 行紧凑元信息
│                                              │
│ ┌────────────────────────────┐ ┌───┐ ┌────┐ │  <- Rule of One：1 主 CTA
│ │       打开工作台 ↗         │ │ ⏹ │ │ ⋯  │ │     + 运行态停/重启 + 详情检查器
│ └────────────────────────────┘ └───┘ └────┘ │     （零竖排折行、零 10 按钮堆叠）
└──────────────────────────────────────────────┘
```

---

## 6. 3 切片实施计划（适配 `agent-orchestration --mode slice`）、验收与回退

| 切片 | 改动文件范围 | 独立验收命令 |
| :--- | :--- | :--- |
| **Slice 1（工作台增强引擎 + 去除双层顶栏）** | `PluginModels.cs`（`PluginUiConfig.Workbench`）、新建 `workbenchEnhancer.js` + `WorkbenchEnhancePopover.js`、`PluginWebviewModal.js`、`WorkbenchView.js`、`plugins/cloudcli/ui/index.html`、`plugins/web-vscode/ui/index.html` | `node src/LinuxWebTool.WebHost/wwwroot/frontend-gate.cjs`、`node scripts/token-lint.cjs`、`dotnet build src/LinuxWebTool.Contracts` |
| **Slice 2（全站模态框遮罩关闭 + 门禁）** | 19 个缺失 `@click.self` 的弹窗组件 + `WorkbenchView.js` (`role="region"`) + `frontend-gate.cjs`（新增 `FE-MODAL-BACKDROP-DISMISS`） | `node src/LinuxWebTool.WebHost/wwwroot/frontend-gate.cjs`、`node scripts/token-lint.cjs` |
| **Slice 3（Inspector 补齐 + Card 重构）** | `PluginInspectorSheet.js`、`PluginCard.js`、`PluginsView.js` | `node src/LinuxWebTool.WebHost/wwwroot/frontend-gate.cjs`、`node scripts/token-lint.cjs`、`node .githooks/security-gate.cjs --full` |

### 部署与回退方式
- **部署**：Slice 1 含 1 行 C# 契约字段，完成后执行一次 `scripts/deploy-remote.ps1 -Mode Dev`（或仅前端改动时 5 秒 `-FrontendOnly`）+ `-HotUpdatePlugin cloudcli` / `-HotUpdatePlugin web-vscode`。
- **回退**：工作台增强支持在顶栏一键切至 `off` 零刷新还原；前端与插件层均支持 5 秒热更回退，后端支持 Dev 重建或生产 `Official -Rollback` 秒级回退。

---

## 7. 增补问题诊断：部分插件「访问微服务网页/接口」报 `{"ok":false,"error":"no route for GET /"}`

### 7.1 现象与代码级根因（已全仓核实）
- **现象**：点击 `CloudCLI`（以及 `web-vscode`、`agents-hub`、`pano-stitcher`）卡片上的「访问微服务网页 / 接口」按钮，打开 `/plugins/cloudcli/`，上游返回 `404 {"ok":false,"error":"no route for GET /"}`。
- **全仓核实（7 个带 Ingress 路由的插件）**：

| 插件 ID | `ui.entry` | `ingress.routes` 现状 | `GET /` 实际行为 | 是否应展示「访问网页」按钮 |
| :--- | :--- | :--- | :--- | :---: |
| `dsh` | `ui/index.html` | `/(subpath_proxy -> {port:web})` | 返回 dsh 真实 Web 工作台（或 303 Entry Bootstrap） | **是** |
| `panorama-360` | `ui/index.html` | `/(http_reverse_proxy -> {port})` | 返回全景图库 Web 页面 | **是** |
| `cloudcli` | `ui/index.html` | `/(subpath_proxy -> {port})` | **仅 JSON Bridge API，无 `GET /`** → `404` ❌ | **否**（实际 UI 在 `ui/index.html` / `{port:web}`） |
| `web-vscode` | `ui/index.html` | `/(subpath_proxy -> {port})` | **仅 JSON Bridge API，无 `GET /`** → `404` ❌ | **否**（实际 UI 在 `ui/index.html` / `{port:web}`） |
| `agents-hub` | `ui/index.html` | `/(http_reverse_proxy -> {port})` | **仅 API 后端，无 HTML 首页** → `404` ❌ | **否**（实际 UI 在 `ui/index.html`） |
| `pano-stitcher` | `ui/index.html` | `/(http_reverse_proxy -> {port})` | **仅 API 后端** | **否**（实际 UI 在 `ui/index.html`） |
| `socks5-proxy` | `ui/index.html` | `/stream/live(duplex_stream)` | 已正确过滤 | 否 |

- **根本原因**：`PluginIngressRoute` 缺少**路由用途语义（Web 页面 vs 纯 API）**。前端 [pluginUrlResolver.js](file:///e:/Works/CSharp/PrivateProject/Web/WebToolForLinux/src/LinuxWebTool.WebHost/wwwroot/app/utils/pluginUrlResolver.js#L43-L49) 的 `hasIndependentHttpGateway(plugin)` 把**所有** `http_reverse_proxy` / `subpath_proxy` 路由一概推定为“可浏览器直访的网页”，导致纯 JSON Bridge/API 插件误渲染出死链按钮。

### 7.2 彻底解决方案（契约明确 + 消除歧义）
1. **清单契约补齐 `purpose` 字段**：
   - 在 `PluginIngressRoute`（`PluginIngressModels.cs`）新增可选字段 `public string Purpose { get; init; } = "api";`（枚举：`"web"` | `"api"`）；
   - 仅当某个 `/` 路由确实面向浏览器返回 HTML 页面（如 `dsh`、`panorama-360`）时声明 `"purpose": "web"`；纯 API 代理路由（`cloudcli`、`web-vscode`、`agents-hub`、`pano-stitcher`）显式声明 `"purpose": "api"`（其中 `cloudcli`、`web-vscode` 的控制面已迁至 `ingress.controlPlane` `/_control`，甚至可直接收窄/移除多余的根 `/` Bridge 路由）。
2. **收紧 `PluginUrlResolver.hasIndependentHttpGateway(plugin)` 判定**：
   - 仅当 `ui.entry === 'web'` **或** `ingress.routes` 中存在 `match.path === '/'` 且 `purpose === 'web'` 的 HTTP/subpath 路由时才返回 `true`；
   - 对仅含 `purpose === 'api'` 的插件，不再渲染误导性的「访问微服务网页 / 接口」按钮，统一通过 `ui/index.html` 或 `LWT_OPEN_WORKBENCH` 打开真实工作台。

### 7.3 双层自动化门禁（杜绝同类回归）
1. **静态清单门禁 `PLUGIN-INGRESS-PURPOSE-GATE`**（纳入 `verify-fast.ps1` / `ArchitectureTests`）：
   - 扫描 `plugins/*/plugin.json`：凡同时声明了静态 `ui.entry`（非 `"web"`）且存在 `match.path === "/"` 的 `http_reverse_proxy` / `subpath_proxy` 路由，**必须显式声明 `purpose: "web"` 或 `purpose: "api"`**，禁止隐式歧义路由入库。
2. **运行时/契约冒烟门禁 `PLUGIN-WEB-ENTRY-NO-404`**（纳入集成测试与 Dev 部署验收）：
   - 对所有满足 `hasIndependentHttpGateway(plugin) === true` 的运行中插件，向 `/plugins/{id}/` 发起带会话的 `GET` 请求（`redirect: 'manual'`），断言状态码为 `2xx`（且 `Content-Type` 含 `text/html`）或 `3xx`（如 Entry Bootstrap），**严禁返回 `404` 或 `no route for GET /`**。

