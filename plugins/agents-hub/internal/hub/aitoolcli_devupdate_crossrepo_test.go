package hub

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"crypto/x509"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"
)

// TestAitoolDevUpdateCrossRepoRealPackageOptIn is the P5 cross-repository
// integration test. It is opt-in via LWT_AITOOLCLI_REAL_PACKAGE and runs an
// isolated end-to-end flow with:
//   - the real signed official 2.3.2 runtime archive and its SHA256SUMS/sig
//   - a freshly compiled agents-hub process on a dynamic loopback port
//   - temporary volumes, HOME and workspace directories
//   - the real AITool ServiceHost and CLI binaries
//   - development bundles synthesized by the sibling AITool repository's
//     scripts/aitoolcli/devlib.mjs (buildDevManifest/signDevBundle)
//
// It verifies official -> dev all -> web (HTTP-visible, same PID) -> cli ->
// rollback back to the official slot, while checking the official package and
// user data remain untouched. Nothing here touches real containers or hosts.
func TestAitoolDevUpdateCrossRepoRealPackageOptIn(t *testing.T) {
	archive := strings.TrimSpace(os.Getenv("LWT_AITOOLCLI_REAL_PACKAGE"))
	if archive == "" {
		t.Skip("set LWT_AITOOLCLI_REAL_PACKAGE to an aitoolcli-<rid>.tar.gz to run the P5 cross-repo integration test")
	}
	version := strings.TrimSpace(os.Getenv("LWT_AITOOLCLI_REAL_VERSION"))
	if version == "" {
		version = "2.3.2"
	}
	rid := strings.TrimSpace(os.Getenv("LWT_AITOOLCLI_REAL_RID"))
	if rid == "" {
		rid = "linux-x64"
	}
	archiveAbs, err := filepath.Abs(archive)
	if err != nil {
		t.Fatal(err)
	}
	if info, statErr := os.Stat(archiveAbs); statErr != nil || info.IsDir() {
		t.Fatalf("real package archive %s is not readable: %v", archiveAbs, statErr)
	}
	releaseDir := filepath.Dir(archiveAbs)
	sumsPath := filepath.Join(releaseDir, "SHA256SUMS")
	sigPath := filepath.Join(releaseDir, "SHA256SUMS.sig")
	if info, statErr := os.Stat(sumsPath); statErr != nil || info.IsDir() {
		t.Fatalf("SHA256SUMS missing next to archive: %v", statErr)
	}
	if info, statErr := os.Stat(sigPath); statErr != nil || info.IsDir() {
		t.Fatalf("SHA256SUMS.sig missing next to archive: %v", statErr)
	}

	devlibPath := p5FindDevlib(t)
	nodeBin, err := exec.LookPath("node")
	if err != nil {
		t.Fatalf("node is required to synthesize development bundles: %v", err)
	}
	goBin, err := exec.LookPath("go")
	if err != nil {
		t.Fatalf("go is required to compile the agents-hub binary: %v", err)
	}
	moduleRoot, err := filepath.Abs(filepath.Join("..", ".."))
	if err != nil {
		t.Fatal(err)
	}
	if info, statErr := os.Stat(filepath.Join(moduleRoot, "go.mod")); statErr != nil || info.IsDir() {
		t.Fatalf("agents-hub module root %s is invalid: %v", moduleRoot, statErr)
	}

	// Snapshot the external release assets so we can prove the real package and
	// its sibling extraction directory are never modified.
	archiveBefore := p5FileHash(t, archiveAbs)
	sumsBefore := p5FileHash(t, sumsPath)
	sigBefore := p5FileHash(t, sigPath)
	var linuxDirBefore map[string]string
	linuxDir := filepath.Join(releaseDir, "linux")
	if info, statErr := os.Stat(linuxDir); statErr == nil && info.IsDir() {
		linuxDirBefore = snapshotDir(t, linuxDir)
	}

	tmp := t.TempDir()
	home := filepath.Join(tmp, "home")
	works := filepath.Join(tmp, "works")
	scratch := filepath.Join(tmp, "tmp")
	volumes := filepath.Join(tmp, "volumes")
	aitoolVol := filepath.Join(volumes, "aitoolcli")
	hubVol := filepath.Join(volumes, "agents-hub", "state")
	dataRoot := filepath.Join(aitoolVol, "home")
	for _, dir := range []string{home, works, scratch, volumes, aitoolVol, hubVol, dataRoot} {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
	}

	// Extract the real package once for staging development bundles; the
	// official install below still verifies the signed archive itself.
	extractDir := filepath.Join(tmp, "official-extract")
	if err := extractAitoolArchive(archiveAbs, extractDir); err != nil {
		t.Fatalf("extract real package: %v", err)
	}

	// Build a fresh agents-hub binary from this worktree.
	hubBin := filepath.Join(tmp, "agents-hub")
	buildCtx, cancelBuild := context.WithTimeout(context.Background(), 120*time.Second)
	defer cancelBuild()
	buildCmd := exec.CommandContext(buildCtx, goBin, "build", "-buildvcs=false", "-o", hubBin, "./cmd/agents-hub")
	buildCmd.Dir = moduleRoot
	buildCmd.Env = append(os.Environ(), "CGO_ENABLED=0")
	if out, buildErr := buildCmd.CombinedOutput(); buildErr != nil {
		t.Fatalf("compile agents-hub: %v\n%s", buildErr, out)
	}

	hubPort := aitoolTestFreePort(t)
	hubBase := fmt.Sprintf("http://127.0.0.1:%d", hubPort)
	hostPort := aitoolTestFreePort(t)
	endpoint := fmt.Sprintf("http://127.0.0.1:%d/", hostPort)
	const p5Token = "p5-isolated-test-token"

	hubLogPath := filepath.Join(tmp, "hub.log")
	hubLog, err := os.Create(hubLogPath)
	if err != nil {
		t.Fatal(err)
	}
	hubCmd := exec.Command(hubBin, "serve",
		"--listen", fmt.Sprintf("127.0.0.1:%d", hubPort),
		"--root", works,
		"--volume", hubVol,
	)
	hubCmd.Dir = tmp
	hubCmd.Env = p5HubEnv(home, scratch, volumes, aitoolVol, hubVol, p5Token)
	hubCmd.Stdout = hubLog
	hubCmd.Stderr = hubLog
	hubCmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	if err := hubCmd.Start(); err != nil {
		hubLog.Close()
		t.Fatalf("start agents-hub: %v", err)
	}
	hubDone := make(chan error, 1)
	go func() { hubDone <- hubCmd.Wait() }()
	t.Cleanup(func() {
		select {
		case <-hubDone:
		default:
			_ = hubCmd.Process.Signal(syscall.SIGTERM)
			select {
			case <-hubDone:
			case <-time.After(12 * time.Second):
				_ = hubCmd.Process.Kill()
				<-hubDone
			}
		}
		p5KillHostFromInfo(filepath.Join(dataRoot, ".aitool", "state", "agents-hub-host.json"))
		_ = hubLog.Close()
	})

	p5WaitHTTPReady(t, hubBase+"/health", hubDone, hubLogPath)
	client := &http.Client{Timeout: 30 * time.Second}
	ctx, cancel := context.WithTimeout(context.Background(), 240*time.Second)
	defer cancel()

	code, body := p5Call(t, ctx, client, hubBase, p5Token, http.MethodPut, "/config", map[string]any{
		"allowWrites":         true,
		"aitoolEndpoint":      endpoint,
		"aitoolWorkspaceRoot": works,
		"confirm":             true,
	})
	if code != http.StatusOK {
		t.Fatalf("hub config = %d: %v", code, body)
	}

	// 1. Install the real signed official package through the Hub.
	code, body = p5Call(t, ctx, client, hubBase, p5Token, http.MethodPost, "/agents/aitoolcli/install", map[string]any{
		"version":     version,
		"confirm":     true,
		"archivePath": archiveAbs,
		"sumsPath":    sumsPath,
		"sigPath":     sigPath,
	})
	if code != http.StatusAccepted {
		t.Fatalf("official install start = %d: %v", code, body)
	}
	installJob := p5WaitJob(t, ctx, client, hubBase, p5Token, body["jobId"].(string), 180*time.Second)
	if installJob["state"] != string(JobSucceeded) {
		t.Fatalf("official install job state=%v error=%v result=%v", installJob["state"], installJob["error"], installJob["result"])
	}

	rtRoot := filepath.Join(aitoolVol, "runtime", "agents", "aitoolcli")
	officialDir := filepath.Join(rtRoot, "versions", version)
	if info, statErr := os.Stat(filepath.Join(officialDir, aitoolManifestFile)); statErr != nil || info.IsDir() {
		t.Fatalf("official slot missing after install: %v", statErr)
	}
	officialSnap := snapshotDir(t, officialDir)
	officialCLIHash := p5FileHash(t, filepath.Join(officialDir, "aitoolcli"))
	officialWWWRootSnap := snapshotDir(t, filepath.Join(officialDir, "service", "wwwroot"))

	// User data marker that must survive every dev update and rollback.
	dataMarker := filepath.Join(dataRoot, "user-data.txt")
	if err := os.WriteFile(dataMarker, []byte("p5-user-data-keep"), 0o600); err != nil {
		t.Fatal(err)
	}

	runtime := p5Runtime(t, ctx, client, hubBase, p5Token)
	service := p5RuntimeService(t, runtime)
	pidBefore := p5IntField(t, service, "pid")
	if service["healthy"] != true || service["version"] != version || pidBefore <= 0 {
		t.Fatalf("official ServiceHost not healthy after install: %v", service)
	}
	code, htmlBefore := p5GetText(ctx, client, endpoint)
	if code != http.StatusOK || !strings.Contains(htmlBefore, "<title>AITool</title>") {
		t.Fatalf("official index not served: status=%d body=%.200s", code, htmlBefore)
	}

	// 2. Stage isolated development trust root and signing key.
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	derPub, err := x509.MarshalPKIXPublicKey(pub)
	if err != nil {
		t.Fatal(err)
	}
	trustPath := filepath.Join(hubVol, filepath.FromSlash(aitoolDevTrustRelPath))
	if err := os.MkdirAll(filepath.Dir(trustPath), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(trustPath, pem.EncodeToMemory(&pem.Block{Type: "PUBLIC KEY", Bytes: derPub}), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(trustPath, 0o644); err != nil {
		t.Fatal(err)
	}
	derPriv, err := x509.MarshalPKCS8PrivateKey(priv)
	if err != nil {
		t.Fatal(err)
	}
	privKeyPath := filepath.Join(tmp, "dev-signing.pem")
	if err := os.WriteFile(privKeyPath, pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: derPriv}), 0o600); err != nil {
		t.Fatal(err)
	}
	helperPath := filepath.Join(tmp, "p5-devbundle.mjs")
	if err := os.WriteFile(helperPath, []byte(p5DevBundleHelper), 0o600); err != nil {
		t.Fatal(err)
	}

	// 3. Build development bundles with the real AITool devlib.
	stageAll := filepath.Join(tmp, "stage-all")
	if err := copyAitoolTree(extractDir, stageAll); err != nil {
		t.Fatalf("stage all tree: %v", err)
	}

	const webMarker = "<!-- lwt-p5-dev-web-marker -->"
	stageWeb := filepath.Join(tmp, "stage-web")
	if err := copyAitoolTree(filepath.Join(extractDir, "service", "wwwroot"), filepath.Join(stageWeb, "service", "wwwroot")); err != nil {
		t.Fatalf("stage web tree: %v", err)
	}
	webIndex := filepath.Join(stageWeb, "service", "wwwroot", "index.html")
	webRaw, err := os.ReadFile(webIndex)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(webIndex, append(webRaw, []byte("\n"+webMarker+"\n")...), 0o644); err != nil {
		t.Fatal(err)
	}

	const cliMarker = "\n# lwt-p5-dev-cli-marker\n"
	stageCLI := filepath.Join(tmp, "stage-cli")
	if err := os.MkdirAll(stageCLI, 0o755); err != nil {
		t.Fatal(err)
	}
	cliRaw, err := os.ReadFile(filepath.Join(extractDir, "aitoolcli"))
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(stageCLI, "aitoolcli"), append(cliRaw, []byte(cliMarker)...), 0o755); err != nil {
		t.Fatal(err)
	}

	inboxDir := filepath.Join(hubVol, "dev-update", "inbox")
	if err := os.MkdirAll(inboxDir, 0o700); err != nil {
		t.Fatal(err)
	}
	inboxPath := filepath.Join(inboxDir, aitoolDevBundleFile)

	bundleOut := func(scope, stageDir string) {
		t.Helper()
		outPath := filepath.Join(tmp, "bundles", scope+".tar.gz")
		p5RunDevBundle(t, nodeBin, helperPath, devlibPath, stageDir, scope, version, rid, privKeyPath, outPath)
		if err := copyAitoolFile(outPath, inboxPath); err != nil {
			t.Fatalf("stage inbox bundle %s: %v", scope, err)
		}
	}

	// 4. Official -> dev all (creates isolated dev-* slot and restarts host).
	bundleOut("all", stageAll)
	res := p5ApplyDev(t, ctx, client, hubBase, p5Token, "all")
	if res["action"] != "switch" || res["scope"] != "all" || res["version"] != version {
		t.Fatalf("dev all result = %v", res)
	}
	devSlotName, _ := res["slot"].(string)
	if !strings.HasPrefix(devSlotName, aitoolDevSlotPrefix) {
		t.Fatalf("dev all slot = %q, want dev-*", devSlotName)
	}
	devSlotDir := filepath.Join(rtRoot, "versions", devSlotName)
	runtime = p5Runtime(t, ctx, client, hubBase, p5Token)
	if runtime["versionDir"] != devSlotDir || runtime["version"] != version {
		t.Fatalf("runtime after dev all = dir:%v version:%v, want %s/%s", runtime["versionDir"], runtime["version"], devSlotDir, version)
	}
	service = p5RuntimeService(t, runtime)
	pidDev := p5IntField(t, service, "pid")
	if service["healthy"] != true || service["version"] != version || pidDev <= 0 || pidDev == pidBefore {
		t.Fatalf("dev ServiceHost after all = %v (previous pid %d)", service, pidBefore)
	}
	if pidDev > 0 && !hostPIDMatches(pidDev, devSlotDir) {
		t.Fatalf("dev host pid %d does not belong to dev slot %s", pidDev, devSlotDir)
	}
	if !equalStringMaps(officialSnap, snapshotDir(t, officialDir)) {
		t.Fatal("official slot was modified by dev all")
	}
	if got, _ := os.ReadFile(dataMarker); string(got) != "p5-user-data-keep" {
		t.Fatalf("user data marker changed after dev all: %q", got)
	}

	// 5. In-place web update: file visible over HTTP and ServiceHost PID unchanged.
	bundleOut("web", stageWeb)
	res = p5ApplyDev(t, ctx, client, hubBase, p5Token, "web")
	if res["action"] != "inplace" || res["scope"] != "web" || res["slot"] != devSlotName {
		t.Fatalf("dev web result = %v", res)
	}
	runtime = p5Runtime(t, ctx, client, hubBase, p5Token)
	if runtime["versionDir"] != devSlotDir {
		t.Fatalf("web update switched slot: %v", runtime["versionDir"])
	}
	service = p5RuntimeService(t, runtime)
	if pid := p5IntField(t, service, "pid"); pid != pidDev {
		t.Fatalf("web update restarted ServiceHost: pid %d -> %d", pidDev, pid)
	}
	code, htmlWeb := p5GetText(ctx, client, endpoint)
	if code != http.StatusOK || !strings.Contains(htmlWeb, webMarker) {
		t.Fatalf("web dev update not visible over HTTP: status=%d marker=%v", code, strings.Contains(htmlWeb, webMarker))
	}

	// 6. In-place cli update: binary replaced, still reports version, PID unchanged.
	bundleOut("cli", stageCLI)
	res = p5ApplyDev(t, ctx, client, hubBase, p5Token, "cli")
	if res["action"] != "inplace" || res["scope"] != "cli" || res["slot"] != devSlotName {
		t.Fatalf("dev cli result = %v", res)
	}
	runtime = p5Runtime(t, ctx, client, hubBase, p5Token)
	if runtime["versionDir"] != devSlotDir || runtime["version"] != version {
		t.Fatalf("runtime after dev cli = %v", runtime)
	}
	service = p5RuntimeService(t, runtime)
	if pid := p5IntField(t, service, "pid"); pid != pidDev {
		t.Fatalf("cli update restarted ServiceHost: pid %d -> %d", pidDev, pid)
	}
	if p5FileHash(t, filepath.Join(devSlotDir, "aitoolcli")) == officialCLIHash {
		t.Fatal("dev cli binary did not change")
	}
	out, err := exec.CommandContext(ctx, filepath.Join(devSlotDir, "aitoolcli"), "--version").CombinedOutput()
	if err != nil || strings.TrimSpace(string(out)) != "AITool.CliHost "+version {
		t.Fatalf("dev cli --version = %q err=%v", out, err)
	}
	code, htmlAfterCLI := p5GetText(ctx, client, endpoint)
	if code != http.StatusOK || !strings.Contains(htmlAfterCLI, webMarker) {
		t.Fatalf("web update lost after cli update: status=%d", code)
	}

	// 7. Roll back cli, web, then all back to the official slot.
	res = p5RollbackDev(t, ctx, client, hubBase, p5Token)
	if res["action"] != "rollback_inplace" || res["scope"] != "cli" {
		t.Fatalf("rollback cli result = %v", res)
	}
	if p5FileHash(t, filepath.Join(devSlotDir, "aitoolcli")) != officialCLIHash {
		t.Fatal("cli rollback did not restore official binary")
	}

	res = p5RollbackDev(t, ctx, client, hubBase, p5Token)
	if res["action"] != "rollback_inplace" || res["scope"] != "web" {
		t.Fatalf("rollback web result = %v", res)
	}
	if !equalStringMaps(officialWWWRootSnap, snapshotDir(t, filepath.Join(devSlotDir, "service", "wwwroot"))) {
		t.Fatal("web rollback did not restore official wwwroot")
	}
	code, htmlRolledBack := p5GetText(ctx, client, endpoint)
	if code != http.StatusOK || strings.Contains(htmlRolledBack, webMarker) {
		t.Fatalf("web marker still served after rollback: status=%d marker=%v", code, strings.Contains(htmlRolledBack, webMarker))
	}

	res = p5RollbackDev(t, ctx, client, hubBase, p5Token)
	if res["action"] != "rollback_switch" || res["scope"] != "all" {
		t.Fatalf("rollback all result = %v", res)
	}
	runtime = p5Runtime(t, ctx, client, hubBase, p5Token)
	if runtime["versionDir"] != officialDir || runtime["version"] != version {
		t.Fatalf("runtime after rollback = dir:%v version:%v, want %s/%s", runtime["versionDir"], runtime["version"], officialDir, version)
	}
	service = p5RuntimeService(t, runtime)
	pidFinal := p5IntField(t, service, "pid")
	if service["healthy"] != true || service["version"] != version || pidFinal <= 0 || pidFinal == pidDev {
		t.Fatalf("official ServiceHost not restored: %v (dev pid %d)", service, pidDev)
	}
	code, htmlFinal := p5GetText(ctx, client, endpoint)
	if code != http.StatusOK || !strings.Contains(htmlFinal, "<title>AITool</title>") || strings.Contains(htmlFinal, webMarker) {
		t.Fatalf("official index after rollback mismatch: status=%d marker=%v", code, strings.Contains(htmlFinal, webMarker))
	}

	// Status/history return to the official slot with no dev rollback left.
	code, statusBody := p5Call(t, ctx, client, hubBase, p5Token, http.MethodGet, "/agents/aitoolcli/dev-update/status", nil)
	if code != http.StatusOK {
		t.Fatalf("dev status = %d: %v", code, statusBody)
	}
	status := statusBody["status"].(map[string]any)
	active := status["active"].(map[string]any)
	if active["slot"] != version || active["devSlot"] != false || status["canRollback"] != false {
		t.Fatalf("dev status after rollback = %v", status)
	}
	if _, statErr := os.Stat(devSlotDir); !os.IsNotExist(statErr) {
		t.Fatalf("retired dev slot still exists after rollback: %v", statErr)
	}

	// 8. Isolation checks: official package, external release assets and user data.
	if !equalStringMaps(officialSnap, snapshotDir(t, officialDir)) {
		t.Fatal("official slot was modified during the dev update cycle")
	}
	if p5FileHash(t, archiveAbs) != archiveBefore || p5FileHash(t, sumsPath) != sumsBefore || p5FileHash(t, sigPath) != sigBefore {
		t.Fatal("release assets were modified during the dev update cycle")
	}
	if linuxDirBefore != nil && !equalStringMaps(linuxDirBefore, snapshotDir(t, linuxDir)) {
		t.Fatal("sibling linux extraction directory was modified during the dev update cycle")
	}
	if got, _ := os.ReadFile(dataMarker); string(got) != "p5-user-data-keep" {
		t.Fatalf("user data marker lost after rollback: %q", got)
	}
	if err := filepath.Walk(officialDir, func(path string, info os.FileInfo, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		rel, _ := filepath.Rel(officialDir, path)
		if rel == ".aitool" || strings.HasPrefix(rel, ".aitool"+string(os.PathSeparator)) ||
			filepath.Base(path) == "aitool.db" || filepath.Base(path) == "host.lock" {
			return fmt.Errorf("runtime data leaked into official version tree: %s", rel)
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
}

// p5FindDevlib locates the sibling AITool scripts/aitoolcli/devlib.mjs without
// embedding any fixed temporary or machine-specific absolute path.
func p5FindDevlib(t *testing.T) string {
	t.Helper()
	candidates := []string{}
	if repo := strings.TrimSpace(os.Getenv("LWT_AITOOL_DEV_REPO")); repo != "" {
		candidates = append(candidates, filepath.Join(repo, "scripts", "aitoolcli", "devlib.mjs"))
	}
	if moduleRoot, err := filepath.Abs(filepath.Join("..", "..")); err == nil {
		// moduleRoot = plugins/agents-hub; WebToolForLinux = ../..
		wtlRoot := filepath.Join(moduleRoot, "..", "..")
		candidates = append(candidates,
			filepath.Join(wtlRoot, "..", "..", "agent", "AITool", "scripts", "aitoolcli", "devlib.mjs"),
			filepath.Join(wtlRoot, "..", "..", "..", "agent", "AITool", "scripts", "aitoolcli", "devlib.mjs"),
			filepath.Join(wtlRoot, "..", "..", "AITool", "scripts", "aitoolcli", "devlib.mjs"),
		)
	}
	for _, candidate := range candidates {
		abs, err := filepath.Abs(candidate)
		if err != nil {
			continue
		}
		if info, statErr := os.Stat(abs); statErr == nil && !info.IsDir() {
			return abs
		}
	}
	t.Skipf("AITool scripts/aitoolcli/devlib.mjs not found; set LWT_AITOOL_DEV_REPO (tried %d candidates)", len(candidates))
	return ""
}

func p5HubEnv(home, scratch, volumes, aitoolVol, hubVol, token string) []string {
	return []string{
		"PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
		"HOME=" + home,
		"TMPDIR=" + scratch,
		"LWT_VOLUMES_ROOT=" + volumes,
		"LWT_VOLUME_AITOOLCLI=" + aitoolVol,
		"LWT_VOLUME_DIR=" + hubVol,
		"LWT_VOLUME_CLOUDCLI=",
		"LWT_VOLUME_PASEO=",
		"LWT_VOLUME_ORCA=",
		"LWT_VOLUME_DSH=",
		"LWT_VOLUME_WEB_VSCODE=",
		"AITOOL_ENDPOINT=",
		"AITOOL_CLI_ENDPOINT=",
		"AITOOL_DATA_ROOT=",
		"AITOOL_FILE_ROOT=",
		"AITOOL_CLI_NO_AUTO_START=",
		"AITOOL_API_TOKEN=",
		"LWT_ENV_MODE=dev",
		"LWT_AITOOLCLI_DEV_UPDATE=1",
		"LWT_CONTAINER_NAME=" + aitoolDevContainer,
		"AGENTS_HUB_TOKEN=" + token,
		"LWT_INTERNAL_SECRET=",
		// Empty so the embedded real release trust root is used for the
		// official install signature check.
		"LWT_AITOOLCLI_TRUST_PUBKEY_FILE=",
	}
}

func p5WaitHTTPReady(t *testing.T, healthURL string, hubDone <-chan error, logPath string) {
	t.Helper()
	client := &http.Client{Timeout: 800 * time.Millisecond}
	deadline := time.Now().Add(20 * time.Second)
	for time.Now().Before(deadline) {
		select {
		case err := <-hubDone:
			raw, _ := os.ReadFile(logPath)
			t.Fatalf("agents-hub exited before becoming ready: %v\n%s", err, raw)
		default:
		}
		resp, err := client.Get(healthURL)
		if err == nil {
			_, _ = io.Copy(io.Discard, resp.Body)
			_ = resp.Body.Close()
			if resp.StatusCode == http.StatusOK {
				return
			}
		}
		time.Sleep(100 * time.Millisecond)
	}
	raw, _ := os.ReadFile(logPath)
	t.Fatalf("agents-hub did not become ready at %s\n%s", healthURL, raw)
}

func p5Call(t *testing.T, ctx context.Context, client *http.Client, base, token, method, path string, body any) (int, map[string]any) {
	t.Helper()
	var reader io.Reader
	if body != nil {
		raw, err := json.Marshal(body)
		if err != nil {
			t.Fatal(err)
		}
		reader = bytes.NewReader(raw)
	}
	req, err := http.NewRequestWithContext(ctx, method, base+path, reader)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("X-CloudCLI-Bridge-Token", token)
	req.Header.Set("Content-Type", "application/json")
	resp, err := client.Do(req)
	if err != nil {
		t.Fatalf("%s %s: %v", method, path, err)
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	out := map[string]any{}
	if len(raw) > 0 {
		_ = json.Unmarshal(raw, &out)
	}
	return resp.StatusCode, out
}

func p5WaitJob(t *testing.T, ctx context.Context, client *http.Client, base, token, id string, timeout time.Duration) map[string]any {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		code, body := p5Call(t, ctx, client, base, token, http.MethodGet, "/jobs/"+id, nil)
		if code != http.StatusOK {
			t.Fatalf("job %s status = %d: %v", id, code, body)
		}
		job, _ := body["job"].(map[string]any)
		state, _ := job["state"].(string)
		if state != string(JobQueued) && state != string(JobRunning) {
			return job
		}
		time.Sleep(200 * time.Millisecond)
	}
	t.Fatalf("job %s did not finish within %s", id, timeout)
	return nil
}

func p5Runtime(t *testing.T, ctx context.Context, client *http.Client, base, token string) map[string]any {
	t.Helper()
	code, body := p5Call(t, ctx, client, base, token, http.MethodGet, "/agents/aitoolcli/runtime", nil)
	if code != http.StatusOK {
		t.Fatalf("runtime = %d: %v", code, body)
	}
	runtime, _ := body["runtime"].(map[string]any)
	if runtime == nil {
		t.Fatalf("runtime payload missing: %v", body)
	}
	return runtime
}

func p5RuntimeService(t *testing.T, runtime map[string]any) map[string]any {
	t.Helper()
	service, _ := runtime["service"].(map[string]any)
	if service == nil {
		t.Fatalf("runtime service missing: %v", runtime)
	}
	return service
}

func p5IntField(t *testing.T, obj map[string]any, key string) int {
	t.Helper()
	value, _ := obj[key].(float64)
	return int(value)
}

func p5ApplyDev(t *testing.T, ctx context.Context, client *http.Client, base, token, scope string) map[string]any {
	t.Helper()
	code, body := p5Call(t, ctx, client, base, token, http.MethodPost, "/agents/aitoolcli/dev-update/apply", map[string]any{
		"confirm": true,
		"scope":   scope,
	})
	if code != http.StatusAccepted {
		t.Fatalf("dev apply %s start = %d: %v", scope, code, body)
	}
	jobID, _ := body["jobId"].(string)
	if jobID == "" {
		t.Fatalf("dev apply %s returned no job id: %v", scope, body)
	}
	job := p5WaitJob(t, ctx, client, base, token, jobID, 180*time.Second)
	if job["state"] != string(JobSucceeded) {
		t.Fatalf("dev apply %s job state=%v error=%v result=%v", scope, job["state"], job["error"], job["result"])
	}
	res, _ := job["result"].(map[string]any)
	if res == nil {
		t.Fatalf("dev apply %s result missing: %v", scope, job)
	}
	return res
}

func p5RollbackDev(t *testing.T, ctx context.Context, client *http.Client, base, token string) map[string]any {
	t.Helper()
	code, body := p5Call(t, ctx, client, base, token, http.MethodPost, "/agents/aitoolcli/dev-update/rollback", map[string]any{"confirm": true})
	if code != http.StatusAccepted {
		t.Fatalf("dev rollback start = %d: %v", code, body)
	}
	jobID, _ := body["jobId"].(string)
	if jobID == "" {
		t.Fatalf("dev rollback returned no job id: %v", body)
	}
	job := p5WaitJob(t, ctx, client, base, token, jobID, 180*time.Second)
	if job["state"] != string(JobSucceeded) {
		t.Fatalf("dev rollback job state=%v error=%v result=%v", job["state"], job["error"], job["result"])
	}
	res, _ := job["result"].(map[string]any)
	if res == nil {
		t.Fatalf("dev rollback result missing: %v", job)
	}
	return res
}

func p5GetText(ctx context.Context, client *http.Client, url string) (int, string) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return 0, ""
	}
	resp, err := client.Do(req)
	if err != nil {
		return 0, ""
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 512<<10))
	return resp.StatusCode, string(raw)
}

func p5FileHash(t *testing.T, path string) string {
	t.Helper()
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read %s: %v", path, err)
	}
	sum := sha256.Sum256(raw)
	return hex.EncodeToString(sum[:])
}

func p5RunDevBundle(t *testing.T, nodeBin, helperPath, devlibPath, stageDir, scope, version, rid, privKeyPath, outPath string) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 180*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, nodeBin, helperPath, devlibPath, stageDir, scope, version, rid, privKeyPath, outPath)
	cmd.Env = []string{
		"PATH=/usr/local/bin:/usr/bin:/bin",
		"HOME=" + filepath.Dir(helperPath),
	}
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("synthesize %s dev bundle with %s: %v\n%s", scope, devlibPath, err, out)
	}
	info, err := os.Stat(outPath)
	if err != nil || info.IsDir() || info.Size() == 0 {
		t.Fatalf("dev bundle %s missing after signing: %v", outPath, err)
	}
}

func p5KillHostFromInfo(path string) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return
	}
	var info aitoolHostInfo
	if json.Unmarshal(raw, &info) == nil && info.PID > 0 {
		stopAitoolPID(info.PID)
	}
}

// p5DevBundleHelper imports devlib.mjs by the path passed from the Go test and
// uses the real buildDevManifest/signDevBundle implementation.
const p5DevBundleHelper = `import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const [devlibPath, stageDir, scope, version, rid, keyPath, outPath] = process.argv.slice(2);
if (!devlibPath || !stageDir || !scope || !version || !rid || !keyPath || !outPath) {
  throw new Error('usage: helper.mjs <devlib.mjs> <stageDir> <scope> <version> <rid> <privateKeyPem> <out>');
}
const devlib = await import(pathToFileURL(devlibPath).href);
const privateKeyPem = await readFile(keyPath, 'utf8');
const manifest = await devlib.buildDevManifest(stageDir, { scope, version, rid });
await devlib.signDevBundle(stageDir, manifest, privateKeyPem, { out: outPath });
process.stdout.write(JSON.stringify({ scope, version, rid, files: manifest.files.length }) + '\n');
`
