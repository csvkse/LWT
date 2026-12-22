# 安卓节点（ThothDock S8 / Android arm64）远程转码真机短测记录

> 测试日期：2026-12-22
> 基线提交：`dbb1f6f`
> 范围：仅执行用户授权的真机短测（自生成 testsrc 样片、受控单文件 HTTP Range 源、HLS 生成与跳转重建、离线 MP4 回传 ffprobe 核验）。未安装系统包、未重启/部署、未持久修改配置、未读取用户媒体、未扫网、未本地构建、未影响既有任务。
> 脱敏约定：目标安卓节点记作 `http://<ANDROID_NODE>:5270`，代理 LWT 记作 `http://<LWT_PROXY>:5272`，本沙箱地址记作 `<SANDBOX_IP>`；所有凭据均未出现在命令参数、日志或本文档中。

---

## 1. 测试摘要
**跨机补测通过（第 9 节）**。安卓通过 LWT 限时多次票据读取样片并生成 HLS。短测只生成单段，首段耗时按文件生成记录，未测浏览器首帧。MediaCodec 接口调用成功，未独立核实底层编解码组件或持续性能。


| 项目 | 结果 | 关键证据 |
| :--- | :--- | :--- |
| 远端执行通路 | **可用** | 通过代理 LWT `POST /api/RemoteHosts/<id>/Terminal/Exec` 在安卓节点执行命令，返回 `exitCode=0` |
| 真实运行环境 | **Termux 用户态（Android 16 / arm64）** | `uname` 为 `aarch64 Android`；`PREFIX=/data/data/com.termux/files/usr`；`TERMUX_VERSION=0.118.3`；uid `10060(u0_a60)`，SELinux `u:r:untrusted_app_27` |
| FFmpeg / FFprobe | **已预装可用** | FFmpeg/FFprobe `9.1`，`--enable-mediacodec --enable-jni --enable-libx264 --enable-libx265 --enable-gpl`；`hwaccels` 含 `mediacodec` |
| 硬编实际试编 | **成功** | `h264_mediacodec`: rc=0 / 1651 ms / 60 帧；`hevc_mediacodec`: rc=0 / 1080 ms / 60 帧（2 s 1280x720@30 testsrc2） |
| 受控 HTTP Range 源拉取 | **成功（回环）** | 单文件 Range 服务对非零 Range 返回 `206`（1024 bytes）；FFmpeg 以 `Range: bytes=0-` 拉取并获 `206` |
| 生成 HLS | **成功** | 4 s 输出 3 段（1.6+1.6+0.8 s），首段 TTFB 760 ms，总耗时 1395 ms |
| 跳转非零时间重建 HLS | **成功** | `-ss 2.5` 重建输出 2 段共 2.0 s，TTFB 799 ms，总耗时 882 ms；首帧 SSIM 对源 t=2.5 为 0.9830，对源 t=0 为 0.8835 |
| 离线 MP4 回传核验 | **成功** | 软编 3,207,909 B / 硬编 2,639,663 B 下载回本机后本地 ffprobe 均识别为 H.264 1280x720 30fps + AAC，时长 5.0 s |
| 临时资源清理 | **完成** | 远端临时目录已删除、Range 服务进程已停止、无残留 ffmpeg/range_server 进程；本地临时服务已停止 |

**结论**：目标安卓节点（Termux + 预装 FFmpeg 9.1）具备真实可用的 FFmpeg/FFprobe、MediaCodec 硬件 H.264/HEVC 编码能力与 HTTP Range 输入能力，能够完成“HTTP Range 拉流 → HLS 生成/seek 重建 → 离线 MP4 产出回传”的 P0 验证链路。需要注意该形态是 **Termux 用户态**，不是普通 APK 沙箱直接执行下载 ELF 的场景。

---

## 2. 真实运行环境

通过现有已授权的 LWT 远程执行代理（读取 `env/.env.thothdock.22` 与其 `REMOTE_HOST_PROXY_ENV` 指向的代理配置，由脚本内部解析，不打印凭据）在目标节点执行只读探测：

| 项 | 实测值 |
| :--- | :--- |
| 内核 / 架构 | `Linux 5.10.236-android12-9-32140295-abX808USQSAEZE2 #1 SMP PREEMPT aarch64 Android` |
| Android / 设备 | Android `16`，型号 `SM-X808U`，平台 `taro`，ABI `arm64-v8a` |
| 用户态 | Termux `0.118.3`，`PREFIX=/data/data/com.termux/files/usr`，`SHELL=/data/data/com.termux/files/usr/bin/bash` |
| 进程身份 | `uid=10060(u0_a60)`，SELinux `u:r:untrusted_app_27:s0` |
| CPU / 内存 | `nproc=4`；`MemTotal=7,467,128 kB`；`MemAvailable=2,758,788 kB` |
| 可用工具 | `ffmpeg`、`ffprobe`、`curl`、`python3`、`termux-info` 存在；`wget`、`node`、`busybox`、`mediainfo` 缺失 |
| 存储 | `/tmp` 为 `tmpfs 3.2G`；临时测试目录位于 Termux `usr/tmp` |
| GPU 设备节点 | `/dev/dri/card0`、`/dev/dri/renderD128` 存在但 `Permission denied`（MediaCodec 编码不依赖该路径） |

### 2.1 FFmpeg 能力探测

- 版本：`ffmpeg version 9.1`、`ffprobe version 9.1`（Android clang 21.0.0 构建）。
- 关键构建开关：`--enable-mediacodec`、`--enable-jni`、`--enable-libx264`、`--enable-libx265`、`--enable-gpl`。
- `ffmpeg -hwaccels`：`opencl`、`mediacodec`、`vulkan`。
- 编码器（节选）：`h264_mediacodec`、`hevc_mediacodec`、`mpeg4_mediacodec`、`av1_mediacodec`、`vp8_mediacodec`、`vp9_mediacodec`、`libx264`、`libx265`、`aac`。
- 解码器（节选）：`h264_mediacodec`、`hevc_mediacodec`、`mpeg4_mediacodec`、`vp8_mediacodec`、`vp9_mediacodec`、`aac_mediacodec`。

---

## 3. 样片与受控 HTTP Range 源

### 3.1 自生成样片

在本机临时目录用 `ffmpeg lavfi` 生成，不含任何用户媒体：

- 输入：`testsrc2=1280x720:rate=30:duration=5` + `sine=frequency=440:sample_rate=48000`
- 编码：`libx264`（veryfast, crf 26, gop 60）+ `aac` 96k，`-movflags +faststart`
- 结果：`sample.mp4`，`1,264,864 bytes`，`duration=5.000000`，H.264 1280x720@30 + AAC

### 3.2 单文件 HTTP Range 源

- 受控服务：临时 Python `ThreadingTCPServer`，仅提供单个 `sample.mp4`，支持 `Range: bytes=start-end` / 后缀范围 / `206 Partial Content` / `416`，并记录每个请求的 `Range` 头。
- 首次尝试将源放在本沙箱 `<SANDBOX_IP>:18080`，由安卓节点 `curl` 拉取：**5 s 超时失败**（`http=000`），说明沙箱 Docker 网段对节点不可达。
- 最终方案：将同一临时 Range 服务运行在安卓节点回环 `127.0.0.1:18080`（由节点内预装 `python3` 启动，仅监听本机临时端口），安卓节点上的 `curl` 与 `ffmpeg` 通过 HTTP 拉取该单文件：
  - 节点内 `curl -H 'Range: bytes=0-1023'`：`http=206 bytes=1024 time=0.006277s`
  - 节点内 `curl -H 'Range: bytes=700000-701023'`：`http=206 bytes=1024`（验证非零起始 Range）
  - FFmpeg 拉取日志：`REQ "GET /sample.mp4 HTTP/1.1" 206 - range=bytes=0-`
- 说明：由于样片仅 1.26 MB 且 `faststart`，FFmpeg 每次进程只发起一次 `Range: bytes=0-` 请求即拿到完整文件，未在 FFmpeg 侧观察到多段非零 Range 请求；非零 Range 的 206 行为已由 `curl` 单独验证。若需验证大文件分段 Range，需更大样片或限速/延迟源。

---

## 4. 硬件编码实际试编

在安卓节点上对 2 s `testsrc2` 1280x720@30 直接调用 MediaCodec 编码器（非仅 `-encoders` 列表探测）：

| 编码器 | 退出码 | 墙钟耗时 | FFmpeg 统计 | 输出 | ffprobe 核验 |
| :--- | :---: | :---: | :--- | :--- | :--- |
| `h264_mediacodec` | `0` | `1651 ms` | 60 帧，1.49x，elapsed 1.32 s | `1,034,678 bytes` | `h264`, 1280x720, 30 fps, duration 2.0 s |
| `hevc_mediacodec` | `0` | `1080 ms` | 60 帧，2.4x，elapsed 0.82 s | `626,092 bytes` | `hevc`, 1280x720, 30 fps, duration 2.0 s |

- 命令示例（占位符，无凭据）：`ffmpeg -f lavfi -i testsrc2=size=1280x720:rate=30:duration=2 -c:v h264_mediacodec -b:v 2500k -pix_fmt yuv420p -movflags +faststart out.mp4`
- FFmpeg 提示 `Use 1 as the default MediaFormat i-frame-interval, please set gop_size properly (>= fps)`，说明生产使用应显式设置 `-g`/关键帧间隔。
- 首次执行 `hevc_mediacodec` 时远程 shell 出现一次环境性字符错误（`sh: 25: teout: not found`，rc=127）；原样重试后 rc=0 并稳定产出，判定为远程执行/脚本传输抖动，不是编码器不可用。

---

## 5. HLS 生成与跳转非零时间重建

均以 HTTP Range URL 作为输入，软件编码 `libx264 -preset ultrafast -crf 26 -g 48` + `aac 96k`，`hls_time=1`、`hls_list_size=0`：

### 5.1 起点（`-ss 0`，4 s 输出）

- 退出码 `0`；首段 TTFB `760 ms`；总耗时 `1395 ms`（另一次运行总耗时 `1433 ms`）。
- 分片：3 段，`1.6 s + 1.6 s + 0.8 s = 4.0 s`。
- 文件大小：`seg_000.ts 1,030,804 B`、`seg_001.ts 1,067,840 B`、`seg_002.ts 570,204 B`。
- 播放列表以 `#EXT-X-ENDLIST` 收尾，`TARGETDURATION=2`。

### 5.2 非零跳转重建（`-ss 2.5` 输入端快跳，2 s 输出）

- 退出码 `0`；首段 TTFB `799 ms`；总耗时 `882 ms`（另一次运行总耗时 `940 ms`）。
- 分片：2 段，`1.6 s + 0.4 s = 2.0 s`（符合 `-t 2`）。
- 文件大小：`seg_000.ts 1,102,244 B`、`seg_001.ts 288,016 B`。
- 首段 `ffprobe`：H.264 1280x720 + AAC；MPEG-TS 默认 `start_time=1.4`，`duration≈1.621 s`。
- 跳转正确性验证（提取 seek 输出首帧与源视频帧计算 SSIM）：

| 对比对象 | SSIM (All) |
| :--- | :---: |
| seek 输出首帧 vs 源视频 `t=0` 帧 | `0.883539` |
| seek 输出首帧 vs 源视频 `t=2.5` 帧 | `0.982973` |

  seek 输出首帧明显更接近源 `t=2.5` 帧，确认 `-ss 2.5` 重建生效而非从头开始。

---

## 6. 离线 MP4 转码与回传 ffprobe 核验

通过同一 HTTP Range 源拉取完整 5 s 样片，在安卓节点转码为 MP4，再通过代理 LWT `GET /api/RemoteHosts/<id>/Files/Download` 回传到本机临时目录，使用本机 `ffprobe` 复核：

| 模式 | 节点退出码 | 节点耗时 | 节点产物大小 | 回传字节数 | 本地 ffprobe | SHA-256（回传文件） |
| :--- | :---: | :---: | :---: | :---: | :--- | :--- |
| 软编 `libx264 + aac` | `0` | `1571 ms` | `3,207,909 B` | `3,207,909 B` | H.264 1280x720 30fps + AAC mono，`duration=5.000000`，MP4 | `2b6597eefa54a900935974f66ba32b510859a26d6bff62040b2e44c3ae1eedb3` |
| 硬编 `h264_mediacodec + aac` | `0` | `1602 ms` | `2,639,663 B` | `2,639,663 B` | H.264 1280x720 30fps + AAC mono，`duration=5.000000`，MP4 | `c913f602f523ef7ed47a5ed37a7297cc778907cde730ec872efb2d1102421f8b` |

- 本机与节点两侧 `ffprobe` 结果一致（编码、分辨率、帧率、时长、格式）。
- 硬编离线 MP4 表明 `h264_mediacodec` 可处理完整 1280x720 30fps 5 s 流并与 AAC 封装为 MP4；耗时与软编 ultrafast 接近（1602 ms vs 1571 ms）。

---

## 7. 失败原因与边界记录

1. **跨主机 Range 源不可达**：本沙箱地址 `<SANDBOX_IP>:18080` 从安卓节点连接 5 s 超时（`curl (28)`）；改用节点回环临时源完成验证。该现象仅代表本沙箱网络隔离，不推断真实 LWT 主机到节点不可达。
2. **系统包/工具缺失**：节点无 `wget`、`node`、`busybox`、`mediainfo`；本次全部使用已有 `ffmpeg/ffprobe/curl/python3`。
3. **`/dev/dri` 不可访问**：`card0`/`renderD128` 权限拒绝；本次硬件编码走 MediaCodec，不依赖 DRM 节点。
4. **Shell 传输抖动**：一次 `hevc_mediacodec` 试编出现 `teout: not found` 的远程 shell 字符错误，重试即恢复；建议生产远程执行使用脚本文件/标准输入流式方式并做退出码与产物校验。
5. **FFmpeg 小程序单请求**：1.26 MB 样片下 FFmpeg 仅发起 `Range: bytes=0-`；生产需针对大文件验证分段 Range 与首段/seek 时延。
6. **Termux ≠ 普通 APK 沙箱**：实测节点运行于 Termux 用户态（`untrusted_app_27` 但可执行 `$PREFIX/bin/ffmpeg`）。该结果不能直接外推到普通 Android APK 中“下载 ELF 后执行”的场景；APK 形态仍需内嵌原生库 + JNI/MediaCodec 封装。
7. **HLS 时间戳**：MPEG-TS 默认起始偏移 `1.4 s`，播放器/客户端需按 `start_time` 处理；HLS 输出时长与 `-t` 设置一致。

---

## 8. 清理与合规确认

- 安卓节点临时目录 `/data/data/com.termux/files/usr/tmp/lwt-vod-probe` 已整目录删除并复核 `CLEANUP_OK`；节点内临时 Range 服务进程已停止，复查未发现残留 `range_server`/`ffmpeg` 进程。
- 本机临时 HTTP Range 服务已停止；测试样片、回传文件与临时脚本均位于本地 `.tmp/` 临时目录并在交付时清理。
- 全程未读取用户媒体、未扫描网络、未安装系统包、未重启/部署、未修改任何持久化配置；除本文件外无其它持久产物。
- 凭据仅由辅助脚本在进程内从 `env/.env.thothdock.22` 及 `REMOTE_HOST_PROXY_ENV` 指向的配置文件解析，用于代理 LWT API 登录；未写入命令参数、标准输出、日志或本文档。

---

## 9. 补测：跨主机 LWT 代理 Range 源 + `h264_mediacodec` HLS 与非零 seek（2026-12-22）

> 补测范围：仅验证安卓节点从代理 LWT 跨机读取 Range 源、以 `h264_mediacodec` 生成 HLS，以及非零时间点 `-ss 2.5` seek 重建；不改动既有配置与运行态。

### 9.1 跨机源与临时票据方式

- 代理 LWT：`http://<LWT_PROXY>:5272`（凭据由脚本从 `env/.env.prodfordev.70` 内存解析，未输出）。
- 合成样片：本地 `testsrc2 1280x720@30 5s + sine 440Hz`，`libx264 veryfast crf26 + aac 96k`，`faststart`；大小 `1,264,767 bytes`。
- 样片通过代理 LWT `POST /api/Files/Upload?path=/tmp&target=container` 临时上传为 `/tmp/lwt-vod-probe-<随机>.mp4`；随后调用 `POST /api/Auth/Ticket` 签发绑定该下载路径的短时资源票据（`tkt_*`，TTL 180 s）。
- Android 侧仅获得「代理 LWT 下载 URL + 短时资源票据」，**未向其发送管理员账号、密码或 JWT**；票据字符串未写入日志或本文档。
- 票据行为实测：
  - 默认票据为**一次性**：本地先用该票据验证 206 后，Android 复用同一票据请求返回 `401 Unauthorized`（`WWW-Authenticate: Bearer`）。
  - 每次请求重新签发一次性票据，Android 可正常获得 206。
  - `mode=windowed` 票据在 TTL 内可多次请求（连续两次均 206），可满足 FFmpeg 多请求读取；生产远程转码建议使用 windowed 票据或受控临时源。
- 测试完成后已通过代理 LWT `DELETE /api/Files` 删除该临时样片（复核返回 404「路径不存在」）；未启动任何临时 HTTP 服务进程，未修改网络配置。

### 9.2 Android 跨机 Range 读取

在 Android 节点执行 `curl -D - -H 'Range: ...'` 访问代理 LWT 的下载 URL：

| 请求 Range | 状态 | 响应长度 | Content-Range |
| :--- | :---: | :---: | :--- |
| `bytes=0-1023` | `206 Partial Content` | `1024 B` | `bytes 0-1023/1264767` |
| `bytes=700000-701023` | `206 Partial Content` | `1024 B` | `bytes 700000-701023/1264767` |

- 响应含 `Accept-Ranges: bytes`，确认跨主机非零起始 Range 读取可用。
- 本机对代理 LWT 同一 URL 的 `bytes=700000-701023` 亦返回 `206` / `1024 B` / `bytes 700000-701023/1264767`。

### 9.3 `h264_mediacodec` 跨机读取生成 HLS

Android 节点以代理 LWT Range URL 为输入，`-c:v h264_mediacodec -b:v 2500k -g 48 -pix_fmt yuv420p -c:a aac`，`hls_time=1`、`hls_list_size=0`：

| 用例 | 退出码 | 首段 TTFB | 总耗时 | 输入→输出 | 产物 |
| :--- | :---: | :---: | :---: | :--- | :--- |
| 起点 `-ss 0 -t 4` | `0` | `1533 ms` | `1633 ms` | `h264 (native) -> h264 (h264_mediacodec)`，1280x720@30 | `index.m3u8`（`EXTINF:4.0`，单段）+ `seg_000.ts` `2,168,580 B` |
| 非零跳转 `-ss 2.5 -t 2` | `0` | `1202 ms` | `1310 ms` | 同上 | `index.m3u8`（`EXTINF:2.0`，单段）+ `seg_000.ts` `1,046,596 B` |

- `ffprobe` 核验 seek 首段：`codec_name=h264`、`1280x720`、`30/1`。
- 说明：尽管设置 `hls_time=1`，MediaCodec 硬件编码器未按 1 s 强制切段，两例均输出单个分片；生产需显式控制 GOP/关键帧或后续重封装切段。

### 9.4 非零 seek 正确性验证

从 Android seek 首段抽取首帧 PNG 回传本机，与本地源样片多时间点帧做 SSIM：

| 源时间点 | SSIM (All) |
| :---: | :---: |
| `0.0 s` | `0.773936` |
| `1.0 s` | `0.776122` |
| `1.5 s` | `0.784801` |
| `2.0 s` | `0.778083` |
| **`2.5 s`** | **`0.863225`** |
| `3.0 s` | `0.770132` |
| `4.0 s` | `0.765228` |

- 峰值出现在 `2.5 s`，确认 `-ss 2.5` 输入快跳生效；与既有 `libx264` 软编结果的 SSIM 差异（0.863 vs 0.983）符合硬件编码器画质/色彩处理差异预期。

### 9.5 清理与合规确认（补测）

- Android 临时目录 `/data/data/com.termux/files/usr/tmp/lwt-vod-addon` 已删除，复核 `ANDROID_TMP_CLEAN`；`pgrep -a -x ffmpeg`/`ffprobe` 无残留。
- 代理 LWT 临时样片已删除（404 复核）；本地 `.tmp-addon/` 临时脚本与样片已清理；票据 TTL 到期失效。
- 全程仅使用合成样片；未安装/升级任何包、未重启/部署、未扫描网络、未读取用户媒体、未持久修改配置；未向 Android 发送管理员凭据。
