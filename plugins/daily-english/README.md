# daily-english · 每日英语学习计划插件

常驻 Go 微服务插件（`Resident` + `Http` + `subpath_proxy` + `platform_session`），自带纯原生 ESM 控制台 UI。每天按用户时区定时或手动生成一篇分级英语短文（`A2` / `B1`），服务端确定性计算生词比例，提供听力单选、完形填空、阅读理解（单选/简答）并由服务端判分、存档回顾与洗牌重测；语音优先通过宿主互调网关调用受信任的 `local-tts` 插件生成并本地缓存（异步预生成、历史补生成、Range 播放、倍速重播），不可用或失败时回退浏览器本地英语音色，无音色时明确提示且不计分。AI 不可用时自动降级为内置模板短文，不产生空白日。

> 本文示例中的地址与密钥均为占位符（`https://api.example.com/v1`、`sk-proj-test-secret-key-1234567890`、`<ADMIN_PASSWORD>`），请勿写入真实凭据。

## 1. 安装与启用

1. 确认目标环境未占用候选端口 `18121`（manifest 使用 `portConflictPolicy: "avoid"`，由平台分配实际端口并注入 `PORT` / `LWT_PLUGIN_PORT`）。
2. 在 LWT 插件中心安装 `daily-english`（源码编译型插件，目录须整体包含 `plugin.json`、`cmd/`、`internal/`、`ui/`、`go.mod`、`embed.go`）。平台按 `plugin.json` 的 `build.command` 编译：
   `CGO_ENABLED=0 go build -ldflags "-s -w" -o daily-english ./cmd/daily-english`。
3. 启动后进程参数为 `serve --listen 127.0.0.1:{port} --state-dir {stateDir}`；平台从环境变量 `LWT_INTERNAL_SECRET` 注入内部密钥，进程只读取该变量，不写日志。
4. 入口：LWT 控制台 → 插件中心 → 每日英语；实际 URL 位于挂载子路径 `/plugins/daily-english/`，受平台管理员会话（`platform_session`）保护。
5. 健康检查：`GET /health`。匿名直连返回 `401`（平台就绪探针接受 `401/403` 作为“已就绪”）；携带 `X-LWT-Internal-Secret` 时返回 `{ok, version, llm:{configured}, tts:{requested, mode, available, fallback, voice, speed}, scheduler:{...}}`（`mode` 为实际生效的 `local-tts` 或 `browser-speech`）。

## 2. 首次配置

进入控制台「设置」页：

| 项 | 说明 |
| --- | --- |
| 每日计划 | 默认**关闭**。启用后按 IANA 时区（如 `Asia/Shanghai`）每日 `HH:MM` 生成一次；`catchUp` 允许重启后补跑今日错过的一次（最多 1 次）。 |
| 默认难度 | `A2`（约 60–100 词）或 `B1`（约 100–160 词）。 |
| 词表与生词比例 | 预设 `standard` / `practical`；可填「已掌握词表」「计划词表」；上限 `0–0.30`。口径：`newRatio = 表外词元数 / 总词元数`（`lex-v1`，服务端确定性计算，不采用模型自报数值）。超上限会先纠偏重试一次，仍超限则保留并提示 `new_ratio_exceeds`。 |
| 模型端点 | 仅一个外部依赖：`POST {base_url}/chat/completions`。`base_url` 必须是 `https`，已含 `/v1`，禁止 userinfo / 查询参数 / 片段；`chat_model`、单次超时 `5–45` 秒、重试 `0–2`。更换 `base_url` 会解绑旧凭据，需重新录入 Key。 |
| API 凭据 | 在「API 凭据」输入后保存。仅写入插件状态目录 `secrets.json`（`0600`），接口只返回 `hasKey` 与 `maskedTail`，永不回显明文；留空保存表示清除。不读取 `env/` 或其他插件存储。 |

保存后点击「测试已保存端点」验证连通性（只使用已保存的配置，不接受临时地址）。

## 3. 使用流程

1. 「今日」页点击「生成今日短文」：短时任务返回 `202` 并轮询至 `ready`；同日已生成则直接打开（幂等）；已有生成任务时返回 `409`。
2. 阅读短文与生词卡；`listening_mcq` 点击「播放听力题目」朗读题目与选项；`cloze` 在空格内填写或参考乱序词库；`reading_mcq` 单选；`reading_short` 简短英文作答。
3. 点击「提交判分」：服务端判分后返回每题对错、参考答案与解析；提交前接口与页面均不含答案。
4. 提交后可「洗牌重测」：复用已保存题目与答案重新洗牌题序/选项，**不调用模型**；可查看成绩历史或软删除当日（原始文件仍保留供审计）。
5. 「历史存档」页：桌面端表格、窄屏卡片，可打开任意日期或查看某日成绩记录。

### 听力、local-tts 与降级

- **语音模式**（设置页 `tts_mode`）：`auto`（默认，`local-tts` 可用时优先）、`local-tts`、`browser-speech`。`local-tts` 通过平台注入的 `LWT_HOST_INTERNAL_URL` + 本插件 `LWT_INTERNAL_SECRET` 经 `POST /api/Plugins/Invoke` 调用（`local-tts` 清单 `allowedCallers` 仅允许 `daily-english`），不保存或读取任何 TTS 密钥。
- **长音频不截短**：短文按句/词边界切分为 ≤500 字符的有序分段逐段合成（规避宿主 30s 超时与 1200 字上限），内联音频缺失时经 `local-tts` 的 `GET /api/audio/{id}/chunk` 分块拉取（≤96 KiB/块，低于宿主 256 KiB 响应上限），校验总长与 SHA-256 后在 `{stateDir}/media/` 合并为一个 WAV 缓存（0600）。
- **异步预生成与历史补生成**：日期生成就绪后自动后台预生成 `passage` 与各听力题音频；打开历史日或点击「生成本地音频」/播放时对缺失项触发补生成（`POST /api/days/{date}/audio/prefetch`）。
- **播放**：`GET /api/days/{date}/audio/{key}` 支持 `Range`（`206`）与 `HEAD`；页面提供倍速（0.75x–1.5x）与「倍速重播」，离开视图即停止。
- **回退与无音色**：`local-tts` 未启用/不可用、生成或播放失败时回退浏览器本地英语音色（仅 `localService === true`）；设备无本地音色或浏览器不支持时明确提示原因，听力标记「未测」并单列完成度，**不折算为满分**。
- **服务端持久化播放状态与计分**：浏览器仅在音频真正开始播放后上报 `POST /api/days/{date}/playback`（`status=played|failed|unplayed`，按 attempt+qid 持久化；后到的失败不会抹去已成功的播放，已提交 attempt 不可再改）。新 attempt 的听力题只有在 `played=true` 时才计入得分与完成度——未播/失败即使填写答案也不计（例：8 题中 6 题有效计入、其余全对 → `6/6`，完成度 `6/8 = 75%`）。提交后刷新、历史成绩与重测均读取同一持久化状态；重测另存为新 attempt，不继承上次播放状态。旧版记录（无播放状态字段）保留原成绩并显式标注「播放状态未知 / 完成度未知（旧记录）」，不伪造已播放。

## 4. 定时、幂等与多节点

- 调度器随进程常驻（约每 30 秒评估一次），同一日期只会生成一次；重启后由 `catchUp` 决定是否补跑今日。
- 每个安装实例只有一个学习计划；多节点不自动同步数据。**同一计划请只在一个节点启用**，避免重复计费。
- 若另建宿主 `ScheduleTask` 调用生成接口，服务端幂等可避免重复生成，但仍建议不要与插件内调度同时启用。

## 5. 数据与备份

状态目录 `{stateDir}`（由平台持久化卷提供），目录权限 `0700`，文件原子写入（临时文件 + rename）：

```
config.json                     # 计划、词表、端点设置（0600）
secrets.json                    # 仅 API Key（0600）
days/YYYY-MM-DD.json            # 当日公开短文与题目（不含答案）
answers/YYYY-MM-DD.private.json # 私有答案与解析（0600，永不对外返回）
attempts/YYYY-MM-DD.json        # 每次作答与判分结果
media/YYYY-MM-DD-<key>.wav      # local-tts 合成并缓存的 WAV（0600）
logs/
```

备份/迁移：停用插件后整体复制 `{stateDir}`；恢复时放回同名目录并重启插件。所有 JSON 带 `artifact_v`，字段只增不改。彻底清理需由管理员在目标节点删除对应日期子项，本插件不执行自动递归删除（首版无音频文件，因此没有音频保留配额清理逻辑）。

## 6. 安全边界

- 入站：平台 Ingress 在会话通过后剥离外部伪造的 `X-LWT-*` 头并注入 `X-LWT-Internal-Secret`；插件侧对 `/api/*` 与 `/health` 恒定时间校验该密钥，缺失/错误一律 `401`。静态 UI 资源不含任何数据且无需密钥即可加载，API 始终受保护。
- 写请求（`POST/PUT/DELETE`）必须同源（`Sec-Fetch-Site` 非 `cross-site`/`same-site`，`Origin` 与上游 authority 一致），否则 `403`。
- 出站：仅向配置的 HTTPS 端点发起请求，不自动跟随重定向；日志脱敏，不记录 `Authorization`、正文或 Key。
- 不修改 LWT 宿主、插件平台、`ai-gateway` 或调度器；不访问容器级文件、Docker socket 或其他插件存储。

## 7. API 速查（均为挂载子路径下相对路径 `./api/...`）

| 方法/路径 | 说明 |
| --- | --- |
| `GET /health`、`GET /api/health` | 健康、调度器、LLM 是否已配置、TTS 模式（需内部密钥） |
| `GET /api/meta` | 主题与级别列表 |
| `GET /api/settings` / `PUT /api/settings` | 读取 / 部分更新设置（校验 base_url、时区、HH:MM） |
| `PUT /api/credential` | `{apiKey}`；空串清除 |
| `POST /api/settings/test` | 用已保存配置测试端点 |
| `GET /api/days?from=&to=&limit=` | 历史列表（含成绩摘要） |
| `POST /api/days/generate` | `{date?, level?, topic?}`；`202` 生成中 / `200` 已就绪 / `409` 忙碌 |
| `GET /api/days/{date}?attemptId=` | 当日内容与当前 attempt（无答案） |
| `POST /api/days/{date}/attempts` | 创建首次 attempt（不调用模型） |
| `POST /api/days/{date}/submit` | `{attemptId, answers}`；同 payload 重复提交返回原成绩 |
| `GET /api/days/{date}/attempts` | 成绩历史 |
| `POST /api/days/{date}/retest` | `{reshuffle, hidePrevious}`；不调用模型 |
| `GET /api/days/{date}/audio` | 音频摘要（无则 `404 {reason:"no_audio", mode, fallback}`） |
| `GET/HEAD /api/days/{date}/audio/{key}` | 读取本地 WAV（`passage` 或听力题 `qN`），支持 `Range` → `206`；无则 `404 no_audio` |
| `POST /api/days/{date}/audio/prefetch` | `{force?}`；异步预生成/历史补生成缺失音频，`202` 已启动 / `200` 已就绪或浏览器模式 |
| `POST /api/days/{date}/playback` | `{attemptId, qid, status, method, reason?}`；持久化听力题实际播放状态 |
| `DELETE /api/days/{date}` | 软删除 |
| `GET /api/logs` | 脱敏日志尾部 |

## 8. 升级、停用与回退

- **热更插件（推荐）**：仅更新本插件目录即可，无需重建容器。按仓库约定由平台/部署脚本执行插件热更并调用 `POST /api/Plugins/daily-english/Restart`；若在容器内操作，使用仓库的插件热更流程（`scripts/hot-update-*.mjs` / `-HotUpdatePlugin daily-english`），不要重启整容器。
- **停用**：先在「设置」关闭计划（`enabled=false`）停止后续调用，再在插件中心 Stop；历史数据保留在 `{stateDir}`，重新启用可直接读取。
- **回退**：保留上一版插件目录/二进制；回退步骤为恢复旧目录 → 重启插件进程（`POST /api/Plugins/daily-english/Restart` 或标准插件热更）。数据格式向后兼容，无需迁移；如新版本曾写入额外字段，旧版会忽略。
- **删除插件**：先停用，再按平台卸载流程移除；如需删除数据，由管理员手动清理 `{stateDir}`（插件不自动删除）。

## 9. 排障

| 现象 | 处理 |
| --- | --- |
| 打开页面即 `401` | 平台登录会话失效或未从插件中心进入；重新登录 LWT 后从 `#/plugins` 打开。 |
| 接口 `401` 但页面可打开 | 请求未经平台 Ingress（或未注入 `LWT_INTERNAL_SECRET`）；确认通过挂载子路径访问，不要直接裸连容器端口。 |
| 生成返回 `422` | 尚未保存 `base_url` 或 API Key；到设置页补齐。 |
| 短文带「模板降级」标记 | 模型端点超时/失败/输出不合规，已用内置模板生成可作答内容；检查端点与网络后可重新生成该日期。 |
| 生词比例告警 | 纠偏后仍超本级别上限，仅提示不阻塞；可调整词表或上限。 |
| 听力显示「未测」 | 设备无本地英语音色或不支持 `speechSynthesis`；安装系统英语语音包或换设备，不折算满分。 |
| 定时未触发 | 确认计划已启用、时区正确、进程常驻；查看 `/api/settings` 的 `scheduler.next_run_at` 与 `/api/logs`。 |

## 10. 首版范围与已知边界

- 包含：每日/手动生成、A2/B1、可计算生词比例（含计划词表）、服务端判分与防泄题、单日 JSON 存档与历史、进程内调度（时区/幂等/补跑）、模板降级、重测洗牌、软删除、`local-tts` 集成（长文本分段合成、分块拉取、本地缓存、异步预生成与历史补生成、Range 播放、倍速重播、失败回退浏览器本地音色、无音色提示）、按服务端持久化播放状态计分（旧记录标注未知）、移动端卡片与桌面表格、无障碍基础（跳转链接、aria、焦点样式、减弱动效）。
- 不包含：内置 TTS 引擎/模型（由 `local-tts` 插件提供）、口语评测/ASR、背单词 SRS、多用户体系、社区分享、宿主通知中心联动（可选扩展）、`envRefs`/`ai-gateway` 复用（文档建议使用自定义 `base_url` + 网关客户端 Key，不共享内部密钥）。
- 首版为单管理员会话；每个安装实例一个计划，多节点数据不自动同步。
