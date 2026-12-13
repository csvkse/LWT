# GitHub Actions 流水线与 Native AOT 发布实战经验

> 本文沉淀 LinuxWebTool (LWT) 在 `.github/workflows/` 演进与正式发版（含 `v0.2.57` → `v0.2.59` 排障与 `.60:5270` 生产切换）过程中验证过的 CI/CD 工程经验与避坑规范。

---

## 一、流水线全景与职责解耦

仓库工作流位于 [`.github/workflows/`](../../.github/workflows/)，核心遵循**“日常门禁快跑、发版重构建按标签触发、多架构产物统一收敛”**原则：

| Workflow | 文件 | 触发时机 | 核心职责 |
| :--- | :--- | :--- | :--- |
| **CI** | [`ci.yml`](../../.github/workflows/ci.yml) | `main` push / PR / `v*` tag / 手动 | 全量安全、后端架构/单测/集成、前端门禁/单测；仅在 `v*` tag 或手动触发时构建双架构 Docker 镜像、黑盒冒烟并发布多架构 Manifest |
| **Desktop Release** | [`desktop-release.yml`](../../.github/workflows/desktop-release.yml) | `v*` tag / 手动 | `linux-x64`、`linux-arm64`、`win-x64` 三端 Native AOT 单文件发布、自举冒烟与 GitHub Release 上传 |
| **Native AOT** | [`aot.yml`](../../.github/workflows/aot.yml) | `main` push / PR / 手动 | 验证 Native AOT 发布编译与二进制可启动性 |
| **MCP Bridge CI** | [`mcp-bridge.yml`](../../.github/workflows/mcp-bridge.yml) | `main` push / `v*` tag / PR | Go MCP Bridge 微服务编译与单元测试 |
| **Pano Stitch CLI** | [`build-pano-stitch-cli.yml`](../../.github/workflows/build-pano-stitch-cli.yml) | `pano-stitch-cli-v*` / 手动 | Alpine 静态 OpenCV 预编译缓存 + `pano-stitch-cli` 双架构编译与 `ctest` |
| **Resilience Whitebox** | [`resilience.yml`](../../.github/workflows/resilience.yml) | `main` push / PR / 手动 | 韧性与白盒专项回归 |

### 关键结构约定
1. **日常推送与发版构建解耦**：推送到 `main` 只执行约 3 分钟的 `Build & Gates`，避免每次提交都重复构建 10 分钟的 Docker 镜像；推送 `v*` 标签才触发完整 `docker-build` 与 `manifest` 发布。
2. **双架构统一镜像 + 别名标签**：`docker-build` 使用 `VENDOR=all` 构建统一的 `linux/amd64` 与 `linux/arm64` 镜像，最后由 `Publish Multi-Arch Manifests` 通过 `docker buildx imagetools create` 一次性生成 `latest`、`vX.Y.Z` 及厂商兼容别名（`-intel` / `-amd` / `-nv`），替代早期的 8 并行矩阵。
3. **GHCR 镜像名小写化**：`github.repository` 可能含大写（如 `csvkse/LWT`），Docker/GHCR 要求全小写，因此统一在步骤中先转换 `repo_lower` 再拼接镜像标签。
4. **原生 ARM64 Runner 优先**：`ci.yml` 与 `desktop-release.yml` 均使用 `ubuntu-24.04-arm` 原生 ARM64 Runner（零 QEMU 模拟），并固定 `ubuntu-24.04` 以保证 Playwright Chromium 系统依赖稳定安装。

---

## 二、Buildx 缓存踩坑：`type=gha` 写入 `not_found` 与彻底治理

### 1. 故障现象（`v0.2.57`）
在 `ci.yml` 的 `Docker Image (amd64)` 任务中，镜像本体已编译完成，但在 `Build candidate for smoke test` 末尾导出构建缓存时失败，导致后续黑盒门禁与多架构 Manifest 发布全部被跳过：

```text
> exporting to GitHub Actions Cache:
#39 ERROR: error writing layer blob: not_found
##[error]buildx failed with: ERROR: failed to build: failed to solve: error writing layer blob: not_found
```

### 2. 根因分析
- **单仓 10 GB 配额与大体积层驱逐**：原配置使用 `cache-to: type=gha,mode=max,scope=${{ matrix.arch }}`，`mode=max` 会把所有中间阶段（.NET SDK、NuGet、Node、Alpine 基础包、ffmpeg/VA 驱动等）全量上传，导出持续 90 秒以上。当仓库总缓存接近 GitHub Actions **10 GB 上限** 时，后端在后台淘汰旧条目，或长耗时上传会话超时失效，提交分片时就会返回 404（`not_found`）。
- **多工作流并发争用**：发版打标时 `CI`（amd64/arm64）、`Desktop Release`、`MCP Bridge CI`、`main` 分支任务并发运行，进一步放大 GHA Cache 后端的竞争与瞬态 404 概率。
- **无容错参数**：未配置 `ignore-error=true` 时，Buildx 将缓存导出失败直接视为构建失败，即使镜像已编译完成也会阻断整条发布流水线。

### 3. 规范做法（`v0.2.58` 起已落地）
在 [`ci.yml`](../../.github/workflows/ci.yml#L139-L141) 中彻底弃用 GHA Cache，改用 **GHCR Registry Cache + `ignore-error=true`**：

```yaml
tags: ghcr.io/${{ steps.repo.outputs.repo_lower }}:test-${{ matrix.arch }}
cache-from: type=registry,ref=ghcr.io/${{ steps.repo.outputs.repo_lower }}:buildcache-${{ matrix.arch }}
cache-to: type=registry,ref=ghcr.io/${{ steps.repo.outputs.repo_lower }}:buildcache-${{ matrix.arch }},mode=max,ignore-error=true
```

**注意事项**：
- `docker-build` 已有 `packages: write` 权限且前置步骤已执行 `docker/login-action` 登录 GHCR，可直接读写 `:buildcache-amd64` / `:buildcache-arm64`。
- **必须保留 `ignore-error=true`**：确保即便缓存推送遇到 registry 瞬态错误，也不会阻断黑盒测试与正式镜像发布。
- **不要同时保留 `type=gha,mode=max`**：否则每次构建仍会额外耗时上传大体积层并挤占 10 GB 配额。

---

## 三、容器黑盒门禁的价值：`Dapper.AOT` `private` 嵌套类隐形崩溃

### 1. 故障现象（`v0.2.58`）
切到 GHCR 缓存后，双架构镜像编译全部通过，但 `Docker Image (amd64)` 在 `Blackbox API, browser and PTY gates (amd64)` 的 Playwright 浏览器测试（[`tests/smoke/browser.spec.mjs`](../../tests/smoke/browser.spec.mjs#L17-L39)）中失败：
- 浏览器访问受保护页面时，`GET /api/Plugins/Preferences` 返回 `HTTP 500`。
- 查看容器日志可见运行时抛出：
  ```text
  System.PlatformNotSupportedException: Dynamic code generation is not supported on this platform.
     at System.Reflection.Emit.ReflectionEmitThrower.ThrowPlatformNotSupportedException()
     at Dapper.SqlMapper.GetTypeDeserializerImpl(...)
     at LinuxWebTool.Infrastructure.Features.Plugins.Storage.PluginPreferenceStore.GetBundleAsync()
  ```

### 2. 根因分析
- 本地 `Debug`/`Release` 编译、236 项架构测试、466 项单元测试、85 项集成测试**全部通过**，因为这些测试运行在 JIT 环境下，允许 `Reflection.Emit`。
- [`PluginPreferenceStore.cs`](../../src/LinuxWebTool.Infrastructure/Features/Plugins/Storage/PluginPreferenceStore.cs#L11-L43) 虽然标了 `[DapperAot]`，但其行映射模型 `GroupRow`、`PluginPrefRow`、`UiPrefRow` 被声明为 **`private sealed class`**。
- `Dapper.AOT` 源码生成器会在同一程序集的外部文件级静态类（`file static class DapperGeneratedInterceptors`）中生成拦截器；由于无法访问外部类的 `private` 嵌套类型，源生成器只为 `ExecuteAsync` 生成了拦截器，**静默跳过了 `QueryAsync<T>` 与 `QueryFirstOrDefaultAsync<T>`**，导致 Native AOT 运行时回退到传统 Dapper 的 `Reflection.Emit` 而崩溃。

### 3. 规范与自查方法（`v0.2.59` 修复）
1. **Dapper.AOT 行模型可见性铁律**：所有用于 `[DapperAot]` 仓储查询映射的内部 Row / DTO 类型，**必须声明为 `internal` 或 `public`**，严禁使用 `private` 嵌套类。
2. **验证源生成器是否真正接管**：排障时可通过以下命令落盘检查生成的拦截器代码，确认目标行号的 `QueryAsync` / `QueryFirstOrDefaultAsync` 确已生成：
   ```powershell
   dotnet build src/LinuxWebTool.Infrastructure/LinuxWebTool.Infrastructure.csproj -c Release -p:EmitCompilerGeneratedFiles=true --nologo
   ```
   检查 `src/LinuxWebTool.Infrastructure/obj/Release/net10.0/generated/Dapper.AOT.Analyzers/Dapper.CodeAnalysis.DapperInterceptorGenerator/LinuxWebTool.Infrastructure.generated.cs`。
3. **验证后清理临时生成目录**：`LinuxArch007_命名空间必须与物理路径一致` 会扫描 `src/` 下所有 `.cs` 文件，调试结束后**必须删除 `src/*/obj/**/generated` 目录**，避免门禁误报命名空间不一致。
4. **不可绕过黑盒浏览器门禁**：真实容器 + Playwright 冒烟是检验 Native AOT 反射退化、前端路由与鉴权联动的最后一道防线，遇到黑盒报错必须定位根因并修复，禁止降级或跳过门禁。

---

## 四、其他工作流工程经验速查

1. **长耗时底层依赖在测试前缓存**（参考 [`build-pano-stitch-cli.yml`](../../.github/workflows/build-pano-stitch-cli.yml#L99-L105)）：
   - 静态 OpenCV 编译耗时极长，应在编译完成后、执行 `ctest` 前立即 `actions/cache/save@v4`，避免单测失败导致已编译好的基础库缓存付诸东流。
   - 矩阵过滤条件（如 `inputs.target_arch`）下沉到 step 级 `if`，避免在 job 级与矩阵展开冲突。
2. **本地门禁脚本必须在仓库根目录运行**：
   - 运行 `scripts/verify-fast.ps1` 前需确保当前工作目录位于仓库根目录；例如前端 `FE-ESM-01` 测试会按 `process.cwd()` 查找 `src/LinuxWebTool.WebHost/wwwroot/app`。
3. **CI 监控与生产切换衔接**：
   - 使用 `gh run watch` 监听长耗时工作流时，GitHub API 偶发 `unexpected EOF` 断连；脚本或自动化监控应在退出码非零时核查 `gh run view --json status` 是否真正 `completed`，避免误判。
   - 部署到 `.60:5270`（Unraid 宿主）时，需先将当前生产镜像标记为 `linuxwebtool:previous` 并备份 `/app/data/admin.json`，拉取新标签镜像后再执行替换与 `/health` 探活，并保持宿主现状（`--net=host`、`linuxwebtool-data:/app/data`、仅 `/lwt:/lwt:rshared`、`--restart no`）。
