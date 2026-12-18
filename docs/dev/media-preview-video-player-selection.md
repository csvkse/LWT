# 文件预览视频播放器增强：选型对比与决策

日期：2026-12-18
范围：`wwwroot/app/components/preview/MediaPreviewPane.js` 视频分支及其拆分模块
约束：零构建原生 ESM；不新增 npm/Webpack 流程；优先复用仓库现有能力；仅验证 ProdForDev 流程，不改生产 5270。

## 1. 现有基础设施评估

- **原生 `<video>`**：`MediaPreviewPane.js` 当前仅做 `<video :src>` + `canPlayType` 缺失、原生 `controls`、倍速选择、画中画与基础错误兜底；格式由 `FilePreviewModal.mediaKindOf()` 按扩展名归类。
- **可复用能力**：
  - 浏览器 `HTMLVideoElement.canPlayType()`：零依赖判断 mp4/webm/ogg/mov/mkv/m3u8/flv 等格式的原生支持度。
  - 原生 Fullscreen API（`requestFullscreen` / `fullscreenchange`）与 `document.pictureInPictureElement`（已有画中画）。
  - `screen.orientation.lock/unlock`：支持时锁定横竖屏，失败或不存在时以 CSS 旋转降级。
  - `composables/useFloatingDrag.js`：已具备指针捕获、视口安全边距夹紧、rAF 写入 transform 与卸载清理，可直接用于小窗拖拽悬浮。
  - `api/client.js` 的 `readUiStorage/writeUiStorage`：满足 `FE-STORAGE` 门禁的进度/倍速持久化通道。
  - 设计令牌与 `AppIcon`：`z-sheet/z-dropdown`、`surface-*`、`line-*`、`fg-*`、`btn/input/badge` 等。
- **能力缺口**：m3u8/flv 未进入视频归类；无格式探测提示、无全屏/小窗/锁定/横竖屏/手势/进度记忆；`MediaPreviewPane.js` 已 365 行，继续堆叠将突破 400 行门禁。

## 2. 业界方案对比（视频播放器）

| 方案 | 许可证 | 体积（参考） | 提供能力 | 对本项目的代价 |
| :--- | :--- | :--- | :--- | :--- |
| 原生 `<video>` + 自研控制层 | 浏览器内置 | 0 KB 额外资源 | 基础解码、Fullscreen/PiP API；格式取决于浏览器！ | 需自研手势/小窗/锁定/横竖屏/进度；**推荐** |
| Video.js | Apache-2.0 | ~150 KB+ gzip（含样式/图标） | 统一控件、HLS 需额外插件 | 需 vendor 到 wwwroot + 皮肤改造；体积与零构建约束冲突；控件定制仍要写代码 |
| Plyr | MIT | ~30 KB+ gzip | 美观控件、倍速/全屏/PiP | 仍需配 hls.js/flv.js 才能拓展格式；引入 DOM 封装与样式隔离成本 |
| hls.js | Apache-2.0 | ~50 KB+ gzip（min/gzip 视版本） | MSE 播放 m3u8（非 Safari 原生 HLS） | 仅解决 m3u8；需动态加载与错误恢复；当前任务以格式探测+提示兜底为主，暂不引入 |
| mpegts.js | Apache-2.0 | ~40 KB+ gzip | MSE 播放 FLV/TS | 仅解决 FLV；需额外 worker/配置与安全审计 |
| Shaka Player | Apache-2.0 | ~100 KB+ gzip | DASH/HLS 完整 DASH-IF 生态 | 体积大、API 重，远超本预览场景 |
| flv.js | Apache-2.0 | 已归档、由 mpegts.js 继承 | MSE 播放 FLV | 维护停滞，不选；如未来需要 FLV 优先评估 mpegts.js |

**决策**：采用**原生 `<video>` + 自研增强层**，不引入第三方视频库。

## 3. 推荐方案与实现边界

1. **格式探测**：抽离纯函数 `videoPlayerCore.js`，按扩展名映射 MIME，调用 `canPlayType` 返回 `probably/maybe/''`；未知扩展不阻断，探测 API 缺失时不阻断。
   - 支持/探测范围：mp4、webm、ogg/ogv、mov/m4v、mkv、m3u8、flv（另含 avi 的明确不支持提示）。
   - 不支持时展示格式名、原因与「下载原文件」兜底，并保留「仍尝试播放」逃生口；解码失败仍给下载兜底。
   - m3u8 仅在浏览器原生 HLS 可播（如 Safari）时放行；flv/mkv 无原生支持时给明确提示。
2. **功能拆分**：
   - `videoPlayerCore.js`：格式探测、时间格式化、进度读写归一化、手势解算、横竖屏策略（纯函数，可单测）。
   - `VideoPlayerPane.js`：播放器组件（全屏、小窗拖拽悬浮、锁定防误触、横竖屏切换：`screen.orientation` 优先 + CSS 旋转降级、倍速、手势快进/音量、进度记忆、画中画、相邻视频切换）。
   - `MediaPreviewPane.js`：仅挂载 `VideoPlayerPane`，保持图片/PDF/音频逻辑不变并回到 400 行以内。
3. **交互降级**：
   - 全屏：原生 Fullscreen API 优先，失败/不可用降级为固定全屏层。
   - 横竖屏：`screen.orientation.lock` 成功走原生锁定；失败/缺失时 CSS `rotate(90deg)` 并按舞台尺寸重算视频盒，退出时解除锁定。
   - 手势：仅在未锁定、可播状态生效；横向拖动按舞台宽度映射 ±90s 快进快退，纵向拖动调音量；轻点切换播放/暂停；带 HUD 提示。
   - 进度：按 `target + filePath` 存储 `{ time, duration, updatedAt }`，距离结尾 3s/95% 内不恢复，卸载/暂停/每 2s 落盘。

## 4. 回退策略

- 若未来产品明确要求浏览器内播放 HLS/FLV：优先动态 import vendor 到 `wwwroot/app/vendor/` 的 hls.js（Apache-2.0）与 mpegts.js（Apache-2.0），确认许可证文件与 gzip 体积预算（合计 ≤ 100 KB 为宜）后再启用；当前保持原生探测 + 下载兜底，不引入依赖。
- 若 `canPlayType` 误判或新格式需放行：可通过「仍尝试播放」或仅调整 `videoPlayerCore.js` 的格式表回退，无需触碰控件层。
- 若横竖屏锁定在部分移动浏览器被拒绝：已自动回退 CSS 旋转，无额外开关。

## 5. 关联文档

- 上下文瘦身（Claude Code `microcompact` / OpenAI Agents 截断 / LangChain observation masking / snapshot 压缩）选型已完成并记录于 [`docs/dev/ui-assistant-tool-result-context-slimming-selection.md`](ui-assistant-tool-result-context-slimming-selection.md)，本任务不重复实现、不引入视频库到上下文链路。
