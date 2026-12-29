package hub

import (
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"linuxwebtool.local/agents-hub/internal/registry"
	"linuxwebtool.local/agents-hub/internal/store"
)

func isolateSkillEnv(t *testing.T) {
	t.Helper()
	for _, env := range []string{
		"LWT_VOLUMES_ROOT",
		"LWT_VOLUME_PASEO",
		"LWT_VOLUME_CLOUDCLI",
		"LWT_VOLUME_DSH",
		"LWT_VOLUME_WEB_VSCODE",
	} {
		t.Setenv(env, "")
	}
}

func addSkill(t *testing.T, root, id string) {
	t.Helper()
	dir := filepath.Join(root, "skills", id)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "SKILL.md"),
		[]byte("---\nname: "+id+"\ndescription: demo\n---\n"), 0o644); err != nil {
		t.Fatal(err)
	}
}

func TestDefaultTargetsIncludeGeminiAndAgy(t *testing.T) {
	defs := store.DefaultSettings("/data/lwt/.agents").Targets
	for _, agent := range []string{"gemini", "agy"} {
		if got := defs[agent]; got != "/root/.gemini/skills" {
			t.Fatalf("%s target = %q, want /root/.gemini/skills", agent, got)
		}
	}
	if got := defs["cmdc"]; got != "/root/.commandcode/skills" {
		t.Fatalf("cmdc target = %q, want /root/.commandcode/skills", got)
	}
}

func TestExistingSettingsMergeBuiltInTargets(t *testing.T) {
	dir := t.TempDir()
	legacy := `{"root":"/data/lwt/.agents","targets":{"claude":"/custom/claude/skills","codex":"/root/.codex/skills","opencode":"/root/.config/opencode/skills"}}`
	if err := os.WriteFile(filepath.Join(dir, "settings.json"), []byte(legacy), 0o600); err != nil {
		t.Fatal(err)
	}
	st, err := store.Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	cfg, err := st.LoadSettings("/data/lwt/.agents")
	if err != nil {
		t.Fatal(err)
	}
	if got := cfg.Targets["gemini"]; got != "/root/.gemini/skills" {
		t.Fatalf("gemini not merged: %q", got)
	}
	if got := cfg.Targets["agy"]; got != "/root/.gemini/skills" {
		t.Fatalf("agy not merged: %q", got)
	}
	if got := cfg.Targets["cmdc"]; got != "/root/.commandcode/skills" {
		t.Fatalf("cmdc not merged: %q", got)
	}
	if got := cfg.Targets["claude"]; got != "/custom/claude/skills" {
		t.Fatalf("existing target overwritten: %q", got)
	}
}

func TestResolveSkillTargetsDedupAndAutoDiscovery(t *testing.T) {
	isolateSkillEnv(t)
	srv, _ := newTestServer(t)
	base := t.TempDir()
	shared := filepath.Join(base, ".gemini", "skills")
	srv.settings.Targets = map[string]string{"gemini": shared, "agy": shared}

	volumesRoot := filepath.Join(base, "volumes")
	paseoHome := filepath.Join(volumesRoot, "paseo", "home")
	cloudHome := filepath.Join(volumesRoot, "cloudcli", "home")
	for _, home := range []string{paseoHome, cloudHome} {
		if err := os.MkdirAll(home, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	t.Setenv("LWT_VOLUMES_ROOT", volumesRoot)

	targets := srv.resolveSkillTargets(srv.Settings())
	counts := map[string]int{}
	for _, target := range targets {
		counts[strings.ToLower(target.Path)]++
	}
	if counts[strings.ToLower(shared)] != 1 {
		t.Fatalf("shared gemini/agy target resolved %d times, want 1", counts[strings.ToLower(shared)])
	}
	for _, home := range []string{paseoHome, cloudHome} {
		want := strings.ToLower(filepath.Join(home, ".gemini", "skills"))
		if counts[want] != 1 {
			t.Fatalf("isolated target %s resolved %d times, want 1", want, counts[want])
		}
	}
}

func TestMaterializeCreatesSymlinkAndIsIdempotent(t *testing.T) {
	isolateSkillEnv(t)
	srv, root := newTestServer(t)
	addSkill(t, root, "beta")
	cfg := store.Settings{Root: root, Targets: map[string]string{"gemini": filepath.Join(t.TempDir(), ".gemini", "skills")}}
	target := cfg.Targets["gemini"]
	snap, err := registry.Scan(root)
	if err != nil {
		t.Fatal(err)
	}
	sourceDir := filepath.Join(root, "skills")

	first := srv.materializeSkillTarget(target, sourceDir, snap.Skills, cfg)
	if first.Action != "linked" && first.Action != "copied" {
		t.Fatalf("first action = %q (%s), want linked or copied", first.Action, first.Reason)
	}
	info, err := os.Lstat(target)
	if err != nil {
		t.Fatalf("target missing: %v", err)
	}
	if info.Mode()&os.ModeSymlink != 0 {
		link, err := os.Readlink(target)
		if err != nil {
			t.Fatal(err)
		}
		if !samePath(resolveLinkTarget(link, target), sourceDir) {
			t.Fatalf("symlink = %q, want %q", link, sourceDir)
		}
	} else {
		for _, id := range []string{"alpha", "beta"} {
			if _, err := os.Stat(filepath.Join(target, id, "SKILL.md")); err != nil {
				t.Fatalf("fallback copy missing %s: %v", id, err)
			}
		}
	}

	second := srv.materializeSkillTarget(target, sourceDir, snap.Skills, cfg)
	if second.Action != "unchanged" {
		t.Fatalf("second action = %q (%s), want unchanged", second.Action, second.Reason)
	}
}

func TestMaterializeProtectsRealDirectory(t *testing.T) {
	isolateSkillEnv(t)
	srv, root := newTestServer(t)
	addSkill(t, root, "beta")
	target := filepath.Join(t.TempDir(), ".gemini", "skills")
	if err := os.MkdirAll(filepath.Join(target, "alpha"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(target, "alpha", "mine.txt"), []byte("user"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(target, "user-skill"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(target, "user-skill", "SKILL.md"), []byte("user skill"), 0o644); err != nil {
		t.Fatal(err)
	}
	cfg := store.Settings{Root: root, Targets: map[string]string{"gemini": target}}
	snap, err := registry.Scan(root)
	if err != nil {
		t.Fatal(err)
	}

	result := srv.materializeSkillTarget(target, filepath.Join(root, "skills"), snap.Skills, cfg)
	if result.Action != "merged" {
		t.Fatalf("action = %q (%s), want merged", result.Action, result.Reason)
	}
	if raw, err := os.ReadFile(filepath.Join(target, "alpha", "mine.txt")); err != nil || string(raw) != "user" {
		t.Fatalf("user file lost: %q err=%v", raw, err)
	}
	if _, err := os.Stat(filepath.Join(target, "user-skill", "SKILL.md")); err != nil {
		t.Fatalf("user skill lost: %v", err)
	}
	if _, err := os.Stat(filepath.Join(target, "beta", "SKILL.md")); err != nil {
		t.Fatalf("missing source skill not added: %v", err)
	}
	foundSkipped := false
	for _, id := range result.Skipped {
		if id == "alpha" {
			foundSkipped = true
		}
	}
	if !foundSkipped {
		t.Fatalf("existing conflict alpha not reported skipped: %v", result.Skipped)
	}
}

func TestRejectForbiddenSkillTargets(t *testing.T) {
	isolateSkillEnv(t)
	srv, root := newTestServer(t)
	snap, err := registry.Scan(root)
	if err != nil {
		t.Fatal(err)
	}
	cfg := store.Settings{Root: root, Targets: map[string]string{}}
	for _, target := range []string{
		filepath.Join(t.TempDir(), ".gemini", "antigravity-cli", "builtin", "skills"),
		filepath.Join(t.TempDir(), ".gemini", "antigravity-cli", "skills"),
	} {
		result := srv.materializeSkillTarget(target, filepath.Join(root, "skills"), snap.Skills, cfg)
		if result.Action != "rejected" {
			t.Fatalf("%s action = %q, want rejected", target, result.Action)
		}
		if _, err := os.Stat(target); err == nil {
			t.Fatalf("forbidden target was created: %s", target)
		}
	}
}

func TestMaterializeRejectsOutsideAllowedRoots(t *testing.T) {
	isolateSkillEnv(t)
	srv, root := newTestServer(t)
	snap, err := registry.Scan(root)
	if err != nil {
		t.Fatal(err)
	}
	outside := filepath.Join(t.TempDir(), "outside", "skills")
	cfg := store.Settings{Root: root, Targets: map[string]string{}}
	result := srv.materializeSkillTarget(outside, filepath.Join(root, "skills"), snap.Skills, cfg)
	if result.Action != "rejected" || !strings.Contains(result.Reason, "outside allowed roots") {
		t.Fatalf("outside target = %+v, want rejected outside allowed roots", result)
	}
	if _, err := os.Stat(outside); err == nil {
		t.Fatalf("outside target was created: %s", outside)
	}
}

func TestSyncSkillsHTTPWritesConfirmAndAudit(t *testing.T) {
	isolateSkillEnv(t)
	srv, _ := newTestServer(t)
	base := t.TempDir()
	t.Setenv("HOME", base)
	t.Setenv("LWT_VOLUMES_ROOT", base)

	// Writes disabled -> 403.
	code, _ := do(t, srv, http.MethodPost, "/sync/skills", map[string]any{"confirm": true})
	if code != http.StatusForbidden {
		t.Fatalf("sync/skills without writes = %d, want 403", code)
	}

	targets := map[string]string{
		"claude":   filepath.Join(base, "claude", "skills"),
		"cmdc":     filepath.Join(base, "commandcode", "skills"),
		"codex":    filepath.Join(base, "codex", "skills"),
		"opencode": filepath.Join(base, "opencode", "skills"),
		"gemini":   filepath.Join(base, ".gemini", "skills"),
		"agy":      filepath.Join(base, ".gemini", "skills"),
		// Override the built-in /root/.aitool/skills default so the test never
		// writes outside its temp HOME when run as root in a real container.
		"aitool": filepath.Join(base, "aitool", "skills"),
	}
	code, _ = do(t, srv, http.MethodPut, "/config", map[string]any{
		"targets":     targets,
		"allowWrites": true,
		"confirm":     true,
	})
	if code != http.StatusOK {
		t.Fatalf("put config = %d", code)
	}

	// Missing confirm -> 400.
	code, _ = do(t, srv, http.MethodPost, "/sync/skills", map[string]any{})
	if code != http.StatusBadRequest {
		t.Fatalf("sync/skills without confirm = %d, want 400", code)
	}

	run := func() map[string]any {
		code, body := do(t, srv, http.MethodPost, "/sync/skills", map[string]any{"confirm": true})
		if code != http.StatusAccepted {
			t.Fatalf("sync/skills = %d: %v", code, body)
		}
		jobID, _ := body["jobId"].(string)
		if jobID == "" {
			t.Fatal("sync/skills returned no jobId")
		}
		job := waitJob(t, srv, jobID)
		if job["state"] != string(JobSucceeded) {
			t.Fatalf("job state = %v error=%v", job["state"], job["error"])
		}
		return job
	}

	run()
	geminiTarget := targets["gemini"]
	if _, err := os.Stat(filepath.Join(geminiTarget, "alpha", "SKILL.md")); err != nil {
		t.Fatalf("gemini target not materialised: %v", err)
	}

	// Second run must stay idempotent and dedup gemini/agy.
	run()
	entries, err := os.ReadDir(geminiTarget)
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 1 || entries[0].Name() != "alpha" {
		t.Fatalf("gemini target entries = %v, want only alpha", entries)
	}

	audit, err := srv.store.RecentAudit(20)
	if err != nil {
		t.Fatal(err)
	}
	found := false
	for _, entry := range audit {
		if entry.Action == "sync-skills" && entry.Success {
			found = true
		}
	}
	if !found {
		t.Fatalf("no successful sync-skills audit entry: %+v", audit)
	}
}
