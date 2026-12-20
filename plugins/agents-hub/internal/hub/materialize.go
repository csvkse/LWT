package hub

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"time"

	"linuxwebtool.local/agents-hub/internal/guard"
	"linuxwebtool.local/agents-hub/internal/registry"
	"linuxwebtool.local/agents-hub/internal/store"
)

// maxPromptBytes bounds generated prompt files; a global prompt above this is a
// mistake, not a legitimate configuration.
const maxPromptBytes = 512 * 1024

// Plan is a set of writes derived from the master prompt.
type Plan struct {
	ID         string      `json:"id"`
	Master     string      `json:"master"`
	MasterHash string      `json:"masterHash"`
	Writes     []PlanWrite `json:"writes"`
	Blocked    []string    `json:"blocked"`
	CreatedAt  string      `json:"createdAt"`
}

// PlanWrite is one target file the plan will produce.
type PlanWrite struct {
	Target      string `json:"target"`
	Agent       string `json:"agent"`
	Action      string `json:"action"` // create | update | unchanged
	CurrentHash string `json:"currentHash,omitempty"`
	NextHash    string `json:"nextHash"`
	Bytes       int    `json:"bytes"`
}

// previewPlans holds the most recent plan per caller so apply cannot be passed a
// hand-crafted plan. Plans expire so stale previews cannot be applied later.
type planCache struct {
	entries map[string]planEntry
}

type planEntry struct {
	plan     Plan
	created  time.Time
	contents map[string][]byte
}

func newPlanCache() *planCache { return &planCache{entries: map[string]planEntry{}} }

const planTTL = 15 * time.Minute

func (c *planCache) put(plan Plan, contents map[string][]byte) {
	// Opportunistic sweep; the map is tiny.
	for id, entry := range c.entries {
		if time.Since(entry.created) > planTTL {
			delete(c.entries, id)
		}
	}
	c.entries[plan.ID] = planEntry{plan: plan, created: time.Now(), contents: contents}
}

// take consumes a plan. A plan is single-use so a stale preview cannot be
// applied twice, and expires so a forgotten one cannot be applied later.
func (c *planCache) take(id string) (planEntry, bool) {
	entry, ok := c.entries[id]
	if !ok {
		return planEntry{}, false
	}
	delete(c.entries, id)
	if time.Since(entry.created) > planTTL {
		return planEntry{}, false
	}
	return entry, true
}

// buildPlan renders the master prompt into every configured prompt target.
//
// The master is the single source of truth; each target gets the identical
// bytes. A per-agent override is deliberately not supported: divergence between
// CLAUDE.md and AGENTS.md is exactly the defect this hub exists to prevent.
func (s *Server) buildPlan() (Plan, map[string][]byte, error) {
	cfg := s.Settings()
	masterPath := cfg.PromptMaster
	if masterPath == "" {
		masterPath = filepath.Join(cfg.Root, "CLAUDE.md")
	}
	raw, err := os.ReadFile(masterPath)
	if err != nil {
		return Plan{}, nil, fmt.Errorf("read master prompt %s: %w", masterPath, err)
	}
	if len(raw) > maxPromptBytes {
		return Plan{}, nil, fmt.Errorf("master prompt is %d bytes (limit %d)", len(raw), maxPromptBytes)
	}

	// A prompt that itself contains a credential must never be distributed.
	if findings := guard.ScanText(masterPath, raw); len(findings) > 0 {
		return Plan{}, nil, fmt.Errorf("master prompt contains %d credential finding(s); refusing to distribute", len(findings))
	}

	sum := sha256.Sum256(raw)
	masterHash := hex.EncodeToString(sum[:])

	// Non-nil slices keep the JSON contract an array for every consumer; a
	// plan with nothing to write must serialize `[]`, not `null`.
	plan := Plan{
		ID:         randomID("plan"),
		Master:     masterPath,
		MasterHash: masterHash,
		CreatedAt:  nowRFC3339(),
		Writes:     []PlanWrite{},
		Blocked:    []string{},
	}
	contents := map[string][]byte{}

	agents := make([]string, 0, len(cfg.PromptSources))
	for agent := range cfg.PromptSources {
		agents = append(agents, agent)
	}
	sort.Strings(agents)

	for _, agent := range agents {
		target := strings.TrimSpace(cfg.PromptSources[agent])
		if target == "" {
			continue
		}
		write := PlanWrite{Target: target, Agent: agent, NextHash: masterHash, Bytes: len(raw)}

		current, readErr := os.ReadFile(target)
		switch {
		case readErr == nil:
			currentSum := sha256.Sum256(current)
			write.CurrentHash = hex.EncodeToString(currentSum[:])
			if write.CurrentHash == masterHash {
				write.Action = "unchanged"
			} else {
				write.Action = "update"
			}
		case errors.Is(readErr, os.ErrNotExist):
			write.Action = "create"
		default:
			plan.Blocked = append(plan.Blocked, fmt.Sprintf("%s: %v", target, readErr))
			continue
		}

		// A denylisted name is never written, even if configured by hand.
		if _, denied := guard.DenyNames[filepath.Base(target)]; denied {
			plan.Blocked = append(plan.Blocked, target+": denylisted file name")
			continue
		}
		plan.Writes = append(plan.Writes, write)
		contents[target] = raw
	}
	return plan, contents, nil
}

// writeFileAtomic replaces a file via a same-directory temp file.
func writeFileAtomic(path string, content []byte, mode os.FileMode) error {
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(dir, ".hub-*.tmp")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	defer os.Remove(tmpName)

	if _, err := tmp.Write(content); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if err := os.Chmod(tmpName, mode); err != nil {
		return err
	}
	return os.Rename(tmpName, path)
}

// backupFile copies an existing file into the volume before it is replaced.
func (s *Server) backupFile(path string) (string, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return "", err
	}
	dir := filepath.Join(s.cfg.VolumeDir, "backups")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return "", err
	}
	name := fmt.Sprintf("%s.%s.bak", filepath.Base(path), time.Now().UTC().Format("20060102T150405.000"))
	dest := filepath.Join(dir, name)
	return dest, os.WriteFile(dest, raw, 0o600)
}

// ---------- agent probing (reused by the status endpoint) ----------

// probeAgent runs `<name> --version` from PATH.
func probeAgent(name string) (string, string) {
	path, err := exec.LookPath(name)
	if err != nil {
		return "", ""
	}
	return versionOf(path)
}

// probeCloudcliAgent looks for a CloudCLI-hosted agent under its data volume.
//
// The CloudCLI plugin publishes verified shims on PATH; this fallback covers the
// case where the hub runs before that publish step or on a host without it.
func probeCloudcliAgent(volume, name string) (string, string) {
	base := filepath.Join(volume, "runtime")
	current := filepath.Join(base, "current", "node_modules")
	candidates := map[string][]string{
		"claude": {
			filepath.Join(current, "@anthropic-ai", "claude-agent-sdk-linux-x64", "claude"),
			filepath.Join(current, "@anthropic-ai", "claude-agent-sdk-linux-arm64", "claude"),
			filepath.Join(current, "@anthropic-ai", "claude-agent-sdk-linux-x64-musl", "claude"),
			filepath.Join(current, "@anthropic-ai", "claude-agent-sdk-linux-arm64-musl", "claude"),
		},
		"codex": {
			filepath.Join(current, "@openai", "codex", "bin", "codex.js"),
		},
	}
	for _, path := range candidates[name] {
		info, err := os.Stat(path)
		// A truncated binary (a real npm failure mode) is not usable.
		if err != nil || info.Size() < 1024 {
			continue
		}
		if version, _ := versionOf(path); version != "" {
			return path, version
		}
	}
	return "", ""
}

func versionOf(path string) (string, string) {
	return versionOfWithin(path, 8*time.Second)
}

// versionOfWithin probes `<path> --version` bounded by timeout.
func versionOfWithin(path string, timeout time.Duration) (string, string) {
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()

	var cmd *exec.Cmd
	if strings.HasSuffix(path, ".js") {
		node, err := exec.LookPath("node")
		if err != nil {
			return "", ""
		}
		cmd = exec.CommandContext(ctx, node, path, "--version")
	} else {
		cmd = exec.CommandContext(ctx, path, "--version")
	}
	out, err := cmd.CombinedOutput()
	if err != nil {
		return "", ""
	}
	line := strings.TrimSpace(string(out))
	if idx := strings.IndexByte(line, '\n'); idx >= 0 {
		line = strings.TrimSpace(line[:idx])
	}
	if line == "" {
		return "", ""
	}
	return line, path
}

// syncCloudcliMirrors copies the enabled skills into a CloudCLI install so its
// UI lists the same library the terminal sees.
func (s *Server) syncCloudcliMirrors(ctx context.Context, report func(int, string)) (any, error) {
	cfg := s.Settings()
	volume := strings.TrimSpace(s.resolveCloudcliVolume(cfg))
	if volume == "" {
		return nil, errors.New("cloudcliVolume is not configured")
	}
	snap, err := registry.Scan(cfg.Root)
	if err != nil {
		return nil, err
	}

	copied, skipped := 0, []string{}
	for _, skill := range snap.Skills {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		if skill.Source != "dir" {
			skipped = append(skipped, skill.ID+" (symlinked)")
			continue
		}
		src := skill.Dir
		dest := filepath.Join(volume, "home", ".claude", "skills", skill.ID)
		if err := copyTree(src, dest); err != nil {
			skipped = append(skipped, skill.ID+": "+err.Error())
			continue
		}
		copied++
	}
	report(100, "done")
	s.audit("sync-cloudcli", volume, fmt.Sprintf("copied %d skills, skipped %d", copied, len(skipped)), true)
	return map[string]any{"copied": copied, "skipped": skipped}, nil
}

// ---------- skills materialisation ----------

// skillTarget is one resolved skills destination.
type skillTarget struct {
	Agent string
	Path  string
}

// SkillTargetResult reports what happened to one skills destination.
type SkillTargetResult struct {
	Agent   string   `json:"agent,omitempty"`
	Path    string   `json:"path"`
	Action  string   `json:"action"`
	Linked  []string `json:"linked,omitempty"`
	Skipped []string `json:"skipped,omitempty"`
	Reason  string   `json:"reason,omitempty"`
}

// isolatedHomeCandidates returns candidate isolated home directories derived
// from the platform-projected plugin volumes. Missing directories are kept so
// allowedRoots can authorise them before they are created.
func isolatedHomeCandidates() []string {
	seen := map[string]bool{}
	out := []string{}
	add := func(home string) {
		home = strings.TrimSpace(home)
		if home == "" {
			return
		}
		home = filepath.Clean(home)
		key := home
		if runtime.GOOS == "windows" {
			key = strings.ToLower(key)
		}
		if seen[key] {
			return
		}
		seen[key] = true
		out = append(out, home)
	}
	for _, env := range []string{
		"LWT_VOLUME_PASEO",
		"LWT_VOLUME_ORCA",
		"LWT_VOLUME_CLOUDCLI",
		"LWT_VOLUME_DSH",
		"LWT_VOLUME_WEB_VSCODE",
	} {
		if volume := strings.TrimSpace(os.Getenv(env)); volume != "" {
			add(filepath.Join(volume, "home"))
		}
	}
	if root := strings.TrimSpace(os.Getenv("LWT_VOLUMES_ROOT")); root != "" {
		if entries, err := os.ReadDir(root); err == nil {
			for _, entry := range entries {
				full := filepath.Join(root, entry.Name())
				if info, statErr := os.Stat(full); statErr == nil && info.IsDir() {
					add(filepath.Join(full, "home"))
				}
			}
		}
	}
	sort.Strings(out)
	return out
}

// discoverIsolatedHomes returns isolated homes that already exist on disk.
func discoverIsolatedHomes() []string {
	out := []string{}
	for _, home := range isolatedHomeCandidates() {
		if info, err := os.Stat(home); err == nil && info.IsDir() {
			out = append(out, home)
		}
	}
	return out
}

// resolveSkillTargets returns the de-duplicated skills targets: configured
// targets plus any missing built-in defaults, plus auto-discovered isolated
// homes under the plugin volumes.
func (s *Server) resolveSkillTargets(cfg store.Settings) []skillTarget {
	seen := map[string]bool{}
	out := []skillTarget{}
	add := func(agent, path string) {
		p := strings.TrimSpace(path)
		if p == "" {
			return
		}
		p = filepath.Clean(p)
		key := p
		if runtime.GOOS == "windows" {
			key = strings.ToLower(key)
		}
		if seen[key] {
			return
		}
		seen[key] = true
		out = append(out, skillTarget{Agent: agent, Path: p})
	}

	defaults := store.DefaultSettings(cfg.Root).Targets
	agents := make([]string, 0, len(cfg.Targets)+len(defaults))
	for agent := range cfg.Targets {
		agents = append(agents, agent)
	}
	sort.Strings(agents)
	for _, agent := range agents {
		add(agent, cfg.Targets[agent])
	}
	defaultAgents := make([]string, 0, len(defaults))
	for agent := range defaults {
		defaultAgents = append(defaultAgents, agent)
	}
	sort.Strings(defaultAgents)
	for _, agent := range defaultAgents {
		if _, configured := cfg.Targets[agent]; configured {
			continue
		}
		add(agent, defaults[agent])
	}
	for _, home := range discoverIsolatedHomes() {
		add("auto:"+filepath.Base(home), filepath.Join(home, ".gemini", "skills"))
	}
	return out
}

// forbiddenSkillTarget reports whether the target must never be touched.
func forbiddenSkillTarget(path string) (string, bool) {
	normalized := strings.ToLower(filepath.ToSlash(filepath.Clean(path)))
	if strings.Contains(normalized, "antigravity-cli/builtin") {
		return "antigravity-cli/builtin is reserved for built-in skills", true
	}
	if strings.Contains(normalized, "antigravity-cli/skills") {
		return "antigravity-cli/skills would duplicate ~/.gemini/skills", true
	}
	return "", false
}

func samePath(a, b string) bool {
	cleanA, cleanB := filepath.Clean(a), filepath.Clean(b)
	if real, err := filepath.EvalSymlinks(cleanA); err == nil {
		cleanA = real
	}
	if real, err := filepath.EvalSymlinks(cleanB); err == nil {
		cleanB = real
	}
	if runtime.GOOS == "windows" {
		return strings.EqualFold(cleanA, cleanB)
	}
	return cleanA == cleanB
}

func resolveLinkTarget(link, at string) string {
	if !filepath.IsAbs(link) {
		link = filepath.Join(filepath.Dir(at), link)
	}
	return filepath.Clean(link)
}

// linkOrCopy creates dest pointing at src, degraded to a copy when symlinks are
// unavailable (for example Windows without the symlink privilege).
func linkOrCopy(src, dest string) (string, error) {
	if err := os.Symlink(src, dest); err == nil {
		return "linked", nil
	}
	if err := copyTree(src, dest); err != nil {
		return "", err
	}
	return "copied", nil
}

// materializeSkillTarget installs the shared skills directory at one target.
// It never clears a user-owned directory.
func (s *Server) materializeSkillTarget(target, sourceDir string, skills []registry.Skill, cfg store.Settings) SkillTargetResult {
	result := SkillTargetResult{Path: target}
	if reason, bad := forbiddenSkillTarget(target); bad {
		result.Action = "rejected"
		result.Reason = reason
		return result
	}
	if !s.underAllowedRoot(target, cfg) {
		result.Action = "rejected"
		result.Reason = "outside allowed roots"
		return result
	}

	info, err := os.Lstat(target)
	switch {
	case err != nil && !os.IsNotExist(err):
		result.Action = "skipped"
		result.Reason = err.Error()
		return result
	case os.IsNotExist(err):
		if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
			result.Action = "skipped"
			result.Reason = err.Error()
			return result
		}
		action, err := linkOrCopy(sourceDir, target)
		if err != nil {
			result.Action = "skipped"
			result.Reason = err.Error()
			return result
		}
		result.Action = action
		return result
	case info.Mode()&os.ModeSymlink != 0:
		link, err := os.Readlink(target)
		if err != nil {
			result.Action = "skipped"
			result.Reason = err.Error()
			return result
		}
		if samePath(resolveLinkTarget(link, target), sourceDir) {
			result.Action = "unchanged"
			return result
		}
		result.Action = "skipped"
		result.Reason = "existing symlink points elsewhere: " + link
		return result
	case !info.IsDir():
		result.Action = "skipped"
		result.Reason = "target exists and is not a directory"
		return result
	}

	// Target is a real directory: add only missing skills and keep user entries.
	for _, skill := range skills {
		dest := filepath.Join(target, skill.ID)
		existing, statErr := os.Lstat(dest)
		if statErr == nil {
			if existing.Mode()&os.ModeSymlink != 0 {
				if link, err := os.Readlink(dest); err == nil && samePath(resolveLinkTarget(link, dest), skill.Dir) {
					continue
				}
			}
			result.Skipped = append(result.Skipped, skill.ID)
			continue
		}
		if !os.IsNotExist(statErr) {
			result.Skipped = append(result.Skipped, skill.ID+": "+statErr.Error())
			continue
		}
		_, linkErr := linkOrCopy(skill.Dir, dest)
		if linkErr != nil {
			result.Skipped = append(result.Skipped, skill.ID+": "+linkErr.Error())
			continue
		}
		result.Linked = append(result.Linked, skill.ID)
	}
	switch {
	case len(result.Linked) > 0:
		result.Action = "merged"
	case len(result.Skipped) > 0:
		result.Action = "unchanged"
	default:
		result.Action = "unchanged"
	}
	return result
}

// materializeSkillsTargets installs the shared skills directory into every
// resolved target and reports a structured per-target summary.
func (s *Server) materializeSkillsTargets(ctx context.Context, cfg store.Settings, snap registry.Snapshot, report func(int, string)) map[string]any {
	sourceDir := filepath.Join(cfg.Root, "skills")
	targets := s.resolveSkillTargets(cfg)
	results := make([]SkillTargetResult, 0, len(targets))
	linked, skipped, rejected, failed := 0, 0, 0, 0
	for i, target := range targets {
		if ctx.Err() != nil {
			break
		}
		result := s.materializeSkillTarget(target.Path, sourceDir, snap.Skills, cfg)
		result.Agent = target.Agent
		results = append(results, result)
		switch result.Action {
		case "linked", "copied", "merged":
			linked++
			skipped += len(result.Skipped)
		case "unchanged":
			skipped += len(result.Skipped)
		case "rejected":
			rejected++
		default:
			failed++
		}
		if report != nil && len(targets) > 0 {
			report(10+80*(i+1)/len(targets), "materializing "+target.Path)
		}
	}
	return map[string]any{
		"source":   sourceDir,
		"targets":  results,
		"total":    len(results),
		"linked":   linked,
		"skipped":  skipped,
		"rejected": rejected,
		"failed":   failed,
	}
}

// syncSkills job entry point shared by the HTTP handler.
func (s *Server) syncSkills(ctx context.Context, report func(int, string)) (any, error) {
	cfg := s.Settings()
	snap, err := registry.Scan(cfg.Root)
	if err != nil {
		return nil, err
	}
	result := s.materializeSkillsTargets(ctx, cfg, snap, report)
	success := result["failed"].(int) == 0 && result["rejected"].(int) == 0
	s.audit("sync-skills", cfg.Root,
		fmt.Sprintf("targets=%d linked=%d skipped=%d rejected=%d failed=%d",
			result["total"], result["linked"], result["skipped"], result["rejected"], result["failed"]),
		success)
	if report != nil {
		report(100, "done")
	}
	return result, nil
}

// copyTree replaces dest with src, so a removed file does not linger.
func copyTree(src, dest string) error {
	if err := os.RemoveAll(dest); err != nil {
		return err
	}
	return filepath.Walk(src, func(path string, info os.FileInfo, err error) error {
		if err != nil {
			return err
		}
		rel, err := filepath.Rel(src, path)
		if err != nil {
			return err
		}
		target := filepath.Join(dest, rel)
		if info.IsDir() {
			return os.MkdirAll(target, 0o755)
		}
		if !info.Mode().IsRegular() {
			return nil
		}
		raw, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		return writeFileAtomic(target, raw, info.Mode().Perm())
	})
}
