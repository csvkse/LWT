# 第 17 册：AI 故事工坊（`story-studio`）角色扮演与小说插件实战经验书与共性门禁

> **模板版本**：`engineering/experience-and-gates@20261223-002`
> **适用范围**：LWT Manifest V3 Resident 插件（特别是 SSE 流式文本生成、移动端 WebView 控制台、与 `ai-gateway` 联动的交互型 AI 插件）
> **证据来源**：`plugins/story-studio` 源码、单元测试、`pfd70` / `pfd71` 真机部署与多轮自动化验收实测（2026-12-27）
> **关联文档**：[可行性调研与架构方案](file:///data/lwt/works/csharp/web/WebToolForLinux/docs/story-studio-roleplay-and-novel-plugin-feasibility-and-architecture-plan.md)、[RP 与小说深度优化方案](file:///data/lwt/works/csharp/web/WebToolForLinux/docs/story-studio-rp-and-novel-optimization-plan.md)

---

## 一、分析与处理流程

### 1.1 环境、版本与产物核对
- **目标实例**：`pfd70`（`http://192.0.2.70:5272`，`linuxwebtool-prodfordev`）与 `pfd71`（`http://192.0.2.71:5272`）。
- **构建产物**：Go 1.24 零第三方依赖静态 ELF 二进制（`CGO_ENABLED=0 go build -ldflags "-s -w"`），通过 `embed.go` 内嵌 `ui/` 与 `presets/`（6 套 SillyTavern 官方预设 JSON），采用 `hot-update-plugin.mjs` 原子 inode 替换实现零容器停机热更。
- **核心架构模式**：采用 **5 态剧情状态机（`NarrativeFSM`）+ 可组合策略管线（`PromptStrategy`）+ 兜底适配器（`FallbackAdapter`）**（`internal/engine/engine.go`）。

### 1.2 从入口追到首次偏离的典型排障链
1. **插件中心打开报 `HTTP 404`**：
   - *假设 A*：后端路由未注册或进程未启动 → *实测排除*（直连 `/plugins/story-studio/health` 返回 `200`）。
   - *假设 B*：插件中心通过 `/api/Plugins/story-studio/Assets/ui/index.html` 挂载静态页，前端相对路径 `./api/...` 被解析到静态资产路径 → *实测支持*（对照 `plugins/daily-english/ui/api.js` 的 `resolveApiBase()` 确认）。
2. **发送消息后 AI 无回复且右上角显示“就绪”**：
   - *入口取证*：直接 `POST /plugins/story-studio/api/rp/sessions/{id}/messages` 读取原始 SSE 流，发现返回 `event: error`（`upstream HTTP 401: missing client key`）。
   - *首次偏离*：前端 `sendRP()` 在 `finally` 中调用 `loadRPSession()` 重绘并覆盖状态，将 `event: error` 静默吞掉；同时 `ai-gateway` 在 `pfd70` 上强制校验 Client Key。
3. **字数控制失效（要求 450~700 字，实测仅 161 字）**：
   - *对照实验*：把篇幅约束写在开头 `System Prompt` 中间 → 实测 `161` 字；改为附着在最后一条 `user` 消息末尾 `[篇幅锚点]`（保持单一头部 `system` 消息）→ `medium` 实测 `425` 字（目标 ≥420），`long` 实测 `835` 字（目标 ≥750）。

---

## 二、经验技巧

| 场景 | 触发条件 / 判断方法 | 有效做法与对照结论 | 常见反例 / 误导信号 |
| :--- | :--- | :--- | :--- |
| **LWT 插件双入口路由** | 直连 `/plugins/<id>/` 正常，但从插件中心点开报 `404` | 必须使用 `resolveApiBase(location.pathname)` 统一把 `/api/Plugins/<id>/Assets/...` 与无尾斜杠路径映射到 `/plugins/<id>/api/` | 硬编码 `./api/` 或 `/api/` 在插件中心挂载下必挂 |
| **LLM 字数与节奏控制** | 模型输出远短于 System Prompt 要求，且多轮后越聊越短 | ① 在最后一条 `user` 消息尾部附着 `[篇幅锚点]`（段落数 + 最低字数）；② 限制原始历史窗口（≤8 轮），切断旧短句模仿惯性；③ 标注 `mes_example` 仅作语气参考不限篇幅 | 只在开头 System Prompt 写字数要求，会被长上下文和短示例严重稀释 |
| **去 AI 味与防原地踏步** | 对话出现高频套话（“微微一怔/顿了顿”）或被动复读 | 提高 `frequency_penalty`/`presence_penalty` 至 `0.45`；引入幕后导演 `⚡ 突发事件` 与 5 态 `NarrativeFSM` 主动推进 | 仅靠加大 `temperature` 会导致逻辑发散而非增加剧情新意 |
| **移动端流式滚动接管** | 生成长文时手指上滑被强行拽回底部，或生成结束被拉回底部 | 监听 `touchstart`/`wheel`/向上滚动立即交出控制权（`autoFollow=false`）；生成结束重绘时保留 `scrollTop`；仅在用户自己滑回 `<=12px` 且松手后恢复跟随 | 仅监听 `scroll` 判断 `dist <= 48` 会在高频 delta 下与手势竞态失效 |
| **组合包/配置交互闭环** | 用户点了“合并”却忘了滚到底部点“保存”，或手机端右上角状态被截断 | 合并按钮直接自动调用 `PUT /api/settings` 落盘，并在卡片内联展示完整绿色生效状态条 + 聊天页 `⚙ 选项` 顶部展示生效摘要 | 两步操作 + 依赖 `78px` 窄胶囊提示极易造成“以为生效实则未保存” |

---

## 三、通用脚本

所有脚本均位于仓库 `scripts/` 目录，仅依赖 Node.js 22+ 原生 `fetch`，凭据只读 `env/.env.prodfordev.<node>` 且严禁打印明文，测试结束后自动清理临时数据（退出码 `0` 表示全部通过，非 `0` 表示失败）：

| 脚本 | 作用与覆盖范围 | 脱敏调用样例 | 副作用与清理 |
| :--- | :--- | :--- | :--- |
| [hot-update-plugin.mjs](file:///data/lwt/works/csharp/web/WebToolForLinux/scripts/hot-update-plugin.mjs) | 编译静态 Linux ELF、原子 inode 替换、重启插件、SHA256 校验与容器内 `/health` 探活 | `node scripts/hot-update-plugin.mjs --plugin story-studio --target pfd70 --build` | 零容器停机热更目标插件 |
| [accept-story-studio.mjs](file:///data/lwt/works/csharp/web/WebToolForLinux/scripts/accept-story-studio.mjs) | 基础与安全契约全检（双入口资产、移动端 CSS、SSRF 拦截、Card V2 JSON & PNG、群聊、导出、TTS 状态） | `node scripts/accept-story-studio.mjs --target pfd70` | 自动删除临时世界观/角色/会话/小说 |
| [accept-story-studio-chat.mjs](file:///data/lwt/works/csharp/web/WebToolForLinux/scripts/accept-story-studio-chat.mjs) | 自动检查/签发 `ai-gateway` Client Key、探测模型、创建角色并跑 3 轮真实 SSE 流式对话与持久化校验 | `node scripts/accept-story-studio-chat.mjs --target pfd70` | 保留可用 Key 与模型；自动清理临时角色与会话 |
| [accept-story-studio-novel.mjs](file:///data/lwt/works/csharp/web/WebToolForLinux/scripts/accept-story-studio-novel.mjs) | 小说工坊全流程（总纲 SSE → 第 1 章生成 → 一键续写 → 划词润色 → 自动摘要 → MD 导出） | `node scripts/accept-story-studio-novel.mjs --target pfd70` | 自动清理临时小说/角色/世界观 |

---

## 四、典型问题与解法及共性门禁

### 4.1 按失效机制归并的 6 类根因与统一解法

| 编号 | 失效机制（根因） | 症状与影响 | 统一修复点 | 回退方式 |
| :--- | :--- | :--- | :--- | :--- |
| **G-01** | 插件中心 `Assets` 挂载相对路径漂移 | 插件中心打开报 `404`，无法初始化 | `ui/api.js` 统一 `resolveApiBase()` + `apiUrl()`，禁止硬编码 `./api/` | 回退 `ui/api.js` 并热更 |
| **G-02** | SSE `event: error` 被重绘静默吞错 | 上游 401/5xx 时界面空白且显示“就绪” | 保留 `state.lastError` 渲染红色 `.error-banner`，401 给出明确配置引导 | 回退 `ui/app.js` |
| **G-03** | 篇幅指令稀释 + 旧轮次惯性 | 字数严重不达标、越聊越水 | 末条 `user` 附着 `[篇幅锚点]` + 原始历史窗口上限 8 轮 + `penalty=0.45` | 回退 `internal/context/pipeline.go` |
| **G-04** | 移动端 `.btn` 缺少 `nowrap` 且顶部未折叠 | 手机端按钮竖排单字、顶部占屏 >300px | `.btn { white-space: nowrap; flex-shrink: 0; }` + `.btn-group` + 顶部抽屉折叠 | 回退 `ui/styles.css` & `ui/app.js` |
| **G-05** | 流式 `scrollTop` 强拉与触摸手势竞态 | 生成期间无法上滑翻阅、结束时被拽回底部 | `attachSmartScroll()` 监听 `touchstart`/`wheel` 立即交权，重绘保留 `scrollTop` | 回退 `ui/app.js` |
| **G-06** | 表单依赖 `window.prompt()` / 配置两步保存 | 手机端无法多行编辑、组合包易忘保存 | 全量替换为内置 `.modal-card` 表单；组合包合并即自动 `PUT /api/settings` 并内联展示生效状态 | 回退 `ui/app.js` |

### 4.2 共性回归门禁清单

| 门禁项 | 触发入口 / 命令 | 失败判据 | 当前状态 |
| :--- | :--- | :--- | :--- |
| **后端单测与静态检查** | `cd plugins/story-studio && go vet ./... && go test ./...` | 任意告警、SSRF 放行私网、Lorebook 误匹配、SSE/PNG/摘要单测失败 | **已接入 & 已验证** |
| **基础与安全真机门禁** | `node scripts/accept-story-studio.mjs --target pfd70` | 6 项 AC 任一失败（含 `Assets` 解析器、移动端 CSS、SSRF 400、Card V2 PNG） | **已接入 & 已验证** |
| **真实 LLM 双模式 E2E** | `accept-story-studio-chat.mjs` + `accept-story-studio-novel.mjs` | 任一轮 SSE 报错、空回复、持久化轮次不符或导出缺失 | **已接入 & 已验证** |
| **前端与契约静态回归门禁** | `node scripts/check-story-studio-gates.mjs` | 6 项门禁（`SS-GATE-01 ~ 06`：Manifest/SSE、双入口 `resolveApiBase`、禁用 `prompt()` 与非空 `innerHTML`、移动端 CSS、触摸接管滚动、Go 单测）任一失败 | **已接入 & 已验证** |

---

## 五、交付回执元数据
- **模板版本**：`engineering/experience-and-gates@20261223-002`
- **证据来源**：本会话全部真机排障记录、`plugins/story-studio` 源码与 `pfd70`/`pfd71` 自动化实测日志
- **产出路径**：`docs/plugin-development-guide/17-story-studio-roleplay-novel-plugin-experience-and-gates.md`
- **验证缺口**：移动端触摸滚动接管与内置 Modal 交互目前通过代码审查与静态检查确认，尚未接入真实手机/Playwright 触摸事件自动化 E2E；`pfd71` 仅同步到前序版本（按用户要求后续仅更新 `pfd70`）。
