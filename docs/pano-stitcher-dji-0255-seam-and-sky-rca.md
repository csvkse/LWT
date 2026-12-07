# `pano-stitcher` DJI_0255 拼接裂缝、天顶灰斑与耗时过久根因分析报告

> **文档性质**：只读根因调研与架构治理报告（未修改任何业务源码）  
> **调研基线**：Git HEAD `8f3bc76`、`linuxwebtool-dev` (`10.126.1.60:5271`)、实测样本 `DJI_0255` (`pano-1796665979-bec7db148f1ca998.jpg`, `4096×2048`, `1,770,217 B`)

---

## 1. 现场症状与基线核查

用户在 `10.126.1.60:5271` 使用默认预设（`⚖️ OpenCV 姿态+图割去重影 · 推荐`，`maxTileWidth=1920`, `exposure=channels_blocks`, `seam=gc_colorgrad`, `blend=multiband(5)`）合成 `DJI_0255`（耗时 ~130s），成图出现 3 类明确缺陷：
1. **贯穿地面与地平线的 1px 白色垂直/斜向细裂缝**（现场图 2）。
2. **天空中出现大块灰白模糊色块侵入山脊/地平线**（现场图 1、图 3）。
3. **地平线局部水平错位台阶与明暗断层**（现场图 1）。

`linuxwebtool-dev` 容器产物核查：
- `pano-stitcher` 运行版本为 `static-cli`（OpenCV `4.10.0`），与本地 `main` (`8f3bc76`) 完全一致，排除旧缓存/旧版本干扰。
- **证据缺口**：`\\10.126.1.55\j\DJ\26.12.2` 中 `DJI_0255` 的 26 张原始 JPEG 在当前宿主机终端不可达，未能直读 `DJI_0255` 具体的 `GimbalYawDegree` 数值；但结合源码逐行追踪与 `100_0254` 已验证的 OpenCV `SphericalWarper` 行为，3 类缺陷的代码级直接原因已全部定位。

---

## 2. 症状、直接原因与根因链

| 现场症状 | 直接原因 | 底层根因 | 源码证据 |
| :--- | :--- | :--- | :--- |
| **1px 白色垂直/斜向细裂缝** | ① `0.1 MP` 接缝掩码上采样后与 `1920px` 掩码错位，导致相邻瓦片接缝处双方掩码同时为 `0`；② `MultiBandBlender` 不跨越 `±180°` 首尾边界 | ① `upscaled_seam` 直接 `resize(sizes[k], INTER_NEAREST)` 未做 `seam_corners` 网格对齐与 2px 膨胀重叠；② 未做全景经度 `BORDER_WRAP` 左右扩边混合 | [dji_pose_stitch.cpp#L269-L273](file:///e:/WorkProject/CSharp/PrivateProject/Web/WebToolForLinux/plugins/pano-stitcher/cli/dji_pose_stitch.cpp#L269-L273) |
| **天空大块灰白模糊侵入山脊** | `±180°` 跨界瓦片或接缝裁剪在天空区留下未覆盖缺口，`fill_ball_cap` 扫描至缺口底部（山脊）并把它当成“天顶帽”横向拉平 | `fill_ball_cap` 未限制极帽最大扫描深度，且 `soften_sky_fill` 对非极帽区域的空洞直接做广域模糊填充 | [panorama.cpp#L87-L96](file:///e:/WorkProject/CSharp/PrivateProject/Web/WebToolForLinux/plugins/pano-stitcher/cli/panorama.cpp#L87-L96), [L131-L148](file:///e:/WorkProject/CSharp/PrivateProject/Web/WebToolForLinux/plugins/pano-stitcher/cli/panorama.cpp#L131-L148) |
| **地平线局部台阶与色差** | 仅使用 XMP 姿态角未做邻域微调，且跨 `±180°` 瓦片触发 `has_wide_wrap` 退化为全局 `CHANNELS` 曝光补偿 | 无轻量局部配准微调（±1°），且 `ExposureCompensator` 在全分辨率运行遇到稀疏跨界矩阵只能降级 | [dji_pose_stitch.cpp#L210-L229](file:///e:/WorkProject/CSharp/PrivateProject/Web/WebToolForLinux/plugins/pano-stitcher/cli/dji_pose_stitch.cpp#L210-L229) |
| **耗时高达 130s** | ① 命中全分辨率 `CHANNELS_BLOCKS` 分块求解（~50s）；② 对 `1920px` 甚至 `8363px` 稀疏包围盒执行 5 层 `MultiBandBlender` | 未在低分辨率计算 `ExposureCompensator` 增益，且默认瓦片上限 `1920px` 远超 4K 输出所需 | [dji_pose_stitch.cpp#L224-L230](file:///e:/WorkProject/CSharp/PrivateProject/Web/WebToolForLinux/plugins/pano-stitcher/cli/dji_pose_stitch.cpp#L224-L230), [app.js#L118-L133](file:///e:/WorkProject/CSharp/PrivateProject/Web/WebToolForLinux/plugins/panorama-360/ui/app.js#L118-L133) |

---

## 3. 因果数据流与故障树（DFD & FTA）

```mermaid
flowchart TD
  Tiles["26 张 DJI 原片 (1920px)"] --> Warp["SphericalWarper (部分瓦片跨 ±180° -> 8363px 稀疏矩形)"]
  Tiles --> SeamLow["0.1MP GraphCutSeamFinder (seam_corners ≠ corners * seam_ratio)"]
  SeamLow -- "INTER_NEAREST 直接 resize(sizes[k]) 且无 dilate" --> MaskGap["掩码错位 -> 1~4px 零覆盖缝隙"]
  Warp --> Exp["ExposureCompensator (全分辨率耗时 ~50s 或退化为 CHANNELS)"]
  MaskGap --> Blend["MultiBandBlender (不跨越 x=0 / x=W 边界)"]
  Exp --> Blend
  Blend -- "存在 1px 接缝裂缝 + 天空未覆盖缺口" --> Norm["normalize_panorama / fill_ball_cap"]
  Norm -- "缺口向下穿透至山脊 -> 当作天顶拉平模糊" --> Out["成图: 垂直白缝 + 天空大块灰斑 + 耗时 130s"]
```

---

## 4. 横向排查与业界方案对比

- **横向排查**：`plugins/panorama-360/ui/djiStitcher.js`（WebGL2 路径）由于按像素经纬度直接反投影且使用 `fract(lon)` 天然环绕 `±180°`，**不存在 `1px` 跨界白缝与 `8363px` 稀疏矩阵问题**。
- **对比结论**：`dji_pose_stitch.cpp` 的核心思路（DJI XMP 姿态先验 + 图割接缝 + 多频带融合）方向正确，只需修掉 **接缝掩码坐标对齐与膨胀**、**`±180°` 环绕混合** 与 **低分辨率曝光求解** 这 3 个工程细节，即可兼顾“图割零重影”与“无缝极速（~15–25s）”。

---

## 5. 最小必要修复、止损、分期方案与验收门禁

### 5.1 立即止损（零代码修改）
- 用户在导入弹窗下拉框选择 **「🧭 WebGL2 极速精配 (4K · ~1s)」** 可避开 `1px` 接缝裂缝与 130s 等待；或切至 **「⚡ OpenCV 姿态+图割 · 极速 (1280px · 4K)」** 缩短耗时。

### 5.2 分期最小修复方案
1. **修复 1px 接缝裂缝与天空灰斑（C++ CLI）**：
   - 将 `seam_masks` 上采样后执行 `cv::dilate(..., 3×3)`（2px 边缘重叠），并严格按 `seam_corners[k] / seam_ratio - corners[k]` 对齐后再与 `masks_warped[k]` 相交；
   - 将全景画布水平规范到 `[-π, +π)` 并在 `MultiBandBlender` 前对 `±180°` 跨界瓦片拆分为左/右两段或采用 `BORDER_WRAP` 左右扩边 `64px` 融合后裁回，彻底消灭首尾 `1px` 垂直裂缝；
   - `fill_ball_cap` 仅对 `y < 0.35 * canvas.rows` 的顶部连续极帽执行天顶填充，防止局部缺口把灰斑拉至地平线。
2. **提速 5 倍（`130s -> ~15–25s`）**：
   - `ExposureCompensator` 统一在 `0.1~0.2 MP` 低分辨率 `feed` 计算增益，再 `apply` 到大图；
   - 默认 `balanced` 预设改为 `maxTileWidth = 1280`、`blendBands = 4`、`exposure = channels`。

### 5.3 回退方式与防回归门禁设计
- **回退**：若新版本异常，可在 GitHub Release 回退拉取上一版 `pano-stitch-cli-linux-amd64` 覆盖 `/app/data/plugins/pano-stitcher/bin/` 并重启插件。
- **防回归单测（正/负例）**：
  - **正例**：构造跨越 `yaw = ±180°`（`170°` 与 `-170°`）及多环瓦片的合成 2:1 全景，运行 `stitch_with_dji_poses` + `normalize_panorama`，断言全图任意相邻像素间不存在 `coverage == 0` 的 1px 裂缝，且耗时 `< 5s`（合成测试）。
  - **负例**：故意将 `seam_masks` 偏移 `5px` 且不做 `dilate`，验证断言能准确捕获 `coverage == 0` 接缝漏洞。
