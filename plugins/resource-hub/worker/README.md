# Resource Hub 的 AO 工作进程

独立 Linux 服务，Python 3.10+ 标准库。使用模板和纯文本 Skill，输入为 UTF-8 文本。不安装市场包，不运行 Skill 脚本，不访问 Hub 数据库。样例配置不会自动启用。

## 准备

1. 在独立受限服务环境中预装并验证 agent-orchestration 和批准的 profile。优先用无工具的文本模型 HTTP profile。禁用自动切换、额外 MCP、自动工具与外部顾问。只放行批准的模型网关，使用专用 HOME、AO 状态目录和最小权限凭据。不得挂载宿主 HOME、Hub 数据卷、Docker 接口或宿主密钥。模型调用的费用上限由网关执行。
2. 将 worker.py、config.example.json、SKILL.md、video.txt 部署至只读目录，将配置副本命名为 config.json。更换其中 agentctl 的绝对路径及 profiles 中的示例 ID。技能和模板必须是配置目录内审核过的独立 UTF-8 文本，单文件最多 64 KiB。引用材料预先合并到同一快照。文件改变后重新审核、升版本并用 `sha256sum SKILL.md video.txt` 更新对应 sha256。
3. 模板采用 Python string.Template，变量为 `${language}`（默认 zh-CN）、`${maxPoints}`（默认 5，1–50），字面美元符写成 `$$`。worker 在启动时校验摘要并冻结内容，在运行时依次拼入指令、渲染后的模板、固定输出约束和 JSON 编码的原稿。本地模板无需 AO 全局模板库。修改配置或撤销授权时先停用来源，停止已有任务，重启服务并复核来源。revision 覆盖配置及所引用文件摘要，外部 AO profile 若更换模型应更换 profile ID。
4. 仅向 Hub 共享专用 Unix 套接字目录。服务使用 umask 077，Hub 与 worker 需具备匹配的文件系统身份。套接字即访问授权，不要向公网或其他进程转发。由进程管理器创建运行目录并在服务完全退出后清理旧套接字。隔离网络、限制内存、临时磁盘、进程数和清理整组进程由部署环境负责。AO 运行记录可能包含原稿，配置独立访问控制及保留期限。

## 启动与验证

在服务环境执行下列命令，使用已创建的私有运行目录。

```sh
python3 -IB /opt/resource-hub-worker/worker.py /opt/resource-hub-worker/config.json /run/resource-hub-agent/worker.sock
```

在 Hub 环境执行只读探测。

```sh
curl --unix-socket /run/resource-hub-agent/worker.sock http://localhost/capabilities
```

该探测仅确认配置装载和通道连通。Hub 的 agent.json 中 socket 指向同一套接字。配置管理员后，选择探测返回的 profile、Skill 和模板，在 Hub 预览后手动提交一份获准外发的短稿，核对摘要、引用及模型。建议先在测试环境使用无敏感信息的样本。

## 协议与限制

- GET /capabilities 返回 profiles、skills、templates、specialists 和 revision。POST /run 必须提交 id、revision、profile、skills、promptTemplate、promptVars、text、timeoutSeconds，支持 1–8 个不同的纯指令 Skill。请求体上限 8 MiB，原稿上限 1 MiB，超时 1–3600 秒。每个实例一次执行一个任务，忙时返回 409。
- AO 使用 run --no-advisor --full，读取成功回执中的 text JSON、runId 和 observedModel。模型未知时标记 unknown。响应最多 2 MiB，含 summary、chapters、runId、model。章节引用原文短句、非空行序号（从 1 起），有明确时间时附毫秒起止。Hub 负责进一步校对证据、文件登记和去重。
- POST /cancel/{id} 停止本地 AO 进程组。断开 HTTP 连接不会主动取消。超时、取消或服务意外退出时远端计费可能仍在继续，重试前应核对网关记录。若使用自行创建独立会话的 CLI，需由外部管理器额外回收其子进程。未配置运行隔离时保持功能关闭。
- 从仓库根执行 `python3 -IB -m unittest discover -s plugins/resource-hub/worker`。测试使用临时 Unix 套接字和模拟 AO，不需要密钥或网络。

## 可选的审批目录与 AO 扩展

在 config.json 合并所需字段。示例 ID 和摘要均需换成目标环境审核值，不启用的字段可省略。

```json
{
  "approvedDir": "/mnt/approved-skills",
  "profiles": ["approved-text-agent", "approved-review-agent"],
  "aoTemplates": {"archive/notes@20270101-001": "0123456789abcdef"},
  "aoVariables": {"archive/notes@20270101-001": ["language", "maxPoints"]},
  "specialists": ["@archive", "general/planner-specialist"]
}
```

- 只读挂载 Hub 批准目录本身，不暴露 Hub 数据卷其他部分。目录布局为 `<id>@<小写 SHA-256 前 16 位>/SKILL.md`。请求和能力探测会重新读取，跳过软链、超限文件及摘要不符的条目。新增或撤下有效条目会改变 revision，排队中的旧请求需重新预览。已开始的任务使用冻结文本。
- aoTemplates 指向 AO 提示词库中的固定版本。以服务账号运行 `python3 -IB /opt/agent-orchestration/scripts/agentctl.py prompts render --id archive/notes@20270101-001 --view full --var language=zh-CN --var maxPoints=5 --budget 8192`，取 prompts 数组唯一一项的 sha256。只接受单模板，无依赖展开、冲突或截断。worker 调用同一命令校验并注入 markdown 一次。aoVariables 为每个模板指定可传入的已声明变量，缺省传两项，无变量模板配置空数组。模板库和专家库应只读部署。
- POST /run 可指定 `"specialists":["@archive"]` 和 `"reviewProfile":"approved-review-agent"`。专家引用通过 AO 的 --specialist 在同次调用内合并职责。执行前需在隔离环境用 specialists resolve 审核实际展开项，禁止会开启工具、其他模型、自动外发、写入或不兼容输出格式的专家配置。调整外部专家定义时同步更新配置版本，例如更改 config.json 中的自定义 policyVersion。
- 原稿按非空行组成约 96 KiB 的片段，过长单行分片后保留原段号。指定复核 profile 时，主模型和复核模型均会收到每段原稿，复核模型还会收到草稿。每段最终引文必须出现在对应原文行。服务按顺序拼接摘要、恢复全局段号，保留绝对时间码。此方式不额外调用模型做全局压缩。条数限制按片段应用，超时预算与输出大小限制按整个任务应用。
- runId、model 为末段主执行记录，reviewRunId 为末段复核记录。usage 对所有片段及复核累计 inputTokens、outputTokens 和 costUsd。某项在任一个回执缺失时不报告该项。费用来自 AO，可能包含估算，实际扣费以网关记录为准。失败任务请核对 AO 记录后再决定是否重新执行。
