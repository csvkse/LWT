# `panorama-360` 插件导入本地 DJI HTML 环形图并自动合并上传功能可行性论证与架构方案

> **文档状态**：可行性论证与架构设计 (RFC)  
> **制定日期**：2026-12-07  
> **目标插件**：[`plugins/panorama-360/`](../plugins/panorama-360/)  
> **真实样本核实来源**：`\\10.126.1.55\j\DJ\26.12.2\100MEDIA` 与 `\\10.126.1.55\j\DJ\26.12.2\PANORAMA`

---

## 1. 结论摘要

**可行，但必须修正“仅选单个 `.html` 文件即可合并”的前端交互认知偏差。**

通过直接只读核实样本目录，发现大疆（DJI）的 `DJI_0222.html` 等文件**并非**包含图像数据的完整网页，而是 **246 字节的跳转存根（Stub）**，真实原始瓦片分散在上级兄弟目录 `../PANORAMA/100_XXXX/` 中。结合浏览器安全沙箱与 LWT 容器轻量化约束，推荐采用：
- **前端目录选择（`webkitdirectory` 适配 LAN HTTP）+ 本地 WebGL2 GPU 球面反投影与羽化合成 + 复用既有 `POST /api/items` 上传** 的极简架构（零容器原生库膨胀、零服务端 CPU/内存峰值冲击）。

---

## 2. 真实样本与现状核实（Fact vs Assumption）

### 2.1 DJI 样本实测事实（`\\10.126.1.55\j\DJ\26.12.2`）

| 核实对象 | 实测物理特征 | 对架构的决定性约束 |
| :--- | :--- | :--- |
| `100MEDIA/DJI_0222.html` | **246 bytes**，6 行 HTML，核心内容：`<meta http-equiv="refresh" content="0;url=../PANORAMA/100_0222/">` 与 `<meta data-PANOMODE="SECTOR">` | 单选 `.html` 文件仅能读到 246 字节跳转文本，**没有任何像素数据**；浏览器安全沙箱禁止 JS 自行跨目录读取 `../PANORAMA/` |
| `100MEDIA/DJI_0223.html` | 246 bytes，指向 `../PANORAMA/100_0223/`，`data-PANOMODE="180   "` | 180° 水平全景，对应文件夹含 **7 张**原始 JPG |
| `100MEDIA/DJI_0224.html` ~ `0256.html` | 246 bytes，指向 `../PANORAMA/100_0224/` ~ `100_0256/`，`data-PANOMODE="BALL  "` | 360° 球形全景，每个文件夹含 **26 张**原始 JPG（如 `DJI_0001.JPG` 实测 `2000×1500`，单目录合计约 `40 MB`），且 `100MEDIA/` 下**无**预拼接成品大图 |
| `PANORAMA/100_0224/DJI_0001.JPG` | XMP 元数据内嵌完整云台姿态：`drone-dji:GimbalRollDegree="-0.00"`、`GimbalYawDegree="-7.20"`、`GimbalPitchDegree="-0.18"` 及飞控姿态 | **无需引入重型 C++ 特征点匹配库（OpenCV/Hugin）**，可直接依据每张图的 XMP 欧拉角 + 相机视场角做确定性球面投影 |

### 2.2 现有 `panorama-360` 底座约束核实
1. **容器底座**：[`Dockerfile`](../Dockerfile#L14) 基于 `mcr.microsoft.com/dotnet/runtime-deps:10.0-alpine`，内置 `ffmpeg`，**无** `hugin`、`opencv`、`libvips` 或 `python3`。
2. **上传上限**：[`server.go`](../plugins/panorama-360/internal/server/server.go#L19) 默认 `defaultMaxUploadBytes = 25 << 20`（25 MiB），若把 26 张原图（~40 MB）全部传给后端拼接将直接触发 `413` 限制并造成容器内存峰值飙升。
3. **局域网 HTTP 限制**：开发环境 `http://10.126.1.60:5271` 属于非安全上下文（Non-Secure Context），`window.showDirectoryPicker()` 会被浏览器禁用，而 **`<input type="file" webkitdirectory>` 在所有 HTTP/HTTPS 浏览器均可用**。

---

## 3. 目标、非目标与逻辑边界

### 3.1 目标与非目标定界
- **目标**：
  1. 支持用户通过文件夹选择（`webkitdirectory` 选择 `26.12.2` 父目录或 `PANORAMA/100_XXXX` 目录）自动扫描并列出所有 DJI `.html` 环形图任务（区分 `BALL` 360° / `180` / `SECTOR`）；
  2. 支持勾选单个或批量任务，自动读取关联目录中的原始 JPG + XMP 云台姿态角，合并生成标准 **2:1 等距柱状投影 JPEG**（`4096×2048` 或 `2560×1280`），并自动调用现有 `POST /api/items` 完成上传与缩略图生成；
  3. 兼容自包含单文件 HTML 全景（若用户确实单选了一个内嵌 `data:image/...;base64` 的第三方 HTML，直接提取其图像上传；若检测到 DJI 246 字节存根则弹窗引导选择上级目录）。
- **非目标（YAGNI 裁剪）**：
  - **不做** SIFT/ORB 特征点检测与光束平差（Bundle Adjustment）——云台角投影拼接在 90%+ 航拍场景已足够平滑，避免引入 ~150MB OpenCV/Hugin 原生依赖；
  - **不做** 服务端重型多图合并任务队列（Phase 1 由客户端浏览器 GPU 完成合成）。

### 3.2 逻辑边界与异常矩阵

| 边界场景 | 风险表现 | 防御策略 |
| :--- | :--- | :--- |
| **用户只单选 `DJI_0222.html`（无权限读兄弟目录）** | JS 拿到 246B 文本，找不到 `../PANORAMA/100_0222/` | 解析出 `<meta http-equiv="refresh" content="0;url=...">` 后，展示内联引导按钮“选择包含 `100MEDIA` 与 `PANORAMA` 的上级目录”触发 `webkitdirectory` |
| **缺片 / 损坏 JPG / 缺失 XMP** | 100_0224 中缺失几张照片或某张图损坏 | 单片解码失败时跳过并记录缺失片数提示，其余切片正常投影；若全部缺失或无有效 XMP 则中止合并并明确报错 |
| **内存与 GPU 纹理溢出** | 26 张 `2000×1500` JPG 同时解码占用 >300MB 内存 | **流式逐片解码与即时释放**：一次仅解码 1 张 `createImageBitmap`，绘制到 WebGL2 Framebuffer 后立即 `bitmap.close()`，峰值内存控制在 `<= 60MB` |
| **中途取消 / 关闭弹窗** | 批量合成中途用户关闭面板 | 绑定 `AbortController`，每片合成前检查 `signal.aborted`，立即释放临时 Canvas/WebGL FBO 并中止后续上传 |
| **非 360° 模式（`SECTOR` / `180`）** | 仅覆盖局部视场，其余区域为空白 | `BALL` 直接导出 2:1 `equirectangular`；`180`/`SECTOR` 投影至 2:1 画布并设置合理的 `initialView`（居中朝向拍摄中心）与暗色背景填充 |

---

## 4. 方案对比、设计模式选型与 ADR

### 4.1 合并执行端对比

| 维度 | 方案 A：服务端 Go 纯手写合并 | 方案 B：服务端集成 Hugin/OpenCV | 方案 C：浏览器端 WebGL2 GPU 流式合成 + 复用 `POST /api/items`（推荐） |
| :--- | :--- | :--- | :--- |
| **容器体积与依赖** | +0 MB，纯 Go | **+150~300 MB**（破坏 Alpine 轻量镜像） | **+0 MB，零后端改动** |
| **网络上传流量** | 需上传 ~40 MB 原始瓦片（超当前 25 MiB 限制） | 需上传 ~40 MB 原始瓦片 | **仅上传 1~3 MB 合成后单图** |
| **单组 26 张合并耗时** | CPU 软算约 4~8 秒（阻塞服务端） | 特征匹配约 15~30 秒 | **GPU 硬件加速约 0.8~1.5 秒** |
| **回退与复杂度** | 需改 `server.go` 流式限制与超时 | 维护成本极高 | 仅新增前端 ESM 模块 `djiMerge.js` |

### 4.2 设计模式选型（含“删除实验”）

1. **策略模式 (`HtmlPanoramaExtractor`)**：
   - `DjiStubDirectoryStrategy`：解析 `<meta http-equiv="refresh">` 与 `data-PANOMODE`，通过 `webkitRelativePath` 映射匹配 `PANORAMA/100_XXXX/*.JPG`；
   - `InlineBase64HtmlStrategy`：提取单文件 HTML 中的 `data:image/...;base64`；
   - *删除实验*：若不抽象策略，后续同时支持单文件 HTML 与 DJI 存根目录时 `if/else` 将直接污染上传弹窗逻辑。**保留**。
2. **适配器模式 (`DjiXmpPoseAdapter`)**：
   - 从每张 JPEG 头部前 64KB 提取 `drone-dji:GimbalYawDegree`、`GimbalPitchDegree`、`GimbalRollDegree` 及 EXIF 焦距换算水平/垂直 FOV，输出标准化 `TilePose { yaw, pitch, roll, hfov, vfov }`。
3. **状态机 (`MergeJobFSM`)**：`Scanning -> Ready -> DecodingAndStitching (i/N) -> Uploading -> Done / Cancelled / Error`。

---

## 5. 数据流与时序建模

### 5.1 合并上传数据流（DFD / 时序图）

```mermaid
sequenceDiagram
    autonumber
    actor User as 用户
    participant UI as 导入弹窗 (app.js)
    participant Scanner as HtmlPanoramaExtractor
    participant XMP as DjiXmpPoseAdapter
    participant GPU as WebGL2 Stitcher (FBO)
    participant API as 既有 POST /api/items

    User->>UI: 选择本地目录 (webkitdirectory) 或 .html 文件
    UI->>Scanner: 扫描 .html 存根与 PANORAMA/100_XXXX/*.JPG
    alt 仅单选了 246B DJI 存根且无瓦片文件
        Scanner-->>UI: 返回 NEED_PARENT_DIR (附目标文件夹名 100_0222)
        UI->>User: 提示并一键唤起上级目录选择
    else 已匹配到完整瓦片集合
        Scanner-->>UI: 列出可合并任务 (如 DJI_0224 [BALL, 26张])
        User->>UI: 点击“自动合并并上传”
        loop 逐片 i = 1..N (受 AbortSignal 控制)
            UI->>XMP: 解析第 i 张 JPG 头部 XMP 云台角
            UI->>GPU: createImageBitmap -> 球面反投影混合至 4096x2048 FBO -> bitmap.close()
        end
        GPU-->>UI: canvas.toBlob('image/jpeg', 0.92) (~2 MB)
        UI->>API: POST /api/items (title, projection, file)
        API-->>UI: 201 Created -> 刷新图库并自动打开 360° 拖拽查看
    end
```

### 5.2 架构契约与判定表

- **后端契约**：**零新增后端接口**，100% 复用现有 `POST /plugins/panorama-360/api/items`（`multipart/form-data`: `file`, `title`, `projection`, `tags`）。
- **合并判定表**：

| `data-PANOMODE` | 预期瓦片数 | 合成画布分辨率 | 传递 `projection` 参数 | 初始视角策略 |
| :--- | :---: | :---: | :---: | :--- |
| `BALL` | ~26 张 | `4096×2048`（或自适应 `MAX_TEXTURE_SIZE`） | `equirectangular` | `yaw=0, pitch=0, fov=75` |
| `180` | ~7 张 | `4096×2048` | `equirectangular` | 朝向瓦片平均 `GimbalYaw` |
| `SECTOR` | ~9 张 | `4096×2048` | `equirectangular` | 朝向中心瓦片 `Yaw/Pitch` |

---

## 6. 分期实施、可测验收标准与回退方式

| 阶段 | 交付内容 | 可测验收标准 | 回退方式 |
| :--- | :--- | :--- | :--- |
| **Phase 1：DJI 存根识别与单组合并** | 新增 `ui/djiStitcher.js`（XMP 解析 + WebGL2 球面加权混合 + FBO 导出 JPEG），在 `index.html` 增加“导入 DJI 全景目录”入口与进度条 | 实测导入 `\\10.126.1.55\j\DJ\26.12.2` 中的 `DJI_0224.html`（26 张 `BALL`）与 `DJI_0222.html`（9 张 `SECTOR`），耗时 `< 3s` 生成 2:1 JPEG 并上传成功，无接缝撕裂、无内存泄漏 | 移除 `ui/djiStitcher.js` 并恢复 `ui/index.html`、`ui/app.js`，5 秒热更新回退 |
| **Phase 2：批量队列与取消保护** | 支持在一次目录扫描中勾选多个 `DJI_*.html` 依次自动合并上传，支持随时取消与断点跳过 | 连续勾选 5 组 `BALL` 全景图，中途点击取消立即中止且无残留错误请求 | 同上 |
