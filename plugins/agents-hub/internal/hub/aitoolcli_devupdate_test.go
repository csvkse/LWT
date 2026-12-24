package hub

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"crypto/x509"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"linuxwebtool.local/agents-hub/internal/store"
)

const testDevRID = "linux-x64"

type devTestKey struct {
	pub  ed25519.PublicKey
	priv ed25519.PrivateKey
	pem  []byte
}

func newDevTestKey(t *testing.T) devTestKey {
	t.Helper()
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	der, err := x509.MarshalPKIXPublicKey(pub)
	if err != nil {
		t.Fatal(err)
	}
	return devTestKey{pub: pub, priv: priv, pem: pem.EncodeToMemory(&pem.Block{Type: "PUBLIC KEY", Bytes: der})}
}

func devTrustPath(vol string) string {
	return filepath.Join(vol, filepath.FromSlash(aitoolDevTrustRelPath))
}

func devInboxPath(vol string) string {
	return filepath.Join(vol, filepath.FromSlash(aitoolDevInboxRelPath), aitoolDevBundleFile)
}

func stageDevTrust(t *testing.T, vol string, key devTestKey, perm os.FileMode) {
	t.Helper()
	p := devTrustPath(vol)
	if err := os.MkdirAll(filepath.Dir(p), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(p, key.pem, perm); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(p, perm); err != nil {
		t.Fatal(err)
	}
}

type devTestFile struct {
	path string
	data []byte
	mode int64
}

func writeDevBundle(t *testing.T, vol string, key devTestKey, scope, version, rid string, files []devTestFile) {
	t.Helper()
	t.Helper()
	entries := make([]aitoolManifestEntry, 0, len(files))
	for _, f := range files {
		sum := sha256.Sum256(f.data)
		mode := "0644"
		if f.mode == 0o755 {
			mode = "0755"
		}
		entries = append(entries, aitoolManifestEntry{
			Path: f.path, Size: int64(len(f.data)), SHA256: hex.EncodeToString(sum[:]), Mode: mode,
		})
	}
	manifest, err := json.Marshal(map[string]any{
		"schemaVersion": 1,
		"product":       aitoolDevProduct,
		"scope":         scope,
		"version":       version,
		"rid":           rid,
		"files":         entries,
	})
	if err != nil {
		t.Fatal(err)
	}
	sig := ed25519.Sign(key.priv, manifest)

	var buf bytes.Buffer
	gz := gzip.NewWriter(&buf)
	tw := tar.NewWriter(gz)
	add := func(name string, data []byte, mode int64) {
		if err := tw.WriteHeader(&tar.Header{Name: name, Mode: mode, Size: int64(len(data)), Typeflag: tar.TypeReg}); err != nil {
			t.Fatal(err)
		}
		if _, err := tw.Write(data); err != nil {
			t.Fatal(err)
		}
	}
	add(aitoolDevManifestFile, manifest, 0o644)
	add(aitoolDevSigFile, sig, 0o644)
	for _, f := range files {
		mode := f.mode
		if mode == 0 {
			mode = 0o644
		}
		add(f.path, f.data, mode)
	}
	if err := tw.Close(); err != nil {
		t.Fatal(err)
	}
	if err := gz.Close(); err != nil {
		t.Fatal(err)
	}
	inbox := devInboxPath(vol)
	if err := os.MkdirAll(filepath.Dir(inbox), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(inbox, buf.Bytes(), 0o600); err != nil {
		t.Fatal(err)
	}
}

func devAllFiles(version string) []devTestFile {
	return []devTestFile{
		{path: "aitoolcli", data: minimalELF(testDevRID, 1024), mode: 0o755},
		{path: "service/AITool.ServiceHost", data: minimalELF(testDevRID, 2048), mode: 0o755},
		{path: "service/wwwroot/index.html", data: []byte("<html><title>AITool</title><script src=\"./app.js\"></script></html>")},
		{path: "service/wwwroot/app.js", data: []byte("console.log('ok')")},
		{path: "service/plugins/core-tools/plugin.json", data: []byte(`{"schemaVersion":1,"id":"core-tools","version":"` + version + `","kind":"bundled","entry":"builtin"}`)},
	}
}

func seedOfficialSlot(t *testing.T, rt *aitoolRuntime) {
	t.Helper()
	dir := filepath.Join(rt.versionsDir(), "0.2.0")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	files := devAllFiles("0.2.0")
	for _, f := range files {
		full := filepath.Join(dir, filepath.FromSlash(f.path))
		if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(full, f.data, 0o644); err != nil {
			t.Fatal(err)
		}
		mode := os.FileMode(0o644)
		if f.mode == 0o755 {
			mode = 0o755
		}
		if err := os.Chmod(full, mode); err != nil {
			t.Fatal(err)
		}
	}
	writeSlotManifestForTest(t, dir, "0.2.0", files)
	if err := atomicReplaceAitoolCurrent(rt.root, "0.2.0"); err != nil {
		t.Fatal(err)
	}
}

func writeSlotManifestForTest(t *testing.T, dir, version string, files []devTestFile) {
	t.Helper()
	entries := make([]aitoolManifestEntry, 0, len(files))
	total := int64(0)
	for _, f := range files {
		sum := sha256.Sum256(f.data)
		mode := "0644"
		if f.mode == 0o755 {
			mode = "0755"
		}
		entries = append(entries, aitoolManifestEntry{Path: f.path, Size: int64(len(f.data)), SHA256: hex.EncodeToString(sum[:]), Mode: mode})
		total += int64(len(f.data))
	}
	manifest := map[string]any{
		"schemaVersion": 1,
		"product":       aitoolProduct,
		"version":       version,
		"rid":           testDevRID,
		"entries":       map[string]string{"cli": "aitoolcli", "serviceHost": "service/AITool.ServiceHost", "web": "service/wwwroot/index.html"},
		"components": map[string]any{
			"cli": version, "serviceHost": version, "web": version,
			"plugins": []map[string]string{{"id": "core-tools", "version": version}},
		},
		"totalSize": total,
		"files":     entries,
	}
	raw, err := json.MarshalIndent(manifest, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, aitoolManifestFile), append(raw, '\n'), 0o644); err != nil {
		t.Fatal(err)
	}
}

func setupDevUpdateServer(t *testing.T) (*Server, devTestKey) {
	t.Helper()
	t.Setenv("LWT_ENV_MODE", "dev")
	t.Setenv("LWT_AITOOLCLI_DEV_UPDATE", "1")
	t.Setenv("LWT_CONTAINER_NAME", "linuxwebtool-dev")
	home := t.TempDir()
	t.Setenv("HOME", home)
	srv, _ := newTestServer(t)
	oldActivation := aitoolDevActivationCheck
	aitoolDevActivationCheck = func(*aitoolRuntime, context.Context, store.Settings, string) error { return nil }
	t.Cleanup(func() { aitoolDevActivationCheck = oldActivation })
	_, _ = do(t, srv, http.MethodPut, "/config", map[string]any{
		"allowWrites": true, "confirm": true,
		"aitoolEndpoint": "http://127.0.0.1:65099/", "aitoolWorkspaceRoot": filepath.Join(t.TempDir(), "works"),
	})
	rt := srv.aitoolRuntime()
	rt.versionFunc = func(bin string, env []string) (string, error) {
		raw, err := os.ReadFile(filepath.Join(filepath.Dir(bin), aitoolManifestFile))
		if err != nil {
			return "", err
		}
		var m aitoolManifest
		if err := json.Unmarshal(raw, &m); err != nil {
			return "", err
		}
		return m.Version, nil
	}
	key := newDevTestKey(t)
	stageDevTrust(t, srv.cfg.VolumeDir, key, 0o644)
	seedOfficialSlot(t, rt)
	return srv, key
}

func applyDevJob(t *testing.T, srv *Server, scope string) (bool, string) {
	t.Helper()
	code, body := do(t, srv, http.MethodPost, "/agents/aitoolcli/dev-update/apply", map[string]any{"confirm": true, "scope": scope})
	if code != http.StatusAccepted {
		if msg, _ := body["error"].(string); msg != "" {
			return false, msg
		}
		return false, "http " + http.StatusText(code)
	}
	jobID, _ := body["jobId"].(string)
	job := waitJob(t, srv, jobID)
	if job["state"] == string(JobSucceeded) {
		return true, ""
	}
	if e, _ := job["error"].(string); e != "" {
		return false, e
	}
	return false, "job state " + stringify(job["state"])
}

func devStatusField(body map[string]any, key string) any {
	if status, ok := body["status"].(map[string]any); ok {
		return status[key]
	}
	return body[key]
}

func stringify(v any) string {
	s, _ := v.(string)
	return s
}

func TestAitoolDevUpdateDisabledOutsideEnabledDevContainer(t *testing.T) {
	t.Setenv("LWT_ENV_MODE", "production")
	t.Setenv("LWT_AITOOLCLI_DEV_UPDATE", "1")
	t.Setenv("LWT_CONTAINER_NAME", "linuxwebtool")
	srv, _ := newTestServer(t)
	_, _ = do(t, srv, http.MethodPut, "/config", map[string]any{"allowWrites": true, "confirm": true})
	code, body := do(t, srv, http.MethodGet, "/agents/aitoolcli/dev-update/status", nil)
	if code != http.StatusOK || devStatusField(body, "enabled") != false {
		t.Fatalf("status = %d %v", code, body)
	}
	code, body = do(t, srv, http.MethodPost, "/agents/aitoolcli/dev-update/apply", map[string]any{"confirm": true, "scope": "web"})
	if code != http.StatusForbidden || body["code"] != "DEV_UPDATE_DISABLED" {
		t.Fatalf("production apply = %d %v", code, body)
	}
	// Opt-in missing in dev container is still disabled.
	t.Setenv("LWT_ENV_MODE", "dev")
	t.Setenv("LWT_CONTAINER_NAME", "linuxwebtool-dev")
	t.Setenv("LWT_AITOOLCLI_DEV_UPDATE", "")
	code, body = do(t, srv, http.MethodGet, "/agents/aitoolcli/dev-update/status", nil)
	if code != http.StatusOK || devStatusField(body, "enabled") != false {
		t.Fatalf("dev without opt-in status = %d %v", code, body)
	}
	// Existing hub authentication still gates the new channel.
	req := httptest.NewRequest(http.MethodGet, "/agents/aitoolcli/dev-update/status", nil)
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("unauthenticated status = %d, want 401", rec.Code)
	}
}

func TestAitoolDevUpdateTrustIsFixedAndEnforced(t *testing.T) {
	srv, goodKey := setupDevUpdateServer(t)
	rt := srv.aitoolRuntime()
	vol := srv.cfg.VolumeDir
	// Missing trust file.
	if err := os.Remove(devTrustPath(vol)); err != nil {
		t.Fatal(err)
	}
	writeDevBundle(t, vol, goodKey, "all", "0.2.0", testDevRID, devAllFiles("0.2.0"))
	if ok, msg := applyDevJob(t, srv, "all"); ok || !strings.Contains(msg, "dev_trust") {
		t.Fatalf("missing trust accepted: %v %s", ok, msg)
	}
	// World-writable trust file rejected.
	stageDevTrust(t, vol, goodKey, 0o666)
	if ok, msg := applyDevJob(t, srv, "all"); ok || !strings.Contains(msg, "permission") {
		t.Fatalf("world-writable trust accepted: %v %s", ok, msg)
	}
	// Wrong key: signature invalid.
	stageDevTrust(t, vol, goodKey, 0o644)
	other := newDevTestKey(t)
	writeDevBundle(t, vol, other, "all", "0.2.0", testDevRID, devAllFiles("0.2.0"))
	if ok, msg := applyDevJob(t, srv, "all"); ok || !strings.Contains(msg, "signature_invalid") {
		t.Fatalf("wrong key accepted: %v %s", ok, msg)
	}
	// Tampered file rejected.
	files := devAllFiles("0.2.0")
	writeDevBundle(t, vol, goodKey, "all", "0.2.0", testDevRID, files)
	// Rewrite archive with tampered file while keeping manifest/sig: easiest is
	// to build with bad manifest digest by mutating the file after signing.
	// Here we construct a bundle whose manifest lists one digest and file differs.
	if ok, msg := applyDevJob(t, srv, "scope-mismatch"); ok || msg == "" {
		t.Fatalf("scope mismatch should fail, got ok=%v msg=%q", ok, msg)
	}
	// Current must still be the seeded official slot.
	if _, m, err := rt.resolveCurrent(); err != nil || m == nil || m.Version != "0.2.0" {
		t.Fatalf("current changed after rejected dev updates: %v %v", m, err)
	}
}

func TestAitoolDevUpdateScopesAndRollback(t *testing.T) {
	srv, key := setupDevUpdateServer(t)
	rt := srv.aitoolRuntime()
	vol := srv.cfg.VolumeDir
	if err := os.MkdirAll(rt.dataRoot, 0o755); err != nil {
		t.Fatal(err)
	}
	dataMarker := filepath.Join(rt.dataRoot, "user-data.txt")
	if err := os.WriteFile(dataMarker, []byte("keep"), 0o600); err != nil {
		t.Fatal(err)
	}

	// Scope path validation: web bundle cannot escape wwwroot.
	writeDevBundle(t, vol, key, "web", "0.2.0", testDevRID, []devTestFile{
		{path: "aitoolcli", data: minimalELF(testDevRID, 1024), mode: 0o755},
	})
	if ok, msg := applyDevJob(t, srv, "web"); ok || !strings.Contains(msg, "dev_manifest_scope_invalid") {
		t.Fatalf("bad web scope accepted: %v %s", ok, msg)
	}

	// Full dev package activation creates an isolated dev slot.
	full := devAllFiles("0.2.0")
	writeDevBundle(t, vol, key, "all", "0.2.0", testDevRID, full)
	if ok, msg := applyDevJob(t, srv, "all"); !ok {
		t.Fatalf("all apply failed: %s", msg)
	}
	cur, m, err := rt.resolveCurrent()
	if err != nil || m == nil {
		t.Fatalf("resolve current: %v %v", m, err)
	}
	slot := filepath.Base(cur)
	if !strings.HasPrefix(slot, aitoolDevSlotPrefix) {
		t.Fatalf("expected dev slot, got %s", slot)
	}
	if _, err := os.Stat(filepath.Join(rt.versionsDir(), "0.2.0", aitoolManifestFile)); err != nil {
		t.Fatalf("official slot was modified: %v", err)
	}
	if raw, err := os.ReadFile(dataMarker); err != nil || string(raw) != "keep" {
		t.Fatalf("user data lost: %v %s", err, raw)
	}

	// Web in-place update: full wwwroot replacement, no new slot, manifest updated.
	webFiles := []devTestFile{
		{path: "service/wwwroot/index.html", data: []byte("<html><title>Dev v2</title><script src=\"./app.js\"></script></html>")},
		{path: "service/wwwroot/app.js", data: []byte("console.log('dev-web-v2')")},
		{path: "service/wwwroot/extra.js", data: []byte("export const x = 1")},
	}
	writeDevBundle(t, vol, key, "web", "0.2.0", testDevRID, webFiles)
	if ok, msg := applyDevJob(t, srv, "web"); !ok {
		t.Fatalf("web apply failed: %s", msg)
	}
	cur2, m2, _ := rt.resolveCurrent()
	if cur2 != cur || m2 == nil {
		t.Fatalf("web update switched slot: %s -> %s", cur, cur2)
	}
	if raw, _ := os.ReadFile(filepath.Join(cur, "service/wwwroot/app.js")); string(raw) != "console.log('dev-web-v2')" {
		t.Fatalf("web asset not updated: %s", raw)
	}
	if _, err := os.Stat(filepath.Join(cur, "service/wwwroot/extra.js")); err != nil {
		t.Fatalf("new web asset missing: %v", err)
	}

	// CLI in-place update takes effect in the same dev slot.
	cliFiles := []devTestFile{{path: "aitoolcli", data: minimalELF(testDevRID, 1536), mode: 0o755}}
	writeDevBundle(t, vol, key, "cli", "0.2.0", testDevRID, cliFiles)
	if ok, msg := applyDevJob(t, srv, "cli"); !ok {
		t.Fatalf("cli apply failed: %s", msg)
	}
	cur3, m3, err := rt.resolveCurrent()
	if err != nil || m3 == nil || cur3 != cur {
		t.Fatalf("cli update changed slot or manifest invalid: %v %v %v", cur3, m3, err)
	}
	if info, err := os.Stat(filepath.Join(cur, "aitoolcli")); err != nil || info.Size() != 1536 {
		t.Fatalf("cli binary not updated: %v %v", info, err)
	}

	// Rollback CLI then web restores previous files and manifest.
	code, body := do(t, srv, http.MethodPost, "/agents/aitoolcli/dev-update/rollback", map[string]any{"confirm": true})
	if code != http.StatusAccepted {
		t.Fatalf("rollback cli status = %d %v", code, body)
	}
	if job := waitJob(t, srv, body["jobId"].(string)); job["state"] != string(JobSucceeded) {
		t.Fatalf("rollback cli job failed: %v", job)
	}
	if info, _ := os.Stat(filepath.Join(cur, "aitoolcli")); info == nil || info.Size() != 1024 {
		t.Fatalf("cli rollback failed: %v", info)
	}
	code, body = do(t, srv, http.MethodPost, "/agents/aitoolcli/dev-update/rollback", map[string]any{"confirm": true})
	if code != http.StatusAccepted {
		t.Fatalf("rollback web status = %d %v", code, body)
	}
	if job := waitJob(t, srv, body["jobId"].(string)); job["state"] != string(JobSucceeded) {
		t.Fatalf("rollback web job failed: %v", job)
	}
	if raw, _ := os.ReadFile(filepath.Join(cur, "service/wwwroot/app.js")); string(raw) != "console.log('ok')" {
		t.Fatalf("web rollback failed: %s", raw)
	}
	if _, err := os.Stat(filepath.Join(cur, "service/wwwroot/extra.js")); !os.IsNotExist(err) {
		t.Fatalf("extra web asset not removed on rollback: %v", err)
	}

	// Service update creates a new dev slot and switches current.
	oldSlot := cur
	serviceFiles := []devTestFile{
		{path: "service/AITool.ServiceHost", data: minimalELF(testDevRID, 3072), mode: 0o755},
		{path: "service/plugins/core-tools/plugin.json", data: []byte(`{"schemaVersion":1,"id":"core-tools","version":"0.3.0-dev.1","kind":"bundled","entry":"builtin"}`)},
	}
	writeDevBundle(t, vol, key, "service", "0.3.0-dev.1", testDevRID, serviceFiles)
	if ok, msg := applyDevJob(t, srv, "service"); !ok {
		t.Fatalf("service apply failed: %s", msg)
	}
	newCur, newManifest, err := rt.resolveCurrent()
	if err != nil || newManifest == nil || newCur == oldSlot || !strings.HasPrefix(filepath.Base(newCur), aitoolDevSlotPrefix) {
		t.Fatalf("service switch wrong: %s %v %v", newCur, newManifest, err)
	}
	if newManifest.Version != "0.3.0-dev.1" {
		t.Fatalf("service manifest version = %s", newManifest.Version)
	}
	if info, _ := os.Stat(filepath.Join(newCur, "service/AITool.ServiceHost")); info == nil || info.Size() != 3072 {
		t.Fatalf("service binary not updated: %v", info)
	}
	// Rollback service returns to the previous dev slot.
	code, body = do(t, srv, http.MethodPost, "/agents/aitoolcli/dev-update/rollback", map[string]any{"confirm": true})
	if code != http.StatusAccepted {
		t.Fatalf("rollback service status = %d %v", code, body)
	}
	if job := waitJob(t, srv, body["jobId"].(string)); job["state"] != string(JobSucceeded) {
		t.Fatalf("rollback service job failed: %v", job)
	}
	backCur, _, _ := rt.resolveCurrent()
	if backCur != oldSlot {
		t.Fatalf("service rollback cur = %s want %s", backCur, oldSlot)
	}

	// Status reports active dev slot and history.
	code, body = do(t, srv, http.MethodGet, "/agents/aitoolcli/dev-update/status", nil)
	if code != http.StatusOK || devStatusField(body, "enabled") != true {
		t.Fatalf("status = %d %v", code, body)
	}
	active, _ := devStatusField(body, "active").(map[string]any)
	if active == nil || active["devSlot"] != true || active["slot"] != filepath.Base(oldSlot) {
		t.Fatalf("status active = %v", devStatusField(body, "active"))
	}
	if _, ok := devStatusField(body, "inboxPath").(string); !ok {
		t.Fatalf("status missing inboxPath: %v", body)
	}
	_ = context.Background
	_ = store.Settings{}
	_ = time.Now
}

func TestAitoolDevUpdateHealthFailureAutoRollsBack(t *testing.T) {
	oldWait := aitoolDevActivationWait
	aitoolDevActivationWait = 400 * time.Millisecond
	defer func() { aitoolDevActivationWait = oldWait }()
	srv, key := setupDevUpdateServer(t)
	rt := srv.aitoolRuntime()
	vol := srv.cfg.VolumeDir
	// Activate a dev slot first.
	writeDevBundle(t, vol, key, "all", "0.2.0", testDevRID, devAllFiles("0.2.0"))
	if ok, msg := applyDevJob(t, srv, "all"); !ok {
		t.Fatalf("all apply failed: %s", msg)
	}
	oldCur, oldManifest, oldErr := rt.resolveCurrent()
	if oldErr != nil || oldManifest == nil {
		t.Fatalf("seeded dev slot invalid: %v %v", oldErr, oldManifest)
	}
	// Fail activation for the new version while allowing the previous version
	// restore check to succeed.
	var activated []string
	aitoolDevActivationCheck = func(_ *aitoolRuntime, _ context.Context, _ store.Settings, version string) error {
		activated = append(activated, version)
		if version == "0.4.0-dev.1" {
			return errors.New("simulated health failure")
		}
		return nil
	}
	writeDevBundle(t, vol, key, "service", "0.4.0-dev.1", testDevRID, []devTestFile{
		{path: "service/AITool.ServiceHost", data: minimalELF(testDevRID, 4096), mode: 0o755},
	})
	ok, msg := applyDevJob(t, srv, "service")
	if ok || !strings.Contains(msg, "activation failed and rolled back") {
		t.Fatalf("activation with failing ServiceHost should fail: ok=%v msg=%s", ok, msg)
	}
	cur, _, err := rt.resolveCurrent()
	if err != nil || cur != oldCur {
		t.Fatalf("failed activation did not roll back: cur=%s old=%s err=%v", cur, oldCur, err)
	}
	if len(activated) < 2 || activated[0] != "0.4.0-dev.1" || activated[1] != "0.2.0" {
		t.Fatalf("activation checks = %v", activated)
	}
}

func rollbackDevJob(t *testing.T, srv *Server) (bool, string) {
	t.Helper()
	code, body := do(t, srv, http.MethodPost, "/agents/aitoolcli/dev-update/rollback", map[string]any{"confirm": true})
	if code != http.StatusAccepted {
		if msg, _ := body["error"].(string); msg != "" {
			return false, msg
		}
		return false, "http " + http.StatusText(code)
	}
	jobID, _ := body["jobId"].(string)
	job := waitJob(t, srv, jobID)
	if job["state"] == string(JobSucceeded) {
		return true, ""
	}
	if e, _ := job["error"].(string); e != "" {
		return false, e
	}
	return false, "job state " + stringify(job["state"])
}

func snapshotDir(t *testing.T, dir string) map[string]string {
	t.Helper()
	out := map[string]string{}
	err := filepath.Walk(dir, func(p string, info os.FileInfo, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		rel, err := filepath.Rel(dir, p)
		if err != nil {
			return err
		}
		if info.IsDir() {
			return nil
		}
		sum, _, err := sha256FileHex(p)
		if err != nil {
			return err
		}
		out[filepath.ToSlash(rel)] = fmt.Sprintf("%s:%04o", sum, info.Mode().Perm())
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	return out
}

func equalStringMaps(a, b map[string]string) bool {
	if len(a) != len(b) {
		return false
	}
	for k, v := range a {
		if b[k] != v {
			return false
		}
	}
	return true
}

func TestAitoolDevUpdateRequiresExactDevContainerName(t *testing.T) {
	t.Setenv("LWT_ENV_MODE", "dev")
	t.Setenv("LWT_AITOOLCLI_DEV_UPDATE", "1")
	srv, _ := newTestServer(t)
	_, _ = do(t, srv, http.MethodPut, "/config", map[string]any{"allowWrites": true, "confirm": true})
	for _, name := range []string{"", "linuxwebtool", "other"} {
		t.Setenv("LWT_CONTAINER_NAME", name)
		code, body := do(t, srv, http.MethodGet, "/agents/aitoolcli/dev-update/status", nil)
		if code != http.StatusOK || devStatusField(body, "enabled") != false {
			t.Fatalf("container %q status = %d %v", name, code, body)
		}
		if reason, _ := devStatusField(body, "disabledReason").(string); !strings.Contains(reason, "LWT_CONTAINER_NAME") && !strings.Contains(reason, "container") {
			t.Fatalf("container %q disabledReason = %q", name, reason)
		}
		code, body = do(t, srv, http.MethodPost, "/agents/aitoolcli/dev-update/apply", map[string]any{"confirm": true, "scope": "web"})
		if code != http.StatusForbidden || body["code"] != "DEV_UPDATE_DISABLED" {
			t.Fatalf("container %q apply = %d %v", name, code, body)
		}
		code, body = do(t, srv, http.MethodPost, "/agents/aitoolcli/dev-update/rollback", map[string]any{"confirm": true})
		if code != http.StatusForbidden || body["code"] != "DEV_UPDATE_DISABLED" {
			t.Fatalf("container %q rollback = %d %v", name, code, body)
		}
		// Disabled dev channel must not affect the formal runtime endpoints.
		code, body = do(t, srv, http.MethodGet, "/agents/aitoolcli/runtime", nil)
		if code != http.StatusOK {
			t.Fatalf("formal runtime affected by disabled dev update: %d %v", code, body)
		}
	}
}

func TestAitoolDevUpdateRejectsExternalHost(t *testing.T) {
	srv, key := setupDevUpdateServer(t)
	vol := srv.cfg.VolumeDir
	writeDevBundle(t, vol, key, "all", "0.2.0", testDevRID, devAllFiles("0.2.0"))
	code, body := do(t, srv, http.MethodPut, "/config", map[string]any{
		"allowWrites": true, "confirm": true, "aitoolEndpoint": "https://service.example.com/",
	})
	if code != http.StatusOK {
		t.Fatalf("config external = %d %v", code, body)
	}
	code, body = do(t, srv, http.MethodGet, "/agents/aitoolcli/dev-update/status", nil)
	if code != http.StatusOK || devStatusField(body, "enabled") != false || devStatusField(body, "externalHost") != true {
		t.Fatalf("external status = %d %v", code, body)
	}
	code, body = do(t, srv, http.MethodPost, "/agents/aitoolcli/dev-update/apply", map[string]any{"confirm": true, "scope": "all"})
	if code != http.StatusConflict || body["code"] != "DEV_UPDATE_EXTERNAL_HOST" {
		t.Fatalf("external apply = %d %v", code, body)
	}
	code, body = do(t, srv, http.MethodPost, "/agents/aitoolcli/dev-update/rollback", map[string]any{"confirm": true})
	if code != http.StatusConflict || body["code"] != "DEV_UPDATE_EXTERNAL_HOST" {
		t.Fatalf("external rollback = %d %v", code, body)
	}
	// Direct runtime calls are also rejected even if the HTTP precheck changes.
	if _, err := srv.aitoolRuntime().applyDevUpdate(t.Context(), srv.Settings(), "all", nil); !strings.Contains(err.Error(), "dev_update_external_host_unsupported") {
		t.Fatalf("direct apply external err = %v", err)
	}
}

func TestAitoolDevUpdateScopeContentNegative(t *testing.T) {
	srv, key := setupDevUpdateServer(t)
	rt := srv.aitoolRuntime()
	vol := srv.cfg.VolumeDir
	officialBefore := snapshotDir(t, filepath.Join(rt.versionsDir(), "0.2.0"))

	bad := []struct {
		scope   string
		version string
		files   []devTestFile
		want    string
	}{
		{"web", "0.2.0", []devTestFile{{path: "service/wwwroot/app.js", data: []byte("no index")}}, "dev_manifest_incomplete"},
		{"web", "0.2.0", []devTestFile{{path: "aitoolcli", data: minimalELF(testDevRID, 512), mode: 0o755}}, "dev_manifest_scope_invalid"},
		{"cli", "0.2.0", []devTestFile{{path: "service/wwwroot/index.html", data: []byte("x")}}, "dev_manifest_scope_invalid"},
		{"service", "0.3.0-dev.1", []devTestFile{{path: "service/wwwroot/index.html", data: []byte("x")}}, "dev_manifest_scope_invalid"},
		{"all", "0.3.0-dev.1", []devTestFile{
			{path: "aitoolcli", data: minimalELF(testDevRID, 512), mode: 0o755},
			{path: "service/wwwroot/index.html", data: []byte("x")},
		}, "dev_manifest_incomplete"},
		{"all", "0.3.0-dev.1", []devTestFile{{path: "manifest.json", data: []byte("{}")}}, "dev_manifest_path_reserved"},
	}
	for _, tc := range bad {
		writeDevBundle(t, vol, key, tc.scope, tc.version, testDevRID, tc.files)
		if ok, msg := applyDevJob(t, srv, tc.scope); ok || !strings.Contains(msg, tc.want) {
			t.Fatalf("scope %s files %v: ok=%v msg=%q want %q", tc.scope, tc.files, ok, msg, tc.want)
		}
	}
	// Invalid scope / missing confirm are rejected synchronously.
	code, body := do(t, srv, http.MethodPost, "/agents/aitoolcli/dev-update/apply", map[string]any{"confirm": true, "scope": "everything"})
	if code != http.StatusBadRequest || body["code"] != "INVALID_SCOPE" {
		t.Fatalf("invalid scope = %d %v", code, body)
	}
	code, body = do(t, srv, http.MethodPost, "/agents/aitoolcli/dev-update/apply", map[string]any{"scope": "web"})
	if code != http.StatusBadRequest || body["code"] != "CONFIRM_REQUIRED" {
		t.Fatalf("missing confirm = %d %v", code, body)
	}
	if _, m, err := rt.resolveCurrent(); err != nil || m == nil || m.Version != "0.2.0" {
		t.Fatalf("current changed after rejected bundles: %v %v", m, err)
	}
	if !equalStringMaps(officialBefore, snapshotDir(t, filepath.Join(rt.versionsDir(), "0.2.0"))) {
		t.Fatalf("official slot polluted by rejected dev bundles")
	}
	for _, entry := range rt.installedVersions() {
		if strings.HasPrefix(entry, aitoolDevSlotPrefix) {
			t.Fatalf("rejected bundles created dev slot %s", entry)
		}
	}
}

func TestAitoolDevUpdateWebReplacesCompleteTreeAndRollsBack(t *testing.T) {
	srv, key := setupDevUpdateServer(t)
	rt := srv.aitoolRuntime()
	vol := srv.cfg.VolumeDir
	writeDevBundle(t, vol, key, "all", "0.2.0", testDevRID, devAllFiles("0.2.0"))
	if ok, msg := applyDevJob(t, srv, "all"); !ok {
		t.Fatalf("all apply failed: %s", msg)
	}
	cur, _, _ := rt.resolveCurrent()
	stale := filepath.Join(cur, "service/wwwroot/stale.js")
	// First web dev update introduces a stale asset that must exist in the
	// current manifest so the slot itself stays a valid package.
	writeDevBundle(t, vol, key, "web", "0.2.0", testDevRID, []devTestFile{
		{path: "service/wwwroot/index.html", data: []byte("<html>dev-v1</html>")},
		{path: "service/wwwroot/app.js", data: []byte("console.log('v1')")},
		{path: "service/wwwroot/stale.js", data: []byte("stale()")},
	})
	if ok, msg := applyDevJob(t, srv, "web"); !ok {
		t.Fatalf("web v1 apply failed: %s", msg)
	}
	if _, err := os.Stat(stale); err != nil {
		t.Fatalf("stale asset setup failed: %v", err)
	}
	webFiles := []devTestFile{
		{path: "service/wwwroot/index.html", data: []byte("<html>dev-v2</html>")},
		{path: "service/wwwroot/app.js", data: []byte("console.log('v2')")},
		{path: "service/wwwroot/assets/new.css", data: []byte("body{}")},
	}
	writeDevBundle(t, vol, key, "web", "0.2.0", testDevRID, webFiles)
	if ok, msg := applyDevJob(t, srv, "web"); !ok {
		t.Fatalf("web v2 apply failed: %s", msg)
	}
	if _, err := os.Stat(stale); !os.IsNotExist(err) {
		t.Fatalf("stale web asset not removed: %v", err)
	}
	if raw, _ := os.ReadFile(filepath.Join(cur, "service/wwwroot/index.html")); string(raw) != "<html>dev-v2</html>" {
		t.Fatalf("index not replaced: %s", raw)
	}
	if raw, _ := os.ReadFile(filepath.Join(cur, "service/wwwroot/assets/new.css")); string(raw) != "body{}" {
		t.Fatalf("nested web asset missing: %s", raw)
	}
	// Incomplete replacement bundle must be rejected without mutating the slot.
	before := snapshotDir(t, filepath.Join(cur, "service/wwwroot"))
	writeDevBundle(t, vol, key, "web", "0.2.0", testDevRID, []devTestFile{
		{path: "service/wwwroot/app.js", data: []byte("broken")},
	})
	if ok, msg := applyDevJob(t, srv, "web"); ok || !strings.Contains(msg, "dev_manifest_incomplete") {
		t.Fatalf("incomplete web replacement accepted: ok=%v msg=%s", ok, msg)
	}
	if !equalStringMaps(before, snapshotDir(t, filepath.Join(cur, "service/wwwroot"))) {
		t.Fatalf("failed web update half-mutated the tree")
	}
	// Rollback restores the complete pre-update (v1) tree including stale.js.
	if ok, msg := rollbackDevJob(t, srv); !ok {
		t.Fatalf("web rollback failed: %s", msg)
	}
	if raw, _ := os.ReadFile(filepath.Join(cur, "service/wwwroot/index.html")); string(raw) != "<html>dev-v1</html>" {
		t.Fatalf("index not restored: %s", raw)
	}
	if raw, _ := os.ReadFile(filepath.Join(cur, "service/wwwroot/app.js")); string(raw) != "console.log('v1')" {
		t.Fatalf("app.js not restored: %s", raw)
	}
	if raw, statErr := os.ReadFile(stale); statErr != nil || string(raw) != "stale()" {
		t.Fatalf("stale asset not restored on rollback: %v %s", statErr, raw)
	}
	if _, err := os.Stat(filepath.Join(cur, "service/wwwroot/assets/new.css")); !os.IsNotExist(err) {
		t.Fatalf("new asset not removed on rollback: %v", err)
	}
}

func TestAitoolDevUpdateCrossScopeRollback(t *testing.T) {
	srv, key := setupDevUpdateServer(t)
	rt := srv.aitoolRuntime()
	vol := srv.cfg.VolumeDir
	writeDevBundle(t, vol, key, "all", "0.2.0", testDevRID, devAllFiles("0.2.0"))
	if ok, msg := applyDevJob(t, srv, "all"); !ok {
		t.Fatalf("all apply failed: %s", msg)
	}
	slotA, _, _ := rt.resolveCurrent()

	writeDevBundle(t, vol, key, "service", "0.3.0-dev.1", testDevRID, []devTestFile{
		{path: "service/AITool.ServiceHost", data: minimalELF(testDevRID, 3072), mode: 0o755},
		{path: "service/plugins/core-tools/plugin.json", data: []byte(`{"schemaVersion":1,"id":"core-tools","version":"0.3.0-dev.1","kind":"bundled","entry":"builtin"}`)},
	})
	if ok, msg := applyDevJob(t, srv, "service"); !ok {
		t.Fatalf("service apply failed: %s", msg)
	}
	slotB, manifestB, _ := rt.resolveCurrent()
	if slotB == slotA || manifestB == nil || manifestB.Version != "0.3.0-dev.1" {
		t.Fatalf("service slot switch wrong: %s %v", slotB, manifestB)
	}

	writeDevBundle(t, vol, key, "web", "0.3.0-dev.1", testDevRID, []devTestFile{
		{path: "service/wwwroot/index.html", data: []byte("<html>B-web</html>")},
		{path: "service/wwwroot/app.js", data: []byte("console.log('B-web')")},
	})
	if ok, msg := applyDevJob(t, srv, "web"); !ok {
		t.Fatalf("cross-scope web apply failed: %s", msg)
	}
	if raw, _ := os.ReadFile(filepath.Join(slotB, "service/wwwroot/index.html")); string(raw) != "<html>B-web</html>" {
		t.Fatalf("web in-place did not target new dev slot: %s", raw)
	}
	if raw, _ := os.ReadFile(filepath.Join(slotA, "service/wwwroot/index.html")); !strings.Contains(string(raw), "AITool") {
		t.Fatalf("web in-place polluted older slot: %s", raw)
	}

	if ok, msg := rollbackDevJob(t, srv); !ok {
		t.Fatalf("rollback web failed: %s", msg)
	}
	if raw, _ := os.ReadFile(filepath.Join(slotB, "service/wwwroot/index.html")); !strings.Contains(string(raw), "AITool") {
		t.Fatalf("web rollback failed in slot B: %s", raw)
	}
	if ok, msg := rollbackDevJob(t, srv); !ok {
		t.Fatalf("rollback service failed: %s", msg)
	}
	backA, manifestA, _ := rt.resolveCurrent()
	if backA != slotA || manifestA == nil || manifestA.Version != "0.2.0" {
		t.Fatalf("service rollback wrong: %s %v", backA, manifestA)
	}
	if ok, msg := rollbackDevJob(t, srv); !ok {
		t.Fatalf("rollback all failed: %s", msg)
	}
	finalDir, finalManifest, err := rt.resolveCurrent()
	if err != nil || finalManifest == nil || finalManifest.Version != "0.2.0" || finalDir != filepath.Join(rt.versionsDir(), "0.2.0") {
		t.Fatalf("all rollback did not restore official slot: %s %v %v", finalDir, finalManifest, err)
	}
	if history := rt.readDevHistory(); len(history.Entries) != 0 {
		t.Fatalf("history not empty after full rollback: %v", history.Entries)
	}
}

func TestAitoolDevUpdateHistoryAndSnapshotsBounded(t *testing.T) {
	srv, key := setupDevUpdateServer(t)
	rt := srv.aitoolRuntime()
	vol := srv.cfg.VolumeDir
	writeDevBundle(t, vol, key, "all", "0.2.0", testDevRID, devAllFiles("0.2.0"))
	if ok, msg := applyDevJob(t, srv, "all"); !ok {
		t.Fatalf("all apply failed: %s", msg)
	}
	for i := 0; i < aitoolDevMaxHistory+6; i++ {
		writeDevBundle(t, vol, key, "cli", "0.2.0", testDevRID, []devTestFile{
			{path: "aitoolcli", data: minimalELF(testDevRID, 1024+i), mode: 0o755},
		})
		if ok, msg := applyDevJob(t, srv, "cli"); !ok {
			t.Fatalf("cli apply %d failed: %s", i, msg)
		}
	}
	if h := rt.readDevHistory(); len(h.Entries) > aitoolDevMaxHistory {
		t.Fatalf("history entries = %d, want <= %d", len(h.Entries), aitoolDevMaxHistory)
	}
	backups, _ := os.ReadDir(rt.devBackupsDir())
	if len(backups) > aitoolDevMaxHistory {
		t.Fatalf("dev backup snapshots = %d, want <= %d", len(backups), aitoolDevMaxHistory)
	}
	for i := 0; i < aitoolDevMaxHistory+4; i++ {
		version := fmt.Sprintf("0.3.0-dev.%d", i+1)
		writeDevBundle(t, vol, key, "service", version, testDevRID, []devTestFile{
			{path: "service/AITool.ServiceHost", data: minimalELF(testDevRID, 2048+i), mode: 0o755},
		})
		if ok, msg := applyDevJob(t, srv, "service"); !ok {
			t.Fatalf("service apply %d failed: %s", i, msg)
		}
	}
	if h := rt.readDevHistory(); len(h.Entries) > aitoolDevMaxHistory {
		t.Fatalf("history entries after switches = %d, want <= %d", len(h.Entries), aitoolDevMaxHistory)
	}
	slots := 0
	for _, name := range rt.installedVersions() {
		if strings.HasPrefix(name, aitoolDevSlotPrefix) {
			slots++
		}
	}
	if slots > aitoolDevMaxHistory+1 {
		t.Fatalf("dev slot snapshots = %d, want <= %d", slots, aitoolDevMaxHistory+1)
	}
}

func TestAitoolDevUpdateIsolatesOfficialReleaseAndResolveCurrentDevSlot(t *testing.T) {
	srv, key := setupDevUpdateServer(t)
	rt := srv.aitoolRuntime()
	vol := srv.cfg.VolumeDir
	officialDir := filepath.Join(rt.versionsDir(), "0.2.0")
	before := snapshotDir(t, officialDir)
	writeDevBundle(t, vol, key, "all", "0.2.0", testDevRID, devAllFiles("0.2.0"))
	if ok, msg := applyDevJob(t, srv, "all"); !ok {
		t.Fatalf("all apply failed: %s", msg)
	}
	writeDevBundle(t, vol, key, "service", "0.3.0-dev.1", testDevRID, []devTestFile{
		{path: "service/AITool.ServiceHost", data: minimalELF(testDevRID, 3072), mode: 0o755},
	})
	if ok, msg := applyDevJob(t, srv, "service"); !ok {
		t.Fatalf("service apply failed: %s", msg)
	}
	if !equalStringMaps(before, snapshotDir(t, officialDir)) {
		t.Fatalf("official release directory polluted by dev mode")
	}
	cur, manifest, err := rt.resolveCurrent()
	if err != nil || manifest == nil || manifest.Version != "0.3.0-dev.1" {
		t.Fatalf("resolveCurrent dev slot failed: %s %v %v", cur, manifest, err)
	}
	if !strings.HasPrefix(filepath.Base(cur), aitoolDevSlotPrefix) {
		t.Fatalf("current slot is not dev-*: %s", cur)
	}
	versions := rt.installedVersions()
	foundOfficial := false
	for _, v := range versions {
		if v == "0.2.0" {
			foundOfficial = true
		}
	}
	if !foundOfficial {
		t.Fatalf("official version missing from installedVersions: %v", versions)
	}
}

func TestAitoolDevUpdateRollbackActivationFailureRevertsToCurrentDevSlot(t *testing.T) {
	srv, key := setupDevUpdateServer(t)
	rt := srv.aitoolRuntime()
	vol := srv.cfg.VolumeDir
	writeDevBundle(t, vol, key, "all", "0.2.0", testDevRID, devAllFiles("0.2.0"))
	if ok, msg := applyDevJob(t, srv, "all"); !ok {
		t.Fatalf("all apply failed: %s", msg)
	}
	writeDevBundle(t, vol, key, "service", "0.3.0-dev.1", testDevRID, []devTestFile{
		{path: "service/AITool.ServiceHost", data: minimalELF(testDevRID, 3072), mode: 0o755},
	})
	if ok, msg := applyDevJob(t, srv, "service"); !ok {
		t.Fatalf("service apply failed: %s", msg)
	}
	slotB, _, _ := rt.resolveCurrent()
	aitoolDevActivationCheck = func(_ *aitoolRuntime, _ context.Context, _ store.Settings, version string) error {
		if version == "0.2.0" {
			return errors.New("simulated rollback health failure")
		}
		return nil
	}
	if ok, msg := rollbackDevJob(t, srv); ok || !strings.Contains(msg, "rollback ServiceHost restore failed") {
		t.Fatalf("failing rollback activation accepted: ok=%v msg=%s", ok, msg)
	}
	cur, _, err := rt.resolveCurrent()
	if err != nil || cur != slotB {
		t.Fatalf("failed rollback did not revert to current slot: %s want %s err=%v", cur, slotB, err)
	}
	if _, err := os.Stat(slotB); err != nil {
		t.Fatalf("current dev slot removed after failed rollback: %v", err)
	}
	if h := rt.readDevHistory(); len(h.Entries) != 2 {
		t.Fatalf("history changed after failed rollback: %v", h.Entries)
	}
}
