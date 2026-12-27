# AI 故事工坊 (`story-studio`) 经验书与共性门禁

> - **模板版本**：`engineering/experience-and-gates@20261223-002`
> - **适用范围**：`plugins/story-studio`（Go Resident 插件 + 嵌入原生 ESM 前端）在 `pfd70`（`linuxwebtool-prodfordev`）上的 LLM 拒绝治理、上下文归档、剧情分支、移动端 iframe 交互与配置架构优化
> - **证据来源**：当前会话实测日志、Go 单元测试（9/9）、`pfd70` 真机热更与临时分支对照验收（凭据全脱敏，临时数据均已清理）
> - **检索与合并结论**：已检索 `docs/`（仅有两篇前期架构规划，无经验书）及两级 `books` 经验库（`count=0`），本次新建项目复盘文档，未自动入库 `books`。

---

## 一、分析与处理流程

### 1. 环境与产物核对
- **目标实例**：`pfd70`（`linuxwebtool-prodfordev`，端口 `5272`，插件路由 `/plugins/story-studio/`）。
- **产物特性**：`plugins/story-studio/ui/*` 通过 `embed.go` 编译嵌入静态 Linux ELF 二进制 `story-studio`，前端改动必须携带 `--build` 重新编译并通过 `scripts/hot-update-plugin.mjs` 原子替换二进制并触发平台 `API Restart`。
- **无损复现原则**：排查线上会话问题时，禁止直接向用户原会话发测试消息；统一通过 `POST /api/rp/sessions/{id}/branch` 创建临时分支 → 在临时分支复现/对照 → `finally` 块 `DELETE` 清理临时分支。

### 2. 假设驱动排障与实测结论

| 故障现象 | 初始假设 | 预测与实测证据 | 结论 |
| :--- | :--- | :--- | :--- |
| 正常日常台词（如“先给猫添猫粮”）被拒 | A. 新提示词触发风控<br>B. 34 轮历史上下文触发前置审核 | 同模型新开 3 轮对话全部通过（2.8~5.4s）；对原 34 轮会话临时分支发日常台词 **386ms** 秒回固定 13 字拒绝语；归档前 30 轮仅留最近 4 轮后，同一句正常续写 **364 字（3777ms）** | **排除 A，证实 B**：`AssembleRoleplay` 未按 `SummaryUptoTurn` 截断已归档原文导致历史连坐拦截 |
| 切换 `charm` 文风后依然平淡生硬 | A. 文风提示词不够强<br>B. 会话模型/全局 `PHI` 冲突 | 真机读取 `settings` 与会话：会话 `rp_model` 锁死在代码模型 `stable-code-latest`；全局 `PHI` 含“克制高级而不油腻、克制深沉”，排在 `system` 最末尾覆盖了 `charm` | **证实 B**：清理冲突全局 `PHI` 并切回 `gemini-3.1-pro-preview` 后，单轮输出 633~873 字且风格鲜明 |
| 进一步加码露骨词后无输出 | 商业模型触发隐式安全阈值 | 实测耗时 **13.6s** 返回 `len=0字`（`upstream returned empty response`）；微调回文学化表达后 **5.2s** 正常输出 633 字 | **证实**：商业闭源模型存在安全对齐天花板，突破需换开源 RP 模型 |
| 手机端底部输入栏被剪切 | A. 仅 `textarea` 圆角裁切<br>B. `iframe` 内 `100dvh` + 缺 `flex-shrink:0` | 排查 `styles.css`：`.pane-footer` 缺 `flex-shrink:0`，且 iframe 内误用 `100dvh` 与 JS 覆写 `$appShell.style.height`；全局 `textarea { resize: vertical }` 在圆角右下角露出 `//` | **证实 B + A 叠加**：改为 `height: 100%` + `flex-shrink: 0` + `resize: none` + 静态资源 `?v=` 破缓存 |
| 点击 `✨ 丰满人设` 后无反应 | 后端接口报错 | 实测接口 `HTTP 200` 正常返回，但耗时 **16.8s**；期间弹窗按钮无 loading 禁用态且手机端隐藏了顶部 `status-pill` | **证实为交互反馈缺失**：补齐按钮 `⏳ 处理中...` 与弹窗内进度条 |
| 小说工坊新建后无法点击编辑区 | 新建接口返回结构异常 | 检查 `renderNovel()`：移动端侧边栏改抽屉后未接入 `collapsed` 与 `☰` 按钮，左侧列表永久遮挡 78% 屏幕 | **证实**：补齐抽屉折叠态、遮罩与选中自动收起 |

---

## 二、经验技巧

1. **区分“前置风控秒拒”与“模型思考后空响应”**
   - **判断方法**：`< 500ms` 返回固定短拒绝语 = 上游前置内容分类器拦截（优先查历史上下文污染）；`> 10s` 返回 `empty response` = 模型生成期触碰安全阈值（优先收敛提示词敏感词或切换开源模型）。
2. **单 `system` 消息结构优于多条 `system` 注入**
   - **适用边界**：对接 OpenAI 兼容网关 / Claude / Gemini 适配器时，将 `AuthorNote`、`targetChar.SystemPrompt`（置于末尾最高权重）、`PHI` 统一折叠进首条 `system`，历史导演指令转为 `role: "user"` + `[场景推进]`，避免被适配器误判为 Prompt Injection。
3. **软拒绝必须“检测 + 防污染 + 跨 Provider 回退”三件套**
   - **反例**：仅在 `streamErr != nil && reply == ""` 时回退，会漏掉 HTTP 200 的软拒绝文本，且将其写入历史后引发滚雪球连续拒绝。
   - **边界**：`IsSoftRefusal` 仅对短/中长度文本（`<= 360 runes`）匹配明确 OOC 拒绝短语，避免误伤正常长文台词。
4. **配置职责解耦：全局管连接，角色卡管创作，会话管当下**
   - **误导信号**：在全局 `⚙️ 模型设置` 中放置提示词组合包，极易让用户把多套互斥文风写入全局 `PHI` 从而反杀单个会话的文风选择；会话模型下拉框必须提供 `跟随全局默认` 并标识代码模型（`code`/`coder`）。
5. **LWT 插件 `iframe` 移动端布局铁律**
   - `iframe` 内根容器严格使用 `html, body, .app-shell { height: 100%; overflow: hidden; }`，禁止使用 `100vh`/`100dvh` 或 JS 覆写根高度；底部栏必须声明 `flex-shrink: 0`；静态资源引用带 `?v=` 版本号以穿透移动端 WebView 强缓存。

---

## 三、通用脚本

优先复用项目已有脚本，严禁绕过 `REMOTE-BUILD-FIRST` 门禁或手动 `docker cp`：

| 入口 | 用途 | 依赖与参数 | 输出与退出码 | 副作用与清理 |
| :--- | :--- | :--- | :--- | :--- |
| `cd plugins/story-studio && go test -v ./...` | 后端单测（SSRF、白名单、软拒绝、跨渠道回退、分支、单 `system`） | Go 工具链 | 9/9 PASS，`0` 成功 / 非 `0` 失败 | 使用 `t.TempDir()`，无残留 |
| `node --check plugins/story-studio/ui/app.js` | 前端 ESM 语法静态门禁 | Node.js | 无输出即通过，`0` / `1` | 只读无副作用 |
| `node scripts/hot-update-plugin.mjs --plugin story-studio --target pfd70 --build` | 编译静态 Linux 二进制 + 原子替换 + API Restart + SHA256 与 `/health` 探活 | Node.js、Go、`env/.env.prodfordev.70` | 打印新旧 PID、SHA256 与 `HTTP 200`，退出码 `0` | 仅重启目标插件进程，零容器停机 |
| `node scripts/accept-story-studio-chat.mjs --target pfd70` | 真机 3 轮流式对话 + 持久化全流程验收 | Node.js、`env/.env.prodfordev.70` | 逐轮耗时/字数 + `ALL PASS`，退出码 `0` | 自动创建并 `DELETE` 临时角色与会话 |

---

## 四、典型问题与解法（含共性门禁）

### 1. 典型根因与统一解法

| 根因编号 | 症状与影响 | 统一修复点 | 回退方案 |
| :--- | :--- | :--- | :--- |
| **RC-1 历史上下文未截断** | 旧敏感轮次导致后续正常对话被 386ms 秒拒 | [`pipeline.go`](file:///data/lwt/works/csharp/web/WebToolForLinux/plugins/story-studio/internal/context/pipeline.go) 强制按 `SummaryUptoTurn` 切片；[`service.go`](file:///data/lwt/works/csharp/web/WebToolForLinux/plugins/story-studio/internal/service/service.go) `CompactRPContext` 支持安全降级归档 | `git checkout -- plugins/story-studio/internal/context/pipeline.go` + 插件热更 |
| **RC-2 软拒绝未兜底且污染历史** | 模型返回 HTTP 200 拒绝语并写入上下文 | [`llm/client.go`](file:///data/lwt/works/csharp/web/WebToolForLinux/plugins/story-studio/internal/llm/client.go) `IsSoftRefusal` + 本地推理端口白名单；[`service.go`](file:///data/lwt/works/csharp/web/WebToolForLinux/plugins/story-studio/internal/service/service.go) 跨 Provider 回退 + `refused` 标记与上下文跳过 | 关闭设置页「软拒绝检测与自动回退」开关 |
| **RC-3 全局指令与会话文风冲突** | 全局 `PHI` 反杀会话文风、误选代码模型 | [`ui/app.js`](file:///data/lwt/works/csharp/web/WebToolForLinux/plugins/story-studio/ui/app.js) 提示词组合包迁入角色卡弹窗；模型下拉框增「跟随全局」与代码模型标注；[`pipeline.go`](file:///data/lwt/works/csharp/web/WebToolForLinux/plugins/story-studio/internal/context/pipeline.go) 无全局 `PHI` 时按文风自动同向收尾 | 在「高级全局覆写」折叠区恢复自定义 `PHI` |
| **RC-4 前端列表解包/抽屉/iframe 裁切** | 分支后白屏、小说工坊被侧边栏遮挡、底部剪切 | 统一取 `(await apiJSON('/rp/sessions')).items`；小说工坊补齐抽屉折叠态；iframe 内用 `height:100%` + `flex-shrink:0` + `?v=` 破缓存 | 回退 `ui/app.js` / `ui/styles.css` / `ui/index.html` + `--build` 热更 |

### 2. 门禁状态与规划（`gateMode=docs`，`verification=risk`）

- **已接入且已验证**：
  - Go 单元测试（[`plugins/story-studio/internal/service/fallback_test.go`](file:///data/lwt/works/csharp/web/WebToolForLinux/plugins/story-studio/internal/service/fallback_test.go)）：覆盖 `TestValidateBaseURL_LocalInferenceWhitelist`、`TestIsSoftRefusal`、`TestSoftRefusalCrossProviderFallback`、`TestAssembleRoleplaySkipsRefusedTurns`、`TestBranchRPSession`、`TestAssembleRoleplaySingleSystemAndCleanPrompt`（9/9 PASS）。
  - 真机在线验收：`scripts/accept-story-studio-chat.mjs --target pfd70`（`ALL PASS`）。
- **待实施（需单独授权接入 CI/静态门禁脚本）**：
  - **门禁 G1（iframe 移动端样式防回归）**：静态扫描 `plugins/*/ui/styles.css`，若插件声明 `ingress.routes` 且在 `.app-shell` 使用 `100vh`/`100dvh` 或 `.pane-footer` 缺少 `flex-shrink: 0` 时告警。
  - **门禁 G2（API 列表解包一致性）**：对返回 `{ items: [...] }` 的列表端点，检查前端赋值是否遗漏 `.items`（防止分支/刷新后白屏）。
  - **门禁 G3（状态栏单测补齐）**：在 `fallback_test.go` 补充 `ShowStatusPanel=true` 时末尾 `user` 消息自动附加 `<status>` 提示的单元测试，以及 `CompactRPContext` 降级归档测试。
