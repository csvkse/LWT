# 通用AI助手执行故障复盘与改进计划

## 结论与样本

2026-12-27 通过 SSH 只读核对 pfd70 容器 ID 与当前主机名，读取 ui-assistant 数据卷 state 下的 audit/audit.jsonl 与 transcript.jsonl。仅保留聚合结果，时间为北京时间。未核对线上二进制与工作区版本的一致性，源码分析以工作区为准。

12 月 17 日 00:54 至 27 日 20:30 共 170 条审计事件。129 条 ok，17 条 denied（会话关闭 10、断开 1、策略 6），6 条 timeout，18 条 error（策略 6、模型提供方 5、上限 3、内部错误 2、取消 1、引用过期 1）。会话生命周期、模型请求与工具执行混记，不能用 129/170 估算用户任务成功率。转录还含快照和用量事件，不能直接计为轮次。

## 最新失败的时间线与证据边界

27 日仅见同一会话、同一客户端的 6 条审计。20:27:45 只读模式拒绝 R1 导航到系统页。之后依次请求 api.get、ui.get_route、ui.get_route、api.get、ui.snapshot，均以 TOOL_TIMEOUT 结束。单次 30005–30010 毫秒，合计约 150 秒。20:30:26 有模型回复，期间没有成功的工具结果。此前另有一次路由读取超时。

- 导航拒绝符合权限设计。模型仍能选择不可用动作，浪费一次调用。读取系统状态应优先推荐已有 system.status 操作，保留只读默认值。
- plugins/ui-assistant/internal/agent/agent.go 登记 pending 后广播 tool_request，等待浏览器回传。server/server.go 接收 tool-results。前端 app/assistant/registry.js 的 ui.get_route 同步读取页面信息，无需访问系统 API。连它也耗尽相同预算，优先检查共享的 SSE 分发、页面事件处理和结果回传。模型已产出调用，单独调大模型或系统接口超时无法解释该现象。
- 现有记录只能确认服务端等待到期。缺少浏览器收件、执行结束和 POST 响应的关联证据，无法区分代理缓冲、页面挂起、事件解析失败、请求被拒或响应丢失。先前的策略拒绝也不能证明引发了断流。
- 可确认的放大因素是连续超时后仍逐个等待。工作区 transport.js 还存在独立误报，原先成功执行后忽略回传失败，并且未向面板分发工具开始事件。本次补齐开始事件，回传未确认时显示风险提示，禁止自动重做。用模拟 409 复现并回归，不能据此推断现场返回过 409。

## 设计评审结论

**先让每次调用的去向可查，再做限流和恢复。** 原计划把会话状态、工具是否执行、结果是否送达混在一起。仅凭超时重试可能重复写入，仅凭 HTTP 成功也无法判断业务成功。以下设计为待实施建议。已完成的前端改动仅覆盖开始事件和成功执行后回传未确认的提示。

| 源码证据 | 缺口与决策 | 验收 |
|---|---|---|
| internal/session/session.go 的 Subscribe 为每个订阅者分配 256 个事件槽，broadcastLocked 在满队列时直接丢弃 | 广播返回不能证明浏览器收件。记录目标订阅者是否入队，关键事件投递失败时立即结束本次等待 | T1 |
| internal/agent/agent.go 的 SubmitToolResult 校验租约、写入通道并删除 pending，超时与取消会在锁内复查通道 | 已完成与未知调用可能返回同类错误。保留现有竞态保护，增加有界回执记录 | T2、T3 |
| internal/server/server.go 接受结果后返回 HTTP 202 和 accepted=true | 仅代表接收结果。前端当前只检查请求 ok，失败结果和策略拒绝的回传也需统一检查 | T2 |
| internal/agent/agent.go 可经 LocalMCP 直接执行，浏览器另有 registry.js 和 backend.js | 浏览器断路不能阻断本地 MCP，也不能在失败后自动改走另一条权限路径 | T4 |
| internal/policy/catalog.go 要求 api.get 提供 path，backend.js 允许 operation | 从同一目录发布模型可用参数和前端映射，保留旧 path 和双端校验 | T5 |

### 组件与职责

沿用[原架构第 7 节](frontend-ui-assistant-plugin-feasibility-and-architecture-plan.md)的 Mermaid C4 组件图、自动编号时序图与状态图。图中使用当前 SSE 下行与 HTTP 上行，旧稿的 WebSocket 握手不作为实现依据。以下名称表示职责，均可在现有模块内实现。

```mermaid
C4Component
    title 通用AI助手调用链与信任边界（目标）
    Container_Boundary(browser, "浏览器") {
        Component(panel, "助手面板", "ESM", "显示执行结果与回传状态")
        Component(transport, "传输适配器", "EventSource / HTTP", "校验事件、控制权与结果回执")
        Component(tools, "浏览器工具适配器", "registry.js / backend.js", "页面动作与白名单 API")
    }
    Container_Boundary(plugin, "ui-assistant 插件") {
        Component(server, "会话接口", "Go", "租约、订阅与回执查询")
        Component(engine, "执行引擎", "Go", "调用状态、超时与审计")
        Component(policy, "策略与审批", "policy / hitl", "风险、授权与恢复条件")
        Component(local, "本地 MCP 适配器", "LocalMCP", "按已批准参数执行")
    }
    Rel(server, transport, "经宿主 Ingress 下发事件", "SSE")
    Rel(transport, server, "经宿主 Ingress 回传结果", "HTTP POST")
    Rel(transport, tools, "执行一次")
    Rel(transport, panel, "更新工具卡片")
    Rel(server, engine, "提交结果")
    Rel(engine, server, "分发浏览器调用")
    Rel(engine, policy, "校验工具与审批")
    Rel(engine, local, "调用本地工具")
```

**适配器**只做协议转换。浏览器工具复用现有 execute，Go 本地 MCP 复用 CallTool。统一约定输入包含调用标识、已验证参数、剩余预算和取消信号，输出分开记录业务结果、交付状态和错误来源。适配器不能自行提权、重试或切换执行位置。

**策略**由引擎按工具描述和会话选择。先按来源选执行路径，再校验模式、风险、审批绑定和参数，最后计算超时及恢复动作。未知工具默认拒绝。动态 MCP 维持现有风险映射。只读模式优先暴露 system.status，隐藏不可用导航。审批期间不启动工具计时，控制权或参数变化后重新校验。策略用纯函数和表驱动测试即可，无需新增框架。

### 三类状态独立维护

| 范围 | 唯一决策方 | 约束 |
|---|---|---|
| 会话 | Go Session.Transition 与 CanTransition | 继续使用 PLANNING、AWAITING_APPROVAL、EXECUTING_TOOL 等原状态。单次超时不直接关闭会话 |
| 单次浏览器调用 | Go 引擎按调用标识裁决 | 下图为新增的内部状态。终态只写一次，迟到结果只记审计。ACCEPTED 可携带业务失败 |
| 浏览器连接与展示 | SSE 连接管理器、面板 | 连接恢复只代表通道可用。面板保留本地执行结果和回执状态，未确认时标明操作可能已生效 |

```mermaid
stateDiagram-v2
    [*] --> PENDING: 已授权并登记
    PENDING --> UNDELIVERED: 无目标订阅或队列满
    PENDING --> QUEUED: 控制端入队
    QUEUED --> RECEIVED: 可选收件通知
    QUEUED --> ACCEPTED: 结果先到或旧客户端
    RECEIVED --> ACCEPTED: 结果通过校验
    QUEUED --> EXPIRED: 到期
    RECEIVED --> EXPIRED: 到期
    PENDING --> CANCELLED: 撤销
    QUEUED --> CANCELLED: 撤销或接管
    RECEIVED --> CANCELLED: 撤销或接管
    UNDELIVERED --> [*]
    ACCEPTED --> [*]
    EXPIRED --> [*]
    CANCELLED --> [*]
```

入队与状态提交必须同步，避免结果先到后被覆盖。当前订阅是广播，实施前先绑定控制端和连接代次，旁观订阅只能收到脱敏展示事件。接管时撤销旧代次，拒绝旧结果，正在执行的副作用仍需核对。取消、到期和结果竞争时沿用锁内复查，已接收结果优先。取消信号不保证外部操作回滚。

### 回执丢失时如何恢复

```mermaid
sequenceDiagram
    autonumber
    participant E as Go 引擎
    participant S as 会话接口
    participant B as 浏览器传输层
    participant T as 工具适配器
    E->>S: 登记并投递 tool_request
    alt 控制端不可投递
        S-->>E: UNDELIVERED
    else 入队成功
        S-->>B: SSE tool_request
        B->>B: 校验代次、调用标识与审批
        B->>T: 执行一次
        T-->>B: 业务成功或失败
        B->>S: POST tool-results
        S->>E: 校验租约并原子接收
        alt 收到有效回执
            S-->>B: 202 accepted=true
        else 响应丢失或不完整
            B->>S: 按调用标识查询回执
            S-->>B: 已接收、待处理或未知
            B->>B: 更新卡片，禁止重做动作
        end
    end
```

- **兼容与去重**。保留现有 tool-results 路径，新增能力协商与只读回执查询。新端使用 sessionId、服务端生成的 turnId、callId 和控制代次关联。旧端维持当前流程，缺少回执查询能力时显示未确认。浏览器执行前登记调用，重复事件不得再次执行。服务端相同标识与相同结果摘要返回原回执，内容冲突拒绝并审计。查询和重送均需重新校验身份、租约及会话归属。
- **保留边界**。建议每会话最多保留 256 条终态回执、最长 10 分钟，仅存标识、摘要、状态和时间。活动调用独立保存。缓存淘汰、刷新或进程重启后无法确认的写操作交由用户核对。首版仅查询，不自动重送。该方案不承诺跨进程恰好执行一次。
- **超时策略**。服务端用单调时钟控制总预算，浏览器按剩余预算预留回传时间，禁止每层重新获得完整 30 秒。建议初始预留 2 秒，依据实测回传 P95 校准。同一会话与控制代次内，单轮连续两次浏览器投递失败或等待到期后，打开会话级断路器，拒绝本轮后续浏览器调用，包括同批剩余项，返回部分结果。已确认回传清零。策略拒绝、主动取消、模型失败、本地 MCP 错误不计入。写操作结果不明时首次即暂停相关动作。
- **恢复策略**。断路状态跨轮次保留到主动恢复或连接重建，经当前租约重新验证后仅允许一个 ui.get_route 探测，建议上限 5 秒。成功且回传确认后放行新请求，失败保持暂停。探测不能恢复旧写命令。模型无法覆盖此规则。

## 从需求到运维的交付计划

| 阶段 | 交付和放行条件 |
|---|---|
| P0 需求与基线 | 按轮次定义成功、部分完成、取消、策略阻断、技术失败。先采集正常与故障样本，不用 170 条事件代替任务基线 |
| P0 诊断 | 关联入队、丢弃、收件、执行开始与结束、POST 状态、服务端匹配。浏览器保留有界诊断记录，日志不含原始参数、页面内容、令牌和工具结果。收件证据缺失标为未知 |
| P0 契约与实现 | 先冻结事件样例、错误码和新旧客户端矩阵，再按 T1 至 T4 写失败测试。先上线兼容服务端，再启用前端回执和断路策略，独立开关可关闭新增行为 |
| P1 能力治理 | 做 T5。历史 12 次策略事件涉及导航 5、API 读取 6、MCP 1。另对 STALE_REF 刷新快照并重新确认目标，LIMIT_REACHED 返回进度，INTERNAL_ERROR 补充 HTTP 分类。早期 5 次 PROVIDER_ERROR 按鉴权、限流、网络和格式分流，只有允许重试且无副作用时遵循 Retry-After |
| P2 运营评估 | 按版本比较等长窗口的未确认率、连续超时次数和等待 P95，同时列样本量。未确认率以已执行且截止时仍未获回执的浏览器调用数除以已执行且到达观察截止点的浏览器调用数。零分母记无样本。调用标识只用于日志关联，不作为指标标签 |

优先使用现有 Go context、通道、审计 JSONL、原生 EventSource、AbortController、Node VM 和浏览器验收。参考 [OpenTelemetry 追踪事件](https://opentelemetry.io/docs/concepts/signals/traces/)表达单次调用的阶段，参考 [Circuit Breaker](https://learn.microsoft.com/azure/architecture/patterns/circuit-breaker)设计半开探测。现阶段无需引入追踪 SDK、状态机库或通用重试中间件。若后续需要跨进程恢复，再评估持久化回执与目标系统幂等支持。

### 验证矩阵

| 编号 | 故障注入或场景 | 必须观察到的结果 |
|---|---|---|
| T1 | Go 测试填满控制端 256 个槽，另有空闲旁观者。再测无订阅、入队后断流 | 前两种立即报告不可投递，旁观者不执行。断流未收到结果按到期处理，不能误报已执行 |
| T2 | 模拟 202 携带业务失败、空响应、409、接收后丢响应、重复事件、摘要冲突 | 业务结果与回执分别展示，同一调用只执行一次。合法查询可恢复已收状态，冲突不覆盖原结果 |
| T3 | Go 并发测试让结果、取消、超时、接管交错，加入过期审批和重启 | 每个调用只有一个终态，无残留 pending，旧控制端不得提交。重启后不重放写入 |
| T4 | 复现现场五次调用，模拟后台标签页、断流、重连和探测失败 | 两次连续超时后第三次业务调用不下发。按现场预算等待约 60 秒以内加调度开销。本地 MCP 独立受策略控制，恢复仅一次只读探测 |
| T5 | 新旧前后端交叉组合，检查 operation、旧 path、未知路径、只读导航、变更参数后的审批 | 合法旧请求仍可用，无权限扩大。桌面和窄屏均能看到工具开始、失败和未确认状态，无未捕获异常 |

### 发布、回退与完成定义

1. 离线复用 tests/frontend/assistant-mvp.test.mjs、Go session/agent/server 测试及竞态检查。按项目远端优先门禁验证构建。已有模拟 409 只覆盖 T2 的一个分支，其余场景均待验证。
2. 在隔离开发环境执行故障注入。另获授权后才在 pfd70 灰度，按变更范围使用插件热更新和主站静态同步。保留旧插件包、前端资源及配置版本。用 ASST 和 UI-03 核对悬浮入口、插件中心、工作台与 Agent 列表。
3. 出现重复副作用、越权、终态冲突或正常调用无法完成时立即停止放量。暂停新调用，核对在途写入，关闭新策略，先恢复兼容前端再回退插件。保留脱敏审计，回退软件无法撤销外部副作用。
4. T1 至 T5 通过、灰度与回退有记录后才标记设计落地。只有重现对应断点并证明修复前后差异，才能关闭现场根因调查。无法重现时保留未决项与采样计划。
