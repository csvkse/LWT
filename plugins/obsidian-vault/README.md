# obsidian-vault（LWT Obsidian 文件夹笔记库）

零外部运行时依赖的 Go 1.24 `CGO_ENABLED=0` 静态常驻原生插件（默认端口 `18108`），内置离线预打包的 **CodeMirror 6 Obsidian Live Preview + `@codemirror/merge`** 前端与 **Streamable HTTP MCP** 服务端，同时支持通过 LWT **平台级动态 MCP 注册（`interface.mcp`）** 直接出现在宿主 `/mcp` 中。

## 核心能力

- **默认空 Vault + 任意目录选择**：首次打开为空列表，通过目录浏览器选择容器内任意可见目录（自动识别 `.obsidian/` 徽章，默认拦截 `/etc`、`/proc`、`/sys`、`/dev`、`/app/data` 等高危路径）。
- **兼容 Obsidian 标准**：只读读取 `.obsidian/app.json`（`attachmentFolderPath`、`newLinkFormat`、`userIgnoreFilters`）与 `.obsidian/plugins/obsidian-folder-notes/data.json`；配置目录严格只读保护。
- **Folder Notes（文件夹笔记）与虚拟仪表盘**：支持 `same-name`（`Folder/Folder.md`）→ `index`（`Folder/index.md` / `README.md`）→ `external`（`Folder.md`）三约定自动识别；默认实时渲染子文件夹与笔记卡片总览（零文件侵入）；支持显式触发 `<!-- lwt:toc:start -->` 标记块同步。
- **CodeMirror 6 Live Preview + `@codemirror/merge`**：首期内置离线单文件 `ui/vendor/cm6-obsidian.bundle.js`（612 KiB），支持 Live Preview / 源码 / 阅读三视图切换、光标行展开源码、`view.composing` 中文输入法保护、可点击任务复选框、`[[` 双链联想、外部修改 `409` 并发冲突并排对比。
- **安全与双底座**：`EvalSymlinks` 防软链逃逸、原子写盘 + `ETag`/`If-Match` 乐观锁、默认移入 `.trash/` 安全删除与还原、`fsnotify` + SSE 增量刷新、Goldmark 安全渲染阻断 `<script>` / `javascript:`。
- **MCP 接入（8 个工具）**：`obsidian_list_vaults`、`obsidian_list_folder`、`obsidian_search`、`obsidian_read_note`、`obsidian_get_links`、`obsidian_create_note`、`obsidian_update_note`（强制 `expectedEtag` 或 `append`）、`obsidian_trash_note`。

## 本地开发与重建

```bash
# 重新打包 CM6 离线 ESM Bundle（仅在升级 CM6 时需要，容器运行时无需 Node）
cd plugins/obsidian-vault/tools && npm install --include=dev && npm run build

# Go 单测与双底座静态 ELF 编译
cd plugins/obsidian-vault
GOTOOLCHAIN=local go test ./...
CGO_ENABLED=0 GOOS=linux GOARCH=amd64 GOTOOLCHAIN=local go build -ldflags "-s -w" -o obsidian-vault ./cmd/obsidian-vault
```

## 架构文档

详见 [`docs/obsidian-vault-manager-plugin-feasibility-and-architecture-plan.md`](../../docs/obsidian-vault-manager-plugin-feasibility-and-architecture-plan.md)。
