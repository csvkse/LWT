# `pano-stitcher` 独立拼接扩展插件架构与可行性审核报告

> **审核结论**：⚠️ **有条件通过（存在 2 项 P0 阻断缺陷与 2 项 P1 高风险，须先按建议重构协议与依赖形态，或优先采用纯前端曝光补偿替代方案）**  
> **审核日期**：2026-12-07  
> **审核范围**：只读核实 [`Dockerfile`](../Dockerfile)、[`ServiceCollectionExtensions.cs`](../src/LinuxWebTool.WebHost/Composition/ServiceCollectionExtensions.cs)、[`PluginIngressMiddleware.cs`](../src/LinuxWebTool.WebHost/Features/Plugins/Ingress/PluginIngressMiddleware.cs)、[`plugins/demo-py-api/plugin.json`](../plugins/demo-py-api/plugin.json)、[`plugins/panorama-360/`](../plugins/panorama-360/) 及远程 `linuxwebtool-dev` Alpine 软件源实测结果。

---

## 1. 事实核查基线（Fact vs Assumption）

在审核前，针对原“新增 `py3-opencv` 常驻插件方案”的隐含假设进行逐项真实核实：

| 原方案假设 | 真实代码 / 容器环境实测事实 | 核查结论 |
| :--- | :--- | :---: |
| “仅需在容器内 `apk add --no-cache py3-opencv` 即可轻量运行” | 在 `linuxwebtool-dev` 实测 `apk add --simulate py3-opencv` 显示需安装 **105 个传递依赖包**（含 `gstreamer`、`gst-plugins-base`、`cairo`、`pango`、`libxv`、`libxrender` 等桌面多媒体库，容器总体积达 `1398.1 MiB`）；且生产 [`Dockerfile`](../Dockerfile#L14,L98) 基于 `runtime-deps:10.0-alpine` 并以非 root `USER appuser` 运行，**无 `python3`、无 `apk` 权限**，容器重建后手动装包即丢失 | ❌ **假设不成立（P0 阻断）** |
| “`panorama-360` 通过 `POST /plugins/pano-stitcher/api/stitch` 一次上传 26 张瓦片” | `git grep MaxRequestBodySize` 在 `src/LinuxWebTool.WebHost/` 无覆写配置，Kestrel 默认请求体上限为 **30,000,000 bytes（~28.6 MiB）**；实测 DJI `100_0224` 26 张 JPG 约 **40 MB** | ❌ **假设不成立（P0 阻断）** |
| “同步 `POST /stitch` 等待 15~30s 返回拼接图” | [`ServiceCollectionExtensions.cs`](../src/LinuxWebTool.WebHost/Composition/ServiceCollectionExtensions.cs#L171) 使用默认 `AddHttpClient()`（`Timeout = 100s`），[`PluginIngressMiddleware.cs`](../src/LinuxWebTool.WebHost/Features/Plugins/Ingress/PluginIngressMiddleware.cs#L554) 同步等待；低功耗宿主处理 26 张 3MP 原图易超时触发 `502` | ⚠️ **高风险（P1）** |
| “`cv2.Stitcher` 输出直接喂给 `panorama-360`” | DJI 26 张 `BALL` 缺天顶照片，`cv2.Stitcher` 默认裁切为非 2:1 矩形（如 `4000×1450`），[`renderer.js`](../plugins/panorama-360/ui/renderer.js) 按 2:1 球面采样会导致上下严重拉伸 | ⚠️ **高风险（P1）** |

---

## 2. 发现问题清单（按严重程度分级）

| 编号 | 严重度 | 问题描述与真实证据 | 影响范围 | 强制改进建议 |
| :--- | :---: | :--- | :--- | :--- |
| **AUD-01** | **P0** | **`py3-opencv` 传递依赖膨胀（105 个包）且生产镜像不可用**<br>证据：`apk add --simulate py3-opencv` 拉起 GStreamer/X11/Cairo/Pango；`Dockerfile` 无 `python3` 且以 `appuser` 运行 | 生产环境无法启动 `pano-stitcher`；容器重建后依赖丢失；镜像/磁盘暴涨 | **方案 A（推荐）**：精简静态编译 C++ OpenCV CLI（仅保留 `core+imgproc+imgcodecs+features2d+calib3d+stitching`，关闭 `highgui/videoio/gstreamer/dnn`）打包进插件目录；<br>**方案 B**：若仅追求消除天空明暗块，优先升级纯 JS `djiStitcher.js`（曝光增益补偿 + 拉普拉斯多频带融合），零依赖 |
| **AUD-02** | **P0** | **单次上传 26 张原图（~40 MB）超过 Kestrel 28.6 MiB 上限**<br>证据：Kestrel 默认 `MaxRequestBodySize = 30,000,000`；`100_0224` 实测 ~40 MB | 直接触发 HTTP `413 Payload Too Large`，全流程失败 | 改为 **会话式分片上传协议**：`POST /api/jobs` -> 逐张 `POST /api/jobs/{id}/tiles`（单次 ~1.5 MB）-> `POST /api/jobs/{id}/run` |
| **AUD-03** | **P1** | **同步长耗时拼接易触发 100s 网关超时与 Cgroup OOMKill**<br>证据：`AddHttpClient()` 默认 100s 超时；插件默认内存配额通常 `256Mi`~`512Mi` | 网关返回 `502 Bad Gateway`；并发拼接两个任务直接 OOM | 采用 **异步任务状态机**（`POST /run` 返回 `202`，`GET /jobs/{id}` 轮询进度）；服务端加 `Semaphore(1)` 串行排队，并给 `pano-stitcher` 声明合理 `resources.limits.memory: 1536Mi` |
| **AUD-04** | **P1** | **`cv2.Stitcher` 裁切结果非 2:1 球面比例**<br>证据：`cv2.Stitcher` 不自动补齐天顶空白区 | `panorama-360` 播放画面地平线畸变拉伸 | 拼接完成后根据垂直视场角映射回 `4096×2048` 标准 2:1 画布，并对天顶未覆盖区做天空渐变填充 |
| **AUD-05** | **P2** | **服务发现与 Ingress 空字典契约风险**<br>证据：`PluginIngressMiddleware.IsHeaderMatch` 在 `match.headers` 省略时抛 `NullReferenceException`；`POST /api/Plugins/Invoke` 仅适用于 JSON 不适合传图片流 | 插件启用即 `500` 不可用 | `plugin.json` 必须显式声明 `"aliases": []` 与 `"headers": {}`；前端通过 `GET /api/Plugins` 检查 `state === 'Running'`，二进制上传走 `/plugins/pano-stitcher/api/jobs/...` |

---

## 3. 修正后推荐架构与时序验证

```mermaid
sequenceDiagram
    autonumber
    actor User as 用户
    participant P360 as panorama-360 前端
    participant Host as LWT Ingress (5270/5271)
    participant Stitcher as pano-stitcher (独立插件)

    P360->>Host: GET /api/Plugins (检查 pano-stitcher 是否 Running)
    alt pano-stitcher 未安装或未运行
        P360->>P360: 优雅降级至本地 WebGL2 djiStitcher.js
    else pano-stitcher 运行中
        P360->>Host: POST /plugins/pano-stitcher/api/jobs {mode, totalTiles}
        Host->>Stitcher: 201 {jobId}
        loop i = 1..N (单次 ~1.5MB，规避 28.6MiB 限制)
            P360->>Host: POST /plugins/pano-stitcher/api/jobs/{jobId}/tiles
        end
        P360->>Host: POST /plugins/pano-stitcher/api/jobs/{jobId}/run
        Host-->>P360: 202 Accepted (规避 100s 同步超时)
        loop 轮询 (1s 间隔，支持 AbortController 取消)
            P360->>Host: GET /plugins/pano-stitcher/api/jobs/{jobId}
        end
        Stitcher-->>P360: status=done (含 2:1 补天顶后的 JPEG 结果)
        P360->>Host: GET /plugins/pano-stitcher/api/jobs/{jobId}/result -> POST /plugins/panorama-360/api/items
        P360->>Host: DELETE /plugins/pano-stitcher/api/jobs/{jobId} (清理临时目录)
    end
```

### 3.1 逻辑边界与取消/清理守卫
- **并发与防重入**：`pano-stitcher` 内部必须维护**单任务工作队列 (`Semaphore(1)`)**，避免多用户同时拼接 26 张图撑爆容器内存；
- **孤儿临时文件清理**：每个 `jobId` 写入 `LWT_VOLUME_DIR/tmp/{jobId}/`，前端取消或读取完成后调用 `DELETE /jobs/{jobId}`，后端定时任务自动清理超过 30 分钟的过期临时任务目录；
- **优雅降级**：若 `pano-stitcher` 不可用或任务失败，前端提示原因并允许一键退回本地 `djiStitcher.js` 合成。

---

## 4. 质量门禁、可测验收标准与回退方式

| 验收项 | 可测标准 | 回退方式 |
| :--- | :--- | :--- |
| **AUD-AC-01 (依赖与镜像体积)** | 不依赖宿主机手动 `apk add`；插件独立运行于 `linuxwebtool-dev` 与生产镜像 | `POST /api/Plugins/pano-stitcher/Stop` 并删除 `plugins/pano-stitcher/` |
| **AUD-AC-02 (分片上传边界)** | 上传 `100_0224` 26 张原图（~40MB）全程无 `413` 与 `502` 超时 | 前端自动降级回本地 `djiStitcher.js` |
| **AUD-AC-03 (2:1 画质与接缝)** | 输出标准 `4096×2048` JPEG，天空无明暗块、马路/屋檐无双影错位 | 同上 |
| **AUD-AC-04 (取消与磁盘清理)** | 拼接中途关闭弹窗或取消，临时瓦片目录在 `DELETE` 后物理归零 | 定时清理兜底 |
