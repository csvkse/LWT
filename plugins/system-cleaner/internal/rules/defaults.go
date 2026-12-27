package rules

import "linuxwebtool.local/system-cleaner/internal/model"

// DefaultRules returns the built-in declarative rule set.
// Design principles:
//   - "safe": strictly re-downloadable caches.
//   - "review": build artifacts, conflicts, core dumps, old backups/versions (explicit user decision).
//   - "guide": large archives/backups — identify & guide only, never auto-migrate or delete via plan.
func DefaultRules() []model.Rule {
	return []model.Rule{
		{
			ID:              "cache.npm.cacache",
			Category:        "package_cache",
			Title:           "npm 下载缓存",
			Description:     "可完全通过网络重新拉取的 npm 包缓存；多处分散时建议统一 NPM_CONFIG_CACHE。",
			RiskLevel:       model.RiskSafe,
			Action:          model.ActionDeleteContents,
			Enabled:         true,
			Roots:           []string{"/root", "/data/lwt", "/app/data/plugins_data/volumes", "/home"},
			MaxDepth:        5,
			MinSizeBytes:    20 * 1024 * 1024,
			Strategy:        "path_suffix",
			Patterns:        []string{".npm/_cacache", "runtime/npm-cache/_cacache"},
			ExcludeSubstr:   []string{"/.git/", "/node_modules/"},
			OptimizationTip: "检测到多处分散 npm 缓存时，可统一环境变量 NPM_CONFIG_CACHE 指向同一目录。",
		},
		{
			ID:              "cache.go.build",
			Category:        "package_cache",
			Title:           "Go 构建缓存 (go-build)",
			Description:     "Go 编译器增量编译缓存，清理后下次编译会自动重建。",
			RiskLevel:       model.RiskSafe,
			Action:          model.ActionDeleteContents,
			Enabled:         true,
			Roots:           []string{"/root", "/data/lwt", "/app/data/plugins_data/volumes", "/home"},
			MaxDepth:        5,
			MinSizeBytes:    20 * 1024 * 1024,
			Strategy:        "path_suffix",
			Patterns:        []string{".cache/go-build", "cache/go-build"},
			OptimizationTip: "可通过 GOCACHE 统一缓存路径并定期清理。",
		},
		{
			ID:              "cache.nuget.http",
			Category:        "package_cache",
			Title:           "NuGet HTTP 下载缓存",
			Description:     "仅是 NuGet HTTP 响应缓存，不影响已解压的 global-packages。",
			RiskLevel:       model.RiskSafe,
			Action:          model.ActionDeleteContents,
			Enabled:         true,
			Roots:           []string{"/root", "/data/lwt", "/app/data/plugins_data/volumes", "/home"},
			MaxDepth:        6,
			MinSizeBytes:    20 * 1024 * 1024,
			Strategy:        "path_suffix",
			Patterns:        []string{"NuGet/http-cache", "NuGet/v3-cache"},
		},
		{
			ID:              "cache.mise.downloads",
			Category:        "package_cache",
			Title:           "mise 下载缓存",
			Description:     "mise 运行时安装包临时下载缓存（不影响已安装版本）。",
			RiskLevel:       model.RiskSafe,
			Action:          model.ActionDeleteContents,
			Enabled:         true,
			Roots:           []string{"/root", "/data/lwt", "/home"},
			MaxDepth:        5,
			MinSizeBytes:    20 * 1024 * 1024,
			Strategy:        "path_suffix",
			Patterns:        []string{"_mise/cache/downloads-cas", "mise/downloads"},
		},
		{
			ID:              "cache.codex.tmp",
			Category:        "package_cache",
			Title:           "AI CLI 临时目录 (.codex/.tmp)",
			Description:     "Codex CLI 留下的临时下载与解压目录。",
			RiskLevel:       model.RiskSafe,
			Action:          model.ActionDeleteContents,
			Enabled:         true,
			Roots:           []string{"/root", "/data/lwt", "/app/data/plugins_data/volumes", "/home"},
			MaxDepth:        4,
			MinSizeBytes:    10 * 1024 * 1024,
			Strategy:        "path_suffix",
			Patterns:        []string{".codex/.tmp"},
		},
		{
			ID:              "cache.nuget.packages",
			Category:        "package_cache",
			Title:           "NuGet 已解压全局包缓存",
			Description:     "清理后需重新 restore 才能构建 .NET 项目，请按需确认。",
			RiskLevel:       model.RiskReview,
			Action:          model.ActionDeleteContents,
			Enabled:         true,
			Roots:           []string{"/root", "/data/lwt", "/app/data/plugins_data/volumes", "/home"},
			MaxDepth:        5,
			MinSizeBytes:    100 * 1024 * 1024,
			Strategy:        "path_suffix",
			Patterns:        []string{".nuget/packages", "data/NuGet/packages"},
			OptimizationTip: "可通过 NUGET_PACKAGES 统一各 Agent/容器的包缓存路径，避免重复占用。",
		},
		{
			ID:              "cache.go.mod",
			Category:        "package_cache",
			Title:           "Go 模块下载缓存 (go/pkg/mod/cache)",
			Description:     "Go 模块下载与校验缓存，清理后下次 go build 会重新拉取依赖。",
			RiskLevel:       model.RiskReview,
			Action:          model.ActionDeleteContents,
			Enabled:         true,
			Roots:           []string{"/root", "/data/lwt", "/app/data/plugins_data/volumes", "/home"},
			MaxDepth:        6,
			MinSizeBytes:    100 * 1024 * 1024,
			Strategy:        "path_suffix",
			Patterns:        []string{"go/pkg/mod/cache"},
			OptimizationTip: "可通过 GOMODCACHE 统一各环境 Go 模块缓存目录。",
		},
		{
			ID:              "logs.lwt.old",
			Category:        "temp_residue",
			Title:           "历史应用/调试日志 (/app/data/logs)",
			Description:     "超过 1 天未修改的历史 debug/app 日志文件，自动保留当日日志。",
			RiskLevel:       model.RiskSafe,
			Action:          model.ActionDelete,
			Enabled:         true,
			Roots:           []string{"/app/data/logs"},
			MaxDepth:        1,
			MinAgeDays:      1,
			MinSizeBytes:    5 * 1024 * 1024,
			Strategy:        "name_glob",
			Patterns:        []string{"debug-*.txt", "app-*.txt"},
		},
		{
			ID:              "temp.tmp.known_caches",
			Category:        "temp_residue",
			Title:           "/tmp 明确下载与打包缓存",
			Description:     "Playwright/Electron 下载缓存、HLS 切片缓存、Node 编译缓存与临时打包目录（超过 1 天）。",
			RiskLevel:       model.RiskSafe,
			Action:          model.ActionDelete,
			Enabled:         true,
			Roots:           []string{"/tmp"},
			MaxDepth:        1,
			MinAgeDays:      1,
			MinSizeBytes:    5 * 1024 * 1024,
			Strategy:        "name_glob",
			Patterns:        []string{"playwright-download-*", "electron-download-*", "lwt-hls-cache", "lwt-lxc-package-*", "node-compile-cache", "tmp.*"},
		},
		{
			ID:              "temp.tmp.old",
			Category:        "temp_residue",
			Title:           "/tmp 超期临时项",
			Description:     "位于 /tmp 且超过阈值天数未修改的临时目录或大文件，清理前请确认无活跃任务使用。",
			RiskLevel:       model.RiskReview,
			Action:          model.ActionDelete,
			Enabled:         true,
			Roots:           []string{"/tmp"},
			MaxDepth:        1,
			MinAgeDays:      1,
			MinSizeBytes:    10 * 1024 * 1024,
			Strategy:        "name_glob",
			Patterns:        []string{"*"},
			ExcludeSubstr:   []string{"/.X11", "/.ICE", "/systemd-private"},
		},
		{
			ID:              "residue.core_dump",
			Category:        "temp_residue",
			Title:           "疑似崩溃转储 (core dump)",
			Description:     "经 ELF header 校验的进程崩溃转储文件，排查完问题后通常可安全删除。",
			RiskLevel:       model.RiskReview,
			Action:          model.ActionDelete,
			Enabled:         true,
			Roots:           []string{"/data/lwt/works", "/root", "/app/data"},
			MaxDepth:        6,
			MinSizeBytes:    10 * 1024 * 1024,
			Strategy:        "core_dump",
			Patterns:        []string{"core", "core.*"},
			ExcludeSubstr:   []string{"/.git/", "/node_modules/"},
		},
		{
			ID:              "residue.sync_conflict",
			Category:        "temp_residue",
			Title:           "Syncthing 同步冲突副本",
			Description:     "文件同步产生的冲突副本（*.sync-conflict-*），请对比原文件后再由你决定保留或删除。",
			RiskLevel:       model.RiskReview,
			Action:          model.ActionDelete,
			Enabled:         true,
			Roots:           []string{"/var/docker", "/data/lwt", "/root", "/app/data"},
			MaxDepth:        7,
			MinSizeBytes:    10 * 1024 * 1024,
			Strategy:        "name_glob",
			Patterns:        []string{"*.sync-conflict-*"},
		},
		{
			ID:              "residue.old_backup",
			Category:        "temp_residue",
			Title:           "本地临时/账号备份目录",
			Description:     "如 /root 下带时间戳的备份目录；请先确认已不再需要回滚。",
			RiskLevel:       model.RiskReview,
			Action:          model.ActionDelete,
			Enabled:         true,
			Roots:           []string{"/root"},
			MaxDepth:        1,
			MinSizeBytes:    50 * 1024 * 1024,
			Strategy:        "name_glob",
			Patterns:        []string{"*backup*"},
		},
		{
			ID:              "dev.dotnet.artifacts",
			Category:        "dev_artifacts",
			Title:           ".NET 项目构建产物 (bin/obj/.artifacts)",
			Description:     "借鉴 kondo 模式：仅当同级存在项目/解决方案特征文件时才识别，重新编译即可恢复。",
			RiskLevel:       model.RiskReview,
			Action:          model.ActionDelete,
			Enabled:         true,
			Roots:           []string{"/data/lwt/works"},
			MaxDepth:        7,
			MinSizeBytes:    50 * 1024 * 1024,
			Strategy:        "name_exact",
			Patterns:        []string{"bin", "obj", ".artifacts"},
			SiblingMarkers:  []string{"*.csproj", "*.fsproj", "*.sln", "*.slnx", "Directory.Build.props"},
			ExcludeSubstr:   []string{"/.git/", "/node_modules/"},
		},
		{
			ID:              "dev.node_modules",
			Category:        "dev_artifacts",
			Title:           "Node.js 依赖目录 (node_modules)",
			Description:     "同级存在 package.json 的依赖目录，若近期不开发可清理并用包管理器恢复。",
			RiskLevel:       model.RiskReview,
			Action:          model.ActionDelete,
			Enabled:         true,
			Roots:           []string{"/data/lwt/works"},
			MaxDepth:        6,
			MinSizeBytes:    100 * 1024 * 1024,
			Strategy:        "name_exact",
			Patterns:        []string{"node_modules"},
			SiblingMarkers:  []string{"package.json"},
			ExcludeSubstr:   []string{"/.git/"},
		},
		{
			ID:              "dev.codex.old_releases",
			Category:        "old_versions",
			Title:           "多版本 AI CLI 历史发行版",
			Description:     "同一 releases 目录存在多个版本时，标记较旧版本（保留最新修改版本），由你决定是否清理。",
			RiskLevel:       model.RiskReview,
			Action:          model.ActionDelete,
			Enabled:         true,
			Roots:           []string{"/root", "/app/data/plugins_data/volumes"},
			MaxDepth:        7,
			MinSizeBytes:    100 * 1024 * 1024,
			Strategy:        "version_releases",
			Patterns:        []string{"packages/app-server-daemon/releases"},
		},
		{
			ID:              "guide.archive.dirs",
			Category:        "archive_guide",
			Title:           "历史备份与归档目录（仅识别引导）",
			Description:     "插件不执行自动迁移或删除，仅识别高占用归档/旧数据目录并提供参考目标盘与命令。",
			RiskLevel:       model.RiskGuide,
			Action:          model.ActionGuideOnly,
			Enabled:         true,
			Roots:           []string{"/var/docker/save", "/data/lwt"},
			MaxDepth:        2,
			MinSizeBytes:    500 * 1024 * 1024,
			Strategy:        "archive_dir",
			Patterns:        []string{"OldSave", "workhadarchives", "DjarmSave"},
		},
		{
			ID:              "guide.large_scan_csv",
			Category:        "archive_guide",
			Title:           "超大扫描/转储数据文件（仅识别引导）",
			Description:     "识别单个超过 200MB 的历史扫描 CSV 或归档文件，由你决定保留、归档或自行处理。",
			RiskLevel:       model.RiskGuide,
			Action:          model.ActionGuideOnly,
			Enabled:         true,
			Roots:           []string{"/data/lwt/.agents"},
			MaxDepth:        6,
			MinSizeBytes:    200 * 1024 * 1024,
			Strategy:        "name_glob",
			Patterns:        []string{"*.csv", "*.log", "*.tar", "*.tar.gz", "*.zip"},
		},
	}
}

// MergeOverrides applies persisted user overrides onto default rules.
func MergeOverrides(defaults []model.Rule, overrides []model.RuleOverride) []model.Rule {
	byID := make(map[string]model.RuleOverride, len(overrides))
	for _, o := range overrides {
		byID[o.ID] = o
	}
	out := make([]model.Rule, len(defaults))
	copy(out, defaults)
	for i := range out {
		if ov, ok := byID[out[i].ID]; ok {
			if ov.Enabled != nil {
				out[i].Enabled = *ov.Enabled
			}
			if ov.MinAgeDays != nil && *ov.MinAgeDays >= 0 {
				out[i].MinAgeDays = *ov.MinAgeDays
			}
			if len(ov.CustomRoots) > 0 {
				cleaned := make([]string, 0, len(ov.CustomRoots))
				for _, r := range ov.CustomRoots {
					if len(r) > 0 && r[0] == '/' {
						cleaned = append(cleaned, r)
					}
				}
				if len(cleaned) > 0 {
					out[i].Roots = cleaned
				}
			}
		}
	}
	return out
}
