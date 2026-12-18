# 文件管理扩展（复制/移动/链接/压缩解压）与「文件夹 → 终端」目录联动设计

> 调研日期：2026-12-19
> 范围：只读代码调研结论与实施方案；本文档不包含源码改动。
> 结论基于仓库现有实现（Native AOT .NET 10 + Alpine Linux 运行时）与已读取代码行，未经真机验证的假设均显式标注为「假设/待验证」。

---

## 1. 结论摘要

1. **文件管理扩展整体可行**，无需引入第三方归档库即可覆盖「复制 / 粘贴 / 移动 / 软链接 / 硬链接 / 解压（当前目录或指定目录）/ 压缩（单文件、多选、目录）」。主路径使用 .NET 10 BCL（`System.IO.Compression`、`System.Formats.Tar`、`File/Directory.CreateSymbolicLink`、`File.Move`、`Directory.Move`）+ Linux `libc` P/Invoke `link(2)` 创建硬链接，与 Native AOT 兼容且不增加镜像体积。
2. **三套适配器均有缺口需要补齐**：
   - `ContainerFileSystemAdapter`：唯一较完整的实现，但目录下载 Zip 全量进 `MemoryStream` 且有 2000 文件 / 500MB 上限（`ContainerFileSystemAdapter.cs:646-661, 773-811`），`RenameAsync` 无覆盖策略、无跨设备回退（`503-537`）。
   - `HostPiercingFileSystemAdapter`：路径需经 `HostPathResolver.ResolvePhysicalPath`（`HostPathResolver.cs:53-84`）映射到 `/proc/1/root`；只读检测读取的是容器自身 `/proc/self/mountinfo`，对宿主机目标不准确（`ReadOnlyMountDetector.cs:5-20`、`HostPiercingFileSystemAdapter.cs:99`）。
   - `DockerContainerFileSystemAdapter`：运行中走 `/proc/<pid>/root`，停机仅支持 Tar 降级且明确不支持重命名/删除（`341-379, 381-420`）；**完全未做 API Key 路径策略校验**；Zip 打包无条目/字节上限（`535-554`）；`ReadOnlyMountDetector` 被控制器直接跳过（`FilesController.cs:32`）。
3. **第三方库评估**：`SharpCompress` 可补足 `rar/7z/xz/bz2`，但会增加 AOT 裁剪/发布验证成本与体积；当前诉求（zip/tar/tar.gz）BCL 已完整覆盖。**推荐 Phase 1 不引入 SharpCompress**；若后续明确要求 `7z/rar/xz`，再引入并补充 AOT 发布回归。系统命令（`zip/unzip/7z`）不可作为主方案：Alpine 镜像未安装 `zip/unzip/xz` 等包（`Dockerfile:44-45`、`Dockerfile.dev:22-24`），且跨 `nsenter`/符号链接物理路径执行外部命令存在命令注入与路径逃逸风险。
4. **终端切换缺陷不是单点 bug，而是 8 个叠加根因**：
   - `TerminalView` 的路由 watcher 在 keep-alive 失活态（停留在 `/files`）也会触发，并按 `target=host/docker` 创建无目录的幽灵标签页（`TerminalView.js:727-744`）；
   - 首次带 `cwd` 进入时，`onMounted` 只要存在已保存标签就强制追加新标签，从不复用（`710-717`）；
   - 复用匹配依赖异步轮询才填充的 `currentWorkingDirectory` 和永不更新的 `directoryRequest`（`150-153, 563, 734`）；
   - 命中复用后只 `switchTab`，没有任何 `cd` 注入手段（`735-737`；后端也没有会话改目录接口）；
   - `sessionStorage` 持久化丢弃 `target`，`attachBackground` 也不写 `target`（`client.js:49-53`，`TerminalView.js:671-678`），Docker 会话后端 `target` 还带 `:<pid>`（`TerminalController.cs:61`、`BackgroundPtySession.cs:20,47`），导致目标身份永远对不上；
   - Host/Docker 终端以 `bash --login` / `sh` 启动，未加载 `terminal-bashrc.sh`，永远不产生 OSC 7 / OSC 133 目录上报（`CrossPlatformPtyEngine.cs:88-133, 171-180`）；
   - 上报链路本身是「先 OSC 7 暂存，等 OSC 133;A 才返回」，而 `terminal-bashrc.sh:26` 在存在后台任务时不输出 `133;A`，且 `Snapshot` 只有在 `atPrompt && IsShellIdle == true` 时才提交目录（`BackgroundPtySession.cs:39-47, 134-136`，`terminal-bashrc.sh:26`）；
   - 后端 `workingDirectory` 校验按目标不一致（Host 不校验、Docker 不校验且 shell 静默回退 `/`，Container 才校验），路径规范化与目标前缀不一致（`TerminalController.cs:62-93`，`CrossPlatformPtyEngine.cs:98,128`）。

---

## 2. 现有基础设施盘点

### 2.1 文件系统与 API

| 资产 | 位置 | 现状 |
| :--- | :--- | :--- |
| 适配器契约 | `src/LinuxWebTool.WebHost/Features/Files/Adapters/IFileSystemTargetAdapter.cs:17-67` | `List/ReadContent/WriteContent/Mkdir/Rename/Delete/Upload/Download`；无 Copy/Link/Archive 写操作 |
| 适配器工厂 | `Features/Files/Factories/FileSystemAdapterFactory.cs:17-31` | `container` / `host` / `docker:<id>` |
| 控制器 | `Features/Files/Routes/FilesController.cs` | 已有 `GuardReadOnly`（29-56）、`PrepareContainerFileAsync` 仅允许 container 目标（135-171）；Archive/ArchiveEntry 仅 container（221-244） |
| 分类路径 | `WebHost/Shared/Routes/ApiResponses.cs:72-73` | `FileEntryResponse` 已含 `IsSymlink`；`FileListResponse` 已含 `Target`、`IsReadOnly` |
| 路径规范化 | `Infrastructure/Shared/Support/FileBrowserPath.cs:7-41`、`HostPathResolver.cs:24-47` | 容器用 `FileBrowserPath.Normalize`；Host/Docker 用 `HostPathResolver.NormalizePosixPath` |
| 宿主穿透 | `HostPathResolver.cs:10-96` | 虚拟路径 → `/proc/1/root/...`，绝对软链解构重映射 |
| 宿主保护 | `HostCriticalPathGuard.cs:9-61` | 黑名单根目录 + `/proc /sys /dev` 破坏性操作拦截（仅 `isDestructiveOperation`） |
| 只读挂载 | `ReadOnlyMountDetector.cs:5-122` | 解析 `/proc/self/mountinfo`，最长前缀匹配，识别 `ro` |
| 容器目录保护 | `ContainerFileSystemAdapter.cs:813-820` | 保护数据根目录、根目录、Windows 重解析点 |
| 归档只读预览 | `Features/Files/Services/FilePreviewExtraService.cs:629-744, 746-938` | 支持 zip/tar/tar.gz/tgz 列表与单条目提取；1000 条目 / 512KB 预览 / 20MB 下载上限；`TryNormalizeArchiveRequestEntry` 已有穿越校验（775-810） |
| 归档安全解压参考 | `Infrastructure/Features/SelfUpdate/SelfUpdateService.Archive.cs:10-165` | Zip/Tar/TarGz 解压，`MaxExtractBytes=4GB`、`MaxExtractEntries=200k`、拒绝绝对路径/`..`/NUL、拒绝 tar symlink/hardlink 条目（110-113）、`ResolveSafeExtractPath`（138-165） |
| 目录下载 Zip | `ContainerFileSystemAdapter.cs:646-661, 773-811`；Host `384-398, 435-479`；Docker `505-514, 535-554` | 均整包进 `MemoryStream`；Container/Host 有 2000 文件 / 500MB 上限，Docker 无上限 |
| 上传重名 | Container `822-834`、Host `481-495` | 自动 `(n)` 序号；可复用为冲突策略 `Rename` |
| JSON 序列化上下文 | `WebHost/Composition/AppJsonSerializerContext.cs:74-75, 109-124, 183-190` | Native AOT 新 DTO 必须登记于此 |
| 前端 API 映射 | `wwwroot/app/config.js:121-146`；`api/client.js` | 所有 API 路径只能出现在 `config.js`（`FE-API-OWNERSHIP`） |
| 前端文件视图 | `wwwroot/app/views/FilesView.js`（1712 行） | 新建/上传/重命名/删除/打包下载/预览/收藏；无剪贴板/多选/压缩解压/链接 |
| 前端门禁 | `wwwroot/frontend-gate.cjs:6-57` | 视图 ≤2000 行、非视图组件 ≤400 行、API 归属、弹窗 `role="dialog"`、移动端工具栏折叠、`FE-POPOVER-TELEPORT` 等 |

### 2.2 终端基础设施

| 资产 | 位置 | 现状 |
| :--- | :--- | :--- |
| 文件→终端入口 | `FilesView.js:668-679`；`FilesTerminalSwitcher.js:19-29` | push `/terminal?cwd=...(&target=host|docker:id)` |
| 终端视图 | `wwwroot/app/views/TerminalView.js` | keep-alive（`router/index.js:12`）；会话列表轮询（`136-169`）；建会话 POST（`381-399`） |
| 会话控制器 | `Features/Terminal/Routes/TerminalController.cs:39-132` | 创建会话时解析 target 与 cwd；Host 不校验路径，Docker 不校验路径，Container 校验存在且可枚举 |
| 会话管理 | `PtySessionManager.cs:34-115`；`BackgroundPtySession.cs:5-218` | 已有 `WriteInputAsync`（`70-71`）但无 HTTP 暴露；目录上报解析与 `Snapshot` |
| 目录上报解析 | `TerminalDirectoryReportParser.cs:9-47` | OSC 7 暂存，OSC 133;A 时返回并置 `IsAtPrompt`；拒绝非 file URI、远程主机、控制字符 |
| Shell 注入 | `CrossPlatformPtyEngine.cs:83-180` | Linux 本地 bash 用 `--rcfile terminal-bashrc.sh`；Host/Docker 用 `nsenter ... bash --login`/`sh`，无 rcfile |
| OSC 7 输出脚本 | `Infrastructure/Features/Terminal/Platform/shell/terminal-bashrc.sh:1-32` | `PROMPT_COMMAND` 输出 OSC 7 + 条件输出 `133;A` |
| 空闲判定 | `LinuxNativePty.cs:98-115`；`ProcessPtySession` `CrossPlatformPtyEngine.cs:261` | foreground pgid==pid、无子进程、状态 S；非 native PTY 返回 null |
| 契约/上下文 | `Contracts/Features/Terminal/Contracts/PtyContracts.cs:51-74`；`AppJsonSerializerContext.cs:183-190` | `TerminalSessionInfo.WorkingDirectory` 来自 `reportedDirectory`，`InitialWorkingDirectory` 来自启动参数 |

### 2.3 容器镜像与依赖

- `Directory.Packages.props` 集中管理版本，当前无任何归档/文件操作第三方包（1-36）。
- `Dockerfile:44-45` / `Dockerfile.dev:22-24` Alpine 运行时安装 `bash procps ... util-linux-misc cifs-utils rclone fuse3 findutils openssh-client git ffmpeg ...`；未安装 `zip/unzip/xz-utils/bzip2/p7zip`。Alpine BusyBox 自带 `tar/gzip` 等基础 applet，但不应假设 `zip/unzip/xz` 可用。
- `Dockerfile.prodfordev:27-29` Debian 侧有 `xz-utils`，仍无 `zip/unzip/7z`。
- Native AOT 编译启用 `-p:PublishAot=true`（`Dockerfile:123`）；BCL 归档 API 与静态 P/Invoke 均支持 AOT；`File.CreateSymbolicLink` / `Directory.CreateSymbolicLink` 在 .NET 10 可用；**BCL 没有公开硬链接 API**，需 P/Invoke。

---

## 3. 功能可行性矩阵（三适配器 × 能力）

| 能力 | 目标 | 可行性 | 实现方式与边界/限制 |
| :--- | :--- | :--- | :--- |
| 复制（文件/目录递归） | container | 可行 | `File.Copy` / 自实现递归；保留属性时间；不跟随符号链接（按链接复制）；检测目录循环；SMB 挂载走内核 CIFS，硬链接等特性受限 |
| 复制 | host | 可行 | 虚拟路径 → `HostPathResolver.ResolvePhysicalPath`；`HostCriticalPathGuard` 保护目标为破坏性（覆盖时） |
| 复制 | docker | 运行中可行；停机不建议 | `/proc/<pid>/root` 直通；停机只能 `GetArchive` + 临时解包 + `PutArchive`（Phase 2），v1 返回 409 |
| 移动/粘贴 | container | 可行 | 同文件系统 `File.Move`/`Directory.Move`；`IOException` 跨设备时回退「递归复制 + 删除源」，失败保留源并清理半成品 |
| 移动 | host | 可行 | 同上，经 `/proc/1/root` 物理路径；注意 `/proc/1/root` 与容器不在同一挂载点时会触发跨设备回退 |
| 移动 | docker | 运行中可行 | 现有 `RenameAsync` 已实现无覆盖改名（`341-379`）；补充覆盖策略与跨挂载回退 |
| 软链接 | container | 可行 | `File.CreateSymbolicLink` / `Directory.CreateSymbolicLink`（目标类型需 `File/Directory.Exists` 或 LinkTarget 探测）；链接文本保存用户输入的虚拟目标路径（container 内绝对路径） |
| 软链接 | host | 可行 | 物理路径在 `/proc/1/root/...`，但**链接内容必须写宿主虚拟绝对路径**（如 `/data/x`），不能写 `/proc/1/root/data/x`，否则宿主进程解析错误 |
| 软链接 | docker | 运行中可行 | 物理路径 `/proc/<pid>/root/...`，链接文本应写容器内虚拟路径；读取/解析时沿用 `ResolvePhysicalPath` 的绝对软链重映射（`DockerContainerFileSystemAdapter.cs:57-73`） |
| 硬链接 | container | 有限可行 | P/Invoke `link(2)`；仅同文件系统 `EXDEV` 失败；**目录硬链接被内核拒绝 `EPERM`**；SMB/CIFS 通常 `EPERM/ENOTSUP`；需 `lstat` 判断源非目录 |
| 硬链接 | host | 可行（同挂载点） | `link(physicalFrom, physicalTo)`；跨挂载点 `EXDEV`；受宿主保护路径限制 |
| 硬链接 | docker | 运行中可行（同挂载） | 同容器根文件系统内可行；跨容器挂载卷跳转失败；离线不可行 |
| 解压到当前目录/指定目录 | container | 可行 | BCL `ZipArchive` / `TarReader` + `GZipStream`；ZipSlip 防御；冲突策略；只读挂载拦截至 403；需限制条目/字节/压缩比 |
| 解压 | host | 可行 | `ResolvePhysicalPath` 后解压；必须防目标内已有软链祖先逃逸（检查每级父目录非 symlink/或 `realpath` 校验）；宿主核心目录写保护 |
| 解压 | docker | 运行中可行 | 解压到 `/proc/<pid>/root/<dest>`；停机建议 v1 拒绝（或 Phase 2 staging tar + `PutArchive`） |
| 压缩（目录/文件夹/多选/单文件） | container | 可行 | 默认 ZIP；可选 tar / tar.gz；流式写临时文件再响应，避免 `MemoryStream`；限制条目/字节；跳过或显式处理符号链接 |
| 压缩 | host/docker | 可行 | 同容器；Docker 停机可 Phase 2 用 `GetArchive` 直接转发 tar，v1 运行中执行 |
| 格式扩展 | 全部 | 部分可行 | BCL 支持 zip/tar/tar.gz/tgz；**不支持 tar.bz2/tar.xz/7z/rar**（返回 415 并提示）；扩展需 SharpCompress 或安装系统工具 |
| 只读挂载保护 | container/host | 可行需修正 | Container 用 `/proc/self/mountinfo`；Host 应读取 `/proc/1/mountinfo`（PID 1 宿主挂载命名空间）；Docker 读 `/proc/<pid>/mountinfo`，按容器命名空间路径匹配；系统调用返回 `EROFS` 也映射为 403 |
| 安全/权限 | 全部 | 需补齐 | Docker 适配器当前未调用 `CheckFileAccessAsync`；新写操作必须统一做 API Key 路径范围 + 安全策略 + 保护路径 + 只读检查；`HostCriticalPathGuard` 用于宿主覆盖/移动/解压等破坏性写入 |
| 同名冲突 | 全部 | 设计为策略 | `error`（默认，409）/ `rename`（自动 `(n)`）/ `overwrite`（仅文件或显式确认合并）；禁止静默覆盖；目录 `overwrite` 需区别「合并」与「替换」 |
| 跨目标粘贴 | 全部 | v1 不支持 | 剪贴板带 `target`，目标不一致时前端禁用或后端 400；跨目标复制需服务端双适配器流式转发，列为后续增强 |
| Windows 主机运行 | container(Windows) | 部分 | 硬链接用 `CreateHardLinkW`；软链接需权限；压缩解压 BCL 可用；Linux 主路径优先 |

**关键安全边界**：
- ZipSlip/路径穿越：沿用并抽取 `SelfUpdateService.Archive.cs:138-165` 的校验；解压时拒绝绝对路径、盘符、`..`、NUL、反斜杠归一化后的越界；目标规范路径必须在解压根目录前缀内。
- 压缩炸弹：同时限制条目数（建议 200k 可配置）、解压后总字节（建议默认 8GB 或磁盘配额）、单条目大小、压缩比（如 > 200:1 需确认或拒绝）、实际写出字节数（不信任 `entry.Length`）、取消令牌与超时。
- 符号链接逃逸：解压 v1 **拒绝 tar 中的 symlink/hardlink/device/fifo 条目**，ZIP 检测外部属性 Unix mode `S_IFLNK` 时同样拒绝或跳过；写入前逐级检查目标父目录不存在指向根外的软链（Host/Docker 场景 `/proc/.../root` 前缀下尤为关键）。
- 只读与保护：所有写接口先过控制器统一守卫，再在适配器内兜底（`EROFS`/`EACCES` 映射为 403）；Docker 目标补 API Key 范围与策略校验；`HostCriticalPathGuard` 对覆盖/解压/移动源删除生效。
- 性能/内存：禁止大目录全量 `MemoryStream`；压缩写临时文件/流式响应；复制支持流式 64KB 缓冲；进度状态（可选 SSE/轮询）v1 用前端忙碌态与完成 toast。

---

## 4. 第三方库与业界方案对比

### 4.1 `.NET 10 BCL + 系统工具/P/Invoke` vs `SharpCompress`

| 维度 | BCL（推荐 Phase 1） | SharpCompress |
| :--- | :--- | :--- |
| Native AOT | 原生支持，无额外风险 | 纯托管通常可 AOT，但需实际执行 AOT 发布与裁剪验证（假设：无动态反射路径；需验证版本） |
| 体积/依赖 | 0 新增包；无原生依赖 | 增加程序集体积与 Newtonsoft/其他传递依赖（视版本） |
| 格式覆盖 | zip、tar、tar.gz/tgz、单 gzip；**无 bz2/xz/7z/rar** | zip/tar/gz/bz2/xz/7z/rar（写支持有限，7z/rar 多为只读） |
| 流式与内存 | `ZipArchive`/`TarReader`/`GZipStream` 全流式；可自控缓冲 | 支持流式，但 API 抽象层更重；大包仍需注意缓冲 |
| 安全可控 | 完全自控路径校验、大小限制、拒绝链接条目 | 需确保不会自动跟随链接/写出越界；仍需自写守卫 |
| 许可/维护 | 随运行时 | MIT，社区维护（需锁定版本并做安全审计） |
| 结论 | **默认采用**；满足本次全部需求 | 仅当明确要求 `7z/rar/xz/bz2` 再引入，并追加 `PublishAot` 集成测试 |

系统命令方案（`zip/unzip/tar/ln/cp/mv`）不推荐作为主路径：
- Alpine 运行时未安装 `zip/unzip/xz` 等（`Dockerfile:44-45`），BusyBox 能力因版本而异；
- 需经 `nsenter` 进入 Host/Docker 命名空间，参数转义与路径解析风险高；
- 无法细粒度控制 ZipSlip、符号链接祖先逃逸与条目上限；
- 硬链接 `ln` 可作为 P/Invoke 失败的诊断兜底，但不应是主实现。

### 4.2 业界主流文件面板实现套路

| 产品 | 剪贴板/移动 | 软硬链接 | 压缩解压 | 文件↔终端联动 | 可借鉴 UX |
| :--- | :--- | :--- | :--- | :--- | :--- |
| 1Panel | 服务端会话内剪贴板：选中→复制/剪切→进入目标目录粘贴，移动即服务端 move/copy | 右键创建软链/硬链（硬链仅同分区） | 右键解压/压缩，弹窗选目标目录与格式，异步任务+结果提示 | 目录快捷打开终端，优先复用已有终端 | 剪贴板浮动条显示来源/数量/清空；粘贴冲突弹窗；危险操作确认 |
| FileBrowser | 浏览器本地剪贴板状态（copy/cut），粘贴调用后端 copy/move，重名自动/询问 | 未强调 GUI 链接（以终端为主） | 后端 Go archive 库，支持多格式，解压到当前/新建目录 | 从目录打开终端并带路径 | 多选批量操作、右键菜单、移动端操作栏收起、冲突反馈 |
| Cockpit | 主要是 SFTP/文件浏览与重命名/下载，复制依赖终端或简单操作 | 不提供 GUI 链接 | 基础压缩/解压 | 内置终端与主机文件浏览，无复杂目录复用 | 权限与错误提示清晰，保持轻量 |
| CasaOS | 文件应用剪贴板复制/剪切/粘贴，批量粘贴 | 以文件管理基础操作为主 | 右键压缩/解压，任务反馈 | 终端入口以应用内 shell 为主 | 卡片化移动端、操作菜单图标化、空态与进度反馈 |
| 宝塔 | 桌面式文件管理：复制/剪切/粘贴、批量选择、右键菜单 | 软链（常见）、硬链较少 | 多格式压缩/解压，解压对话框支持目标目录与覆盖选项 | 文件管理内嵌终端并支持目录同步 | 右键菜单分组、粘贴条、压缩/解压弹窗默认路径与文件名推导、冲突二次确认 |

**最佳实践收束**：
1. 剪贴板是**浏览器会话态**，携带 `{target, mode, paths, sourceDir}`；同目标才可粘贴，跨目标明确禁用并提示；
2. 移动/复制/解压/链接均为「目标路径 + 冲突策略」显式选择，不静默覆盖；
3. 解压默认「解压到当前目录」或「解压到 `<archive>` 同名目录」，并让用户可改为任意目录；
4. 压缩默认 ZIP，输出名 `<name>.zip` / `<name>.tar.gz`，放在源条目所在目录，多选时默认 `archive.zip` 并可编辑；
5. 终端联动应复用同目标、同目录会话；目录不一致时通过受控后端接口切换，而不是前端盲目键入命令。

---

## 5. 终端目录联动根因分析（精确证据）

### 5.1 端到端链路

1. `FilesView.js:669-679` `openTerminal()`：把当前 `currentPath` 放入 `route.query.cwd`，`host` 放 `target=host`，Docker 放 `target=docker:<id>`（Container 不放 target）。
2. `FilesTerminalSwitcher.js:19-29`：支持从 `/files` 切 `/terminal` 时同样带 `cwd`/`target`；反向「切到文件」只 push `/files`，不携带当前终端目录。
3. `TerminalView.js`（keep-alive，`router/index.js:12`）：
   - setup 时按 route 构造首个 tab（`108-120`）；
   - `onMounted` 恢复 `sessionStorage` 标签并决定激活哪个（`706-725`）；
   - `watch` 监听 `cwd/open/exec/target/forceNew`（`727-744`）；
   - 建会话 POST `/api/Terminal/Sessions`（`381-399`），response 回填 `workingDirectory`（`423`）；
   - `refreshSessions` 将会话列表的 `session.workingDirectory` 写入 `tab.currentWorkingDirectory`（`150-153`）。
4. `TerminalController.CreateSession`（`39-132`）：解析 target，计算 `cwd`，调用 `PtySessionManager.CreateSessionAsync`，返回 sessionId/pid/cwd。
5. `PtySessionManager` / `BackgroundPtySession`（`PtySessionManager.cs:34-48`，`BackgroundPtySession.cs:35-49, 130-152`）：后台泵读取 PTY 输出，`TerminalDirectoryReportParser` 提取 OSC 7 + OSC 133;A，`Snapshot` 暴露 `workingDirectory`（`reportedDirectory`）。
6. Shell 侧：本地 bash 通过 `--rcfile terminal-bashrc.sh`（`CrossPlatformPtyEngine.cs:171-180`）在每次 `PROMPT_COMMAND` 输出 OSC 7（`file://<percent-encoded PWD>`）与条件 OSC 133;A（`terminal-bashrc.sh:6-32`）。

### 5.2 根因清单（以代码为准）

| # | 根因 | 精确证据 | 后果 |
| :--- | :--- | :--- | :--- |
| R1 | **失活态路由 watcher 误触发**：`TerminalView` keep-alive 停留在 `/files` 时，全局 `route.query.target` 因文件视图切换目标/切路径而变化；watcher 条件 `requestedTarget()?.startsWith('docker:') || requestedTarget() === 'host'` 在无 `cwd` 时也会 `addTab(undefined, target, ...)` | `TerminalView.js:727-744`（无 `route.path === '/terminal'` 与 `pageActive` 守卫）；`FilesView.js:650-678` 会 `router.replace/push` 改变 query | 在文件页切换 Host/Docker 目标或打开时凭空创建/切换终端标签、触发建会话或错误激活 |
| R2 | **首次进入永不复用**：`onMounted` 只要 `saved.length > 0` 且存在显式 `cwd`，`tabs = [...saved, initial]`，`restored` 被忽略；且 `restored` 只按 `directoryRequest` 匹配，不校验 `target` | `TerminalView.js:709-718` | 从文件首次切终端总是新建标签，重复 PTY；同路径不同目标可能错配 |
| R3 | **复用匹配字段不可靠**：`currentWorkingDirectory` 依赖 `refreshSessions` 异步拉取（启动后 5 秒轮询、缓存 3 秒），刚进入时为空；`directoryRequest` 只在创建 tab 时写入且从未随实际 cwd 更新 | `TerminalView.js:136-169, 151-153, 563, 733-738` | 已存在正确目录终端匹配不到 → 重复新建；用户 `cd` 走后仍因旧 `directoryRequest` 被误判复用 |
| R4 | **复用只切标签不切目录**：命中分支只有 `switchTab(existing.id); return;`；后端无「切换会话目录」接口，`WriteInputAsync` 也未暴露 HTTP；新标签只在创建 PTY 时设置初始 `cwd` | `TerminalView.js:733-738, 546-549`；`TerminalController.cs:15-140`；`PtyContracts.cs:38-49`；`PtySessionManager.cs:70-71` | 复用已有终端时目录不跟随文件管理器；当前目录与期望不一致 |
| R5 | **持久化/附加丢失 `target`**：`saveTerminalTabs` 只保存 `id,title,sessionId,workingDirectory,directoryRequest`；`attachBackground` 新建 tab 不含 `target` | `api/client.js:42-55`；`TerminalView.js:671-678` | 刷新后/从后台会话连接后 Host/Docker 标签退化为 `container`，复用匹配失败，甚至用错误目标重建会话 |
| R6 | **Docker 目标身份不一致**：创建会话时后端把 target 改为 `docker:<id>:<pid>` 并存入会话信息；前端 tab 的 target 是 `docker:<id>`；匹配又比较 `t.target === target` | `TerminalController.cs:61,116-121`；`BackgroundPtySession.cs:20,47`；`TerminalView.js:734` | Docker 场景下会话列表 target 与 tab/query target 永远不相等，无法按目标复用 |
| R7 | **Host/Docker 无目录/Osc 上报**：Host/Docker 终端由 `nsenter ... bash --login` / `sh` 启动，未加载 `terminal-bashrc.sh`；只有本地默认 bash 使用 `--rcfile` | `CrossPlatformPtyEngine.cs:88-103, 105-133, 171-180`；`terminal-bashrc.sh:1-32` | Host/Docker 会话 `reportedDirectory` 永远为空，`workingDirectory` 始终 null，只能靠初始值且无法感知 `cd` |
| R8 | **目录上报与空闲门控耦合缺陷**：脚本仅在 `jobs -pr` 为空时发 `133;A`；解析器只有遇到 `133;A` 才返回暂存的 OSC 7 路径；`Snapshot` 只有 `atPrompt && IsShellIdle == true` 时才提交 `reportedDirectory`，且 `LinuxNativePty.IsShellIdle` 要求无子进程，非 native 返回 null | `terminal-bashrc.sh:26`；`TerminalDirectoryReportParser.cs:28-33`；`BackgroundPtySession.cs:39-47, 134-136`；`LinuxNativePty.cs:98-115`；`CrossPlatformPtyEngine.cs:261` | 有后台任务、慢命令、非 native PTY 或权限读取 `/proc` 失败时目录上报永不提交；`workingDirectory` 长期为空导致复用失效 |
| R9 | **路径校验/映射与规范化不一致**：Container 校验路径存在且可枚举；Host 仅 `Path.IsPathFullyQualified` 后直接用（不校验存在、不规范化 `..`）；Docker 不校验，shell 端 `cd "$1" 2>/dev/null \|\| cd /` 静默回退；Host 回退 `/root`；前端匹配用严格字符串相等，不处理尾斜杠/软链规范化 | `TerminalController.cs:62-93`；`CrossPlatformPtyEngine.cs:93-101, 117-132`；`TerminalView.js:734` | 无效目录静默落到 `/` 或 `/root`，会话与文件路径不一致；非规范路径字符串匹配失败 |
| R10 | **同 query 再次点击与路由意图未处理**：watcher 只在依赖值变化时执行，且 `onMounted`/`onActivated` 不同步处理最新 query；`FilesView.openTerminal` 对 `directoryReady/loading` 守卫 | `TerminalView.js:706-755, 727-744`；`FilesView.js:669-679` | 已在终端页切换 tab 后，从文件再次点同目录可能不切换/不纠正目录 |

> 说明：R1/R2/R3/R4/R5/R6/R9/R10 由静态代码路径直接推导；R7/R8 的运行时表现与具体 shell/容器环境有关，但 Host/Docker 无 rcfile 导致无 OSC 7 是确定的（`CrossPlatformPtyEngine.cs:98,128` 未带 `--rcfile`）。

---

## 6. 可执行实施方案

### 6.1 后端文件 API 契约与适配器扩展

**路由（`FilesController.cs`，或新增 partial 文件避免超过单文件职责，保持 `[ApiController] [Route("api/[controller]")]`）**：

| 方法 | 路由 | 请求 DTO | 响应 | 说明 |
| :--- | :--- | :--- | :--- | :--- |
| POST | `/api/Files/Copy` | `FileTransferRequest { SourcePaths[], DestinationDirectory, Target, ConflictPolicy }` | `FileOperationResponse { Ok, Results[{Source, Destination, Status}] }` | 单/多选复制到目标目录 |
| POST | `/api/Files/Move` | 同上（可加 `DeleteSourceOnCopy=true`） | 同上 | 粘贴剪切；同目标移动，跨设备回退复制+删除 |
| POST | `/api/Files/Link` | `FileLinkRequest { SourcePath, DestinationPath, Target, LinkKind: symbolic\|hard }` | `CreateFileResponse` | 软链/硬链；硬链仅非目录同挂载 |
| POST | `/api/Files/Extract` | `ArchiveExtractRequest { ArchivePath, DestinationDirectory?, CreateSubfolder, Target, ConflictPolicy, EntryPaths? }` | `FileOperationResponse` | `DestinationDirectory` 为空即当前目录（压缩包父目录） |
| POST | `/api/Files/Compress` | `ArchiveCompressRequest { SourcePaths[], DestinationPath?, Format: zip\|tar\|tar.gz, Target, CompressionLevel?, IncludeSymlinks? }` | `CreateFileResponse` | 目录/多选/单文件；默认输出 `<name>.zip` |
| GET | `/api/Files/Archive`、`/api/Files/ArchiveEntry` | 现有 | 现有 | 扩展 `target` 到 host/docker（抽取通用逻辑） |

**控制器统一守卫顺序**（所有写操作都调用，任何一项失败即返回）：
1. 规范化所有路径（按 target：container 用 `FileBrowserPath.Normalize`，host/docker 用 `HostPathResolver.NormalizePosixPath`，Docker target 解析 `docker:<id>` 并与路径隔离）。
2. API Key 路径范围 + 安全策略（Container/Host `CheckFileAccessAsync`；**为 Docker 新增同构校验**，`SourcePaths` 读、`Destination` 写）。
3. 只读挂载：Container `/proc/self/mountinfo`；Host `/proc/1/mountinfo`（修正 `ReadOnlyMountDetector` 支持传入 mountinfo 路径/目标）；Docker `/proc/<pid>/mountinfo`；任何 `EROFS` 异常映射 403。
4. 保护路径：Container `IsProtected`；Host `HostCriticalPathGuard`（移动/覆盖/解压/删除源按 destructive）；Docker 禁止根目录与敏感前缀策略可按需配置。
5. 冲突策略：`error` 默认 409 `{ code: "target_exists", conflicts: [...] }`；`rename` 复用 `UniquePath`；`overwrite` 仅允许文件或显式 `merge`。
6. 审计日志复用 `IOperationLogger.LogAsync`。

**`IFileSystemTargetAdapter` 新增方法签名建议**（`IFileSystemTargetAdapter.cs:7-68`）：

```csharp
Task<IResult> CopyAsync(FileTransferRequest request, HttpContext httpContext, CancellationToken ct = default);
Task<IResult> MoveAsync(FileTransferRequest request, HttpContext httpContext, CancellationToken ct = default);
Task<IResult> LinkAsync(FileLinkRequest request, HttpContext httpContext, CancellationToken ct = default);
Task<IResult> ExtractArchiveAsync(ArchiveExtractRequest request, HttpContext httpContext, CancellationToken ct = default);
Task<IResult> CompressAsync(ArchiveCompressRequest request, HttpContext httpContext, CancellationToken ct = default);
```

> 为避免三套实现重复膨胀，新增共享服务 `Features/Files/Services/FileOperationService.cs`（物理路径操作、冲突策略、递归复制、Zip/Tar 安全读写、P/Invoke 链接、错误映射），以及 `ArchivePathGuard.cs`（从 `SelfUpdateService.Archive.cs:138-165` 抽取的路径校验 + 符号链接祖先检查 + 限制常量）；三适配器只负责「虚拟路径 → 物理路径」与目标特性（SMB/停机/权限/只读）。

**三套适配器实现要点**：
- `ContainerFileSystemAdapter`：物理路径=规范化虚拟路径；SMB 挂载（`ListAsync:95-118`）路由仍走文件系统，但提前检测链接/硬链能力，失败返回明确 400；数据目录保护（`813-820`）；Windows 下 P/Invoke `CreateHardLinkW`，软链失败提示权限。
- `HostPiercingFileSystemAdapter`：`EnsurePrivileged`（`57-66`）复用；所有路径经 `HostPathResolver.ResolvePhysicalPath`；软链目标文本写虚拟宿主路径；`HostCriticalPathGuard` 拦截核心目录；Host 目标只读用 `/proc/1/mountinfo`（`HostPathResolver.HostProcRoot` 同源）。
- `DockerContainerFileSystemAdapter`：`ExtractContainerId`（`29-47`）复用；运行判定 `inspect.Running && inspect.Pid > 0 && /proc/<pid>/root`；运行中走 ProcRoot；停机只读操作保留，写操作 v1 返回 409「容器未运行，暂不支持写操作」；补路径策略校验与只读检测；所有物理路径解析沿用 `ResolvePhysicalPath`（`49-76`）避免绝对软链逃逸。
- 压缩解压共享：`ZipArchiveMode.Create` 写临时文件（同目标目录或系统临时目录）后原子 `File.Move`；tar 用 `TarWriter`，gz 用 `GZipStream`；解压 `ZipArchiveMode.Read` / `TarReader`，按 `MaxArchiveEntries=200_000`、`MaxExtractBytes=8GB`（可配置）、压缩比阈值、实际写出计数；拒绝链接/设备条目；解压后返回创建条目数。文件系统锁/跨设备/权限/磁盘满映射为结构化错误。

**Native AOT 注册**：新 DTO `FileTransferRequest`、`FileLinkRequest`、`ArchiveExtractRequest`、`ArchiveCompressRequest`、`FileOperationResponse` 加 `[JsonSerializable]` 到 `AppJsonSerializerContext.cs`（参考现有 `PathRequest/RenameRequest` 位置 `109-124`）；P/Invoke 使用静态 `[DllImport("libc", EntryPoint = "link", SetLastError = true)]`（NativeAOT Linux 支持），errno 通过 `Marshal.GetLastPInvokeError()` 读取；不依赖反射序列化。

### 6.2 终端目录联动修复方案

**后端**：
1. **受控切目录 API**（推荐）：新增 `POST /api/Terminal/Sessions/{sessionId}/ChangeDirectory`，请求 `{ workingDirectory, target }`，返回校验后的 `workingDirectory`/状态。实现要点：
   - 校验会话存在、未退出、`target` 规范化后与会话记录匹配（Docker 比较 `docker:<id>`，忽略 `:<pid>` 后缀；Host 精确 `host`）；
   - 校验路径：Container 保持 `Path.GetFullPath` + 存在/可枚举 + `PathScopeGuard`；Host 用 `HostPathResolver.NormalizePosixPath` 并检查 `/proc/1/root` 下存在且可读；Docker 用容器路径 + `/proc/<pid>/root` 存在检查，不再静默回退；
   - 仅当会话处于可安全注入状态才接受：`!HasExited && pty.IsShellIdle == true && atPrompt`（新增 `BackgroundPtySession.TryChangeDirectoryAsync` 在 `inputGate` 内检查），否则返回 409 `{ code: "session_busy" }`；前端可选择「新开标签」或提示；
   - 注入内容：`cd -- '<single-quote-escaped path>'\r`，经专用内部写入路径（不设置 `hasInput=true`、不触发用户输入计时，但仍走 `inputGate` 串行化），重置目录解析状态等待新的 OSC 7 上报；成功后以新上报或目标值更新会话目录。
2. **Host/Docker 目录上报**：
   - `CrossPlatformPtyEngine.cs:88-133`：在 `nsenter` 启动命令中注入等价的 `PROMPT_COMMAND` 上报函数（或通过可访问的临时 rc 文件/环境变量注入；容器内不存在 `/app/terminal-bashrc.sh`，不能直接引用），确保 Host/Docker 会话也输出 OSC 7 + 133;A；同时在 `terminal-bashrc.sh:26` 取消「有后台任务就不发 133;A」对目录上报的阻塞（把目录上报与提示符就绪拆分，或引入单独的 OSC 7 完成信号）。
   - `BackgroundPtySession.cs:39-47`：`Snapshot` 中 `workingDirectory` 应优先返回最近一次 OSC 7 报告的目录（即使 shell 忙/后台任务，只要路径合法即可用于匹配），`IsShellIdle` 仅用于清理与注入安全判定；若尚无上报，返回 `reportedDirectory ?? cwd`（`initialWorkingDirectory`），避免会话列表永远为空。`TerminalDirectoryReportParser.cs` 可支持 OSC 7 独立更新与 `133;A` 就绪两种状态，保持路径安全校验（拒绝远程 host、控制字符、非绝对路径）。
   - 保持 `Terminal-bashrc` 的 `PWD` 编码兼容中文/空格/特殊字符；前端比较统一规范化（去尾斜杠、保留根 `/`），必要时由后端返回规范化路径。
3. **Docker target 规范化**：统一对外会话 `target` 为 `docker:<shortOrFullId>`（不带 `:pid`），内部另存 `pid` 字段；或在比较与响应中显式规范化，避免 R6。

**前端（`TerminalView.js` / `api/client.js` / `config.js`）**：
1. `config.js` 增加 `terminal.changeDirectory: (id) => ...`；`client.js` 的 `saveTerminalTabs` 补存 `target`（并兼容旧数据）；`attachBackground` 写入 `session.target` 规范化值。
2. 提取 `openInTerminal(dir, target, { forceNew })`：
   - 路由 watcher 增加 `route.path === '/terminal'` 与激活态守卫，避免 R1；`onActivated` 与 query 变化统一调用幂等处理；同 query 再次进入主动按当前意图聚焦（用路由 `open` 序号或 `watch` 后状态变化兜底）。
   - 复用候选 = 当前 tabs + `backgroundSessions`，条件：规范化 target 相等 + `(normalized(workingDirectory) ?? normalized(initialWorkingDirectory)) === normalized(dir)`；优先当前已连接/匹配会话；若匹配会话当前目录字段缺失/不一致，调用 `ChangeDirectory`。
   - `onMounted` 不再无条件追加新标签：显式 `cwd` 时先走同一复用逻辑，未命中才新建；复用命中则 `switchTab`/附加。
   - 新建标签保留 `workingDirectory`，建会话成功后以响应 cwd 为准，并在轮询中持续更新。
3. `FilesTerminalSwitcher.js`：反向切回文件时携带当前激活终端的工作目录（`/files?path=...&target=...`），形成双向联动。
4. 复用/切换期间显示轻量忙碌态，失败 toast 并保留原标签，不静默丢失目录。

### 6.3 前端文件管理 UI/交互设计

遵循 Vanilla ESM、Vue 组件、`frontend-gate.cjs` 门禁与 `docs/ui/standards/frontend-ui-and-interaction-handbook.md`：

**组件拆分（避免 `FilesView.js` 超过 2000 行门禁，当前 1712 行）**：
- `app/store/filesClipboard.js`（非 views，≤400 行）：响应式剪贴板 `{ target, mode: 'copy'|'cut', paths[], sourceDirectory }`。注意 `FE-STORAGE`：不在视图里直接读写 localStorage/sessionStorage；v1 内存态即可（刷新清空），如需持久化必须走 `api/client.js` 并同步更新门禁白名单。
- `app/components/files/FileContextMenu.js`（≤400 行）：右键/更多按钮菜单，`Teleport to="body"` 固定定位（`FE-POPOVER-TELEPORT`），点击外部/Esc 关闭；动作分组：打开/预览、复制、剪切、粘贴（目录/空白区）、重命名、删除、下载、压缩、解压（仅压缩包）、创建软链接/硬链接、在终端打开。移动端复用行内展开操作/ActionSheet，不依赖 hover。
- `app/components/files/FileOpsModals.js`（≤400 行）：移动目标目录选择、链接弹窗（名称/类型/目标）、解压弹窗（目标目录默认当前目录或同名子目录、冲突策略）、压缩弹窗（格式 zip/tar/tar.gz、输出名、路径、是否包含符号链接）、冲突确认；统一 `role="dialog" aria-modal="true"`、可访问名称、`@click.self` 关闭（`FE-ARIA-DIALOG`、`FE-MODAL-BACKDROP-DISMISS`）。
- `app/composables/useFileOps.js`（≤400 行）：API 调用（经 `http` 与 `API.files.*`）、成功后刷新 `load()`、toast、忙碌/错误状态、同目标剪贴板校验。
- `FilesView.js` 仅增加：多选状态（每行 checkbox/长按选择模式、全选、已选计数）、`FileClipboardBar` 浮动条（显示「已复制 N 项 · 来源路径」+ 粘贴/清空）、工具栏「压缩所选/粘贴」入口（按可用态禁用）、右键菜单与弹窗挂载。保持移动端单行 `.panel.mobile-toolbar` + 折叠抽屉结构、`FE-CONTAINER-HEIGHT-LIMIT` 列表高度约束、`AppIcon` 图标、语义令牌，无硬编码颜色/小字号。
- `FileClipboardBar` 放在视口底部/工具栏上方并参与移动端安全区（参考 `.terminal-keybar`/`--tabbar-height` 约束）。

**关键交互**：
- 复制/剪切只入剪贴板不立即修改；粘贴到当前目录（或右键目标文件夹）调用 Copy/Move；剪切粘贴成功后清空剪贴板；跨 target 粘贴按钮禁用并说明原因。
- 只读挂载、`virtualRoot`、受保护路径下写动作禁用/后端拒绝并 toast；Host 目标保留高危提示条文案。
- 压缩/解压默认值：解压弹窗默认「解压到当前目录」，可勾选「解压到 `<stem>/`」；目标路径可改为当前目标下的任意目录（服务端校验）。压缩默认 ZIP，单文件/多选/目录统一走同一请求，多选默认 `archive.zip`，自动防重名提示。
- 链接弹窗：硬链接提示「仅同挂载分区且不能作用于目录」；软链接展示目标路径解析关系（Host/Docker 用目标环境虚拟路径）。
- 删除/覆盖/移动前二次确认；长任务按钮忙碌态并可取消（前端 Abort 仅取消请求等待，服务端按 `CancellationToken` 中止并清理半成品）。

### 6.4 测试与验收计划

**后端单测（xUnit，`tests/LinuxWebTool.UnitTests` / `ArchitectureTests`）**：
- 文件操作：复制文件/目录递归、符号链接保留/不跟随、跨设备移动回退、冲突策略 error/rename/overwrite、只读/保护路径拒绝、Docker 停机 409、Docker 策略校验、Host 虚拟路径映射与 `HostCriticalPathGuard`、硬链接同挂载成功/跨挂载 `EXDEV`/目录 `EPERM` 错误映射、软链目标文本正确（Host 写虚拟路径而非 `/proc/1/root`）。
- 归档：zip/tar/tar.gz 往返压缩解压；ZipSlip（`../`、绝对路径、NUL、反斜杠）、tar symlink/hardlink/device 拒绝、条目数/字节/压缩比上限、目标已有软链祖先拒绝、解压到指定目录/自动子目录、单文件/多选压缩。
- 终端：`ChangeDirectory` 在空闲/忙碌/已退出/目标不匹配时的行为；路径校验三目标；OSC 7 与 133;A 拆分、后台任务场景、Host/Docker 注入 hook；`Snapshot` 在未上报时回退初始目录；`saveTerminalTabs` 往返保留 target（前端测试覆盖）。
- AOT/集成：`dotnet publish -p:PublishAot=true` 冒烟；在 Alpine 容器验证 `libc link`；前端门禁 `node frontend-gate.cjs`、`verify-ui-and-agent-contracts.mjs`、`token-lint.cjs`。
- 前端 node:test：新增 `tests/frontend/files-ops.test.mjs`（剪贴板状态/跨目标禁用/冲突弹窗调用/多选压缩）、`terminal-directory-link.test.mjs`（watcher 失活态守卫、同目录复用、target 规范化与持久化、ChangeDirectory 调用、勿盲目 WebSocket 发送）；更新 `files-large-dir-perf`/`mobile-responsive-gates`/`terminal-sessions-polling` 断言。
- 在线验收：向 `scripts/acceptance-cases.json` 追加 `UI-*`/`http-probe` 用例（复制/移动/链接/压缩/解压、ZipSlip 负例、只读负例、文件→终端复用与 `cd`），按 `scripts/accept-live.ps1 -Target Dev -Mode AutoOnly` 验收。

### 6.5 分阶段落地建议

1. **Phase 1（后端安全底座）**：抽取 `ArchivePathGuard` / `FileOperationService`；修正只读检测与 Docker 策略校验；实现 Copy/Move/Link/Extract/Compress 与 AOT JSON 注册；补单测。
2. **Phase 2（前端文件管理）**：剪贴板 store、右键菜单、模态框、多选与移动端适配；门禁与契约测试。
3. **Phase 3（终端联动修复）**：路由 watcher 守卫、复用逻辑重构、target 持久化/规范化、后端 `ChangeDirectory` 与 Host/Docker 上报 hook；补终端测试与真机验收。
4. **可选增强**：Docker 停机容器 staging Tar 解压/压缩；SharpCompress 扩展 `7z/rar/xz/bz2`（需 AOT 验证）；跨目标复制。

---

## 7. 风险与待验证项

- SharpCompress 在 Native AOT/裁剪下的具体表现、BusyBox `unzip/xz` 可用性未实测，当前方案不依赖它们。
- Host 目标只读挂载以 `/proc/1/mountinfo` 为准依赖 `--pid=host` 且 PID 1 为宿主 init；需在部署形态下验证 `/proc/1/root` 与 mountinfo 一致性。
- Docker 通过 `/proc/<pid>/root` 写文件受 LWT 进程凭据/umask 影响，可能改变容器内属主与权限；需确认是否接受或后续通过容器 `exec` 执行。
- `nsenter` 中注入 Bash `PROMPT_COMMAND` 的兼容性（目标容器可能只有 `sh`/`ash`、非 Bash 或无作业控制）需在 Alpine/Debian/精简镜像分别验证；非 Bash shell 需降级为周期性后端探测或前端提示。
- 大目录压缩/复制为同步请求时可能触及代理/浏览器超时；若超过阈值需改为后台任务 + 状态轮询（当前设计预留上限与取消）。
- 终端忙碌判定依赖 `IsShellIdle`；在非 native PTY（Windows 或 `liblinuxwebtool_pty.so` 缺失）返回 null 时 `ChangeDirectory` 应保守拒绝并引导新开标签。
