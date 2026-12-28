# 远程转码节点能力探测、动态配置矩阵与防抖动架构方案

> **文档定位**：针对 LinuxWebTool（LWT）远程转码节点（如 Android S8 MediaCodec / Linux VAAPI / NVENC / QSV）的编解码器能力探测与前端动态配置联动，提供**能力自探测 + 动态配置生成 + 全链路防抖动（Anti-Flicker & Anti-Flapping）**的系统化架构与工程实施方案。
> **核心方法论**：基于**双层有限状态机（FSM）**、**适配器 + 策略模式（Adapter + Strategy）**与**期望态/生效态分离（Desired vs Effective State）**，结合软件工程全流程与 Mermaid 设计图表。

---

## 1. 问题定义与抖动根因分析

当转码配置从「静态写死选项」演进为「根据远程节点实时探测的编解码器能力动态配置」时，若缺乏严谨的状态管理，必然引入 **3 类典型抖动问题**：

| 抖动类型 | 典型现象 | 根因机理 | 根治原则 |
| :--- | :--- | :--- | :--- |
| **1. UI 布局与控件抖动（Layout Flicker）** | 打开设置页时下拉框先显示「加载中」或只有 H.264，500ms 后突然插入 HEVC/硬解选项导致页面跳动、滚动偏移 | 异步探测未完成前控件结构不稳定；或用 `v-if` 销毁重建表单元素 | **SWR（Stale-While-Revalidate）首屏快照** + **固定选项槽位**（只更新禁用态/徽章文案，不增删 DOM 行） |
| **2. 配置值回弹抖动（Config Snap-Back）** | 用户配置了 `HEVC + fMP4`，某次打开页面时远端节点恰好重启/超时，前端把 `videoCodec` 静默重置成 `h264` 并写回存储 | 将「用户期望配置（Desired）」与「节点当前能力（Observed）」强耦合在同一份持久化字段中 | **Desired vs Effective 严格分离**：绝不因探测失败静默篡改用户偏好；仅在运行时计算 `Effective` 并展示内联降级徽章 |
| **3. 探针状态横跳（Probe Flapping）** | 远端节点高负载偶发 1 次超时，状态在「在线/离线」「硬编可用/不可用」间反复闪烁；多标签同时刷新打爆 Worker | 无 Singleflight 合并、无滞回窗口（Hysteresis）、无退避冷却 | **服务端 Singleflight 合并** + **TTL 缓存** + **滞回状态机（连续失败 2 次才标离线）** |

---

## 2. 本地基础设施与业界主流方案调研

### 2.1 LWT 现有基础设施复用

| 现有组件 | 位置 | 已有能力 | 本方案复用与扩展 |
| :--- | :--- | :--- | :--- |
| **Worker 能力探针** | `plugins/remote-transcode/worker.py` | `/v1/capabilities`（300s 缓存）已返回 `encoders.{h264,hevc,audio}`、`decoderDetails.{hardware,software}`、`filterSupport`、`mediaCodec.encoders.{h264,hevc}`、`directPlayback` | 新增 `capabilityHash`（SHA256 短指纹，用于前端零成本差量比对）与 `probedAt` 时间戳 |
| **WebHost 远程服务** | `VideoHlsStreamService.cs` | 已有 `TestRemoteConfigAsync` 与 `_remoteCfgLock` | 新增 `GET /api/Transcode/Capabilities` 统一聚合端点（融合远端节点 + 本地 FFmpeg 兜底能力），内置 Singleflight + 滞回缓存 |
| **前端持久化与防抖规范** | `mediaTranscodePrefs.js`、`frontend-gate.cjs` | 已有 `readUiStorage` / `writeUiStorage` 与 `FE-FLICKER-GUARD`、`FE-EASYTIER-REFRESH` 单次在途轮询规范 | 新增 `lwt.video.capsSnapshot` SWR 缓存键与 `reconcileTranscodePrefs(desired, caps)` 纯函数 |

### 2.2 业界主流方案借鉴

| 业界方案 | 核心机制 | 本方案落地方式 |
| :--- | :--- | :--- |
| **Kubernetes Reconciliation（期望态 vs 观测态）** | `Spec`（用户期望）与 `Status`（节点观测）分离，控制器只计算 `Effective` 而不反向篡改 `Spec` | 用户选中的 `videoCodec / hardwarePolicy / resolutionCap` 永久保留在 `Desired`，界面与起播器实时展示 `Effective` 生效结果与回退原因 |
| **RFC 5861 SWR（Stale-While-Revalidate）** | 首屏立即渲染上次缓存快照（0ms 无白屏），后台静默探测，仅当 `capabilityHash` 变化时差量更新 | 打开「系统设置 → 媒体转码」0ms 渲染完整表单，后台静默探测仅更新能力徽章 |
| **Prometheus / Envoy 滞回健康检查（Hysteresis）** | 连续失败 `unhealthyThreshold=2` 次才标离线，避免单次网络毛刺导致状态抖动 | 服务端能力缓存记录 `consecutiveFailures`，单次超时仍保留 `Degraded` 旧快照，连续 2 次失败才切 `Offline` |

---

## 3. 架构设计：适配器 + 策略模式与双层状态机

### 3.1 设计模式类图（Adapter + Strategy + Reconciler）

```mermaid
classDiagram
    class TranscodeCapabilityHub {
        -ICapabilityProbeAdapter remoteAdapter
        -ICapabilityProbeAdapter localAdapter
        -CapabilityCacheStore cache
        -SingleflightGate singleflight
        +GetAggregatedCapabilitiesAsync(forceRefresh) AggregatedCapabilities
    }

    class ICapabilityProbeAdapter {
        <<interface>>
        +ProbeAsync(ct) NodeCapabilitySnapshot
    }
    class RemoteWorkerCapabilityAdapter {
        +ProbeAsync(ct) NodeCapabilitySnapshot
    }
    class LocalFfmpegCapabilityAdapter {
        +ProbeAsync(ct) NodeCapabilitySnapshot
    }

    class IDynamicOptionPolicy {
        <<interface>>
        +BuildOptions(caps) DynamicOptionDescriptor[]
    }
    class VideoCodecOptionPolicy
    class HardwarePolicyOptionPolicy
    class ContainerOptionPolicy
    class ResolutionOptionPolicy

    class TranscodeConfigReconciler {
        +Reconcile(desiredPrefs, caps) ReconciledConfig
    }

    TranscodeCapabilityHub --> ICapabilityProbeAdapter
    ICapabilityProbeAdapter <|.. RemoteWorkerCapabilityAdapter
    ICapabilityProbeAdapter <|.. LocalFfmpegCapabilityAdapter
    TranscodeConfigReconciler --> IDynamicOptionPolicy
    IDynamicOptionPolicy <|.. VideoCodecOptionPolicy
    IDynamicOptionPolicy <|.. HardwarePolicyOptionPolicy
    IDynamicOptionPolicy <|.. ContainerOptionPolicy
    IDynamicOptionPolicy <|.. ResolutionOptionPolicy
```

### 3.2 探测与防抖动有限状态机（FSM — 滞回防横跳）

```mermaid
stateDiagram-v2
    [*] --> Cold : 首次启动无缓存
    Cold --> HydratedStale : 读取 localStorage SWR 快照 (0ms 渲染)
    Cold --> Probing : 发起首次探测 (Singleflight)
    HydratedStale --> Probing : 后台静默校验 (TTL 到期或手动刷新)

    Probing --> Fresh : 200 OK (failures=0, hash 比对差量更新)
    Probing --> Degraded : 第 1 次超时/失败 (failures=1, 保留旧快照防闪烁)
    Degraded --> Probing : 退避冷却后重试 (backoff 5s -> 15s)
    Degraded --> Offline : 连续失败 >= 2 次 (failures>=2, 切换本地兜底能力)

    Fresh --> Probing : TTL 到期 (60s) 或用户点击「重新探测」
    Offline --> Probing : 冷却到期 (30s) 或用户点击「重新探测」
    Offline --> Fresh : 探测恢复 200 OK (failures=0)
```

### 3.3 SWR 无抖动渲染与 Singleflight 探测时序图

```mermaid
sequenceDiagram
    autonumber
    participant UI as 设置页 (SettingsMediaTab)
    participant Store as 本地 SWR 快照 + Reconciler
    participant LWT as LWT 后端 (CapabilityHub)
    participant Worker as 远端节点 (S8 Worker)

    UI->>Store: 页面挂载 onMounted()
    Store-->>UI: 0ms 返回上次能力快照 + 固定槽位选项 (零白屏/零位移)
    UI->>LWT: GET /api/Transcode/Capabilities (静默后台刷新)
    LWT->>LWT: Singleflight 合并并发请求 + 检查 60s 缓存
    alt 缓存未过期
        LWT-->>UI: 200 OK (命中缓存, 1ms 返回)
    else 缓存过期或 forceRefresh=true
        LWT->>Worker: GET /v1/capabilities (或 POST /refresh)
        alt Worker 正常返回
            Worker-->>LWT: 200 OK { encoders, decoders, mediaCodec, capabilityHash }
            LWT->>LWT: failures=0, 更新 Fresh 快照
            LWT-->>UI: 200 OK { state: "fresh", capabilityHash, options }
            UI->>Store: 比对 capabilityHash (相同则跳过 DOM 更新，不同则差量刷新徽章)
        else Worker 偶发 1 次超时
            LWT->>LWT: failures=1 -> state="degraded" (保留上次能力快照)
            LWT-->>UI: 200 OK { state: "degraded", stale: true, ...lastSnapshot }
            Note over UI: 仅在顶部显示「节点探测延迟，沿用上次能力」，不重置用户配置
        end
    end
```

---

## 4. 动态配置契约与防抖动规范

### 4.1 统一能力聚合接口（`GET /api/Transcode/Capabilities`）

```json
{
  "state": "fresh",
  "stale": false,
  "capabilityHash": "a9f3c21e",
  "probedAtUtc": "2026-12-28T06:50:00Z",
  "activeNode": {
    "role": "remote",
    "url": "http://192.0.2.22:18120",
    "latencyMs": 36,
    "consecutiveFailures": 0
  },
  "codecs": {
    "h264": { "available": true, "hardware": true, "encoder": "h264_mediacodec", "fallback": "libx264" },
    "hevc": { "available": true, "hardware": true, "encoder": "hevc_mediacodec", "fallback": "libx265", "requiresContainer": "fmp4" }
  },
  "hardwareDecoders": ["h264_mediacodec", "hevc_mediacodec", "vp9_mediacodec", "av1_mediacodec"],
  "features": {
    "hdrTonemap": true,
    "fmp4": true,
    "directPlayback": true
  }
}
```

### 4.2 Desired vs Effective 配置对账规则

1. **绝不静默篡改用户偏好**：用户选择了 `videoCodec = "hevc"` 后，即使切换到仅支持 H.264 的节点或节点临时离线，`localStorage` 中依然保留 `desired.videoCodec = "hevc"`。
2. **动态选项渲染（固定槽位，零布局抖动）**：
   - 选项列表顺序恒定（例如 `H.264`、`HEVC` 始终都在），仅动态更新后缀徽章：
     - 远端硬编可用：`HEVC / H.265（硬编就绪 · hevc_mediacodec）`
     - 仅软编可用：`HEVC / H.265（仅软编 · libx265，耗时较高）`
     - 节点不支持：`HEVC / H.265（当前节点不支持，运行时自动回退 H.264）`（`disabled` 或标灰提示）
3. **起播前对账**：播放器启动 HLS 会话前执行 `reconcile(desired, caps)`，若 `desired.videoCodec` 当前不可用，自动以 `effective.videoCodec = "h264"` 发起请求并在诊断面板记录 `codec_capability_fallback`。

---

## 5. 软件工程全流程实施路线与验收门禁

| 阶段 | 核心交付物 | 涉及模块 | 验收标准 |
| :--- | :--- | :--- | :--- |
| **Phase 1: 后端能力聚合与滞回缓存** | `TranscodeCapabilityHub`（Singleflight + 60s TTL + 滞回计数 `failures>=2` 才离线）+ `GET /api/Transcode/Capabilities`；Worker 返回 `capabilityHash` | `worker.py`<br>`VideoHlsStreamService.cs`<br>`TranscodeController.cs`<br>`EndpointsMapper.g.cs` | 10 并发请求仅触发 1 次远端探测；单次超时不闪烁离线 |
| **Phase 2: 前端 SWR 快照与动态配置对账** | `reconcileTranscodePrefs(desired, caps)` 纯函数；`SettingsMediaTab.js` 接入 SWR 快照与固定槽位动态徽章；`Desired != Effective` 时展示内联回退提示 | `mediaTranscodePrefs.js`<br>`SettingsMediaTab.js`<br>`config.js` | 首屏 0ms 无布局跳动；节点离线不丢失用户已选 `hevc` 偏好 |
| **Phase 3: 防抖动门禁与真机验收** | 扩展 `check-remote-transcode-gates.mjs` 与单测，覆盖 Singleflight、滞回状态机、SWR 差量比对与 `Desired/Effective` 分离 | `scripts/check-remote-transcode-gates.mjs`<br>`plugins/remote-transcode/tests/test_worker.py` | 模拟 S8 启停/超时抖动，UI 零闪烁、配置零回弹 |
