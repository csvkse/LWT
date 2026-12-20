package scanner

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"syscall"
	"time"

	"linuxwebtool.local/system-cleaner/internal/capabilities"
	"linuxwebtool.local/system-cleaner/internal/model"
)

type inodeKey struct {
	dev uint64
	ino uint64
}

type sizeStats struct {
	apparentBytes   int64
	blockBytes      int64
	fileCount       int
	hardlinkSkipped int
	sharedHardlinks int
	newestMod       time.Time
}

// Engine executes declarative discovery rules with inode deduplication and xdev isolation.
type Engine struct {
	detector    *capabilities.Detector
	SkipHostGap bool
}

// NewEngine creates a scanner Engine.
func NewEngine(det *capabilities.Detector) *Engine {
	return &Engine{detector: det}
}

// Run executes all enabled rules and returns a ScanReport.
func (e *Engine) Run(ctx context.Context, ruleList []model.Rule) model.ScanReport {
	return e.RunWithProgress(ctx, "", ruleList, nil)
}

// RunWithProgress executes all enabled rules while reporting live progress snapshots.
func (e *Engine) RunWithProgress(ctx context.Context, scanID string, ruleList []model.Rule, onProgress func(model.ScanProgress)) model.ScanReport {
	started := time.Now()
	if scanID == "" {
		scanID = fmt.Sprintf("scan-%d", started.UnixNano())
	}
	enabled := make([]model.Rule, 0, len(ruleList))
	for _, r := range ruleList {
		if r.Enabled {
			enabled = append(enabled, r)
		}
	}
	emit := func(status, currentRule string, idx, findings, pct int, msg string) {
		if onProgress == nil {
			return
		}
		onProgress(model.ScanProgress{
			ScanID:        scanID,
			Status:        status,
			CurrentRule:   currentRule,
			CurrentIndex:  idx,
			TotalRules:    len(enabled),
			FindingsSoFar: findings,
			Percent:       pct,
			ElapsedMs:     time.Since(started).Milliseconds(),
			Message:       msg,
		})
	}

	emit("running", "环境能力探测", 0, 0, 2, "正在探测挂载拓扑与环境视角...")
	caps := e.detector.Detect(true)
	rep := model.ScanReport{
		ID:           scanID,
		Status:       "completed",
		StartedAt:    started,
		Capabilities: caps,
		Findings:     []model.Finding{},
	}

	globalSeen := make(map[inodeKey]bool)
	matchedPaths := make(map[string]bool)

	for i, r := range enabled {
		if ctx.Err() != nil {
			rep.Status = "cancelled"
			rep.Errors = append(rep.Errors, "scan cancelled: "+ctx.Err().Error())
			emit("cancelled", r.Title, i, len(rep.Findings), calcPct(i, len(enabled)), "扫描已由用户取消")
			break
		}
		emit("running", r.Title, i+1, len(rep.Findings), calcPct(i, len(enabled)), "正在扫描规则："+r.Title)
		findings := e.runRule(ctx, r, caps, matchedPaths)
		for _, f := range findings {
			if matchedPaths[f.Path] {
				continue
			}
			matchedPaths[f.Path] = true
			rep.Findings = append(rep.Findings, f)
		}
	}

	// Add hardlink-aware global dedup reclaimable summary + structural governance info hints.
	var dedupSafeReview int64
	ruleCounts := make(map[string]int)
	ruleBytes := make(map[string]int64)
	for _, f := range rep.Findings {
		ruleCounts[f.RuleID]++
		ruleBytes[f.RuleID] += f.ReclaimableBytes
		switch f.RiskLevel {
		case model.RiskSafe:
			rep.Summary.SafeCount++
			rep.Summary.SafeBytes += f.ReclaimableBytes
		case model.RiskReview:
			rep.Summary.ReviewCount++
			rep.Summary.ReviewBytes += f.ReclaimableBytes
		case model.RiskGuide:
			rep.Summary.GuideCount++
			rep.Summary.GuideBytes += f.ReclaimableBytes
		case model.RiskInfo:
			rep.Summary.InfoCount++
		}
		if f.RiskLevel == model.RiskSafe || f.RiskLevel == model.RiskReview {
			stats := measurePath(ctx, f.Path, globalSeen)
			dedupSafeReview += stats.blockBytes
		}
	}
	rep.Summary.DedupReclaimBytes = dedupSafeReview

	// Governance hint: scattered duplicate caches.
	if ruleCounts["cache.npm.cacache"] >= 2 {
		rep.Findings = append(rep.Findings, model.Finding{
			ID:         findingID("info.scattered.npm", "/"),
			RuleID:     "info.scattered.npm",
			Category:   "governance",
			Title:      fmt.Sprintf("检测到 %d 处分散的 npm 缓存", ruleCounts["cache.npm.cacache"]),
			Path:       "(多处路径)",
			RiskLevel:  model.RiskInfo,
			Action:     model.ActionReportOnly,
			Selectable: false,
			ApparentBytes: ruleBytes["cache.npm.cacache"],
			ReclaimableBytes: ruleBytes["cache.npm.cacache"],
			ModifiedAt: time.Now(),
			Reason:     "多个 Agent/容器各自维护独立的 .npm/_cacache，重复占用空间。",
			Guidance:   "建议统一设置 NPM_CONFIG_CACHE 指向共享缓存目录，并定期按需清理。",
		})
		rep.Summary.InfoCount++
	}

	// Disk overview & host gap estimation (only if isolated container view).
	if caps.RootMount != nil {
		rep.Summary.DiskTotalBytes = int64(caps.RootMount.TotalBytes)
		rep.Summary.DiskUsedBytes = int64(caps.RootMount.UsedBytes)
		rep.Summary.DiskAvailBytes = int64(caps.RootMount.AvailBytes)
		rep.Summary.DiskUsePercent = caps.RootMount.UsePercent
		if caps.ViewScope == "container_isolated" && !e.SkipHostGap && ctx.Err() == nil {
			emit("running", "可见占用汇总", len(enabled), len(rep.Findings), 95, "正在估算容器可见占用与宿主差额...")
			vis := estimateVisibleLocalBytes(ctx)
			rep.Summary.VisibleRootBytes = vis
			if rep.Summary.DiskUsedBytes > vis {
				rep.Summary.HostGapBytes = rep.Summary.DiskUsedBytes - vis
			}
		}
	}

	sort.Slice(rep.Findings, func(i, j int) bool {
		ri, rj := riskRank(rep.Findings[i].RiskLevel), riskRank(rep.Findings[j].RiskLevel)
		if ri != rj {
			return ri < rj
		}
		return rep.Findings[i].ReclaimableBytes > rep.Findings[j].ReclaimableBytes
	})

	rep.Summary.TotalFindings = len(rep.Findings)
	rep.FinishedAt = time.Now()
	rep.DurationMs = rep.FinishedAt.Sub(started).Milliseconds()
	if rep.Status == "completed" {
		emit("completed", "", len(enabled), len(rep.Findings), 100, fmt.Sprintf("扫描完成，共发现 %d 项", len(rep.Findings)))
	}
	return rep
}

func calcPct(done, total int) int {
	if total <= 0 {
		return 10
	}
	p := 5 + (done*85)/total
	if p > 92 {
		return 92
	}
	return p
}

func riskRank(r model.RiskLevel) int {
	switch r {
	case model.RiskSafe:
		return 0
	case model.RiskReview:
		return 1
	case model.RiskGuide:
		return 2
	default:
		return 3
	}
}

func (e *Engine) runRule(ctx context.Context, r model.Rule, caps model.CapabilityReport, already map[string]bool) []model.Finding {
	var out []model.Finding
	seenPath := make(map[string]bool)

	for _, root := range r.Roots {
		if ctx.Err() != nil {
			break
		}
		root = filepath.Clean(root)
		rootInfo, err := os.Lstat(root)
		if err != nil || !rootInfo.IsDir() {
			continue
		}
		rootDev := statDev(rootInfo)

		if r.Strategy == "version_releases" {
			out = append(out, e.scanVersionReleases(ctx, r, root, rootDev, seenPath)...)
			continue
		}

		walkBounded(ctx, root, rootDev, 0, r.MaxDepth, r.ExcludeSubstr, func(path string, info os.FileInfo, depth int) bool {
			if ctx.Err() != nil {
				return false
			}
			if seenPath[path] || already[path] {
				return false
			}
			if depth == 0 {
				return true
			}
			base := info.Name()
			matched := false

			switch r.Strategy {
			case "path_suffix":
				slash := filepath.ToSlash(path)
				for _, pat := range r.Patterns {
					if strings.HasSuffix(slash, "/"+pat) || strings.HasSuffix(slash, pat) {
						matched = true
						break
					}
				}
			case "name_exact":
				if info.IsDir() {
					for _, pat := range r.Patterns {
						if base == pat {
							if len(r.SiblingMarkers) == 0 || hasSiblingMarker(filepath.Dir(path), r.SiblingMarkers) {
								matched = true
							}
							break
						}
					}
				}
			case "name_glob":
				for _, pat := range r.Patterns {
					if ok, _ := filepath.Match(pat, base); ok {
						matched = true
						break
					}
				}
			case "core_dump":
				if !info.IsDir() && info.Size() >= r.MinSizeBytes {
					for _, pat := range r.Patterns {
						if ok, _ := filepath.Match(pat, base); ok && isELFCoreDump(path) {
							matched = true
							break
						}
					}
				}
			case "archive_dir":
				if info.IsDir() {
					for _, pat := range r.Patterns {
						if base == pat {
							matched = true
							break
						}
					}
				}
			}

			if !matched {
				return true // continue descending
			}

			// Age filter.
			localSeen := make(map[inodeKey]bool)
			stats := measurePath(ctx, path, localSeen)
			mod := info.ModTime()
			if stats.newestMod.After(mod) {
				mod = stats.newestMod
			}
			if r.MinAgeDays > 0 && time.Since(mod) < time.Duration(r.MinAgeDays)*24*time.Hour {
				return false // skip subtree when matched root isn't old enough
			}
			if stats.blockBytes < r.MinSizeBytes && stats.apparentBytes < r.MinSizeBytes {
				return false
			}

			seenPath[path] = true
			f := buildFinding(r, path, info.IsDir(), stats, mod, caps)
			out = append(out, f)
			return false // don't descend into already matched directory
		})
	}
	return out
}

func (e *Engine) scanVersionReleases(ctx context.Context, r model.Rule, root string, rootDev uint64, seenPath map[string]bool) []model.Finding {
	var out []model.Finding
	walkBounded(ctx, root, rootDev, 0, r.MaxDepth, r.ExcludeSubstr, func(path string, info os.FileInfo, depth int) bool {
		if !info.IsDir() || depth == 0 {
			return true
		}
		slash := filepath.ToSlash(path)
		hit := false
		for _, pat := range r.Patterns {
			if strings.HasSuffix(slash, "/"+pat) {
				hit = true
				break
			}
		}
		if !hit {
			return true
		}
		entries, err := os.ReadDir(path)
		if err != nil || len(entries) < 2 {
			return false
		}
		type verDir struct {
			path string
			name string
			mod  time.Time
		}
		var dirs []verDir
		for _, en := range entries {
			if !en.IsDir() {
				continue
			}
			p := filepath.Join(path, en.Name())
			fi, err := os.Lstat(p)
			if err != nil {
				continue
			}
			dirs = append(dirs, verDir{path: p, name: en.Name(), mod: fi.ModTime()})
		}
		if len(dirs) < 2 {
			return false
		}
		// Keep the newest modified version; surface older versions as review items.
		sort.Slice(dirs, func(i, j int) bool { return dirs[i].mod.After(dirs[j].mod) })
		newest := dirs[0].name
		for _, d := range dirs[1:] {
			if seenPath[d.path] {
				continue
			}
			stats := measurePath(ctx, d.path, make(map[inodeKey]bool))
			if stats.blockBytes < r.MinSizeBytes {
				continue
			}
			seenPath[d.path] = true
			out = append(out, model.Finding{
				ID:               findingID(r.ID, d.path),
				RuleID:           r.ID,
				Category:         r.Category,
				Title:            fmt.Sprintf("%s (%s)", r.Title, d.name),
				Path:             d.path,
				RiskLevel:        model.RiskReview,
				Action:           model.ActionDelete,
				Selectable:       true,
				ApparentBytes:    stats.apparentBytes,
				ReclaimableBytes: stats.blockBytes,
				FileCount:        stats.fileCount,
				HardlinkSkipped:  stats.hardlinkSkipped,
				SharedHardlinks:  stats.sharedHardlinks,
				IsDir:            true,
				ModifiedAt:       d.mod,
				Reason:           fmt.Sprintf("同目录检测到更新版本 %s，此项为较旧发行版。", newest),
				Guidance:         "请确认无活跃进程占用该旧版本后再勾选清理。",
			})
		}
		return false
	})
	return out
}

func buildFinding(r model.Rule, path string, isDir bool, stats sizeStats, mod time.Time, caps model.CapabilityReport) model.Finding {
	f := model.Finding{
		ID:               findingID(r.ID, path),
		RuleID:           r.ID,
		Category:         r.Category,
		Title:            r.Title,
		Path:             path,
		RiskLevel:        r.RiskLevel,
		Action:           r.Action,
		Selectable:       r.RiskLevel == model.RiskSafe || r.RiskLevel == model.RiskReview,
		ApparentBytes:    stats.apparentBytes,
		ReclaimableBytes: stats.blockBytes,
		FileCount:        stats.fileCount,
		HardlinkSkipped:  stats.hardlinkSkipped,
		SharedHardlinks:  stats.sharedHardlinks,
		IsDir:            isDir,
		ModifiedAt:       mod,
		Reason:           r.Description,
		Guidance:         r.OptimizationTip,
	}
	if stats.sharedHardlinks > 0 {
		f.Warning = fmt.Sprintf("检测到 %d 个文件存在额外硬链接，单独删除可能不会立即释放全部空间。", stats.sharedHardlinks)
	}
	if r.RiskLevel == model.RiskGuide {
		f.Selectable = false
		if len(caps.GuideTargetMounts) > 0 {
			tgt := caps.GuideTargetMounts[0]
			base := filepath.Base(path)
			dest := filepath.Join(tgt.MountPoint, "archive", base)
			f.Guidance = fmt.Sprintf("插件不自动迁移或删除此项。检测到可写挂载盘 %s（可用 %.1f GB），你可自行选择目标并执行：", tgt.MountPoint, float64(tgt.AvailBytes)/(1<<30))
			f.SuggestedCmds = []string{
				fmt.Sprintf("mkdir -p %q && rsync -aH --info=progress2 %q %q", filepath.Dir(dest), path, dest),
				fmt.Sprintf("du -sh %q %q", path, dest),
			}
		} else {
			f.Guidance = "插件不自动迁移或删除此项。未检测到可写网络/外部挂载盘，请自行决定保留、打包或移至外部存储。"
		}
	}
	return f
}

func walkBounded(ctx context.Context, root string, rootDev uint64, depth, maxDepth int, excludeSubstr []string, fn func(string, os.FileInfo, int) bool) {
	if depth > maxDepth || ctx.Err() != nil {
		return
	}
	info, err := os.Lstat(root)
	if err != nil {
		return
	}
	if info.Mode()&os.ModeSymlink != 0 {
		return
	}
	if statDev(info) != rootDev {
		return
	}
	slash := filepath.ToSlash(root)
	for _, ex := range excludeSubstr {
		if strings.Contains(slash, ex) {
			return
		}
	}
	cont := fn(root, info, depth)
	if !cont || !info.IsDir() || depth >= maxDepth {
		return
	}
	entries, err := os.ReadDir(root)
	if err != nil {
		return
	}
	for _, en := range entries {
		if ctx.Err() != nil {
			return
		}
		if en.Type()&os.ModeSymlink != 0 {
			continue
		}
		walkBounded(ctx, filepath.Join(root, en.Name()), rootDev, depth+1, maxDepth, excludeSubstr, fn)
	}
}

func measurePath(ctx context.Context, root string, seen map[inodeKey]bool) sizeStats {
	var stats sizeStats
	info, err := os.Lstat(root)
	if err != nil {
		return stats
	}
	rootDev := statDev(info)
	var walk func(p string, fi os.FileInfo)
	walk = func(p string, fi os.FileInfo) {
		if ctx.Err() != nil {
			return
		}
		if fi.Mode()&os.ModeSymlink != 0 {
			return
		}
		if statDev(fi) != rootDev {
			return
		}
		if fi.ModTime().After(stats.newestMod) {
			stats.newestMod = fi.ModTime()
		}
		if !fi.IsDir() {
			stats.fileCount++
			stats.apparentBytes += fi.Size()
			if st, ok := fi.Sys().(*syscall.Stat_t); ok {
				key := inodeKey{dev: uint64(st.Dev), ino: st.Ino}
				if seen[key] {
					stats.hardlinkSkipped++
					return
				}
				seen[key] = true
				if st.Nlink > 1 {
					stats.sharedHardlinks++
				}
				stats.blockBytes += st.Blocks * 512
			} else {
				stats.blockBytes += fi.Size()
			}
			return
		}
		entries, err := os.ReadDir(p)
		if err != nil {
			return
		}
		for _, en := range entries {
			if ctx.Err() != nil {
				return
			}
			cp := filepath.Join(p, en.Name())
			cfi, err := os.Lstat(cp)
			if err != nil {
				continue
			}
			walk(cp, cfi)
		}
	}
	walk(root, info)
	return stats
}

func estimateVisibleLocalBytes(ctx context.Context) int64 {
	// Sum top-level local roots visible inside the container (including bind-mounted subpaths on /dev/sda1).
	roots := []string{"/usr", "/opt", "/tmp", "/app", "/app/data", "/var", "/var/docker", "/var/lib/incus", "/etc", "/home", "/root", "/data/lwt", "/usr/local/bin"}
	seen := make(map[inodeKey]bool)
	var total int64
	for _, r := range roots {
		if ctx.Err() != nil {
			break
		}
		if _, err := os.Lstat(r); err != nil {
			continue
		}
		stats := measurePath(ctx, r, seen)
		total += stats.blockBytes
	}
	return total
}

func hasSiblingMarker(dir string, markers []string) bool {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return false
	}
	for _, en := range entries {
		name := en.Name()
		for _, m := range markers {
			if ok, _ := filepath.Match(m, name); ok {
				return true
			}
		}
	}
	return false
}

// isELFCoreDump checks the ELF magic (\x7fELF) and e_type == ET_CORE (4) in little-endian or big-endian.
func isELFCoreDump(path string) bool {
	f, err := os.Open(path)
	if err != nil {
		return false
	}
	defer f.Close()
	var hdr [20]byte
	if _, err := io.ReadFull(f, hdr[:]); err != nil {
		return false
	}
	if !bytes.Equal(hdr[0:4], []byte{0x7f, 'E', 'L', 'F'}) {
		return false
	}
	dataEncoding := hdr[5]
	if dataEncoding == 1 { // little-endian
		return hdr[16] == 4 && hdr[17] == 0
	}
	if dataEncoding == 2 { // big-endian
		return hdr[16] == 0 && hdr[17] == 4
	}
	return false
}

func statDev(fi os.FileInfo) uint64 {
	if st, ok := fi.Sys().(*syscall.Stat_t); ok {
		return uint64(st.Dev)
	}
	return 0
}

func findingID(ruleID, path string) string {
	sum := sha256.Sum256([]byte(ruleID + "|" + path))
	return hex.EncodeToString(sum[:8])
}
