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
	"sort"
	"strings"
	"time"

	"linuxwebtool.local/agents-hub/internal/guard"
	"linuxwebtool.local/agents-hub/internal/registry"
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
	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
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
	volume := strings.TrimSpace(cfg.CloudcliVolume)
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
