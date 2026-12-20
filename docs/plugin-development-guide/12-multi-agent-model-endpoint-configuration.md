# 12. 多 Agent 模型端点配置（第三方 API 接入）

> **文档标识**：`LWT-GUIDE-PLUGIN-012`
> **所属体系**：[LinuxWebTool 插件开发全景规范与工程指南](./README.md)
> **前置依赖**：[11. 运行时自准备与外部服务集成](./11-runtime-provisioning-and-external-service-integration.md)
> **核心目标**：把一份模型端点配置渲染进 Claude Code / Codex / OpenCode 三种互不兼容的配置文件格式，并避免每条格式各自的静默失败点。
> **实证来源**：`plugins/agents-hub` 的 Provider 能力，2026-12-13 在 Dev 容器用真实网关端到端验收。

---

## 1. 为什么需要这一层

三个编码 Agent 读完全不同的配置，同一份端点要写三遍：

| Agent | 文件 | 格式 | 版本化风险 |
| :--- | :--- | :--- | :--- |
| Claude Code | `~/.claude/settings.json` | JSON，`env` 块 | 变量名随版本增减 |
| Codex | `~/.codex/config.toml` | TOML，`[model_providers.*]` 表 | wire_api 语义 |
| OpenCode | `~/.config/opencode/opencode.json` | JSON，`provider.*` | `npm` 包名决定 SDK |

手工维护三份必然漂移。统一模型 + 三个渲染器是唯一可控形态。

---

## 2. 数据模型：非密钥与密钥分离

```go
type Profile struct {
    ID            string   // 写入各配置的键，限 [A-Za-z0-9_-]
    Label         string
    Kind          string   // "anthropic" | "openai"
    BaseURL       string   // 端点根
    Model         string
    SmallModel    string   // 可选，廉价/后台调用
    ContextWindow int      // 网关自定义模型必填
    Agents        []string // 渲染目标
}
```

**硬性约束**：

1. `Profile` 只存非密钥字段，写进插件自身 `settings.json`。
2. API Key 单独存 `provider-secrets.json`（0600），键为 Provider ID。
3. 三处输出必须脱敏：保存响应、列表接口、预览接口。预览把 Key 替换为 `***`。
4. 空 Key 表示「保留已存值」，不能覆盖成空——否则编辑 profile 会静默丢凭据。

---

## 3. Claude Code 渲染：三个必填点

实测中缺任一项都会失败，且失败信息不直观。

### 3.1 Base URL 必须剥离 `/v1`

CLI 自行拼接 `/v1/messages`。若 base 已含 `/v1`，实际请求变成 `/v1/v1/messages`：

```
post https://gateway.example.com/v1/v1/messages?beta=true failed with status 404
```

```go
// Claude 用根路径，Codex/OpenCode 用完整 base（它们不自动追加版本段）
env["ANTHROPIC_BASE_URL"] = strings.TrimSuffix(strings.TrimRight(p.BaseURL, "/"), "/v1")
```

> 这是一个容易在「配置看起来正确」的情况下踩到的坑：UI 里填 `https://host/v1` 是符合直觉的，但只有 Claude 需要剥掉。

### 3.2 必须显式声明模型 id

CLI 会按上下文能力给模型名追加后缀：

```
[claude-code:unrecognized_model] {"model":"stable-code-latest[1m]"}
There's an issue with the selected model (stable-code-latest[1m]).
```

网关只认裸名，于是 404。显式写 `ANTHROPIC_MODEL` 可锁定：

```go
env["ANTHROPIC_MODEL"] = p.Model  // 不带 [1m] 等后缀
```

### 3.3 必须声明上下文窗口

Claude Code 不认识自定义模型 id，会拒绝请求：

```
Claude Code doesn't recognize the model "stable-code-latest", so it assumes
a context window of 1m tokens. Update Claude Code, or see .../model-config
```

官方解法（`code.claude.com/docs/en/model-config`）：

```json
{ "env": { "CLAUDE_CODE_CONTEXT_WINDOW": "1000000" } }
```

或按模型 id 精确声明 `modelSettings.<id>.contextWindow`。插件采用前者，显式成 profile 的 `contextWindow` 字段。

### 3.4 完整的 Claude 渲染结果

```json
{
  "env": {
    "ANTHROPIC_BASE_URL": "https://gateway.example.com",
    "ANTHROPIC_AUTH_TOKEN": "***",
    "ANTHROPIC_MODEL": "stable-code-latest",
    "ANTHROPIC_DEFAULT_OPUS_MODEL": "stable-code-latest",
    "ANTHROPIC_DEFAULT_SONNET_MODEL": "stable-code-latest",
    "ANTHROPIC_DEFAULT_HAIKU_MODEL": "stable-code-latest",
    "ANTHROPIC_DEFAULT_FABLE_MODEL": "stable-code-latest",
    "CLAUDE_CODE_CONTEXT_WINDOW": "1000000",
    "CLAUDE_CODE_SUBAGENT_MODEL": "stable-code-latest"
  }
}
```

写入时删除遗留的 `ANTHROPIC_API_KEY`，避免与 `AUTH_TOKEN` 冲突。

---

## 4. Codex 渲染：文本级 TOML 合并

Codex 只吃 OpenAI wire 格式。Anthropic 协议网关需依赖其提供的 OpenAI 兼容面：

```toml
[model_providers.test-gateway]
name = "测试网关"
base_url = "https://gateway.example.com"
wire_api = "chat"          # anthropic → chat，openai → responses
env_key = "OPENAI_API_KEY"
```

**为什么不用 TOML 库**：`config.toml` 里混着运营者手写的表。全量解析再序列化会重排、重格式化，甚至丢弃注释。改为按表名定位、只替换该表块：

```go
// 找到 "[model_providers.<id>]" 起始行，到下一个顶层 '[' 之前
// 用新块替换，其余字节保持原样
```

| 要点 | 说明 |
| :--- | :--- |
| 表头必须精确匹配 | `strings.TrimSpace(line) == "[model_providers."+id+"]"` |
| 结束判定 | 下一个以 `[` 开头（不包括 `[[`）的顶层行 |
| 不存在则追加 | 保持一个空行分隔 |
| 幂等 | 重复渲染不产生重复表 |

**未实测项**：Anthropic 网关是否提供 `/v1/chat/completions`。若不提供，Codex 会失败且报错含糊。生产使用前应单独跑一次。

---

## 5. OpenCode 渲染：JSON 合并 + 注释容忍

```json
{
  "$schema": "https://opencode.ai/config.json",
  "provider": {
    "test-gateway": {
      "npm": "@ai-sdk/anthropic",
      "options": {
        "baseURL": "https://gateway.example.com/v1",
        "apiKey": "***"
      },
      "models": { "stable-code-latest": { "name": "stable-code-latest" } }
    }
  }
}
```

| 要点 | 说明 |
| :--- | :--- |
| `npm` 由 `kind` 决定 | anthropic → `@ai-sdk/anthropic`；openai → `@ai-sdk/openai-compatible` |
| `baseURL` 保留 `/v1` | 与 Claude 相反，SDK 不自动追加 |
| 合并而非替换 | 保留 `$schema` 与其他 provider |
| 容忍 `//` 注释 | 解析前剥离整行注释，否则 `json.Unmarshal` 直接失败 |

---

## 6. 写入策略：增量合并 + 原子替换

```text
PROCESS Render(agent, profile, apiKey):
   existing ← READ(target)            // 不存在则为空
   content  ← 按 agent 合并 existing 与 profile
   IF content CONTAINS credential:
       仅当 apiKey 非空才写入该字段
   RETURN content

PROCESS Activate(profile):
   ASSERT allowWrites AND confirm
   FOR agent IN profile.agents:
      existing, path ← ReadTarget(agent)
      content ← Render(agent, profile, key, existing)
      ATOMIC_WRITE(path, content)     // 同目录临时文件 + rename，0600
   IF 至少写入一个文件:
      SET activeProvider = profile.ID
```

**关键取舍**：

- **不回滚**：删除 provider 只删 profile 与密钥，不还原已写入的 Agent 配置。否则会连带删掉用户手写内容。
- **失败不静默**：全部失败时 job 判 `failed` 并附逐 agent 原因；部分成功时如实返回 `applied` 与 `failures`。
- **只在有实际写入时才置 active**：避免 UI 声称「已激活」但磁盘没变。

---

## 7. 预览必须脱敏

`POST /providers/{id}/preview` 返回将要写入的内容。内容含密钥，因此渲染后统一替换：

```go
func maskSecret(text, secret string) string {
	if secret == "" { return text }
	return strings.ReplaceAll(text, secret, "***")
}
```

验证方式（测试断言）：

```go
if strings.Contains(raw, apiKey) { t.Fatal("preview leaked the key") }
if !strings.Contains(raw, "***") { t.Error("no mask marker") }
```

---

## 8. 凭据卫生

| 环节 | 做法 |
| :--- | :--- |
| profile 存储 | 插件 `settings.json`，不含 Key |
| Key 存储 | `provider-secrets.json`，0600，按 Provider ID 键 |
| 传输 | 只在 `PUT /providers/{id}` 请求体出现一次 |
| 回显 | 保存响应、列表、预览一律不回显 |
| 测试夹具 | 用 `provider-key-for-test` 这类不含 `sk-` 的值，避免触发仓库门禁 |
| 验收脚本 | 从 `env/.env.dev.70` 读变量注入环境，脚本本身不写死密钥 |
| 文档 | 域名用 `example.com`，Key 用占位符 |

**仓库门禁的两类拦截**（实测）：

1. `SEC-OPENAI-KEY`：测试夹具写成 `sk-...` 会被判为真实 Key。改用不含该模式的值。
2. `SEC-KNOWN-LEAKS`：真实网关域名出现在文档会被拦截。用 `gateway.example.com`。

---

## 9. 验收清单

| 编号 | 检查 | 判定 |
| :--- | :--- | :--- |
| P1 | 保存 Provider | 200；响应不含 Key |
| P2 | 列表 | 返回 `hasKey: true`，无 Key 原文 |
| P3 | 预览 | 出现 `***`，无 Key 原文 |
| P4 | 激活（无 `allowWrites`） | 403 |
| P5 | 激活（无 `confirm`） | 400 |
| P6 | 激活成功 | job `succeeded`，逐 agent 列出写入路径 |
| P7 | Claude 实际调用 | `stop_reason=end_turn`，`modelUsage` 含目标模型 |
| P8 | 增量合并 | 已存在的手写配置项在写入后仍在 |
| P9 | 重复渲染 | 不产生重复的 TOML 表 / JSON 键 |
| P10 | 凭据门禁 | `node .githooks/security-gate.cjs --full` 通过 |

---

## 10. 常见故障速查

| 症状 | 根因 | 修复 |
| :--- | :--- | :--- |
| 404，路径含 `/v1/v1/` | Base URL 已含版本段 | Claude 渲染时剥离 `/v1` |
| 模型名带 `[1m]` 被拒 | 只设了 tier 变量 | 设 `ANTHROPIC_MODEL` |
| `unrecognized_model` + 拒绝请求 | 未声明上下文窗口 | 设 `CLAUDE_CODE_CONTEXT_WINDOW` |
| Codex 报 wire 格式错误 | 网关不支持 OpenAI 兼容面 | 换 `wire_api` 或改用支持的网关 |
| OpenCode 解析失败 | 配置文件含 `//` 注释 | 解析前剥离注释 |
| 编辑 profile 后 Key 失效 | 空 Key 覆盖了旧值 | 空值视为「保持不变」 |
| 预览页出现明文 Key | 未脱敏 | 渲染后替换为 `***` |
| 门禁报 `SEC-OPENAI-KEY` | 夹具用了 `sk-` 前缀 | 改用中性字符串 |

---

## 11. 端到端验证记录

Dev 容器，Anthropic 兼容网关：

```
PUT  /providers/test-gateway          → 200，响应不含 Key
POST /providers/test-gateway/preview  → 200，Key 显示 ***

POST /providers/test-gateway/activate → 202
  job succeeded: applied = [
    /root/.claude/settings.json,
    /root/.codex/config.toml,
    /root/.config/opencode/opencode.json
  ]

claude -p "Reply with exactly: CONFIG_OK"
  → stop_reason: end_turn
    output_tokens: 4
    modelUsage: ["stable-code-latest"]
```

三个配置文件的实际内容均与第 3–5 节一致。

---

## 12. 落地模板

```
plugins/<id>/internal/provider/
├── provider.go        # Profile 模型、Normalize、Render（三格式）、ReadTarget/WriteTarget
└── provider_test.go   # 合并、幂等、脱敏、URL 版本段、contextWindow
plugins/<id>/internal/hub/
└── providers.go       # REST 端点、预览脱敏、激活任务
```

`Render` 的函数签名建议固定为：

```go
func Render(agent string, profile Profile, apiKey string, existing []byte) ([]byte, error)
```

`existing` 传入空切片即「新建」。这样合并逻辑与文件读写解耦，天然可测。
