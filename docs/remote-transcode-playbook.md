# 远程实时转码（Remote Transcode）可复用指导经验书

> 本文档沉淀 LinuxWebTool（LWT）远程实时转码插件与异构节点（Android Termux / Linux Docker）联调实践，按「分析与处理流程、经验技巧、通用脚本、典型问题与共性根因解法」组织，配合 [`scripts/check-remote-transcode-gates.mjs`](../scripts/check-remote-transcode-gates.mjs) 形成可机检回归门禁。

---

## 一、分析与处理流程

### 1.1 现有基础设施复用与业界方案对比

在动工前，优先评估**复用现有底座**而非重复造轮子：

| 维度 | 业界主流参考 | LWT 现有基础设施复用 | 最终选型结论 |
| :--- | :--- | :--- | :--- |
| **转码执行引擎** | FFmpeg / FFprobe、Jellyfin 动态 HLS、go-vod、go-transcode | 宿主机/容器预装 FFmpeg + FFprobe | **核心复用 FFmpeg**；借鉴 go-vod 按需分片与 Jellyfin 动态 HLS 会话机制，用零依赖 Python 标准库实现轻量 `worker.py`（兼顾 Termux ARM64 与 Linux x86_64） |
| **跨机安全取流** | 自建 WebDAV / S3 / 代理签名服务 | `ResourceTicketService`（`windowed` 短时多次票据）+ `/api/Files/Download`（支持 HTTP Range `206`） | **直接复用 `windowed` 票据**，零新增文件服务、零暴露管理员 JWT |
| **远端部署与纳管** | Ansible / 手动 SSH 脚本 | `RemoteHostStore` + `RemoteHostClientFactory`（`ExecuteCommandAsync`） | **直接复用远程纳管通道**，实现 `POST /api/Transcode/RemoteConfig/AutoSetup` 一键同步 Worker、密钥与白名单 |
| **服务交付与验收** | 重建 Docker 镜像（耗时且断连） | `build-remote-first.mjs`（远端构建）+ `hot-update-bundle.mjs`（容器内热更）+ `Import/Zip`（插件热更） | **分级最小粒度交付**：插件仅 `Import/Zip`（0 停机）；后端/前端走 `HotBundle`（0 容器重建，常驻插件保活） |

### 1.2 标准落地闭环

1. **能力预检**：先在目标异构节点实测 FFmpeg 编码器列表、硬件后端试编（1 秒短测）与跨机 HTTP Range `206` 连通性，确认真实边界后再定架构。
2. **隔离实现**：多任务并行时使用 `git worktree` 隔离开发，避免污染主工作区。
3. **静态与构建门禁**：依次通过 `frontend-gate.cjs`、`check-remote-transcode-gates.mjs`、Python 单测与 `build-remote-first.mjs`（严禁静默回退本地构建）。
4. **真机跨机验收**：验证 `/health` → `/v1/capabilities` → 跨机 `windowed` 票据 HLS 首段 → 非零 Seek 重建 → 离线 MP4 回传 `ffprobe` 校验 → 临时资源清理。
5. **合并与沉淀**：零冲突合并回主干，将共性根因固化为静态门禁。

---

## 二、经验技巧

1. **Android 非 Root 环境的硬编边界（共享宿主机方案）**
   - 非 Root Android 的 `/dev/dri/*` 受 SELinux（`u:r:untrusted_app_27`）限制不可访问；`h264_mediacodec` 走的是 **Bionic `libmediandk.so` → `/dev/binder` → `media.codec`**，而非 VA-API。
   - 实测即使将 `/dev`、`/system`、`/vendor`、`/apex`、`/linkerconfig` 全量透传进 ThothDock（PRoot）容器，PRoot 的 `ptrace` 拦截仍会导致 `h264_mediacodec` 报错 `Failed to create encoder for type video/avc`。
   - **最佳实践**：Termux 宿主机跑 `worker.py`（`18120`）承担 `h264_mediacodec` 硬编；因 PRoot 与宿主机共享 `127.0.0.1` 网络命名空间，容器内无需任何额外路径映射即可直接访问，同时保留容器内 Alpine `ffmpeg` 软编兜底。
2. **跨平台硬编统一策略：运行时真实试编 + 自动回退**
   - 仅看 `ffmpeg -encoders` 不可靠（例如容器内有 `h264_vaapi` / `h264_qsv` 但缺少用户态驱动时仍会运行期失败）。
   - `Capabilities` 启动探测按 `mediacodec → nvenc → vaapi（检测 /dev/dri/renderD128）→ qsv` 顺序执行 1 秒 `lavfi testsrc2` 真实试编，失败自动回退 `libx264` 并记录原因。
3. **零凭据跨机拉流与 SSRF 双重防线**
   - 源端仅签发限定路径与 TTL 的 `windowed` 票据（禁止使用单次票据，因为 FFmpeg HTTP Range 会发起多次请求）。
   - Worker 端强制要求非空 `LWT_INTERNAL_SECRET`（`0600` 落盘）与非空 `allow_hosts` 白名单；内网部署时显式传 `--allow-loopback` 放行私网 IP，同时仍严格受 `allow_hosts` 约束。
4. **配置热生效与脱敏规范**
   - 远程转码配置持久化至 `<DataDir>/remote-transcode-config.json`（`0600`），每次请求动态读取实现热生效；未配置时自动回退环境变量 `LWT_REMOTE_TRANSCODE_*`。
   - `GET` 响应只返回 `hasToken` 布尔值，绝不回传明文 `token`；`PUT` 留空 `token` 且 `clearToken != true` 时保留原密钥。

---

## 三、通用脚本

### 3.1 Termux 宿主机常驻启停模板（使用 pidfile，避免 `pkill -f` 误杀）

```bash
# 启动 / 重启（脱敏占位符）
if [ -f ~/remote-transcode/worker.pid ]; then
  kill "$(cat ~/remote-transcode/worker.pid)" 2>/dev/null || true
  sleep 0.4
fi
umask 077
export LWT_INTERNAL_SECRET="$(cat ~/remote-transcode/.secret)"
export RT_ALLOW_HOSTS="<LWT_HOST_1>:5272,<LWT_HOST_2>:5270"
export RT_PREFER_HARDWARE="1"
export RT_MAX_JOBS="1"
setsid python3 ~/remote-transcode/worker.py \
  --host 0.0.0.0 --port 18120 --allow-loopback \
  --work-dir ~/remote-transcode/work \
  >~/remote-transcode/worker.log 2>&1 </dev/null &
echo $! > ~/remote-transcode/worker.pid
sleep 1.5 && curl -fsS -m 5 http://127.0.0.1:18120/health
```

### 3.2 常用门禁与交付命令

```bash
# 1. 前端与远程转码共性根因门禁
node src/LinuxWebTool.WebHost/wwwroot/frontend-gate.cjs
node scripts/check-remote-transcode-gates.mjs
python3 -B -m unittest discover -s plugins/remote-transcode/tests

# 2. 远端优先构建（禁止静默回退本地）
node scripts/build-remote-first.mjs --priority pfd77-container --mode direct_tar --wait 300

# 3. ProdForDev 容器内零重建热更
node scripts/hot-update-bundle.mjs --target pfd71
```

---

## 四、典型问题与共性根因解法

将本轮全部问题按**共性根因**合并为 4 类，拒绝单点补丁：

| 共性根因 | 典型症状 | 根因机理 | 通用解法 | 对应门禁 |
| :--- | :--- | :--- | :--- | :--- |
| **1. 跨平台 ABI 与容器虚拟化边界** | Android PRoot 内 `h264_mediacodec` 报 `Failed to create encoder`；Linux 容器内 `h264_vaapi` 有编码器名但无驱动 | PRoot `ptrace` 破坏 Android Binder/MediaCodec；musl 与 Bionic ABI 不兼容；仅枚举编码器名无法代表运行时可用 | Android 采用宿主机共享 Worker（`127.0.0.1` 零挂载）；Worker 统一「真实 1s 试编 + 失败自动回退 `libx264`」 | `RT-HW-FALLBACK-AND-SSRF` |
| **2. Native AOT / Minimal API 反射契约漂移** | HotBundle 切链后新进程启动即退出（exit 1）触发自动回滚；前端报路由不存在 | `EndpointsMapper.g.cs` 委托参数使用 `[FromBody] JsonObject` 在 AOT/禁用反射模式下缺少 `JsonTypeInfo`；新增路由未同步至 `EndpointsMapper.g.cs` 与 `config.js` | Minimal API 动态 JSON 请求体统一用 `JsonNode.ParseAsync(HttpContext.Request.Body)` 流式解析；路由变更同步更新 `EndpointsMapper.g.cs` 与 `config.js` | `RT-AOT-MINIMAL-BODY`、`FE-API-METHOD` |
| **3. 插件声明式配置与运行时解耦断裂** | 通过 LWT 插件 UI 配置 `allowHosts` 后启动仍报 `at least one --allow-host is required`；`plugin.json` 占位符拼写错误 `{STERAGE}` | LWT 将配置落盘至 `LWT_DATA_DIR/config.json`，但子进程只读了自定义 `RT_*` 环境变量；manifest 占位符缺乏静态白名单校验 | Worker 统一按 `LWT_DATA_DIR` → `LWT_STORAGE_DIR` → `work_dir` 链式加载 `config.json`；全仓校验 `plugin.json` 占位符白名单 | `RT-PLUGIN-MANIFEST-PLACEHOLDER`、`RT-PLUGIN-CONFIG-CONTRACT` |
| **4. 前端架构契约与规模约束** | `config.js` 超 400 行、模板 `@click` 裸标识符、多动词路由省略 `method` | 非视图模块规模膨胀；Vue 运行时模板编译提升裸标识符导致 handler 丢失 | 严格遵循 `config.js` 集中声明 + 行数控制、多动词显式 `method`、事件内联调用 `fn()` | `frontend-gate.cjs` |
