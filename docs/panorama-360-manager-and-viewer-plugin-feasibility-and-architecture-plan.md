# 360° 环形图片管理与拖拽查看插件（`panorama-360`）可行性论证与架构设计方案

> **文档状态**：设计评审中 (RFC / Feasibility & Architecture Plan)  
> **制定日期**：2026-12-01  
> **目标插件 ID**：`panorama-360`  
> **对齐规范**：[LWT 插件开发全景规范 (Schema v3.1)](./plugin-development-guide/README.md) · [`AGENTS.md`](../AGENTS.md)  
> **示例测试资产**：`/env/data/360.jpg`（实测：`2560×1280` 像素，2:1 等距柱状投影比例，`678,068` 字节，JPEG `ffd8ffe0`，无 `GPano:` XMP 元数据）

---

## 1. 结论摘要

**完全可行，且与 LinuxWebTool (LWT) 现有插件底座高度契合。**

建议采用 **Go 静态编译常驻微服务 (`profile: Resident`, `CGO_ENABLED=0`) + 纯原生 ESM + WebGL2 球面着色器（带 Canvas 2D 回退）** 方案实现 `panorama-360` 插件：
1. **零容器侵入 & 零构建包袱**：遵循 Schema v3.1 目录规范置于 `plugins/panorama-360/`，支持 `-HotUpdatePlugin panorama-360` 5~8 秒无停机热更及 `pack-plugin.ps1` 独立打包导入。
2. **适配真实生产容器底座**：生产镜像 `Dockerfile` 基于 `mcr.microsoft.com/dotnet/runtime-deps:10.0-alpine`，容器内**不包含** Node.js、Python 或 Go 运行时；Go 静态 ELF 二进制是唯一无需额外运行时且兼具流式上传、缩略图生成、并发锁控制与低内存占用的原生方案。
3. **复用现有系统设施**：直接复用宿主 `PluginIngressMiddleware`（`/plugins/panorama-360/*` 全双工 HTTP 反代）、`PluginStandardEnvBuilder`（`LWT_VOLUME_DIR` 持久卷物理隔离）、`PluginWebviewModal`（`sandbox="allow-scripts allow-forms allow-same-origin allow-downloads allow-modals"`）及暗黑赛博样式体系。

---

## 2. 真实入口核实现状（Fact-Check Baseline）

在进入设计前，对项目真实源码与运行时入口核实如下（均来自仓库当前文件，未做任何假设）：

| 核实维度 | 真实源码入口与实测事实 | 对本插件的约束与影响 |
| :--- | :--- | :--- |
| **生产容器运行时** | [`Dockerfile`](../Dockerfile#L14) 基于 `mcr.microsoft.com/dotnet/runtime-deps:10.0-alpine`，内置 `bash`、`ffmpeg` 等，**无 Node.js / Python / Go 运行时** | 常驻插件后端必须为自包含原生二进制（Go `CGO_ENABLED=0` 静态 ELF），不可依赖宿主脚本解释器 |
| **数据卷物理隔离** | [`PluginStandardEnvBuilder.cs`](../src/LinuxWebTool.Infrastructure/Features/Plugins/Adapters/PluginStandardEnvBuilder.cs#L20-L59) 注入 `LWT_CODE_DIR`、`LWT_VOLUME_DIR`、`LWT_STATE_DIR`、`LWT_SQLITE_PATH`、`PORT`、`LWT_PLUGIN_INGRESS_PREFIX` | 360° 原图、缩略图与元数据索引**严禁**写入 `LWT_CODE_DIR`，必须写入 `LWT_VOLUME_DIR` |
| **反代网关与鉴权** | [`PluginIngressMiddleware.cs`](../src/LinuxWebTool.WebHost/Features/Plugins/Ingress/PluginIngressMiddleware.cs#L380-L567) 支持 `platform_session`（校验 `IsAuthenticated`、`lwt_token` Cookie 或 `Authorization` 头）与 `inherit`（仅校验 `IsAuthenticated` 或 `lwt_token` Cookie）；`ForwardHttpRequestAsync` 透传 `POST/PUT/PATCH` `StreamContent` 与 `GET/DELETE` | 若采用 Webview `?token=` 注入 `Authorization: Bearer <token>`，Ingress `security.auth` 应设为 `platform_session`，且前端加载图片/缩略图应通过 `fetch(..., { headers })` 转 `Blob` / `createImageBitmap`，避免裸 `<img src>` 无法携带 `Authorization` 头 |
| **宿主保留路由** | [`PluginIngressMiddleware.cs`](../src/LinuxWebTool.WebHost/Features/Plugins/Ingress/PluginIngressMiddleware.cs#L39-L43) 通过 `HostReservedRoutes.IsReserved` 保护 `/api/*`、`/app/*`、`/assets/*`、`/terminal`、`/health` | 本插件使用标准隔离轨 `/plugins/panorama-360/`（`StripPrefix: true`），不触碰保留路由 |
| **Webview 沙箱能力** | [`PluginWebviewModal.js`](../src/LinuxWebTool.WebHost/wwwroot/app/components/plugins/PluginWebviewModal.js#L150) 使用 `sandbox="allow-scripts allow-forms allow-same-origin allow-downloads allow-modals"` | 支持 WebGL2/WebGL1、Pointer Events (`setPointerCapture`)、Wheel 缩放、ResizeObserver、`createImageBitmap` 与 `fetch` |
| **现有前端第三方库** | [`wwwroot/app/vendor/`](../src/LinuxWebTool.WebHost/wwwroot/app/vendor/) 仅包含 `vue`、`vue-router`、`xterm`、`uplot`、`tailwind.js` | 仓库内**无** Three.js、Pannellum 或 Photo Sphere Viewer；需零依赖原生实现或自包含打包 |
| **示例图片特征** | `env/data/360.jpg` 实测 `2560×1280`、`678,068` bytes、JPEG (`ffd8ffe0`)、**无 `GPano:` / `equirectangular` XMP 标记** | 投影识别不可仅依赖 XMP 元数据，必须结合宽高比（`2:1 ± 容差`）启发式判定与用户手动覆写 |

---

## 3. 五维模型与非目标定界

### 3.1 五维需求模型

| 维度 | 定义与边界 |
| :--- | :--- |
| **操作 (Operations)** | **管理 CRUD**：上传/导入全景图（含多格式校验与缩略图生成）、分页/关键词检索列表、查看详情、重命名/修改描述/调整初始视角 (`yaw/pitch/fov`) 与投影类型、删除（含级联清理原图与缩略图）。<br>**交互查看**：鼠标/触控板/触摸拖拽 360° 环视、滚轮/双指缩放 FOV、惯性阻尼滑动、自动巡航开关、视角复位、全屏切换、WebGL/Canvas2D 渲染切换。 |
| **对象 (Objects)** | **PanoramaItem**：`id`（UUID/ULID）、`title`、`description`、`fileName`、`mimeType`（`image/jpeg`, `image/png`, `image/webp`）、`sizeBytes`、`width`、`height`、`projection`（`equirectangular` \| `cylindrical` \| `auto`）、`initialView`（`yaw`, `pitch`, `fov`）、`tags[]`、`createdAt`、`updatedAt`。<br>**Binary Assets**：原图文件（`originals/{id}.{ext}`）与列表预览缩略图（`thumbs/{id}.jpg`，如 `512×256`）。 |
| **范围 (Scope)** | 仅服务于 LWT 插件生态内 `panorama-360` 独立微服务（`plugins/panorama-360/`），通过宿主 Webview 弹窗及独立标签页提供管理与查看能力，同时通过 `interface.services` 暴露只读列表与元数据查询能力供其他插件反射互调。 |
| **表达 (Presentation)** | 采用 Schema v3.1 **模式 3（独立反代 Web 服务 + Webview 嵌入）**：`displayMode: "fullscreen-dialog"` / 支持独立标签页，纯原生 ESM + 暗黑赛博 CSS（遵循 `FE-CONTAINER-HEIGHT-LIMIT` 与 `FE-THEME-FORM-CONTROL-DARK`）。左侧/顶部为可折叠图库管理抽屉或网格，主视口为沉浸式 360° 拖拽画布与 HUD 控制条。 |
| **上下文 (Context)** | 运行于 Alpine Linux Docker 容器内（`LWT_VOLUME_DIR` 持久化），经由宿主 C# `PluginIngressMiddleware`（`/plugins/panorama-360/*`）鉴权与反代；客户端为现代桌面/移动端浏览器（Chrome/Edge/Firefox/Safari）。 |

### 3.2 非目标定界 (Non-Goals)

为防止范围蔓延与过度设计，**明确排除**以下能力（Phase 1~2 不做）：
1. **不做**多张普通照片的图像拼接（Photogrammetry / Stitching）；输入前提为已拼接好的全景图（如 2:1 等距柱状投影图）。
2. **不做** 360° 全景视频（MP4/HLS）流式解码与播放。
3. **不做**服务器端多分辨率瓦片金字塔切片（CubeMap / Multi-res Tiles）；单图 <= 20MB 场景下客户端 GPU 纹理直出延迟更低、复杂度小一个数量级。
4. **不做**基于 WebVR / WebXR 头显设备的立体双目渲染。
5. **不做**修改宿主 C# 核心代码（遵循“导入优先与零宿主侵入”军规）。

---

## 4. 可行性、逻辑边界与性能瓶颈分析

### 4.1 逻辑边界矩阵（空值 / 并发 / 乱序 / 取消 / 回退）

| 边界类别 | 典型异常场景 | 防御与处理策略 |
| :--- | :--- | :--- |
| **空值 (Null/Empty)** | 图库为空、上传 0 字节文件、损坏的图片头、`GPano` XMP 缺失、表单字段为空 | 前端空态引导（支持直接拖放或一键导入内置示例）；后端魔数探测（Magic Bytes）校验真实图片格式，拒绝伪造后缀；XMP 缺失时按宽高比（`abs(w/h - 2.0) <= 0.15`）自动推断为 `equirectangular`。 |
| **并发 (Concurrency)** | 多标签页同时增删改同一图库、并发上传同名文件、读图时触发删除 | 后端元数据索引采用 `sync.RWMutex` + 原子写文件（写临时文件 `.tmp` -> `fsync` -> `os.Rename`）；图片文件以服务端生成的唯一 `id` 命名而非原始文件名，彻底消除覆盖冲突；删除时先从索引摘除再异步/同步清理磁盘文件。 |
| **乱序 (Out-of-Order)** | 用户在图库列表快速连续点击 A -> B -> C，A 的大图晚于 C 返回 | 前端维护单调递增 `activeLoadSeq` 与 `AbortController`；切换目标时立即 `abort()` 前序未完成的 `fetch`，响应到达时比对 `seq === activeLoadSeq`，陈旧响应直接丢弃并释放 `ImageBitmap`/`BlobURL`。 |
| **取消 (Cancellation)** | 上传大图中途取消、关闭 Webview 弹窗、切换图片 | 上传请求绑定 `AbortController` 并在弹窗 `beforeunload`/`pagehide` 时中止；后端 `r.Context().Done()` 监听客户端断连，立即清理未落盘的临时文件；前端销毁时调用 `cancelAnimationFrame`、释放 `WebGLTexture` 与 `URL.revokeObjectURL`。 |
| **回退 (Fallback)** | 无 WebGL2（老旧浏览器/禁用硬件加速/沙箱限制）、大图超出 GPU `MAX_TEXTURE_SIZE`（如 8K/16K 图在 4096 上限设备上） | **渲染三级降级**：`WebGL2` -> `WebGL1` -> `Canvas 2D` 等距柱状投影切片平移绘制；**纹理超限自动降采样**：上传前检测 `gl.getParameter(gl.MAX_TEXTURE_SIZE)`，若图像宽高超限则利用 `OffscreenCanvas`/`Canvas` 等比缩放至安全上限后再绑定纹理。 |

### 4.2 性能瓶颈与基准估算

以示例图片 `env/data/360.jpg`（`2560×1280`, `678 KB`）及典型高分全景图（`8192×4096`, `8 MB`）为例：
1. **主线程解码卡顿**：同步 `Image.decode()` 在 8K JPEG 下可能阻塞主线程 `80~180ms` -> 使用 `createImageBitmap(blob)` 在浏览器后台解码线程完成解码，主线程仅执行纹理上传（`< 5ms`）。
2. **列表页带宽爆炸**：若图库有 50 张 `5MB` 全景图，列表直接加载原图将消耗 `250MB` 流量 -> 后端上传时使用 Go 标准库 `image/jpeg` + `x/image/draw`（双线性/CatmullRom 缩放到 `512×256` JPEG，约 `25~40 KB`）生成缩略图并设置 `Cache-Control: public, max-age=31536000, immutable`。
3. **重绘功耗**：静态画面每帧 `requestAnimationFrame` 空转会持续占用 GPU -> 采用**按需渲染（Dirty-Flag Render Loop）**：仅在指针拖拽、惯性衰减（速度 > 阈值）、自动旋转开启或窗口 `ResizeObserver` 触发时重绘，静止时 CPU/GPU 占用降至 `0%`。
4. **反代流式上传内存**：`PluginIngressMiddleware` 已使用 `StreamContent(context.Request.Body)` 流式转发，后端 Go 使用 `r.MultipartReader()` 或 `io.LimitReader` 流式落盘，单次上传内存峰值控制在 `<= 32MB`（含缩略图解码）。

---

## 5. 架构建模（C4 / 时序 / 状态机 / 判定表）

### 5.1 C4 容器与组件交互图

```mermaid
flowchart LR
    User["👤 用户浏览器<br/>(Pointer Drag / Wheel Zoom)"] -->|"HTTPS / HTTP<br/>/app & /plugins/panorama-360/*"| Host["🏛️ LWT C# WebHost<br/>PluginIngressMiddleware"]
    Host -->|"静态资产托管<br/>/api/Plugins/panorama-360/Assets/*"| Webview["🖥️ PluginWebviewModal<br/>(sandbox iframe)"]
    Host -->|"StripPrefix 反向代理<br/>127.0.0.1:{PORT}"| GoSvc["⚙️ panorama-360 Go 微服务<br/>(CGO_ENABLED=0 静态 ELF)"]

    subgraph GoSvcInternal["panorama-360 内部模块"]
        Router["HTTP API 路由<br/>(/api/items, /health, /ui)"]
        MetaAdapter["Metadata & Projection Adapter<br/>(魔数校验 + 宽高比推断)"]
        ThumbGen["Thumbnail Generator<br/>(512x256 JPEG)"]
        Store["Atomic Volume Store<br/>(sync.RWMutex + 临时文件重命名)"]
    end

    GoSvc --> Router --> MetaAdapter --> Store
    Router --> ThumbGen --> Store
    Store -->|"读写持久化"| Vol["💾 LWT_VOLUME_DIR<br/>(originals/ + thumbs/ + index.json)"]
```

### 5.2 图片切换与防乱序/取消时序图

```mermaid
sequenceDiagram
    autonumber
    actor User as 用户
    participant UI as 前端状态机 (app.js)
    participant Renderer as 渲染策略 (WebGL2/Canvas2D)
    participant Ingress as LWT Ingress (/plugins/panorama-360)
    participant Svc as Go 微服务

    User->>UI: 快速点击切换至全景图 B
    UI->>UI: abortController?.abort() 取消前序请求
    UI->>UI: seq = ++activeLoadSeq (状态 -> Loading)
    UI->>Ingress: GET /api/items/{B}/image (Authorization: Bearer token, signal)
    Ingress->>Svc: 鉴权通过，转发 GET /api/items/{B}/image
    Svc-->>Ingress: 200 OK (image/jpeg, ETag, Cache-Control)
    Ingress-->>UI: 返回 Blob 流
    alt seq !== activeLoadSeq (已被新请求覆盖)
        UI->>UI: 静默丢弃陈旧响应，不触碰画布
    else seq === activeLoadSeq
        UI->>UI: createImageBitmap(blob) 后台解码 (状态 -> Decoding)
        UI->>Renderer: uploadTexture(bitmap) + 重置初始 yaw/pitch/fov
        Renderer-->>UI: 首帧渲染完成 (状态 -> Interactive)
    end
    User->>Renderer: 按下拖拽 (PointerDown -> PointerMove)
    Renderer->>Renderer: 球面视角更新 + 惯性速度采样 (Dirty Render)
```

### 5.3 查看器与 CRUD 交互状态机

```mermaid
stateDiagram-v2
    [*] --> Idle : 初始化空态 / 图库就绪
    Idle --> Loading : 选择全景图 / 上传成功自动打开
    Loading --> Decoding : Blob 下载完成 & seq 校验通过
    Loading --> Error : 网络失败 / 401 / AbortError(忽略)
    Decoding --> Interactive : 纹理上传 & 首帧绘制完成
    Decoding --> Fallback2D : WebGL 上下文丢失或不可用
    Fallback2D --> Interactive : Canvas2D 策略接管完成
    Decoding --> Error : 图像损坏无法解码
    Interactive --> Dragging : PointerDown (捕获指针，停止惯性)
    Dragging --> Inertia : PointerUp (速度 > 阈值)
    Dragging --> Interactive : PointerUp (速度 <= 阈值)
    Inertia --> Interactive : 阻尼衰减至静止 / 用户再次点击
    Interactive --> Loading : 切换另一张全景图
    Error --> Loading : 点击重试
```

### 5.4 投影推断与渲染策略判定表 (Decision Table)

| 输入条件：XMP `GPano` | 输入条件：宽高比 `w/h` | 浏览器能力 (`WebGL2` / `MAX_TEXTURE_SIZE`) | 判定投影类型 | 选用渲染与纹理策略 |
| :--- | :--- | :--- | :--- | :--- |
| `equirectangular` | 任意 | `WebGL2` 可用且 `w <= MAX` | `equirectangular` | `WebGLSphereStrategy`（原图纹理直传） |
| 缺失（如 `360.jpg`） | `1.85 <= w/h <= 2.15` | `WebGL2` 可用且 `w > MAX` | `equirectangular` | `WebGLSphereStrategy`（Canvas 降采样至 `MAX`） |
| 缺失 | `1.85 <= w/h <= 2.15` | `WebGL2` 与 `WebGL1` 均不可用 | `equirectangular` | `Canvas2DFallbackStrategy`（水平无缝环绕平移） |
| `cylindrical` 或缺失 | `w/h > 2.3` | 任意 | `cylindrical` | `Canvas2DFallbackStrategy`（柱面/水平 360° 环视） |
| 缺失 | `w/h < 1.85` | 任意 | `equirectangular`（标为“非标准比例提示”） | 允许用户手动切换投影模式并保存至元数据 |

---

## 6. 变化点分析、设计模式选型与“删除实验”

| 变化点 (Variation Point) | 选用模式 | 职责边界 | 删除实验 (Deletion Test)：若删掉该模式会怎样？ |
| :--- | :--- | :--- | :--- |
| **渲染引擎差异**（WebGL2 球面着色器 vs Canvas 2D 降级） | **策略模式 (Strategy)** | 统一 `PanoramaRenderer` 接口：`init(canvas)`, `setTexture(bitmap, projection)`, `setView(yaw, pitch, fov)`, `render()`, `dispose()` | 若删除并硬编码在 `app.js` 中，`if (webgl) ... else ...` 将散落在拖拽、缩放、Resize、销毁 4 处事件中，代码耦合且无法单独测试降级路径。**保留**。 |
| **宿主环境与元数据适配**（Webview Token/Cookie、无 XMP 图片探测） | **边界适配器 (Boundary Adapter)** | `LwtApiAdapter` 统一封装 `/plugins/panorama-360` 前缀与 `Authorization` 头；`ImageProbeAdapter` 统一解析魔数、宽高与投影推断 | 若删除，鉴权头与相对路径会泄漏到业务视图与渲染器中，违反前端门禁思维。**保留**。 |
| **异步加载与交互生命周期**（Loading/Decoding/Dragging/Inertia/Error） | **有限状态机 (FSM)** | 集中管理 `activeLoadSeq`、`AbortController`、拖拽速度与惯性动画句柄 | 若删除，快速切换图片或弹窗关闭时极易出现旧图覆盖新图、内存泄漏与拖拽指针卡死。**保留**。 |
| **前端复杂事件总线 / 状态管理框架**（如自研 EventBus 或引入 Pinia/Vuex） | **刻意不采用** | 直接使用单一 ES 模块状态对象 + 回调函数 | **删除实验通过**：本插件仅 1 个主视图 + 1 个侧边图库面板，引入 EventBus 或状态库纯属过度设计。**已删除**。 |
| **后端多级存储抽象 / CQRS** | **刻意不采用** | 单一 `VolumeStore` 结构封装 `sync.RWMutex` + JSON 索引 + 文件读写 | **删除实验通过**：单机插件图库规模在千级以内，JSON 原子持久化 + 内存索引 < 1ms，无需抽象多层 Repository 或引入外部数据库。**已删除**。 |

---

## 7. 业界方案对比与架构决策记录 (ADR)

### 7.1 前端 360° 查看器方案对比

| 维度 | 方案 1：Three.js + Photo Sphere Viewer | 方案 2：Pannellum (独立 JS/CSS) | 方案 3：自研原生 WebGL2 球面着色器 + Canvas2D 回退（推荐） |
| :--- | :--- | :--- | :--- |
| **包体积与依赖** | ~600KB+ (gzipped ~160KB)，强依赖 npm 打包 | ~25KB (gzipped)，独立 UMD/CSS | **~12KB (零外部依赖，纯原生 ESM)** |
| **与 LWT 架构契合度** | 需引入构建链或大体积 vendor 文件 | 需维护第三方脚本与样式覆盖 | **100% 契合 LWT“纯原生 ESM 零构建”规范** |
| **拖拽/惯性/缩放可控性** | 高（配置项多，但内部黑盒调试成本高） | 中（默认 UI 风格与暗黑赛博主题割裂） | **极高（Pointer Events + 阻尼公式 + 按需渲染完全可控）** |
| **无 WebGL 降级** | 报错不可用 | 报错不可用 | **内置 Canvas2D 无缝平移回退** |

### 7.2 核心 ADR 决策记录

- **ADR-001：后端采用 Go 静态编译常驻微服务 (`Resident`)**  
  - *背景*：生产容器仅含 `runtime-deps:10.0-alpine`，且需要文件上传、缩略图裁剪与持久化 CRUD。  
  - *决策*：采用 Go (`CGO_ENABLED=0 GOOS=linux GOARCH=amd64`) 编写常驻 HTTP 微服务，与 `disk-explorer`、`mcp-bridge` 保持一致。  
  - *代价*：需要交叉编译二进制；*收益*：零运行时依赖、5~8 秒热更新、内存占用 < 20MB。
- **ADR-002：前端采用原生 WebGL2 球面片元着色器（直接反投影）+ Canvas2D 回退**  
  - *背景*：等距柱状投影全景图在 WebGL2 中无需构建复杂三角网格，只需绘制一个全屏三角形/四边形，在片元着色器中根据 `yaw, pitch, fov, aspect` 计算射线方向 `(dx, dy, dz)` 并采样 equirectangular UV `(atan2(z, x) / 2π + 0.5, asin(y) / π + 0.5)`，**零几何接缝畸变且代码不足 150 行**。  
  - *决策*：采用片元着色器反投影方案，并附带 Canvas2D 降级策略。
- **ADR-003：鉴权采用 `platform_session` + `fetch(Bearer)` 转 `ImageBitmap`**  
  - *背景*：核实 [`PluginIngressMiddleware.cs`](../src/LinuxWebTool.WebHost/Features/Plugins/Ingress/PluginIngressMiddleware.cs#L445-L461) 后发现，`inherit` 模式仅认 Cookie/Identity，而 `platform_session` 同时支持 `Authorization: Bearer <token>`。  
  - *决策*：Ingress 声明 `auth: "platform_session"`，前端通过 `?token=` 读取令牌并在 `fetch` 中携带 `Authorization`，彻底免疫第三方 Cookie 限制。

---

## 8. 契约定义（Manifest / API / 数据模型）

### 8.1 `plugin.json` 核心契约 (Schema v3.1)

```json
{
  "manifestVersion": 3,
  "id": "panorama-360",
  "name": "360° 全景图库与查看器",
  "category": "Media",
  "version": "1.0.0",
  "description": "支持 360° 环形全景图片增删改查管理与 WebGL2 极速拖拽环视",
  "icon": "🌐",
  "profile": "Resident",
  "runtime": "native",
  "entrypoint": "panorama-360",
  "arguments": ["serve", "--port", "{port}", "--volume-dir", "{stateDir}"],
  "network": {
    "mode": "path",
    "portEnv": "PORT",
    "supportHttp": true,
    "pathPrefix": "/plugins/panorama-360",
    "authMode": "platform_session",
    "ingress": {
      "enabled": true,
      "scope": "standard",
      "routes": [
        {
          "name": "panorama-ui-and-api",
          "match": { "path": "/", "pathType": "Prefix" },
          "target": { "stripPrefix": true },
          "security": { "auth": "platform_session" },
          "transport": { "mode": "http_reverse_proxy" }
        }
      ]
    }
  },
  "layout": {
    "displayMode": "fullscreen-dialog",
    "hasWebview": true,
    "entry": "ui/index.html",
    "sourceEntry": "cmd/panorama-360/main.go",
    "targetArtifact": "panorama-360",
    "storageDir": "storage",
    "runtimeDir": "run",
    "dimensions": { "defaultWidth": "1200px", "defaultHeight": "820px", "resizable": true }
  },
  "build": {
    "toolchain": "go",
    "command": "CGO_ENABLED=0 go build -ldflags \"-s -w\" -o panorama-360 ./cmd/panorama-360",
    "artifacts": ["panorama-360"]
  },
  "interface": {
    "protocol": "Http",
    "endpoint": "http://127.0.0.1:{port}",
    "healthEndpoint": "/health",
    "services": {
      "panorama-catalog": {
        "description": "360° 全景图元数据检索与管理服务",
        "operations": ["listItems", "getItem"]
      }
    }
  }
}
```

### 8.2 REST API 契约 (PDL / Schema)

所有业务端点挂载于反代前缀 `/plugins/panorama-360` 下（微服务内部监听根路径 `/`）：

| 方法与路径 | 功能说明 | 请求 / 查询参数 | 响应契约 |
| :--- | :--- | :--- | :--- |
| `GET /health` | 健康探针 | 无 | `200 {"status":"ok","count":N}` |
| `GET /api/items` | 分页/搜索图库 | `?q=&projection=&page=1&pageSize=24` | `200 {"items":[PanoramaItem],"total":N,"page":1,"pageSize":24}` |
| `POST /api/items` | 上传新建全景图 | `multipart/form-data`: `file`(必填), `title`, `description`, `projection`, `tags` | `201 PanoramaItem` / `400` / `413` / `415` |
| `GET /api/items/{id}` | 获取单图元数据 | Path: `id` | `200 PanoramaItem` / `404` |
| `PATCH /api/items/{id}` | 更新元数据与默认视角 | JSON: `{title?, description?, projection?, tags?, initialView?: {yaw, pitch, fov}}` | `200 PanoramaItem` / `400` / `404` |
| `DELETE /api/items/{id}` | 删除图元及原图/缩略图 | Path: `id` | `200 {"deleted":true,"id":"..."}` / `404` |
| `GET /api/items/{id}/image` | 获取原图二进制流 | Path: `id` | `200 image/*` + `ETag` + `Cache-Control: immutable` |
| `GET /api/items/{id}/thumb` | 获取缩略图 (`512×256`) | Path: `id` | `200 image/jpeg` + `ETag` + `Cache-Control: immutable` |

> **文件大小与格式守卫**：单文件上传上限默认 `25 MiB`（可在环境变量 `PANORAMA_MAX_UPLOAD_MB` 覆盖），仅允许魔数匹配 `JPEG / PNG / WebP` 的文件；文件名与路径参数严禁 `..` 穿越。

---

## 9. 分期实施计划与回退点

| 阶段 | 交付范围 | 核心产出 | 回退点 (Rollback Point) |
| :--- | :--- | :--- | :--- |
| **Phase 1：MVP 核心闭环** | Go 微服务骨架 + `LWT_VOLUME_DIR` 原子存储 + CRUD API + 原生 WebGL2 球面拖拽查看器（含惯性/缩放/复位） | `plugins/panorama-360/` 完整目录；支持使用 `/env/data/360.jpg` 上传并拖拽环视 | 若插件异常，直接 `POST /api/Plugins/panorama-360/Stop` 并删除 `plugins/panorama-360/`，宿主零影响 |
| **Phase 2：体验增强与降级加固** | 缩略图后端自动生成、Canvas2D 降级策略、GPU `MAX_TEXTURE_SIZE` 自动降采样、默认视角 (`initialView`) 保存、自动巡航与全屏模式 | `ThumbGen` 模块、`Canvas2DFallbackStrategy`、前端 `AbortController` 乱序保护 | 通过 `-HotUpdatePlugin panorama-360` 回退上一版二进制与 `ui/` 静态资源（< 8 秒） |
| **Phase 3：生态互调与打包分发** | `interface.services` 反射互调验证、`scripts/pack-plugin.ps1` Zip 打包与导入流验证 | 标准 `.zip` 发布包、跨插件调用示例 | 回滚至 Phase 2 稳定 Tag |

---

## 10. 可测验收矩阵 (Acceptance Matrix)

| 用例编号 | 验证层级 | 测试场景与输入 | 预期可测结果 |
| :--- | :--- | :--- | :--- |
| **AC-01** | Go 单元测试 | 上传 `env/data/360.jpg` (`2560×1280`) -> 查询列表 -> 更新 `title` & `initialView` -> 删除 | 元数据自动识别 `width=2560, height=1280, projection=equirectangular`；生成缩略图文件；删除后原图与缩略图均从 `LWT_VOLUME_DIR` 物理移除 |
| **AC-02** | Go 边界测试 | 上传 0 字节文件、伪造 `.jpg` 的文本文件、并发 10 协程同时上传与删除 | 非法文件返回 `400/415` 且不落盘；并发下 `index.json` 无损坏、无 panic（`go test -race` 全过） |
| **AC-03** | 门禁静态检查 | 运行 `node src/LinuxWebTool.WebHost/wwwroot/frontend-gate.cjs` 与 `node .githooks/security-gate.cjs --full` | 0 新增违规，无 CRLF 换行符，无硬编码凭据或裸 `gatewayUrl` |
| **AC-04** | 真实浏览器验收 (DevTools MCP) | 在 `10.126.1.60:5271` 登录 -> 插件中心打开 `panorama-360` Webview -> 上传 `360.jpg` -> 模拟 `PointerDown/Move/Up` 拖拽与 `Wheel` 缩放 | `console` 0 报错、`pageerror` 0 异常；WebGL2 画布像素随拖拽角位移实时变化；列表容器符合视口高度约束，无溢出滚动条跳动 |
| **AC-05** | 乱序与取消压测 | 连续快速点击切换 5 张图片并立即关闭 Webview 弹窗 | 无挂起报错，无陈旧图片闪回覆盖，内存与 `Blob URL` 正常释放 |
| **AC-06** | 降级与热更新验收 | 禁用 WebGL 上下文强制走 Canvas2D；执行 `-HotUpdatePlugin panorama-360` | Canvas2D 仍可水平 360° 拖拽；热更新耗时 < 10s，宿主容器 0 停机且持久卷中已上传图片完整保留 |
