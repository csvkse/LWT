# AO-Vis

AO-Vis 是 agent-orchestration skill 的**只读优先可视化控制台**插件：一个进程、一个 HTTP 面，
对外提供零构建的 Vanilla ESM 前端 + `/api/ao/*` REST 门面，把「经验书 / 提示词 / profiles」的
浏览、诊断与受控编辑做成可审计的 UI，而不是替代 CLI。

## 定位

- **薄壳（thin shell）**：所有数据访问都通过 `exec agentctl.py`（call-only, never-embed）完成；
  插件自身不直接读写 `books/`、`prompts/`，不内置业务规则，不重写 CLI 的 lint/verify 逻辑。
- **单端口**：默认监听 `127.0.0.1:18112`（`--listen` 可覆盖），仅本机回环，静态资源与 API 同源。
- **状态目录**：锁文件、临时文件、审计落盘全部写在插件 stateDir（`--state-dir`，默认
  `<userCache>/ao-vis`），**绝不写 workspace，也绝不修改 skill 目录**（子进程以 `python3 -I -B`
  启动，`-B` 保证不产生 `__pycache__`）。

## 设计红线（不可协商）

1. **零通用透传**：不提供任何能执行任意 `agentctl.py` 子命令/参数的端点；子命令走枚举白名单，
   请求字段只能映射到固定 argv 模板。
2. **无 shell**：`exec.CommandContext` 直接传 argv，永不使用 `sh -c`；用户输入作为独立 argv 元素，
   且拒绝以 `-` 开头的值（防选项注入）。
3. **逻辑 ID 白名单**：`^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`，显式拒绝 `..`、`/`、`\`、NUL、`~`、
   `:`、控制字符与绝对路径（`internal/cli.ValidateID`）。
4. **凭据域只读键名**：仅有 `GET /api/ao/credentials/keys`，返回类型不含 `value` 字段，
   只给键名 + `isSet`；无任何写凭据接口。
5. **写操作五步不放宽**：锁（进程内 mutex + 跨进程 flock）→ 版本校验（`If-Match` 必填，缺失即
   400）→ 写前 snapshot → update → lint（失败自动 restore）→ reindex → 脱敏审计。
6. **不抢锁**：只锁 AO 自己的数据根，绝不触碰 `.agents` / workspace。
7. **全链路脱敏**：错误消息、审计详情、非 JSON CLI 输出统一经 `cli.Redact`，掩码
   `KEY=VALUE`、敏感 JSON 键、HTTP 头、URL 内嵌凭证与高置信度密钥字面量。
8. **子进程环境最小化**：仅透传白名单 env（`PATH`/`HOME`/`AO_*` 等），严禁 Cookie / Token / LWT 会话。

## 接口概览

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/ao/health` | 降级状态、根可见性/可写性（不返回明文路径） |
| GET | `/api/ao/audit` | 环形审计缓冲（已脱敏） |
| GET | `/api/ao/profiles`、`/api/ao/profiles/{id}` | 配置域只读视图 |
| POST | `/api/ao/profiles/validate`、`/api/ao/profiles/{id}/validate` | 校验（不写） |
| GET | `/api/ao/books`、`/api/ao/books/{id}`、`/api/ao/books/{id}/history` | 经验书只读视图 |
| PUT | `/api/ao/books/{id}` | 受控写入（需 `If-Match`） |
| POST | `/api/ao/books/lint` | lint 报告（不写） |
| GET/PUT | `/api/ao/prompts`、`/api/ao/prompts/{id}` | 提示词视图与受控写入 |
| GET | `/api/ao/tools/extensions` | 扩展开关（默认全关） |
| POST | `/api/ao/tools/audit` | 只读诊断（`--diagnose --no-write`） |
| GET | `/api/ao/credentials/keys` | 凭据键名 + `isSet`（只读） |
| 任意 | 未知 `/api/ao/*` | 404 统一 JSON envelope |

所有响应均为统一 envelope：`{ok, data, warnings, error{code,message,detail}, meta}`；
错误码见 `internal/server`（`AO_BAD_REQUEST` / `AO_PATH_FORBIDDEN` / `AO_NOT_FOUND` /
`AO_VERSION_CONFLICT` / `AO_LOCK_TIMEOUT` / `AO_LINT_FAILED` / `AO_CLI_FAILED` / `AO_CLI_TIMEOUT` 等）。

## 本地构建与测试

```bash
cd plugins/ao-vis

# 单元测试（纯标准库，无外部依赖，不触碰 skill 目录）
go test -v ./...

# 构建
go build ./cmd/ao-vis

# 本机启动（默认 127.0.0.1:18112）
./ao-vis            # 或：go run ./cmd/ao-vis --listen 127.0.0.1:18112

# 常用环境变量
#   AGENT_SKILLS_HOME   skill 根（agentctl.py 所在）
#   AO_STATE_DIR        数据根（books/ prompts/ 的父目录）
#   AO_BOOKS_DIR / AO_PROMPTS_DIR  单独覆盖两个数据根
#   AO_AGENTCTL         agentctl.py 绝对路径
#   LWT_VOLUME_PASEO    平台指定的 Paseo 卷，优先于卷根下的 paseo
#   LWT_VOLUMES_ROOT    插件卷根，指定后不再扫描默认宿主卷
#   AO_PYTHON_BIN       解释器（默认 python3）
```

测试约定：`internal/cli`（ID 校验与 `Redact` 脱敏）、`internal/lock`（进程内互斥与跨进程
flock 超时）、`internal/server`（health / 凭据键名 / `If-Match` 400 / 未知端点 404 envelope）
均在临时目录内用 stub 运行，**不依赖真实外部服务，也不修改 skill 目录**。
