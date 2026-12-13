# 文件管理器 Monaco 代码编辑器：设计与契约

> 状态：已实施（2026-12-13）
> 范围：`FilesView` 文本编辑弹窗、`CodeEditor` 组件、Monaco 资源自托管
> 前置文档：[容器终端与文件管理可行性方案](./container-terminal-and-file-manager-feasibility-study-and-architecture-plan.md)、[11. 运行时自准备插件](./plugin-development-guide/11-runtime-provisioning-and-external-service-integration.md)

---

## 1. 结论

在现有 `FilesView` 的文本编辑弹窗内，用自托管 **monaco-editor-core 0.52.2** 的编辑器替换裸 `<textarea>`。

- 复用现有 `FilesController`（`GET/POST /api/Files/Content`）与 `IFileSystemTargetAdapter`（`container` / `host` / `docker:*`）。
- 零新端口、零 Node 运行时、零镜像依赖、零构建步骤。
- 资源随 `wwwroot` 静态托管，AOT 构建期自动打进程序集。

不含：完整 VS Code 工作台、LSP 语义补全、多文件标签页、终端。这些属于二期独立插件（见 §7）。

---

## 2. 为什么不用完整 `monaco-editor`

实测（`monaco-editor@0.52.2` 解包）：

| 方案 | 首次加载行为 | 体积 |
| :--- | :--- | :--- |
| `monaco-editor` 完整包 `editor.main` | 立即 require `vs/language/{typescript,css,html,json}/monaco.contribution`，进而拉 4 个语言服务与对应 Worker | 3.77MB 主包 + 5.7MB `tsWorker` + 0.78/0.45/0.13MB 其余 Worker |
| `monaco-editor-core` + `basic-languages` 分词器 | 只加载编辑器内核；语言按 `require` 按需取单个 Monarch 文件 | 3.73MB 主包 + 0.47MB 全部 81 个分词器 |

探针还发现：完整包的 4 个语言服务通过相对路径 `vs/language/.../xxxMode.js` 懒加载，在 `/app/` 子路径下会 404，除非同时正确配置 `paths` 与 Worker。**本项目不需要 TS/CSS/HTML 语义服务**（浏览器端没有工程上下文，补全价值低），因此选 core + Monarch。

产物：`app/vendor/monaco` 共 **5.1MB / 89 文件**（含 `LICENSE`、`ThirdPartyNotices.txt`、`codicon.ttf`、`nls.messages.zh-cn.js`）。

---

## 3. 契约

### 3.1 资源布局

```
src/LinuxWebTool.WebHost/wwwroot/app/vendor/monaco/
├── LICENSE
├── ThirdPartyNotices.txt
└── vs/
    ├── loader.js                    # AMD loader（与 monaco 内部 require 兼容）
    ├── nls.messages.zh-cn.js        # 中文 UI 文案（loader 的 vs/nls 配置按需请求）
    ├── base/worker/workerMain.js    # 默认 Worker 入口
    ├── base/browser/ui/codicons/codicon/codicon.ttf
    ├── editor/editor.main.{js,css}  # 编辑器内核
    └── basic-languages/<id>/<id>.js # 81 个 Monarch 分词器
```

**硬约束（探针实测）**

1. **必须使用绝对 URL**。Monaco 的默认 Worker 工厂会在 Blob 内 `importScripts`，相对路径按 origin 解析、忽略 `<base href="/app/">`，导致 `/app/` 前缀丢失。
2. **loader 只能注入一次**。重复注入会覆盖全局 `define/require`，编辑器静默失效。
3. **语言分词器必须按需 `require` + Promise 记忆**，否则并发打开多个文件会重复注册。

### 3.2 前端模块契约

| 模块 | 导出 | 职责 |
| :--- | :--- | :--- |
| `utils/monacoLanguages.js` | `LANGUAGE_BY_EXTENSION`、`MONARCH_LANGUAGES`、`JSON_MONARCH`、`languageForPath(path)`、`registeredLanguageIds()` | 纯数据/纯函数；扩展名 → 语言 ID，Monarch 目录映射，JSON 内置 Monarch |
| `utils/monacoLoader.js` | `loadMonaco()`、`ensureLanguageRegistered(monaco, id)` | 脚本注入、AMD 配置、Worker 寻址、语言注册；两者均幂等，失败重置状态可重试 |
| `components/CodeEditor.js` | 默认导出 Vue 组件 | Monaco 实例生命周期、`v-model`、脏标记、`Ctrl/Cmd+S`、主题 `lwt-dark`、加载失败降级 |
| `views/FilesView.js` | — | 弹窗容器、读取/保存调用、未保存关闭确认、Monaco 失败回退 textarea |

### 3.3 CodeEditor 组件契约

| Prop | 类型 | 默认 | 说明 |
| :--- | :--- | :--- | :--- |
| `modelValue` | `String` | `''` | 受控内容；外部变更经 `setValue` 同步 |
| `path` | `String` | `''` | 用于解析语言与显示上下文 |
| `readOnly` | `Boolean` | `false` | 加载/保存期间锁定 |

| Event | 载荷 | 说明 |
| :--- | :--- | :--- |
| `update:modelValue` | `String` | 内容变化 |
| `save` | — | `Ctrl/Cmd+S` |
| `dirty-change` | `Boolean` | 脏标记变化 |
| `ready` | — | 编辑器创建完成 |
| `editor-error` | `String` | 加载失败，父级降级 |

### 3.4 FilesView 弹窗行为

| 边界 | 行为 |
| :--- | :--- |
| 加载失败 | `toast.error` 并关闭弹窗（沿用原逻辑） |
| 保存失败 | `toast.error`，弹窗保持、内容保留 |
| 保存成功 | 清除脏标记、`toast.success`、刷新目录列表；**不关闭弹窗**（原实现会关闭） |
| 未保存关闭 | `openConfirm` 二次确认，确认后丢弃 |
| Monaco 加载失败 | 记录 `editorFallback`，同一弹窗内回退为 `textarea` |
| 快速连点保存 | `editorSaving` 守卫，重复调用直接返回 |
| 只读目标 | `editorLoading || editorSaving` 期间 `readOnly=true` |

### 3.5 语言支持

覆盖项目主语言与常见配置：C#/JS/TS/Python/Go/Rust/Java/PHP/Ruby/Shell/PowerShell/Bat/Markdown/YAML/XML/HTML/CSS/SCSS/Less/INI/SQL/Dockerfile/JSON。

- 扩展名识别大小写无关；`Dockerfile`、`Makefile` 按文件名识别。
- 未识别回退 `plaintext`，不报错。
- **JSON 使用内置最小 Monarch**（`monaco-editor-core` 不含 JSON 分词器，完整包的 JSON 走语言服务 + Worker，本项目不引入）。

---

## 4. 与既有门禁的关系

| 门禁 | 结论 |
| :--- | :--- |
| `FE-FILE-SIZE-LIMIT` | `FilesView.js` 683 行（上限 2000），新模块 111/123/152 行（上限 400） |
| `FE-THEME-FORM-CONTROL-DARK` | 回退 `textarea` 保留 `.input` 类 |
| `FE-CONTAINER-HEIGHT-LIMIT` | 编辑器宿主 `flex-1 min-h-0`，弹窗 `h-[88vh]` |
| `FE-API-OWNERSHIP` / `FE-API-METHOD` | 未新增 API 路径，仅复用 `API.files.content` |
| `FE-CRLF-FORBIDDEN` | 新增文件均为 LF |
| `LinuxArch011` | `FilesView` 中 `DELETE` 调用仍为 2 处 |
| `security-gate --full` | 通过（含 vendor 资源，二进制约 89 文件） |

---

## 5. 实施记录

1. 只读核实：`FilesView` 编辑器弹窗、`FilesController`、`IFileSystemTargetAdapter`、`PluginIngressMiddleware` 保留路由、静态资源管线、镜像基础（Alpine/musl）。
2. Monaco 探针（独立临时目录 + `python -m http.server` + Playwright）验证：
   - 子路径 AMD 加载；
   - C#/JSON 分词生效（`keyword.public.cs` 等 token）；
   - `monaco.editor.createDiffEditor` 与 `getLineChanges` 正常；
   - zh-cn NLS 注入（`_VSCODE_NLS_LANGUAGE === 'zh-cn'`，35568 字符）；
   - codicon 字体加载；
   - 完整包语言服务在子路径 404（据此改为 core）。
3. 落地代码 + 6+6 条前端行为测试。
4. 开发容器（`linuxwebtool-dev`，5271）浏览器验收：打开 `/app/appsettings.json`，Monaco 渲染、JSON 分词、脏标记、保存成功、关闭、磁盘内容一致、零 `pageerror`。

---

## 6. 验证命令

```powershell
# 前端架构门禁 + 行为测试
node src/LinuxWebTool.WebHost/wwwroot/frontend-gate.cjs

# 新增测试
node --experimental-vm-modules --test tests/frontend/monaco-*.test.mjs

# 全部前端测试
node --experimental-vm-modules --test tests/frontend/*.test.mjs

# 后端
dotnet build LinuxWebTool.slnx -c Release --nologo
dotnet test tests/LinuxWebTool.ArchitectureTests/LinuxWebTool.ArchitectureTests.csproj -c Release --no-build
dotnet test tests/LinuxWebTool.UnitTests/LinuxWebTool.UnitTests.csproj -c Release --no-build

# 凭据门禁
node .githooks/security-gate.cjs --full
```

---

## 7. 二期：完整 Web VS Code 插件（未实施）

形态参照 `plugins/cloudcli`：`Resident` + `hooks/boot.sh` 引导 + 桥接进程 + 独立端口 + iframe 工作区。

已核实的关键事实（用于后续决策）：

| 项 | 事实 |
| :--- | :--- |
| 运行镜像 | Alpine/musl（`Dockerfile:14` `runtime-deps:10.0-alpine`） |
| code-server npm 包 | 要求 Node 24；`postinstall.sh` 在 `lib/vscode` 内装原生模块，Alpine 需 `alpine-sdk bash libstdc++ libc6-compat python3 krb5-dev` |
| 官方预编译包 | glibc Node；官方 FAQ 与 issues 均不支持 Alpine |
| 生产网络 | `github.com:443` 不通，release 包不可直取；npmmirror 的 `code-server` 版本滞后（4.106.3） |
| 子路径 | 不可用：`HostReservedRoutes` 短路 `/api/`、`/app/`、`/assets/`、`/terminal`，且 Ingress 不改写响应体 |
| 端口 | 开发容器仅发布 `18080-18090`、`10801-10815`；已占 18080/18084/18085/18090 |
| 磁盘 | 宿主 `/var/lib/docker` 剩约 2.7GB；容器 `/app/data` 剩约 2.7GB |
| 体积 | npm 形态解包 177MB + 原生依赖树，估 400-700MB |
| 调试能力 | 生产镜像无 .NET SDK，VS Code 内 C# 补全不可用（本仓主语言） |

若启动二期，需先决策：是否接受 musl 自编译工具链常驻、磁盘预算、以及代码访问边界（bind mount vs `/proc/1/root` 穿透）。

---

## 8. 回退方式

删除新增文件并还原 `FilesView.js` 即回到裸 `textarea`：

```bash
git checkout -- src/LinuxWebTool.WebHost/wwwroot/app/views/FilesView.js
rm -rf src/LinuxWebTool.WebHost/wwwroot/app/vendor/monaco \
       src/LinuxWebTool.WebHost/wwwroot/app/components/CodeEditor.js \
       src/LinuxWebTool.WebHost/wwwroot/app/utils/monaco{Loader,Languages}.js \
       tests/frontend/monaco-{loader,language-registry}.test.mjs
```

无数据库结构变更，无持久化数据格式变更。
