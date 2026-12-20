package planner

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"syscall"
	"time"

	"linuxwebtool.local/system-cleaner/internal/model"
)

const defaultPlanTTL = 10 * time.Minute

var protectedExact = map[string]bool{
	"/": true, "/bin": true, "/boot": true, "/dev": true, "/etc": true,
	"/home": true, "/lib": true, "/lib64": true, "/opt": true, "/proc": true,
	"/root": true, "/run": true, "/sbin": true, "/srv": true, "/sys": true,
	"/tmp": true, "/usr": true, "/var": true, "/app": true, "/data": true,
	"/data/lwt": true, "/data/lwt/works": true, "/app/data": true,
	"/app/data/plugins": true, "/app/data/plugins_data": true,
	"/var/lib/docker": true, "/var/docker": true,
}

var protectedPrefixes = []string{
	"/proc/", "/sys/", "/dev/", "/boot/", "/etc/", "/usr/", "/lib/", "/lib64/",
	"/bin/", "/sbin/", "/var/lib/docker/", "/app/data/plugins/",
}

// Planner builds immutable dry-run plans and executes them with strict guardrails.
type Planner struct {
	mu    sync.Mutex
	plans map[string]*model.CleanupPlan
}

// NewPlanner constructs a Planner.
func NewPlanner() *Planner {
	return &Planner{plans: make(map[string]*model.CleanupPlan)}
}

// CreatePlan builds a validated dry-run plan from selected finding IDs of a scan report.
// guide and info items are strictly rejected.
func (p *Planner) CreatePlan(scan model.ScanReport, findingIDs []string) (*model.CleanupPlan, error) {
	if len(findingIDs) == 0 {
		return nil, fmt.Errorf("请至少勾选一项待处理条目")
	}
	byID := make(map[string]model.Finding, len(scan.Findings))
	for _, f := range scan.Findings {
		byID[f.ID] = f
	}
	openTargets := collectOpenFileTargets()

	seen := make(map[string]bool)
	var items []model.PlanItem
	var rejected []string
	var total int64

	for _, id := range findingIDs {
		if seen[id] {
			continue
		}
		seen[id] = true
		f, ok := byID[id]
		if !ok {
			rejected = append(rejected, fmt.Sprintf("%s: 未在本次扫描中找到", id))
			continue
		}
		if !f.Selectable || f.RiskLevel == model.RiskGuide || f.RiskLevel == model.RiskInfo {
			rejected = append(rejected, fmt.Sprintf("%s: %s 级别条目仅引导/只读，禁止通过清理计划删除", f.Path, f.RiskLevel))
			continue
		}
		if f.Action != model.ActionDelete && f.Action != model.ActionDeleteContents {
			rejected = append(rejected, fmt.Sprintf("%s: 不支持的动作 %s", f.Path, f.Action))
			continue
		}
		if err := ValidatePathSafety(f.Path); err != nil {
			rejected = append(rejected, fmt.Sprintf("%s: %s", f.Path, err.Error()))
			continue
		}
		warning := ""
		if hasOpenFileUnder(f.Path, openTargets) {
			warning = "检测到该路径下可能存在活跃进程打开的文件句柄，请谨慎确认"
		}
		items = append(items, model.PlanItem{
			FindingID:       f.ID,
			RuleID:          f.RuleID,
			Path:            f.Path,
			RiskLevel:       f.RiskLevel,
			Action:          f.Action,
			EstimatedBytes:  f.ReclaimableBytes,
			IsDir:           f.IsDir,
			OpenFileWarning: warning,
		})
		total += f.ReclaimableBytes
	}

	if len(items) == 0 {
		msg := "没有可执行的有效条目"
		if len(rejected) > 0 {
			msg = strings.Join(rejected, "; ")
		}
		return nil, fmt.Errorf("%s", msg)
	}

	sort.Slice(items, func(i, j int) bool { return items[i].Path < items[j].Path })
	argsBytes, _ := json.Marshal(items)
	sum := sha256.Sum256(argsBytes)
	hash := hex.EncodeToString(sum[:])
	now := time.Now()
	plan := &model.CleanupPlan{
		ID:             fmt.Sprintf("plan-%d-%s", now.Unix(), hash[:8]),
		ScanID:         scan.ID,
		ArgsHash:       hash,
		Status:         "pending",
		CreatedAt:      now,
		ExpiresAt:      now.Add(defaultPlanTTL),
		TotalEstimated: total,
		Items:          items,
		Rejected:       rejected,
	}

	p.mu.Lock()
	p.plans[plan.ID] = plan
	p.mu.Unlock()
	return plan, nil
}

// Get returns a copy of a stored plan.
func (p *Planner) Get(id string) (*model.CleanupPlan, bool) {
	p.mu.Lock()
	defer p.mu.Unlock()
	pl, ok := p.plans[id]
	if !ok {
		return nil, false
	}
	cp := *pl
	return &cp, true
}

// Apply executes a validated plan after re-checking TTL, argsHash, symlink/TOCTOU, and blacklist rules.
func (p *Planner) Apply(id, argsHash string, confirmAccepted bool) (model.AuditEntry, error) {
	if !confirmAccepted {
		return model.AuditEntry{}, fmt.Errorf("未确认执行，已取消清理计划")
	}
	p.mu.Lock()
	plan, ok := p.plans[id]
	if !ok {
		p.mu.Unlock()
		return model.AuditEntry{}, fmt.Errorf("清理计划不存在: %s", id)
	}
	if plan.Status != "pending" {
		st := plan.Status
		p.mu.Unlock()
		return model.AuditEntry{}, fmt.Errorf("清理计划状态不可执行: %s", st)
	}
	if time.Now().After(plan.ExpiresAt) {
		plan.Status = "expired"
		p.mu.Unlock()
		return model.AuditEntry{}, fmt.Errorf("清理计划已过期，请重新扫描并生成计划")
	}
	if argsHash != "" && argsHash != plan.ArgsHash {
		p.mu.Unlock()
		return model.AuditEntry{}, fmt.Errorf("清理计划参数指纹不匹配 (argsHash mismatch)")
	}
	plan.Status = "running"
	items := append([]model.PlanItem(nil), plan.Items...)
	p.mu.Unlock()

	started := time.Now()
	entry := model.AuditEntry{
		ID:        fmt.Sprintf("audit-%d", started.UnixNano()),
		Kind:      "plan_apply",
		PlanID:    id,
		StartedAt: started,
		Items:     make([]model.ApplyItemResult, 0, len(items)),
	}

	for _, it := range items {
		res := executeItem(it)
		entry.Items = append(entry.Items, res)
		if res.OK {
			entry.Succeeded++
			entry.TotalReclaimed += res.ReclaimedBytes
		} else {
			entry.Failed++
		}
	}
	entry.FinishedAt = time.Now()

	p.mu.Lock()
	if entry.Failed == 0 {
		plan.Status = "applied"
	} else {
		plan.Status = "failed"
	}
	p.mu.Unlock()
	return entry, nil
}

// ValidatePathSafety guards against destructive root/system/git/plugin paths.
func ValidatePathSafety(raw string) error {
	clean := filepath.Clean(strings.TrimSpace(raw))
	if clean == "" || !filepath.IsAbs(clean) {
		return fmt.Errorf("路径必须为绝对路径")
	}
	if protectedExact[clean] {
		return fmt.Errorf("命中受保护的系统/根路径黑名单")
	}
	slash := filepath.ToSlash(clean)
	for _, pref := range protectedPrefixes {
		if strings.HasPrefix(slash, pref) {
			return fmt.Errorf("位于受保护系统前缀 %s 下", pref)
		}
	}
	if strings.Contains(slash, "/.git/") || strings.HasSuffix(slash, "/.git") {
		return fmt.Errorf("禁止删除 .git 仓库元数据")
	}
	if strings.Contains(slash, "..") {
		return fmt.Errorf("路径包含非法跳转")
	}
	return nil
}

func executeItem(it model.PlanItem) model.ApplyItemResult {
	res := model.ApplyItemResult{
		Path:   it.Path,
		Action: string(it.Action),
	}
	if err := ValidatePathSafety(it.Path); err != nil {
		res.Error = "安全校验拒绝: " + err.Error()
		return res
	}
	// TOCTOU check: re-lstat and reject symlinks.
	fi, err := os.Lstat(it.Path)
	if err != nil {
		res.Error = err.Error()
		return res
	}
	if fi.Mode()&os.ModeSymlink != 0 {
		res.Error = "安全拦截：目标已变为符号链接 (TOCTOU)"
		return res
	}
	beforeBytes, beforeCount := quickMeasure(it.Path, fi)

	switch it.Action {
	case model.ActionDelete:
		if err := os.RemoveAll(it.Path); err != nil {
			res.Error = err.Error()
			return res
		}
	case model.ActionDeleteContents:
		if !fi.IsDir() {
			res.Error = "delete_contents 仅适用于目录"
			return res
		}
		entries, err := os.ReadDir(it.Path)
		if err != nil {
			res.Error = err.Error()
			return res
		}
		var errs []string
		for _, en := range entries {
			if err := os.RemoveAll(filepath.Join(it.Path, en.Name())); err != nil {
				errs = append(errs, en.Name()+": "+err.Error())
			}
		}
		if len(errs) > 0 {
			res.Error = strings.Join(errs, "; ")
			afterBytes, _ := quickMeasure(it.Path, fi)
			if beforeBytes > afterBytes {
				res.ReclaimedBytes = beforeBytes - afterBytes
			}
			return res
		}
	default:
		res.Error = "不支持的执行动作: " + string(it.Action)
		return res
	}

	res.OK = true
	res.ReclaimedBytes = beforeBytes
	res.FilesRemoved = beforeCount
	return res
}

func quickMeasure(root string, rootInfo os.FileInfo) (int64, int) {
	if !rootInfo.IsDir() {
		if st, ok := rootInfo.Sys().(*syscall.Stat_t); ok {
			return st.Blocks * 512, 1
		}
		return rootInfo.Size(), 1
	}
	var bytes int64
	var files int
	seen := make(map[[2]uint64]bool)
	_ = filepath.WalkDir(root, func(p string, d os.DirEntry, err error) error {
		if err != nil || d.IsDir() || d.Type()&os.ModeSymlink != 0 {
			return nil
		}
		fi, err := os.Lstat(p)
		if err != nil {
			return nil
		}
		files++
		if st, ok := fi.Sys().(*syscall.Stat_t); ok {
			k := [2]uint64{uint64(st.Dev), st.Ino}
			if seen[k] {
				return nil
			}
			seen[k] = true
			bytes += st.Blocks * 512
		} else {
			bytes += fi.Size()
		}
		return nil
	})
	return bytes, files
}

func collectOpenFileTargets() []string {
	entries, err := os.ReadDir("/proc")
	if err != nil {
		return nil
	}
	seen := make(map[string]bool)
	var out []string
	for _, en := range entries {
		if !en.IsDir() || len(en.Name()) == 0 || en.Name()[0] < '0' || en.Name()[0] > '9' {
			continue
		}
		fdDir := filepath.Join("/proc", en.Name(), "fd")
		fds, err := os.ReadDir(fdDir)
		if err != nil {
			continue
		}
		for _, fd := range fds {
			tgt, err := os.Readlink(filepath.Join(fdDir, fd.Name()))
			if err != nil || !filepath.IsAbs(tgt) {
				continue
			}
			if !seen[tgt] {
				seen[tgt] = true
				out = append(out, tgt)
			}
		}
	}
	return out
}

func hasOpenFileUnder(path string, openTargets []string) bool {
	prefix := filepath.Clean(path)
	withSlash := prefix + "/"
	for _, t := range openTargets {
		if t == prefix || strings.HasPrefix(t, withSlash) {
			return true
		}
	}
	return false
}
