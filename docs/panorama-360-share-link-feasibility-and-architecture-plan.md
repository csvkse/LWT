# `panorama-360` 共享链接功能（可选访问密码与到期时间）可行性论证与架构设计方案

> **文档状态**：设计评审中 (RFC / Feasibility & Architecture Plan)  
> **制定日期**：2026-12-01  
> **关联插件**：`panorama-360`（[基础架构方案](./panorama-360-manager-and-viewer-plugin-feasibility-and-architecture-plan.md)）  
> **对齐规范**：[LWT 插件开发全景规范 (Schema v3.1)](./plugin-development-guide/README.md) · [`AGENTS.md`](../AGENTS.md)

---

## 1. 结论摘要

**完全可行，且无需修改宿主 C# 核心代码（零宿主侵入）。**

利用 LWT 宿主 [`PluginIngressMiddleware`](../src/LinuxWebTool.WebHost/Features/Plugins/Ingress/PluginIngressMiddleware.cs) 内置的**最长前缀消歧评分 (`CalculatePrecedenceScore`)** 与 **多路由声明式安全策略**，可在 `panorama-360` 插件内以极简增量实现完整共享功能：
1. **双轨 Ingress 路由隔离**：
   - 管理面路由 `/`（`Prefix`, `security.auth: "platform_session"`）继续严格要求管理员登录会话，保护图库 CRUD 与共享管理接口；
   - 公开访问路由 `/s/`（`Prefix`, `security.auth: "none"`）凭借更长前缀在仲裁中自动胜出，允许未登录访客打开共享链接 `/plugins/panorama-360/s/{token}` 查看指定 360° 全景图。
2. **可选访问密码 + 可选到期时间 + 随时撤销**：
   - 采用纯 Go 标准库（`crypto/rand`、`crypto/sha256`、`crypto/hmac`、`crypto/subtle`）实现 128-bit 不可预测共享令牌、加盐密码哈希、防暴力破解限流（5 次失败冷却 60 秒）与 `HttpOnly` 签名解锁 Cookie；
   - 到期时间支持预设（1 小时 / 24 小时 / 7 天 / 30 天 / 永久）与自定义 RFC3339 时间，支持惰性校验 + 定期清理。

---

## 2. 真实入口核实现状（Fact-Check Baseline）

| 核实维度 | 真实源码入口与实测事实 | 对共享功能的设计约束 |
| :--- | :--- | :--- |
| **中间件管线顺序** | [`PipelineExtensions.cs`](../src/LinuxWebTool.WebHost/Composition/PipelineExtensions.cs#L84-L97) 中 `UseAuthentication()`、`UseAuthorization()` 在 `PluginIngressMiddleware` 之前执行，但不会拦截未匹配Controller 的 `/plugins/{id}/*` 请求 | 未登录访客访问 `/plugins/panorama-360/s/{token}` 可直接进入 `PluginIngressMiddleware`，无需宿主白名单改造 |
| **多路由优先级仲裁** | [`PluginIngressMiddleware.cs`](../src/LinuxWebTool.WebHost/Features/Plugins/Ingress/PluginIngressMiddleware.cs#L65-L80,L284-L285) 按 `CalculatePrecedenceScore` 降序选胜出路由（最长前缀每字符 `+1` 分） | `/plugins/panorama-360/s/` 长度大于 `/plugins/panorama-360`，在 `Prefix` 匹配下必胜 `/`，可安全实现“管理面鉴权 + 共享面匿名”双轨共存 |
| **前缀剥离与路径对齐** | [`PluginIngressMiddleware.cs`](../src/LinuxWebTool.WebHost/Features/Plugins/Ingress/PluginIngressMiddleware.cs#L519-L523) 在 `stripPrefix: true` 时截掉 `matchedPrefix` | 若 `/s/` 路由设置 `stripPrefix: false`，Go 后端仅需剥离可选 `/plugins/panorama-360` 前缀即可同时兼容宿主反代与本地直连 `/s/{token}` |
| **独立共享页面脚本** | 宿主 [`PluginWebviewModal.js`](../src/LinuxWebTool.WebHost/wwwroot/app/components/plugins/PluginWebviewModal.js#L150) 仅用于控制台内嵌，外部访客直接通过浏览器标签页打开 `/plugins/panorama-360/s/{token}` | 共享查看页应复用 `renderer.js` 与暗黑样式，但**独立于管理端 `app.js`**（不暴露侧边栏、上传、编辑、删除等管理入口） |
| **持久化隔离** | [`PluginStandardEnvBuilder.cs`](../src/LinuxWebTool.Infrastructure/Features/Plugins/Adapters/PluginStandardEnvBuilder.cs#L20-L59) 注入 `LWT_VOLUME_DIR` | 共享记录 `shares.json` 与 HMAC 签名密钥必须落盘至 `LWT_VOLUME_DIR`，热更新不丢失现有外链 |

---

## 3. 五维模型与非目标定界

### 3.1 五维需求模型

| 维度 | 定义与边界 |
| :--- | :--- |
| **操作 (Operations)** | **管理员侧**：为指定全景图创建共享链接（可选密码、可选到期时间、可选允许查看原图/隐藏标题描述）、查看某图或全库的共享列表、复制链接、修改密码/延长期限/禁用或撤销删除。<br>**访客侧**：打开 `/plugins/panorama-360/s/{token}` -> 若无密码直接进入 WebGL2 360° 拖拽查看 -> 若有密码显示极简暗黑口令解锁页，验证通过后进入 360° 拖拽查看。 |
| **对象 (Objects)** | **ShareLink**：`id`、`token`（22 位 URL-safe 加密随机串）、`itemId`（关联 `PanoramaItem.ID`）、`hasPassword`（对外脱敏布尔值）、`passwordHash`（仅服务端内存/磁盘保存 `salt$iter$hex`）、`expiresAt`（`*time.Time`，`nil` 表示永不过期）、`revoked`（`bool`）、`accessCount`、`lastAccessedAt`、`createdAt`。 |
| **范围 (Scope)** | 仅限单个 `PanoramaItem` 的只读 360° 环形查看共享；挂载于 `panorama-360` 插件内部，不修改宿主 C# 认证体系。 |
| **表达 (Presentation)** | **管理端**：图库卡片与 HUD 增加 `🔗 共享` 按钮 -> 弹出共享配置模态框（勾选/输入密码、选择有效期、生成并一键复制链接、管理已有有效/失效外链）。<br>**访客端**：轻量独立单页 `ui/share.html` + `ui/share.js`，仅含口令锁屏卡片、360° 全屏画布与只读 HUD（标题、分辨率、拖拽/缩放/自动巡航/复位）。 |
| **上下文 (Context)** | 管理员通过 `platform_session` 鉴权操作 `/api/shares`；匿名访客通过 `security.auth: "none"` 路由访问 `/plugins/panorama-360/s/{token}`，密码态通过 `HttpOnly; SameSite=Lax` HMAC 签名 Cookie 维持。 |

### 3.2 非目标定界 (Non-Goals)

1. **不做**整库/多图相册打包共享（Phase 1~2 仅支持单张全景图独立共享链接）。
2. **不做**访客端上传、编辑元数据、删除或下载未授权列表。
3. **不做**自定义短链域名或第三方 OAuth 访客登录。
4. **不做**访问次数硬上限配额（仅记录 `accessCount` 统计，控制条件聚焦**密码 + 到期时间 + 手动撤销**）。

---

## 4. 可行性、逻辑边界与性能瓶颈分析

### 4.1 逻辑边界矩阵（空值 / 并发 / 乱序 / 取消 / 回退）

| 边界类别 | 典型异常场景 | 防御与处理策略 |
| :--- | :--- | :--- |
| **空值 (Null/Empty)** | 关联全景图已被删除但外链仍被访问；密码为空字符串（表示无密码）或纯空格；`expiresAt` 为空（永不过期）；`token` 缺失或非法字符 | 每次访问外链时联表校验 `itemId` 是否仍存在，若原图已删则返回 `404`（并在删除全景图时级联清理其所有 `ShareLink`）；密码字段仅在非空时启用口令校验，防止空密码锁死。 |
| **并发 (Concurrency)** | 多访客并发解锁/递增 `accessCount`；管理员撤销外链瞬间有访客正在拉取原图；并发修改同一外链到期时间 | `ShareStore` 使用 `sync.RWMutex`；`accessCount` 内存原子/锁内更新并节流持久化（或按需落盘），避免每次看图都触发全量 `shares.json` 写盘；删除/撤销立即生效，未完成的图像读取自然结束，后续请求即刻返回 `410 Gone` / `404`。 |
| **乱序 (Out-of-Order)** | 管理员连续点击“重置密码 -> 撤销”或快速创建多个链接 | 共享管理请求绑定前端 `AbortController` 与按钮禁用态防连击；所有写操作在服务端 `sync.RWMutex` 下串行提交。 |
| **取消 (Cancellation)** | 访客在密码验证页关闭标签页；大图下载中途取消 | `share.js` 使用 `AbortController` 绑定 `pagehide`，销毁 WebGL 纹理与 `ImageBitmap`，后端监听 `r.Context().Done()`。 |
| **回退 (Fallback)** | 访客浏览器禁用 WebGL2；未登录访客无法写入 Cookie（极端隐私模式） | **渲染回退**：复用 `createPanoramaRenderer` 自动降级 `Canvas2DFallbackStrategy`；**解锁回退**：`POST /s/{token}/verify` 除下发 `HttpOnly` Cookie 外，同步返回短效解锁凭证 `unlockToken`，前端在 `fetch` 图片时同时携带 `X-Share-Unlock` 头，彻底免疫禁用第三方 Cookie 场景。 |

### 4.2 安全与性能瓶颈防护

1. **暴力破解口令**：对 `POST /plugins/panorama-360/s/{token}/verify` 按 `(token, clientIP)` 实施滑动窗口限流（5 次错误触发 60 秒 `429 Too Many Requests`），密码哈希采用加盐迭代 SHA-256（10,000 轮）+ `subtle.ConstantTimeCompare` 防止时序侧信道。
2. **禁止泄露原图路径**：公开路由 `/s/{token}/image` 内部根据 `token` 反查 `itemId`，绝不暴露内部 `itemId` 遍历接口，且未解锁时严禁返回原图二进制流（返回 `401`）。
3. **资源复用**：公共静态资源 `/s/assets/renderer.js` 与 `/s/assets/style.css` 直接复用 `ui/` 目录，零代码复制。

---

## 5. 架构建模（C4 / 时序 / 状态机 / 判定表）

### 5.1 双轨 Ingress 路由架构图

```mermaid
flowchart LR
    Admin["👤 管理员 (已登录)"] -->|"/plugins/panorama-360/api/items<br/>/plugins/panorama-360/api/shares"| Ingress["🏛️ LWT PluginIngressMiddleware"]
    Guest["🌐 外部访客 (未登录)"] -->|"/plugins/panorama-360/s/{token}<br/>/plugins/panorama-360/s/{token}/image"| Ingress

    Ingress -->|"Route 1: / (Prefix)<br/>auth = platform_session"| GoApi["⚙️ Go 管理面路由<br/>(/api/items, /api/shares)"]
    Ingress -->|"Route 2: /s/ (Prefix, 最长前缀胜出)<br/>auth = none"| GoShare["🔗 Go 公开共享路由<br/>(/s/{token}, /s/{token}/verify, /s/{token}/image)"]

    GoApi --> Store["💾 VolumeStore<br/>(index.json + shares.json + originals/)"]
    GoShare --> Guard["🛡️ ShareGuard<br/>(到期/撤销/口令/限流校验)"] --> Store
```

### 5.2 访客访问加密共享链接时序图

```mermaid
sequenceDiagram
    autonumber
    actor Guest as 外部访客
    participant ShareUI as share.html / share.js
    participant Ingress as LWT Ingress (/s/, auth=none)
    participant GoSvc as Go ShareHandler & Guard

    Guest->>Ingress: GET /plugins/panorama-360/s/{token}
    Ingress->>GoSvc: 放行匿名请求 -> 返回 share.html
    ShareUI->>Ingress: GET /plugins/panorama-360/s/{token}/meta
    GoSvc-->>ShareUI: 200 {title, projection, requiresPassword: true, unlocked: false}
    ShareUI->>Guest: 渲染口令输入锁屏页
    Guest->>ShareUI: 输入访问密码并提交
    ShareUI->>Ingress: POST /plugins/panorama-360/s/{token}/verify {password}
    alt 密码错误（未超限）
        GoSvc-->>ShareUI: 401 {error:"访问密码错误", remainingAttempts: 4}
    else 密码正确
        GoSvc-->>ShareUI: 200 {unlocked:true, unlockToken} + Set-Cookie (HttpOnly HMAC)
        ShareUI->>Ingress: GET /plugins/panorama-360/s/{token}/image (Cookie + X-Share-Unlock)
        GoSvc-->>ShareUI: 200 image/* 二进制流
        ShareUI->>Guest: createImageBitmap -> WebGL2 360° 拖拽查看
    end
```

### 5.3 共享链接生命周期状态机

```mermaid
stateDiagram-v2
    [*] --> Active : 管理员创建共享 (token + 可选密码/到期时间)
    Active --> Active : 访客访问 (未过期且未撤销) / 修改密码或延长期限
    Active --> Expired : 当前时间 >= expiresAt (惰性判定)
    Active --> Revoked : 管理员手动禁用/删除，或原全景图被删除
    Expired --> Active : 管理员延长 expiresAt 至未来时间
    Expired --> [*] : 管理员删除记录
    Revoked --> [*] : 管理员删除记录
```

### 5.4 公开共享访问裁决判定表 (Decision Table)

| 记录存在且原图未删 | `revoked == false` | 未过期 (`expiresAt == nil \|\| now < expiresAt`) | `hasPassword` | 携带有效解锁凭证 (Cookie 或 `X-Share-Unlock`) | HTTP 状态码与动作 |
| :---: | :---: | :---: | :---: | :---: | :--- |
| ❌ | - | - | - | - | `404 Not Found`（链接不存在或原图已删除） |
| ✅ | ❌ | - | - | - | `410 Gone`（共享链接已被管理员撤销） |
| ✅ | ✅ | ❌ | - | - | `410 Gone`（共享链接已过期） |
| ✅ | ✅ | ✅ | ❌ | - | `200 OK`（直接放行 `meta` 与 `image`） |
| ✅ | ✅ | ✅ | ✅ | ❌ | `meta` 返回 `unlocked:false`；`image` 返回 `401 Unauthorized` |
| ✅ | ✅ | ✅ | ✅ | ✅ | `200 OK`（签名校验通过，放行 `image`） |

---

## 6. 变化点分析、设计模式选型与“删除实验”

| 变化点 | 选用模式 | 职责边界 | 删除实验 |
| :--- | :--- | :--- | :--- |
| **解锁凭证传递差异**（Cookie vs `X-Share-Unlock` Header） | **边界适配器 (Boundary Adapter)** | `ShareAuthAdapter` 统一从 Cookie 或请求头提取并验签 HMAC 令牌 | 若删除，严苛隐私模式下禁用 Cookie 的浏览器在校验密码后仍无法拉取图片流。**保留**。 |
| **共享状态裁决**（正常/加密未解锁/已过期/已撤销） | **状态机 + 判定守卫 (FSM / Guard)** | `ShareGuard.Evaluate(share, now, req)` 单一纯函数输出裁决结果 | 若删除并将 `if expired / if revoked / if password` 散落在 `meta`、`verify`、`image` 3 个 handler 中，极易出现 `meta` 放行但 `image` 漏校验的安全漏洞。**保留**。 |
| **密码哈希算法抽象接口** | **刻意不采用** | 直接在 `internal/share/crypto.go` 中封装固定盐值迭代 SHA-256 + HMAC | **删除实验通过**：当前仅需单一可靠的 stdlib 哈希与签名实现，无需抽象 `PasswordHasherFactory`。**已删除**。 |

---

## 7. 业界方案对比与 ADR 取舍

| 方案 | 优点 | 缺点 | 取舍结论 |
| :--- | :--- | :--- | :--- |
| **A. JWT 无状态共享链接**（把 `itemId` 与过期时间编进 URL） | 无需服务端存储 `shares.json` | **无法中途撤销**、无法在创建后修改密码或统计访问次数 | ❌ 淘汰 |
| **B. 宿主 C# 统一接管 `/s/` 短链** | 可跨插件复用短链前缀 | 违背“零宿主侵入”军规，需重建宿主镜像 | ❌ 淘汰 |
| **C. 插件内双路由 Ingress + `shares.json` 持久化**（推荐） | 支持随时撤销、改密、延期、访问统计；零宿主侵入；5~8 秒热更新 | 需在 `plugin.json` 声明两条前缀路由 | ✅ **采用 (ADR-S1)** |

---

## 8. 契约定义（Manifest / API）

### 8.1 `plugin.json` 双路由 Ingress 增量契约

```json
  "ingress": {
    "enabled": true,
    "scope": "standard",
    "routes": [
      {
        "name": "panorama-share-public",
        "match": { "path": "/s/", "pathType": "Prefix", "aliases": [], "headers": {} },
        "target": { "type": "allocatedPort", "destination": "127.0.0.1:{port}", "stripPrefix": false },
        "security": { "auth": "none" },
        "transport": { "mode": "http_reverse_proxy", "bufferPolicy": "default" }
      },
      {
        "name": "panorama-ui-and-api",
        "match": { "path": "/", "pathType": "Prefix", "aliases": [], "headers": {} },
        "target": { "type": "allocatedPort", "destination": "127.0.0.1:{port}", "stripPrefix": true },
        "security": { "auth": "platform_session" },
        "transport": { "mode": "http_reverse_proxy", "bufferPolicy": "default" }
      }
    ]
  }
```

### 8.2 REST API 契约

- **管理面（需 `platform_session`）**：
  - `GET /api/shares?itemId=` — 查询共享列表（脱敏返回，不含 `passwordHash`）。
  - `POST /api/shares` — Body: `{itemId, password?, expiresInHours?, expiresAt?}` -> `201 ShareLinkDto`（含拼接好的 `sharePath: "/plugins/panorama-360/s/{token}"`）。
  - `PATCH /api/shares/{id}` — Body: `{password?, clearPassword?, expiresAt?, clearExpiry?, revoked?}` -> `200 ShareLinkDto`。
  - `DELETE /api/shares/{id}` — 删除共享链接 -> `200 {"deleted":true}`。
- **访客面（匿名 `auth: "none"`）**：
  - `GET /s/{token}` — 返回独立轻量共享查看页 `share.html`。
  - `GET /s/assets/{file}` — 仅允许白名单只读静态资产（`share.js`, `renderer.js`, `style.css`）。
  - `GET /s/{token}/meta` — 返回 `{title, description, width, height, projection, initialView, hasPassword, unlocked, expiresAt}`（过期/撤销分别返回 `410`）。
  - `POST /s/{token}/verify` — Body: `{password}` -> `200 {unlocked:true, unlockToken}` / `401` / `429`。
  - `GET /s/{token}/image` — 已解锁或无密码时流式返回原图（`Cache-Control: private, no-store`，防止公共缓存绕过后续撤销/过期）。

---

## 9. 分期实施计划、可测验收矩阵与回退点

### 9.1 分期实施计划

| 阶段 | 交付内容 | 回退点 |
| :--- | :--- | :--- |
| **Phase 1：后端共享引擎与单测** | `internal/share/`（`ShareStore`, `ShareGuard`, 加盐哈希 + HMAC + 限流）+ 管理/公开 API + 级联删除 + 单元测试 | 回退 `plugins/panorama-360/` 至上一 Commit，热更新覆盖二进制 |
| **Phase 2：管理端共享弹窗 & 访客端独立查看页** | `ui/index.html`/`app.js` 增加 `🔗 共享` 弹窗；新增 `ui/share.html` + `ui/share.js`（口令锁屏 + 只读 WebGL2 拖拽查看） | 同上，`-HotUpdatePlugin panorama-360` 5~8 秒回退 |
| **Phase 3：双轨浏览器验收** | 在 `10.126.1.60:5271` 实测无密码外链、有密码外链（错密拦截 + 5 次限流 + 正确解锁）、过期拦截、撤销拦截与原图级联删除 | 清理测试外链与测试图即可 |

### 9.2 可测验收矩阵

| 用例 | 场景与输入 | 预期可测结果 |
| :--- | :--- | :--- |
| **SH-01** | 创建无密码永不过期共享 -> 未登录直接访问 `/plugins/panorama-360/s/{token}` | HTTP `200`，直接加载 `360.jpg` 并可 WebGL2 拖拽环视 |
| **SH-02** | 创建带密码共享 -> 未解锁直接请求 `/s/{token}/image` -> 输错密码 5 次 -> 输对密码 | 未解锁返回 `401`；第 6 次错密返回 `429`；正确密码返回 `200` 并成功渲染全景图 |
| **SH-03** | 创建已过期共享（`expiresAt` 设为过去时间）或手动撤销共享 | `/s/{token}/meta` 与 `/image` 均返回 `410 Gone`，前端展示明确失效提示 |
| **SH-04** | 删除关联的 `PanoramaItem` | 关联的 `ShareLink` 自动级联失效/清理，访问外链返回 `404` |
| **SH-05** | 门禁与无越权检查 | `security-gate.cjs --full` 与 `frontend-gate.cjs` 0 违规；未登录访客请求 `/plugins/panorama-360/api/items` 仍被 Ingress 拦截返回 `401` |
