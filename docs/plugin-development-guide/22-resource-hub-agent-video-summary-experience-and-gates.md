# 22. 资源 Hub Agent 智能源、视频采集与元信息归档经验书与门禁

> 本文档沉淀 `plugins/resource-hub` 新增「Agent 智能源」与三站视频（B站 / 抖音 / YouTube）采集、AI 网关总结归档的架构契约、ProdForDev 71 真机联调踩坑根治与自动化门禁（`RHUB-AGENT-GATE-01~05`）。

---

## 一、分析与处理流程

1. **安全边界先行（默认关闭 + 进程/网络隔离）**：
   - 主插件 `resource-hub` 默认不启用 Agent 能力，仅当 `{stateDir}/agent.json`（`0600`）存在且校验通过宿主管理员会话（`X-LWT-Auth-User` + `X-LWT-Internal-Secret` 常量时间比对）后才激活。
   - 模型调用（`worker/worker.py`）与视频采集（`worker/collector.py`）均作为独立进程运行，通过 Unix Domain Socket 通信，严禁把模型凭据或站点 Cookie 暴露给前端或主插件。
2. **先采集后归档、先预览后提交**：
   - `POST /api/v1/agent-collect` 仅负责规范化单条视频 URL、提取字幕/转写与视频元信息并登记入库，不自动触发付费模型。
   - 归档任务必须走 `POST /api/v1/agent-sources/{id}/preview` -> 绑定 `snapshot` -> `POST /api/v1/agent-jobs` 幂等提交，防止原稿篡改与重复计费。
3. **真机联调闭环（ProdForDev 71 + 本机 AI 网关）**：
   - 通过 `ai-gateway`（`127.0.0.1:18096/v1`）创建专用客户端密钥并接入 `agent-orchestration`（`api-stable-code` -> 实测 `deepseek-v4.1-flash-1214`），先 `agentctl.py verify --level l0` 探活，再跑通真实 B 站视频（`BV1oaCUzoEfo`）全链路。

---

## 二、核心架构与契约设计

- **视频采集器（`plugins/resource-hub/worker/collector.py`）**：
  - 单次 `yt-dlp --simulate --print "%(duration)s\n%(title)s\n%(uploader)s"` 同时获取时长与视频元信息（`title`、`uploader`、`durationSeconds`）。
  - 字幕语言表优先包含 B 站 AI 字幕 `ai-zh`（`("ai-zh", "zh-Hans", "zh-CN", "zh", "zh-Hant", "en", "en-US")`）。
  - 支持可选 `cookiesFile`（严格校验绝对路径、非软链、常规文件，`0600` 权限）；出口策略默认 fail-closed（`EGRESS_NOT_CONFIGURED`），仅在显式配置 `egress: "isolated-allowlist-proxy"` 或 `egress: "direct"` 时放行。
- **独立执行器（`plugins/resource-hub/worker/worker.py`）**：
  - 经 `agentctl.py run --no-advisor --full` 调用受控模型 Profile，强制 JSON 输出结构与引文防幻觉校验。
- **元信息归档（`agent_collect.go` + `agent_queue.go`）**：
  - `StoredFile` 记录视频标题（`Title`）、作者与时长（`Edition`）、规范化视频地址（`DetailURL`）。
  - 归档产物 `manifest.json` 写入 `videoURL`、`videoTitle`、`videoMeta`；`summary.md` 顶部自动生成标准元信息头（`# <视频名称>`、视频地址、视频信息、生成模型、归档时间），且 `summarySHA256` 基于最终文件内容计算。

---

## 三、本次真实踩坑与根治解法

| # | 真实故障现象 | 根因 | 根治解法 |
|---|---|---|---|
| 1 | 真实模型返回 502 `INVALID_RESULT` | LLM 输出 JSON 常带 ` ```json ... ``` ` 代码块包裹，且末尾章节常省略 `endMs` | `worker.py` `parse_result()` 剥离单块 Markdown 代码围栏，并允许 `startMs` 存在时 `endMs` 可选（存在时仍校验 `start < end`） |
| 2 | 60 行 B 站真实字幕总结返回 502 `INVALID_EVIDENCE` | LLM 产出的 17 条 `evidence` 100% 为原稿逐字原文，但心算 60 行行号存在漂移（第 59 行报成第 45 行） | `worker.py` `summarize()` 在上报行未命中时，对当前分块原稿做精确逐字匹配并自动校准为最近真实行号；若原稿完全不存在该引文仍严格抛出 `502 INVALID_EVIDENCE` 拦截幻觉 |
| 3 | B 站视频匿名抓不到字幕、且 `ai-zh` 被忽略 | B 站 AI 字幕需登录态 Cookie 且语言码为 `ai-zh` | `collector.py` 增加 `ai-zh` 与受控 `cookiesFile`（绝对路径 + 防软链 + `0600`）支持 |
| 4 | 归档 `summary.md` 缺少视频标题与原链接 | `collector.py` 未透传 `title`/`uploader`/`durationSeconds`，`agent_queue.go` 未写元信息头 | 全链路透传 `title`/`uploader`/`durationSeconds` 至 `StoredFile`、`manifest.json` 与 `summary.md` 顶部头 |

---

## 四、自动化门禁与验收清单

已写入 `scripts/verify-ui-and-agent-contracts.mjs` `[17]` 组：

- `RHUB-AGENT-GATE-01`：`collector.py` 支持 `ai-zh`、`cookiesFile` 路径守卫、默认 `EGRESS_NOT_CONFIGURED` 与视频元信息采集。
- `RHUB-AGENT-GATE-02`：`worker.py` 支持代码块剥离、可选 `endMs`、原稿逐字引文行号对齐与 `INVALID_EVIDENCE` 零幻觉拦截。
- `RHUB-AGENT-GATE-03`：`agent_collect.go` 与 `agent_queue.go` 透传视频元信息至 `StoredFile`、`manifest.json` 与 `summary.md` 头。
- `RHUB-AGENT-GATE-04`：`agent.go` 强制宿主管理员会话与常量时间内部密钥校验且默认关闭。
- `RHUB-AGENT-GATE-05`：第 22 册经验书存在、四段式完整并已在 `docs/plugin-development-guide/README.md` 登记。
