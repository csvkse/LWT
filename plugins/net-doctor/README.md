# net-doctor（LWT 网络诊断与劫持检测插件）

零外部依赖的 Go 1.24 常驻原生插件（默认端口 `18107`，`CGO_ENABLED=0`），用于对 **本地局域网、直连、HTTP 代理、SOCKS5 代理** 进行分层网络质量探测、DNS/TLS 劫持判断与出口地区画像分析。

## 核心能力

- **L0 环境能力自省**：自动识别容器 / 宿主机、Docker 桥接视角、`CAP_NET_RAW`/`CAP_NET_ADMIN`、`nsenter` 穿透能力、本地自定义 CA 与环境变量代理（凭据脱敏）。
- **L1/L2 局域网检测**：读取网卡、MTU、默认路由、ARP 邻居表，检测**网关 MAC 基线变化**与**同 MAC 多 IP 冲突**；在宿主机/特权环境下可选通过 `nsenter` 穿透宿主命名空间或调用 `nmap -sn`。
- **L3/L4 多线路质量探测**：内置直连 / HTTP `CONNECT` / RFC 1928 & 1929 SOCKS5 拨号（并可一键读取 `socks5-forwarder` 的入站监听）；使用 `httptrace` 拆解 DNS / TCP / TLS / TTFB / Total，统计 min / avg / p95 / jitter / 丢包率。
- **Go 1.24 `X25519MLKEM768` 黑洞探测**：同目标对比 `X25519MLKEM768` 与经典 `X25519` TLS 握手，快速识别上游 MTU / 大 `ClientHello` 丢包导致的 `TLS handshake timeout`。
- **L7 劫持与出口画像**：
  - 纯 Go RFC 1035 明文 UDP/53 DNS vs DoH（`1.1.1.1` / `dns.google`）对比 + 随机 `.invalid` NXDOMAIN 劫持探针；
  - TLS 证书链、签发者、SHA-256 指纹采集与本地基线比对；
  - Cloudflare Trace 出口 IP、IPv4/IPv6、`colo`、`loc`、`kex` 画像；
  - 目标矩阵自动归因：`ok` / `region_blocked_403` / `tls_handshake_timeout` / `tls_mitm_suspect` / `proxy_unreachable` / `dns_error` / `connect_timeout`。
- **告警联动**：支持通过宿主互调网关将异常告警推送至内置 `notify-center` 插件。

## CLI 与 API

```bash
# 仅查看运行环境能力
./net-doctor capabilities

# 终端执行一次全量诊断并输出 JSON
./net-doctor diagnose --lan=true --dns=true --mlkem=true

# 启动 Web 控制台（默认由平台托管）
./net-doctor serve --listen 127.0.0.1:18107 --state-dir ./storage
```

HTTP 接口：`GET /health`、`GET /api/capabilities`、`GET /api/defaults`、`GET /api/forwarder/routes`、`GET /api/lan`、`POST /api/diagnose`、`GET /api/history`、`GET / DELETE /api/baselines`、`POST /api/alerts/test`。
