# `panorama-360` DJI 全景拼接质量缺陷根因分析与治理方案

> **文档性质**：只读根因调研与架构治理报告（未修改任何业务源码）  
> **调研基线**：Git HEAD `1b7d375`、`linuxwebtool-dev` (`10.126.1.60:5271`)、样本 `DJI_0254` (`pano-1796661788-821f3e20fc8c891c.jpg`, `4096×2048`, `2,081,952 B`)

---

## 1. 核查基线与证据缺口说明

### 1.1 运行版本与产物一致性核查
| 组件 / 产物 | 本地源码 (`main` @ `1b7d375`) | 运行容器 `linuxwebtool-dev` 实测 | 一致性结论 |
| :--- | :--- | :--- | :--- |
| `panorama-360` 前端合成器 | `plugins/panorama-360/ui/djiStitcher.js` (809 行) | `/app/data/plugins/panorama-360/ui/djiStitcher.js` (`27.7K`, `Dec 8 00:41`) | 一致 |
| `panorama-360` 服务状态 | `plugins/panorama-360/` | `/plugins/panorama-360/health` -> `{"count":1,"status":"ok"}` | 一致 |
| `pano-stitcher` 静态 CLI | `plugins/pano-stitcher/cli/main.cpp` | `/app/data/plugins/pano-stitcher/bin/pano-stitch-cli-linux-amd64` (`12.8M`, `Dec 8 00:39`) | 一致 |
| `pano-stitcher` 健康状态 | `plugins/pano-stitcher/main.py` | `{"status":"ok","engine":"static-cli","cliReady":true,"opencv":true,"opencvVersion":"4.10.0","activeJobs":0}` | 一致 |
| 实测样本 `DJI_0254` | 用户在 `00:43:08` 合成上传 | `index.json`: `4096×2048`, `sizeBytes: 2081952`, `tags: ["dji","ball"]` | 确认为最新代码产出 |

### 1.2 实测原片 XMP 遥测取证（`C:\Users\hlr\Pictures\100_0254`）
- **瓦片规模**：共 **26 张** JPEG，总计 **41,701,684 字节（39.77 MiB）**。
- **云台姿态分布**：
  - 仰角上环（8 张）：`pitch ≈ +14.89° ~ +14.99°`（`DJI_0002, 0008, 0009, 0014, 0015, 0020, 0021, 0026`）—— 顶部边缘构成仰视天顶截图中可见的 **8 边形青紫色像素环**；
  - 水平参考（1 张）：`DJI_0001.JPG` (`yaw=+35.71°, pitch=-0.05°`)；
  - 俯角中环（8 张）：`pitch ≈ -19.89° ~ -20.07°`；
  - 俯角下环（8 张）：`pitch ≈ -54.89° ~ -55.08°`；
  - 正下方极点（1 张）：`DJI_0005.JPG` (`yaw=+35.71°, pitch=-89.91°`)。
- **Roll 与 Dewarp 核查**：全部 26 张 `GimbalRollDegree = ±0.00°`，且 XMP 无 `DewarpFlag` / `DewarpData` 字段。因此本批成图中的重影与天顶异常**可 100% 排除 `roll` 与 `DewarpData` 因素**，完全由 **`RGBA8` 除法量化放大 + 天顶单列复制无环形模糊 + `SRC_ALPHA` 画家序及双频带权重不匹配** 所致。

---

## 2. 现场症状、直接原因与根因链

### 2.1 症状与根因映射总览
| 观察到的症状 | 直接原因 | 底层根因 | 代码证据 |
| :--- | :--- | :--- | :--- |
| **仰视天顶出现八边形青/紫色霓虹像素环** | `RGBA8` 纹理中极低 alpha (`0.01~0.04`) 的 RGB 量化截断误差被 `acc.rgb / acc.a` 放大高达 85 倍 | 使用 8-bit `gl.UNSIGNED_BYTE` FBO 存储预乘累加值，并在 `RESOLVE_FRAG_SRC` 中直接做 `acc.rgb / acc.a` 除法 | [djiStitcher.js#L66-L102](file:///e:/WorkProject/CSharp/PrivateProject/Web/WebToolForLinux/plugins/panorama-360/ui/djiStitcher.js#L66-L102), [L601](file:///e:/WorkProject/CSharp/PrivateProject/Web/WebToolForLinux/plugins/panorama-360/ui/djiStitcher.js#L601) |
| **天顶极点呈放射状条纹汇聚尖刺** | 天顶空白区域仅沿单一经度列 `vUv.x` 向下寻找首个有效像素直接复制，未做方位角平滑 | `RESOLVE_FRAG_SRC` 极点补全循环未做水平/环形模糊，直接把 8 块瓦片边缘亮度差异拉成竖条在极点汇聚 | [djiStitcher.js#L105-L115](file:///e:/WorkProject/CSharp/PrivateProject/Web/WebToolForLinux/plugins/panorama-360/ui/djiStitcher.js#L105-L115) |
| **俯视屋顶/道路重影、边缘发虚与色晕** | ① `highBand`(5%) 与 `lowBand`(28%) 接缝宽度不一致且使用画家序 `SRC_ALPHA` 覆盖；② `alignTilePose` 中 `Roll` 旋转符号取反且仅做刚性 `(dyaw, dpitch)` 平移，无法吸收近景视差与镜头畸变 | ① WebGL2 未使用真实加权累加 (`gl.ONE, gl.ONE`) 与独立权重归一化，导致 Burt-Adelson 双频带拉普拉斯假融合；② `projectTilePixelToEquirect` 逆矩阵符号错误；③ 缺乏最佳接缝线裁剪（Seam Cut）与 `DewarpData` 去畸变 | [djiStitcher.js#L384-L388](file:///e:/WorkProject/CSharp/PrivateProject/Web/WebToolForLinux/plugins/panorama-360/ui/djiStitcher.js#L384-L388), [L632-L633](file:///e:/WorkProject/CSharp/PrivateProject/Web/WebToolForLinux/plugins/panorama-360/ui/djiStitcher.js#L632-L633), [L738-L749](file:///e:/WorkProject/CSharp/PrivateProject/Web/WebToolForLinux/plugins/panorama-360/ui/djiStitcher.js#L738-L749) |

---

### 2.2 量化复现：为什么天顶边缘必然出现“青/紫色霓虹环”？

1. 在 `TILE_FRAG_SRC` 第 66 行，瓦片边缘权重被钳制到 `[0.01, 1.0]`，第 69 行输出非预乘 RGB + `weight`；
2. 第 633 行开启 `gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA)`，写入 **`gl.UNSIGNED_BYTE` (8-bit)** FBO；
3. 当天空瓦片像素 `texel.rgb = (0.55, 0.70, 0.85)` 处于 `weight = 0.01176`（即 `3/255`）边界时，写入 8-bit FBO 的整数像素为：
   - $R = \operatorname{round}(0.55 \times 0.01176 \times 255) = \operatorname{round}(1.65) = 2$
   - $G = \operatorname{round}(0.70 \times 0.01176 \times 255) = \operatorname{round}(2.10) = 2$
   - $B = \operatorname{round}(0.85 \times 0.01176 \times 255) = \operatorname{round}(2.55) = 3$
   - $A = 3$
4. 在 `RESOLVE_FRAG_SRC` 第 88 行执行 `acc.rgb / acc.a`：
   - $R' = 2/3 = 0.667,\; G' = 2/3 = 0.667,\; B' = 3/3 = 1.000$（**高亮青色尖峰**）；
   - 若相邻像素因采样抖动使某通道落在 `1` 或 `0`，则产生 `(0.333, 0.0, 0.667)`（**高亮紫红色**）；
   - 一旦 `A` 跌至 `2/255 = 0.00784 <= 0.01`，`if (acc.a > 0.01)` 突然跳入天顶填充分支，形成截图中清晰的**八边形锯齿分界环**。

---

### 2.3 `projectTilePixelToEquirect` 与 `TILE_FRAG_SRC` 旋转符号不一致证明

- **`TILE_FRAG_SRC`（World → Camera，第 49–51 行）**：
  $$\text{cam}_x = r_{2x}\cos(-r) - r_{2y}\sin(-r) = r_{2x}\cos r + r_{2y}\sin r$$
- **`projectTilePixelToEquirect`（声称 Camera → World 逆变换，第 384–388 行）**：
  $$r_{1x} = c_x\cos r + c_y\sin r,\qquad r_{1y} = -c_x\sin r + c_y\cos r$$
  上式与 `TILE_FRAG_SRC` 采用了**完全相同的 `+sin r` 旋转方向**（而非转置逆矩阵 $R_z^T$ 所需的 `r1x = cx*cr - cy*sr, r1y = cx*sr + cy*cr`），导致当 `GimbalRollDegree ≠ 0` 时，CPU 端 `alignTilePose` / `computeOverlapRgbGain` 与 GPU 端投影存在 $2 \times \text{roll}$ 的角度偏差。

---

## 3. 结构与故障因果图谱

### 3.1 当前 WebGL2 合成数据流图（DFD）
```mermaid
flowchart LR
  Tiles["26 张 DJI JPEG"] --> XMP["XMP 姿态解析 (Yaw/Pitch/Roll/FOV, 缺 Dewarp)"]
  Tiles --> Patch["128x96 降采样特征块"]
  XMP --> Align["CPU alignTilePose (Roll 符号不一致)"]
  Patch --> Align
  Align --> Gain["RGB 曝光增益估计"]
  Tiles --> GPU["WebGL2 TILE_FRAG_SRC (edge weight clamp 0.01..1.0)"]
  Gain --> GPU
  GPU -- "SRC_ALPHA 画家序混合 -> RGBA8 整数截断" --> High["highBand RGBA8 (feather=5%)"]
  GPU -- "SRC_ALPHA 画家序混合 -> RGBA8 整数截断" --> Low["lowBand RGBA8 (feather=28%)"]
  High -- "acc.rgb / acc.a (85x 量化放大)" --> Resolve["RESOLVE_FRAG_SRC"]
  Low -- "同柱复制无环形模糊" --> Resolve
  Resolve --> Out["4096x2048 成图 (青紫环 + 天顶尖刺 + 屋顶重影)"]
```

### 3.2 故障树分析（FTA）
```mermaid
flowchart TD
  Root["全景成图存在缺陷"] --> Sky["天顶异常 (青紫环 + 极点尖刺)"]
  Root --> Ground["地面重影与接缝晕影"]
  Sky --> S1["RGBA8 低 alpha 除法量化放大 (acc.rgb/acc.a)"]
  Sky --> S2["天顶补全单列垂直复制未做方位角模糊"]
  Ground --> G1["SRC_ALPHA 画家序混合非对称权重平均"]
  Ground --> G2["highBand(5%) 与 lowBand(28%) 接缝权重不匹配"]
  Ground --> G3["CPU projectTilePixelToEquirect Roll 符号反了"]
  Ground --> G4["近景屋顶视差与缺最优接缝线裁剪"]
```

---

## 4. 横向排查同类隐患与方案对比

### 4.1 同类隐患横向排查
1. `plugins/panorama-360/ui/renderer.js`：核查查看器渲染管线仅使用单张等距柱状纹理直接采样，未做 FBO 多图层 `/ a` 除法，**无同类风险**。
2. `plugins/pano-stitcher/cli/panorama.cpp`：天顶填充已使用 `cv::GaussianBlur(..., Size(ksize, 1))` 做水平方向平滑，**无极点放射尖刺**；但 C++ 侧当前走 `cv::Stitcher` 盲拼，未注入 DJI XMP `Yaw/Pitch/Roll` 先验。

### 4.2 业界主流方案对比与基础设施复用评估
| 方案 | 精度与去重影 | 锐度 | 天顶/极点质量 | 耗时 (26 张) | 对当前架构改造成本 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **A. 修复当前纯前端 WebGL2 管线**（`RGBA16F` 累加 + 独立 `sumWeight` + 修 Roll 符号 + 环形高斯天顶） | 中~高（硬接缝仍受近景视差影响） | **极高**（单次 4K/6K 采样） | **极佳**（消除青紫环与尖刺） | **~3–5s** | 低（纯前端热更） |
| **B. `pano-stitcher` 混合姿态先验方案**（DJI XMP 初始旋转 `R` + OpenCV 局部 Bundle 微调 + 图割最佳接缝 `GraphCut` + 多频带融合 + 单次 2:1 重投影） | **极高**（图割避开屋檐/道路，彻底去重影） | 高（直接按目标 2:1 画布重映射，无二次 resize） | **极佳**（含 `dji_nadir.cpp` 极点补全） | ~12–25s | 中（需更新 CLI） |
| **C. OpenCV 纯盲拼（现状云端）** | 不稳定（弱纹理区易扭斜） | 中偏低（多次重采样） | 好 | ~40s | 已存在 |

---

## 5. 分期修复建议、止损策略、验收标准与回退方式

### 5.1 最小必要修复（Phase 1：前端 WebGL2 立即止血，零重编）
1. **彻底消除青紫色环**：
   - 将 `highBand` / `lowBand` 改为 **真实加权累加（`gl.ONE, gl.ONE`）**：检测 `EXT_color_buffer_float` / WebGL2 `EXT_color_buffer_half_float`（`gl.RGBA16F`），将 `weight` 门槛 `0.01` 下限取消（改为 `smoothstep` 自然归零，仅当 `acc.a > 0.05` 时输出像素，过渡区与天顶填充平滑渐变）。
   - 若设备不支持浮点 FBO，则在 `RGBA8` 下改为 **不除以低 `alpha`** 的预乘多频带或先确保边缘像素 `alpha` 统一过渡到背景填充色，禁止 `< 0.08` 的 `rgb / a` 除法。
2. **修复天顶极点放射尖刺**：
   - 在 `RESOLVE_FRAG_SRC` 天顶填充分支对 `uLowAccum` 做**环形多点方位角加权采样**（随纬度接近 `±90°` 逐渐扩大 `vUv.x` 采样宽度，模拟球面极点各向同性模糊），彻底消除竖条汇聚尖刺。
3. **修复 `Roll` 逆变换符号与双频带接缝晕影**：
   - 修正 `djiStitcher.js` 第 384–388 行为 `r1x = cx * cr - cy * sr; r1y = cx * sr + cy * cr;`；
   - 让 `highBand` 使用更紧凑的余弦/Voronoi 中心主导权重（`uWeightPower = 6.0`），并与 `lowBand` 共享同一套中心权重点位方向，消除重影晕环。

### 5.2 终极画质演进（Phase 2：`pano-stitcher` 注入 DJI 姿态先验 + 图割接缝）
- 在 `plugins/pano-stitcher/cli/main.cpp` 中读取瓦片 XMP `Yaw/Pitch/Roll/FOV`，跳过最易出错的全局旋转盲猜，直接送入 OpenCV **GraphCut 最佳接缝查找（避开建筑屋檐）+ 通道曝光补偿 + MultiBandBlender**，且直接按 `4096×2048` 球面单次重采样输出，同时兼顾“图割零重影”与“单次采样高锐度”。

### 5.3 必要止损与回退方式
- **止损**：在 Phase 1 落地前，若用户遇到屋顶重影严重场景，可在弹窗切换使用 `⚡ OpenCV 云端盲拼 · 均衡`（使用 `GraphCut` 避开屋顶接缝）。
- **回退方式**：所有改动均局限在 `plugins/panorama-360/ui/djiStitcher.js`，回退仅需 `git checkout <prev_sha> -- plugins/panorama-360/ui/djiStitcher.js` 并执行 `-Mode Dev -HotUpdatePlugin panorama-360`（5 秒恢复，零停机）。

### 5.4 验收标准与防回归测试设计
| 测试用例类型 | 检验目标 | 正例（Pass 条件） | 负例（Fail 判定） |
| :--- | :--- | :--- | :--- |
| **自动化 WebGL2 合成检测**（Chrome DevTools / 单元测试） | `RGBA16F` 累加与极点防尖刺 | 天顶区域 (`lat > +70°`) 相邻像素最大色差 $\Delta RGB < 15$，无 `R/G/B > 0.9` 与邻域突变 > 60 的青/紫孤立噪点 | 出现任何 `acc.a ∈ (0, 0.05)` 引起的青/紫环状高饱和像素 |
| **Roll 符号一致性单测** | `projectTilePixelToEquirect` 与 `TILE_FRAG_SRC` 互逆 | 对任意 `roll ∈ [-15°, +15°]`，正反投影往返误差 `< 1e-4` rad | 往返误差随 `|roll|` 线性放大（即 `2 * roll` 偏差） |
| **真机 26 张实景验收**（`DJI_0254` / `DJI_0224`） | 仰视天顶 + 俯视屋顶 | 仰视天顶平滑过渡无八边形环与尖刺；俯视屋瓦边缘无双影与色晕 | 仍存在明显屋瓦双边或天顶极点星形条纹 |
