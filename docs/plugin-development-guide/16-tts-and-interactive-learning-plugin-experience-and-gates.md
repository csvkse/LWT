# 16. 交互式学习与多后端语音插件工程经验书与门禁规范

> **适用范围**：基于 LWT 插件平台的交互式 Web 业务插件（如 `daily-english`）、公共能力微服务插件（如 `local-tts`）、跨插件宿主互调（`POST /api/Plugins/Invoke`）与低延迟前端划词/发音交互。
> **核心原则**：能力正交解耦、优先复用现有基础设施、零停机热更新、按共性根因建门禁。

---

## 1. 分析与处理流程

### 1.1 能力解耦与基础设施复用评估
在立项或扩展插件功能前，按以下决策链评估边界，避免在业务插件中重复造轮子：

```text
业务需求（每日英语 + 听力 + 划词查词）
  ├── 文本生成 / 划词释义 ──▶ 复用现有 ai-gateway（OpenAI 兼容接口，独立客户端密钥）
  ├── 语音合成（TTS）     ──▶ 抽离公共能力插件 local-tts（供未来所有插件复用）
  └── 英语学习业务与 UI   ──▶ 独立业务插件 daily-english（零修改宿主与其他插件）
```

### 1.2 业界主流语音方案选型矩阵
评估 TTS 后端时，按「延迟 / 音质 / 离线能力 / 费用 / 部署复杂度」五维权衡，采用**多后端可切换 + 本地极速优先**策略：

| 方案 | 延迟 | 音质 | 离线 | 费用 | 适用场景与定位 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **浏览器 SpeechSynthesis** | **0 ms** | 取决于设备 | 部分 | 免费 | 点词/划词交互首选（Windows/macOS/移动端自带英语音色） |
| **Edge TTS** | 1~2 s | 自然 | 否 | 免费（非官方） | 默认关闭，显式允许联网后作为免模型高保真方案 |
| **Piper TTS** | ~0.5 s | 较自然 | 是 | 免费 | CPU 离线首选，内置可信清单 + SHA-256 校验 |
| **Kokoro ONNX** | ~1 s | 自然度高 | 是 | 免费 | CPU 离线高自然度方案，支持美/英音切换 |
| **OpenAI / Azure TTS** | 1~2 s | 高 | 否 | 按量付费 | 默认关闭，仅用户显式配置凭据后参与 |

### 1.3 端到端交付与验证闭环
1. **隔离开发与竞态验证**：Go 服务必须通过 `go vet ./...` 与 `go test -race -count=1 ./...`；前端纯原生 ESM 模块通过 `node --test` 回归测试。
2. **零停机插件热更新**：使用 `node scripts/hot-update-plugin.mjs --plugin <id> --target pfd70 --build`，严禁因插件改动重建容器。
3. **真机全链路验收**：依次验证认证态 API、真实音频文件头（`RIFF` WAV）、宿主互调分片、历史缓存命中与浏览器交互无控制台报错。

---

## 2. 经验技巧

### 2.1 三级语音路由与低延迟交互（借鉴 `AITool` 浏览器扩展）
- **本地极速优先（`TtsStrategyRouter`）**：点词/划词交互对延迟极度敏感。优先检测 `window.speechSynthesis.getVoices()` 中的本地英语音色（`localService !== false` 且 `^en([-_]|$)`），有则 **0 ms 立即发声**；仅当无本地音色或原生播放失败时，无缝降级到 `local-tts` 服务端语音。
- **全文预生成 + 划词静默预取**：全文与听力题音频在生成短文时异步预生成并落盘（播放零等待）；划选句子弹出悬浮条时，若处于服务端模式，后台立即静默预取 `1.0x` 音频并复用 in-flight Promise。
- **Session ID 并发竞态治理（`TtsPlaybackStateMachine`）**：维护单调递增 `currentSessionId`，快速连点多个单词时，过期回调（`onstart`/`onend`/`onerror` 及异步 `fetch`）一律直接丢弃，彻底消除串音与高亮错乱。

### 2.2 非侵入式选区高亮与防抖动浮窗
- **零 DOM 污染高亮**：不要用 `<mark>` 包裹页面文本节点（会破坏前端重渲染与事件绑定）。通过 `Range.getClientRects()` 在固定定位的覆盖层（`pointer-events: none`）上绘制高亮框，天然支持跨行句子与单击单词，滚动时重算位置、播放结束自动清除。
- **浮窗零宽度抖动与防截断**：
  - 合并互斥按钮（如 `🔊 朗读` / `⏳ 合成` / `⏹ 停止` 共用同一主按钮并设 `min-width`），避免按钮数量增减导致宽度跳变；
  - 默认工具条与展开卡片分别锁定固定宽度（`width: min(252px, calc(100vw - 16px))` 与 `.is-expanded` 的 `360px`），按钮设 `white-space: nowrap; flex-shrink: 0`。

### 2.3 双层缓存降低 AI 与语音延迟
- 划词查词/翻译（`POST /api/lookup`）与短文本发音（`POST /api/tts/speak`）同时采用**服务端内存/磁盘缓存 + 前端内存缓存**，同一单词/句子二次触发 0 ms 返回且不重复消耗 Token。

### 2.4 只读系统目录与持久化卷运行环境
- 容器内 `/usr/local/bin` 可能为只读文件系统。安装 Python CLI 依赖（如 `edge-tts`）时，在插件持久化卷建立独立 `venv`（`/app/data/plugins_data/volumes/<id>/venv`），再软链到进程 `PATH` 首位的持久化可写目录（如 `/root/.local/bin/`），既满足插件的 CLI 白名单安全策略，又在容器重建后保持持久化。

---

## 3. 通用脚本

### 3.1 插件零停机热更新
```bash
# 编译静态 Linux 二进制 + 原子 Inode 替换 + 平台 API 重启
node scripts/hot-update-plugin.mjs --plugin local-tts --target pfd70 --build
node scripts/hot-update-plugin.mjs --plugin daily-english --target pfd70 --build

# 仅修改前端 ui/ 静态资源（免编译，~3 秒完成）
node scripts/hot-update-plugin.mjs --plugin daily-english --target pfd70
```
> **提示**：若插件将 `/health` 纳入平台会话 / `X-LWT-Internal-Secret` 鉴权，匿名探活返回 `HTTP 401` 属正常安全行为，需通过进程 PID 与认证态接口确认健康。

### 3.2 一键运行本分册静态门禁与全量回归
```bash
# 共性根因静态门禁（互调分片上限、前端安全、在线能力默认关闭、浮窗防抖动）
node scripts/check-tts-and-learning-plugin-gates.mjs

# Go 并发竞态 + 静态检查
go -C plugins/local-tts vet ./... && go -C plugins/local-tts test -race -count=1 ./...
go -C plugins/daily-english vet ./... && go -C plugins/daily-english test -race -count=1 ./...

# 前端纯原生 ESM 回归测试
node --test tests/frontend/local-tts.test.mjs tests/frontend/daily-english.test.mjs
```

---

## 4. 典型问题与解法（按共性根因归类）

| 共性根因类别 | 典型现象 | 根因分析 | 根本解法与对应门禁 |
| :--- | :--- | :--- | :--- |
| **1. 宿主互调网关响应膨胀** | 跨插件拉取音频报 `gateway_too_large` | 宿主 `/api/Plugins/Invoke` 默认响应上限 256 KiB；`includeData: true` 或 96 KiB 分片经 Base64（×1.33）+ `System.Text.Json` 字符转义（`+`→`\u002B`）后突破 256 KiB | 合成接口固定 `includeData: false`，分片拉取上限控制在 `<= 64 KiB`（推荐 `48 KiB`）。门禁：**`TTS-GATE-01`** |
| **2. 前端安全与子路径挂载失效** | 平台插件中心打开报 404，或模型输出触发 XSS 风险 | 硬编码绝对路径 `/api/...` 在 `/plugins/<id>/` 子路径下失效；直接拼接 `innerHTML` 存在注入风险 | 统一经 `resolveApiBase` 相对挂载路径请求；DOM 严格使用 `createElement + textContent`。门禁：**`TTS-GATE-02`** |
| **3. 外部依赖与凭据越权风险** | 未授权外发文本到在线 TTS，或任意路径命令注入 | 在线/付费后端未默认关闭；CLI 参数允许传入任意可执行路径；模型下载缺少完整性校验 | 在线后端默认关闭；CLI 仅允许白名单命令名；内置可信模型清单强制校验 SHA-256。门禁：**`TTS-GATE-03`** |
| **4. 交互浮窗布局抖动与截断** | 播放/查词时浮窗忽宽忽窄，右侧状态文字被裁切 | 浮窗依赖内容撑开宽度，动态增减按钮或长状态文案导致重排与溢出 | 合并播放/停止主按钮；锁定折叠态与展开态固定宽度；按钮 `white-space: nowrap`。门禁：**`TTS-GATE-04`** |
| **5. 异步状态与计分口径不一致** | 听力未播放仍记满分 8/8；文章就绪时后台音频任务偶发竞态 | 仅靠前端临时状态标记未测，未由服务端持久化播放事实；异步任务未在返回前完成登记 | 服务端持久化每题播放状态，未播不计入正式成绩；异步任务在返回前同步登记。验证：`go test -race` + 前端回归 |
