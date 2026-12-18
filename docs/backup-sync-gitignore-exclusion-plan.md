# 备份与同步排除规则：.gitignore 语法与导入/导出方案

> 状态：已实现（2026-12-18）。本文档记录调研结论、设计决策、API 契约、迁移与回滚路径、已知限制。
> 约定：文中区分「已验证事实」「设计推断」「待验证项」，不混写。

## 1. 现状调研（事实）

### 1.1 旧版排除规则语义

| 维度 | 旧版行为（`ExcludePatternMatcher.cs`） |
| --- | --- |
| 存储 | `backup_sync_task.ExcludePatterns TEXT`，由 `;` 拼接 |
| API | `SaveBackupSyncTaskRequest.ExcludePatterns`（`List<string>`），任务项同名字段 |
| 运行时拆分 | `BackupSyncCoordinator` 按 `, ; \r \n` 拆分后传给引擎 |
| 匹配输入 | 相对源根的 POSIX 路径（`/` 分隔）以及目录/文件名 |
| 大小写 | 全部 `OrdinalIgnoreCase` |
| 名称匹配 | 目录名/文件名在任意层级匹配（`node_modules`、`bin`、`*.log`） |
| 路径匹配 | 含 `/` 的模式按相对源根前缀匹配（`logs/*.log` 仅在根 `logs/` 下生效） |
| 通配符 | 仅支持前缀 `*`、后缀 `*`、`*.*` 等简化形式；无 `?`、`[]`、`**`、转义 |
| 否定 | 不支持 |
| 目录剪枝 | `EnumerateFilesWithPruning` 命中排除目录后直接不入队（性能关键） |
| 去重/规范化 | `NormalizePatterns` 去首尾 `/`、`\` 转 `/`、去空白、大小写不敏感去重 |

调用点：`BackupSyncCoordinator` → `MirrorSyncEngine`、`HardlinkSnapshotEngine`；二者均调用 `ExcludePatternMatcher.EnumerateFilesWithPruning`。`MirrorSyncEngine` 清理目标端时额外排除 `.lwt_trash*`。前端 `ExcludeRuleEditor.js` 原以分号/逗号分隔的输入框 + chips 编辑；`BackupSyncView.js` 在保存时按 `[;,]` 拆分为数组。

自动探测：`ExcludeDetectionPipeline` 编排 5 个 `IExcludeDetectionStrategy`（Node/.NET/Python/VCS/通用临时日志），返回推荐模式（本身就接近 gitignore 语法）和预设模板；前端勾选后合并进规则。规则存储中没有「预设/用户/导入」分层，探测结果直接落入用户规则。

### 1.2 GoodSync `.tix` 样例格式（来自脱敏样例与实际导出）

- 文件为文本类 XML 风格 KV 结构，任务位于 `Jobs = { | <Job> ... </Job> }`。
- 每个任务含 `Name = "..."`、`Filters = <Filters>`、`Included = <FileMask>` 与 `Excluded = <FileMask>`，各自 `Matches = ( "..." ... ) </FileMask>`。
- 字符串转义：`\"`、`\\`；非 ASCII 字符按 UTF-8 字节写成十进制 `\NNN;` 序列（如 `\227;\128;\144;` 对应中文括号）。
- 过滤条目形态（样例中实际出现）：
  - 裸模式：`"*.log"`、`"node_modules"`、`".git"`、`"x64"`（按名称跨层级匹配）；
  - `name <pattern>`：按文件/目录名匹配（如 `"name .vs"`、`"name __pycache__"`）；
  - `path /<relative>`：相对任务根目录的路径模式（如 `"path /C#/*/bin"`、`"path /C#/build"`、中文路径）。
- 方案维护文档说明：包含列表为空时默认宽包含；排除优先级高于包含；`path /folder` 与 `path /folder/*` 范围不同；`path` 中 `[`、`]` 等通配符需 GoodSync 转义；`name` 规则跨层级匹配；`.tix` 直接修改不会热加载到运行中的 GoodSync。

### 1.3 生产约束

- 生产为 Alpine Linux Native AOT 无解释器 ELF（`AGENTS.md`），任何新库必须无反射/无动态代码生成且 AOT 裁剪友好；`JsonSerializerIsReflectionEnabledByDefault=false`，JSON 必须走 source-gen context。
- 无新增 NuGet 依赖可免去 AOT 验证与供应链风险。

## 2. 匹配引擎选型（决策）

评估候选：

| 方案 | .gitignore 语义 | Native AOT | 维护/依赖 | 结论 |
| --- | --- | --- | --- | --- |
| `Ignore` (goelhi/ignore) | 较完整 | 未验证；依赖正则/反射式解析，需发布验证 | 社区库，需引入依赖 | 拒绝（未验证，KISS） |
| `GitignoreParserNet` | 较完整 | 未验证 | 社区库 | 拒绝 |
| `MAB.DotIgnore` | 较完整 | 未验证；部分版本依赖 `System.Text.RegularExpressions` 动态模式 | 社区库 | 拒绝 |
| `Microsoft.Extensions.FileSystemGlobbing` | 无 `!`/尾斜杠/父目录语义，`**` 与锚定不同 | 是（BCL） | 官方 | 拒绝（语义不兼容） |
| `git check-ignore` | 100% 兼容 | 需运行时存在 git 可执行文件，逐文件/批量额外进程开销 | 外部进程 | 拒绝（容器未必有 git，性能与可移植性差） |
| rclone/rsync filter 语法 | 参考格式，非 gitignore | - | - | 仅参考，不作为目标语法 |
| **自研线性匹配器（采用）** | 按 git 文档实现主要语义 | 零反射、零正则、纯托管 | 无新依赖，代码与测试全仓可控 | **采用** |

> 待验证项：未对第三方 NuGet 包执行 `dotnet publish -r linux-musl-x64 /p:PublishAot=true` 试编译；按项目 KISS/依赖零新增原则直接选择自研。若后续要替换为库，接口 `IExcludeRuleMatcher` 已隔离匹配实现。

### 2.1 已实现语义

- 行解析：CRLF/LF、UTF-8 BOM、`#` 注释、空行、尾部未转义空格裁剪、`!` 否定、尾部 `/` 仅目录、开头或中间 `/` 锚定根目录（相对规则所属目录）、`\` 转义（`\#`、`\!`、`\ ` 等）。
- 通配：段内 `*`、`?`、`[...]`（支持范围与 `[!...]`/`[^...]`），路径级 `**`（前导/中间零或多段、结尾至少一段）；全部采用 DP/双指针匹配，无正则表达式、无灾难性回溯。
- 规则顺序：last-match-wins；父目录被排除时子文件不可被 `!` 重新纳入。
- 大小写：默认与 git 平台默认一致（Windows/macOS 不敏感，Linux 敏感）；单元测试可显式指定。
- 路径穿越：`..`/`.` 段视为非法路径，不参与匹配；文件系统遍历时子目录命中即剪枝。
- 性能：编译一次规则集、无逐文件正则编译；目录命中后整棵子树不入队；树内 `.gitignore` 仅在开启时按目录读取并有 256KB 单文件上限。

## 3. `.tix` 映射（无损程度与限制）

### 3.1 导入（`.tix` → `.gitignore`）

| GoodSync 规则 | 映射 | 说明 |
| --- | --- | --- |
| `name <p>` | `<p>` | gitignore 无斜杠模式同样跨层级匹配名称 |
| `path /<p>` | `/<p>` | 锚定到任务根目录 |
| `/...` 或含 `/` 的裸模式 | 原样保留 | 视为锚定路径 |
| 裸模式（`*.log`、`node_modules`） | 原样保留 | 跨层级名称匹配 |
| Included（包含列表） | 前置 `!<p>` 否定规则 | **有损**：GoodSync 包含为白名单语义且排除优先于包含；gitignore 无白名单语义，父目录被排除时无法重新纳入，导入时给出警告 |
| `size`/`date`/`attr`/`flags`/`empty`/`older`/`newer`/`not`/`and`/`or`/`regex`/`type` 等条件规则 | **不映射** | 逐条输出警告，绝不静默丢弃 |
| 含 `..` 的 `path` 规则 | 不映射 | 安全防护，给出警告 |
| 多任务 `.tix` | 指定 `JobName` 选择；未指定时取第一个并提示 | 预览响应返回全部任务摘要 |

### 3.2 导出（`.gitignore` → `.tix`，尽力而为）

- 无斜杠规则 → `name <p>`；锚定/含 `/` 规则 → `path /<p>`；`!` 否定规则 → Included 列表。
- **有损项（始终返回警告）**：`**` 以 `*` 近似；`!` 否定在 GoodSync 中无法可靠重新纳入；尾 `/` 目录限定被放宽为名称匹配。
- 导出文件结构：`<GoodSyncSettings>` 单 Job + `Filters`（Included/Excluded FileMask）；字符串编码回 `\NNN;` 十进制 UTF-8 字节，可被本解析器重新导入。
- 限制：不是 GoodSync 官方过滤引擎的完整等价实现；复杂条件组合无法生成；导入 GoodSync 前必须用 GoodSync 自身校验。

## 4. 架构设计

### 4.1 分层规则

1. **内置预设/自动探测**：`ExcludeDetectionPipeline` 预设与 5 个检测策略输出即 gitignore 兼容行，用户勾选后合并进任务规则。
2. **任务用户规则**：`backup_sync_task.ExcludeRules`（gitignore 多行文本），拥有最终裁决权。
3. **可选目录内 `.gitignore`**：`IncludeTreeGitignores` 开关（默认 `false`）。开启后遍历器从源根向下读取各目录 `.gitignore`，规则带所属目录 `BaseDir` 作用域，嵌套规则覆盖父级规则，但任务用户规则始终排在最后（覆盖树内规则）。被目录内规则排除的目录会整棵剪枝。
4. **导入规则**：预览/应用到编辑器或任务，落盘后与用户规则同为 `ExcludeRules` 文本（不引入额外模板表，遵循 YAGNI）。

不启用树内 `.gitignore` 时行为与旧版相同（仅使用任务规则）。

### 4.2 新增/修改核心文件

- `Exclusions/Gitignore/GitignorePattern.cs`：模式编译与 glob/`**` 匹配核心。
- `Exclusions/Gitignore/GitignoreRuleSet.cs`：规则集、解析、祖先语义与 last-match-wins。
- `Exclusions/Gitignore/IExcludeRuleMatcher.cs`：匹配器接口与匹配结果。
- `Exclusions/Gitignore/LegacyExcludePatternConverter.cs`：旧版模式转换与文本规范化。
- `Exclusions/Gitignore/BackupSyncExcludeMigration.cs`：幂等数据库迁移与回滚。
- `Exclusions/GoodSync/TixRuleCodec.cs`：`.tix` 解析、字节转义解码/编码、导入映射与尽力导出。
- `Exclusions/ExcludeRuleService.cs`：预览/导出/测试路径服务、共享 256KB/5000 行限制、JSON 编解码。
- `Adapters/ExcludeRuleEngine.cs`：遍历器门面（目录剪枝 + 树内 `.gitignore`）。
- `Adapters/ExcludePatternMatcher.cs`：保留旧静态签名作为兼容门面，内部委托新引擎。
- `Adapters/MirrorSyncEngine.cs`、`HardlinkSnapshotEngine.cs`、`BackupSyncCoordinator.cs`：改用规则文本 + 树内开关。

### 4.3 安全

- 导入内容限制：≤ 256KB、≤ 5000 行（gitignore/tix/json 共享）；树内 `.gitignore` 单文件 ≤ 256KB。
- 无正则匹配，杜绝 ReDoS；DP 匹配复杂度与规则段数/路径段数乘积线性相关。
- 测试路径拒绝绝对路径与 `..`/`.` 穿越；读取源目录内 `.gitignore` 时解析完整路径并确认位于 `SourcePath` 前缀内；符号链接不跟随解引用（沿用既有遍历/传输策略）。
- 导入/导出/测试 API 复用控制器 `[Authorize]` 认证；上传内容经 JSON 字符串/浏览器文件读取后提交，不触碰任意服务端路径。
- `.tix` 中的用户/密码密文字段不会被解析或导出。

## 5. API 契约（`/api/BackupSync`）

| 方法 | 路径 | 请求 | 响应 |
| --- | --- | --- | --- |
| POST | `Excludes/PreviewImport` | `{ content, format="auto", jobName? }` | `{ success, message, sourceFormat, selectedJob, normalizedRules, ruleCount, warnings[], jobs[] }`（不持久化） |
| POST | `Excludes/Test` | `{ rules, path, isDirectory, sourcePath?, includeTreeGitignores }` | `{ success, message, isExcluded, matchedRule, matchedLine, source }` |
| POST | `Excludes/Export` | `{ rules, format="gitignore"\|"tix"\|"json", jobName? }` | `{ success, message, format, filename, content, warnings[] }` |
| GET | `Tasks/{id}/Excludes/Export?format=&jobName=` | - | 文件下载（`Content-Disposition`） |
| POST | `Tasks/{id}/Excludes/Import` | `{ content, format="auto", jobName?, includeTreeGitignores? }` | `{ success, message, excludeRules, ruleCount, warnings[] }`（直接保存任务） |

任务 DTO 新增：`excludeRules: string`、`includeTreeGitignores: bool`。`SaveBackupSyncTaskRequest` 支持 `excludeRules` 与 `includeTreeGitignores`；若仅提供旧 `excludePatterns`，后端自动按旧规则转换为 gitignore 行保存。`excludePatterns` 仍作为只读派生字段返回。

## 6. 数据迁移与回滚

- 新列：`ExcludeRules TEXT`、`ExcludeRulesVersion INTEGER NOT NULL DEFAULT 0`、`ExcludeRulesLegacy TEXT`、`IncludeTreeGitignores INTEGER NOT NULL DEFAULT 0`。
- 启动时 `DbSetup.Initialize` 调用 `BackupSyncExcludeMigration.Migrate`：对 `ExcludeRulesVersion < 1` 的行，将 `ExcludePatterns` 按 `, ; \r \n` 拆分、`\`→`/`、去首尾 `/`、前导 `#`/`!` 转义后写成多行 gitignore 文本；旧值备份到 `ExcludeRulesLegacy`；版本置 1。重复执行安全（第二次处理 0 行）。
- 回滚：`BackupSyncExcludeMigration.RollbackToLegacy(db)` 将 `ExcludeRulesLegacy` 回填 `ExcludeRules` 并重置版本为 0；旧列 `ExcludePatterns` 未被删除/清空。
- **语义差异（迁移后）**：
  1. 旧版全平台大小写不敏感；gitignore 在 Linux 上区分大小写（Windows/macOS 不敏感）。
  2. 旧版带尾 `/` 的模式会同时匹配同名文件；转换时去掉尾 `/`，在 gitignore 下同时匹配文件与目录（与旧版接近）；用户新写 `dir/` 时为仅目录语义。
  3. 旧版不支持 `!`、`?`、`[]`、`**`、转义；旧模式中若本来就含有这些字符，迁移后会按 gitignore 语义解释（极端文件名可能变化）。
  4. 旧版 `logs/*.log` 在根目录匹配；gitignore `logs/*.log` 同样锚定根目录，一致。

## 7. 前端

- `components/ExcludeRuleEditor.js`：多行 gitignore 编辑器（语法提示）、chips 按规则行增删、常用预设、智能探测、源/目标端点选、导入/导出按钮、树内 `.gitignore` 开关、测试路径面板。
- `components/ExcludeRuleImportModal.js`：粘贴或选择文件（≤256KB）、格式自动识别、`.tix` 任务选择、预演结果与警告列表、应用到编辑器。
- `components/ExcludeRuleTestPanel.js`：相对路径命中测试，展示命中规则与行号/来源。
- `views/BackupSyncView.js`：保存 `excludeRules` 与 `includeTreeGitignores`，表单回填兼容旧字段。
- `config.js`：新增 API 常量并对齐 `EndpointsMapper.g.cs` 路由表。

## 8. 验证与已知限制

- 单元测试：`tests/LinuxWebTool.UnitTests/BackupSyncGitignoreExclusionTests.cs`（语义表、CRLF/BOM/Unicode、大小写、路径穿越、树内 `.gitignore` 剪枝、旧规则转换、迁移幂等/回滚、`.tix` 样例解析与警告、`.tix` 导出损失警告、JSON 往返、大小/行数限制、测试路径）与脱敏夹具 `Fixtures/sample-goodsync.tix`。
- 前端回归：`tests/frontend/backup-sync-exclude-rules.test.mjs`。
- 已知限制：
  - `.tix` 条件过滤语法（size/date/attr 等）不支持，明确警告；
  - Included 白名单语义无法用 gitignore 完整表达；
  - `.tix` 导出对 `**`、否定、目录限定为近似并警告；
  - 目录内 `.gitignore` 不支持 `.git/info/exclude`、全局 gitignore 或 `core.excludesFile`；
  - 导出 GoodSync 后需在 GoodSync 中自行分析验证，不保证与 GoodSync 行为 100% 一致。

## 9. Deploy notes（Dev / HotBundle 故障与修复，2026-12-18）

### 9.1 根因证据

1. **`tar.exe` 解析到 GNU tar**：本机 PATH 中 `C:\Program Files\Git\usr\bin` 位于 `C:\Windows\System32` 之前，`where.exe tar.exe` 首条为 Git GNU tar；它对 `C:` 盘符路径报错。`C:\Windows\System32\tar.exe` 为 bsdtar 3.8.9，可正常处理绝对路径。
2. **SSH `kex_exchange_identification` 失联**：失败窗口（2026-12-18 21:54:51）前后 Dev 主机只读诊断：`sshd -T` 为默认 `maxstartups 10:30:100`、`persourcemaxstartups none`；`/proc/712/cmdline` 显示 `0 of 10-100 startups`；`fail2ban-client status sshd` 为 `Currently failed: 0`、`Total failed: 0`、`Currently banned: 0`；`/var/log/auth.log` 与 `journalctl -u ssh` 当日无 `kex`/`drop`/`maximum` 记录，nftables 无针对 45612 的限速规则。说明主机端未触发限流或封禁，失败连接未到达 sshd 认证日志，属于瞬时连接中断，无需修改 sshd 或防火墙。

### 9.2 修复决策

- 显式解析 bsdtar：新增 `Resolve-TarExe`，优先 `$env:SystemRoot\System32\tar.exe`，回退 PATH 查找，找不到时给出明确错误；脚本内所有本地打包（HotBundle / FrontendOnly / HotUpdatePlugin / Direct / GitArchive / Official Direct）统一改用 `$tarExe`。
- SSH 客户端重试：新增 `Invoke-SshWithRetry`（3 次尝试，2s/4s 指数退避，仅对 `kex_exchange_identification`、`Connection closed/reset by remote host/peer`、`Broken pipe`、超时等瞬时错误重试），统一包装 `Invoke-RemoteSsh`、`Invoke-RemoteScriptText` 和新增的 `Invoke-SshStream`（替换各处重复的 `Start-Process ssh` 流式上传），并附加 `ConnectTimeout=15`、`ServerAliveInterval=10`、`ServerAliveCountMax=3`。
- 备选对比：未采用 `ControlMaster` 多路复用（MSYS ssh + 多次 `Start-Process` 流式重定向需额外持久 socket 清理，收益有限）；未强行合并全部远程命令（流式上传本身仍需独立连接）。重试包装改动最小、成功路径行为不变。
