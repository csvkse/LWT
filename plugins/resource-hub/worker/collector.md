# 可选视频字幕采集服务

独立 Linux 进程。只处理有权访问的单条视频。与 AO worker 分开部署，仅向 Hub 共享私有 Unix 套接字目录。缺少以下网络控制时保持服务关闭，使用用户提供的转写稿。

## 上线条件

1. 在专用网络命名空间运行。**由宿主防火墙强制仅能连接指定白名单代理的 IPv4 地址和端口**，拒绝其余 IPv4/IPv6、DNS、回环、宿主及元数据服务访问。禁止挂载宿主套接字、其他数据卷、密钥、Cookie。部署者必须先验证这些限制，再声明 egress。程序只能检查配置，无法从容器内部证明宿主策略生效。
2. 代理仅允许已审核的站点和必需 CDN，禁止任意 CONNECT、IP 字面量及非 HTTPS 请求。每次连接都需在代理端解析域名，检查全部 A/AAAA，拒绝私网、回环、保留地址和元数据地址，连接固定到已检查的公网 IP。重定向、字幕和媒体下载同样受限。上线前用受控测试源验证跳转至内网被拒、代理不可用时不能直连。未通过则禁止启用。
3. 预装经审核的近期 yt-dlp（需支持 --no-js-runtimes 和 --no-plugin-dirs）。转写可选，需要 FFmpeg、OpenAI Whisper CLI、本地审核过的 .pt 模型。代理、依赖和模型均由管理员预置，不在运行时安装。采用非 root 账号、只读程序和配置、独立限额临时卷、内存和 CPU 限额。服务管理器负责退出时回收整个控制组和清理专用套接字。
4. 示例仅在上述前提下使用。替换下列文档保留 IP 与路径，转写关闭时可省略 ffmpeg、whisper、model。未配置 egress 声明或代理时采集返回 503。

```json
{
  "egress": "isolated-allowlist-proxy",
  "proxy": "http://192.0.2.10:8080",
  "ytDlp": "/opt/video/bin/yt-dlp",
  "ffmpeg": "/usr/bin/ffmpeg",
  "whisper": "/opt/video/bin/whisper",
  "model": "/opt/models/small.pt"
}
```

```sh
python3 -IB collector.py /etc/resource-hub/collector.json /run/resource-hub-collector/collector.sock
```

## 使用与验证

POST /collect 接收 JSON，例如 `{"url":"https://www.bilibili.com/video/BV1234567890?p=1","allowTranscription":false}`。只接受 www.bilibili.com/video/BV…、www.douyin.com/video/数字、www.youtube.com/watch?v=视频ID 三种规范 HTTPS 链接。短链需先由 Hub 验证和规范化。客户端不得传参数、脚本、认证信息或其他路径。

- 对已知时长且默认不超过 900 秒的单条内容，优先获取中英文 VTT/SRT 字幕（含自动字幕）。无字幕且明确允许转写时，才下载 HTTPS 单文件音轨或最低质量的含音轨视频，提取单声道 16 kHz 音频，使用本地 CPU 运行 Whisper。无浏览器登录、验证码处理或绕过访问限制能力。具体可用性受站点、格式、提取器和代理策略限制。
- 返回 text、language 和 method（subtitle 或 whisper）。正文带时间码，最多 1 MiB，不自动截断。每次处理一个任务，子进程默认共享 300 秒预算，单文件限制 32 MiB。客户端断开连接不会立即终止任务。无字幕、未知或超限时长、超出正文限制返回 422，配置不可用、忙碌、工具失败或超时返回 503。
- 根目录运行 `python3 -IB -m unittest discover -s plugins/resource-hub/worker -p test_collector.py`。测试模拟工具调用，覆盖三站 URL、字幕、授权转写、输入拒绝、出口配置缺失及限额。测试未访问线上视频，未验证真实代理或模型。

## 长视频与显式视觉授权

- 管理员可在配置中设置 maxDurationSeconds 和 timeoutSeconds，最大均为 3600 秒。音频按 900 秒逐段提取、转写并将相对时间换算为原视频时间。媒体单文件上限仍为 32 MiB，超过时请提供授权字幕文件。大模型、CPU 速度或网络条件可能导致超时。
- 仅当请求明确传入 `"allowVisual":true` 时启用本机画面文字识别。部署者需配置 tesseract 和 ffmpeg 可执行文件绝对路径，安装 Tesseract 的 chi_sim 与 eng 语言包。没有该授权时不会为 OCR 获取视频。视觉授权与语音转写授权分别判断。
- 对低码率 HTTPS 单文件视频均匀抽取最多 30 个时间点的代表帧，间隔至少 30 秒。每帧识别后释放图片，只将不重复的文字加上时间码和 [OCR] 标签，按时间插入正文。method 为 ocr、subtitle+ocr 或 whisper+ocr。未识别出文字时保留已有字幕或转写结果。OCR 不覆盖抽帧间隙，无法判断纯动作和图像语义。若主动要求画面分析但工具无法运行，将返回失败。
