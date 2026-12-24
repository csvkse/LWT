package hub

import (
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
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

// TestAitoolRealPackageIntegrationOptIn exercises the P1/P2 flow end-to-end
// against the real AITool full runtime archive. It is opt-in so the default
// unit suite stays fast and hermetic. The test generates a throwaway Ed25519
// trust root in memory, isolates volumes/HOME/ports, installs offline through
// the Hub action, ensures the shared ServiceHost, renders provider config,
// syncs/probes the real host, invokes the published shim, then stops the host
// and verifies no auto-start and no data loss.
func TestAitoolRealPackageIntegrationOptIn(t *testing.T) {
	archive := strings.TrimSpace(os.Getenv("LWT_AITOOLCLI_REAL_PACKAGE"))
	if archive == "" {
		t.Skip("set LWT_AITOOLCLI_REAL_PACKAGE to an aitoolcli-<rid>.tar.gz to run the real-package integration test")
	}
	version := strings.TrimSpace(os.Getenv("LWT_AITOOLCLI_REAL_VERSION"))
	if version == "" {
		version = "0.2.0"
	}
	rid := strings.TrimSpace(os.Getenv("LWT_AITOOLCLI_REAL_RID"))
	if rid == "" {
		rid = "linux-x64"
	}
	info, err := os.Stat(archive)
	if err != nil || info.IsDir() {
		t.Fatalf("real package archive %s is not readable: %v", archive, err)
	}

	tmp := t.TempDir()
	volRoot := filepath.Join(tmp, "volumes", "aitoolcli")
	hubVol := filepath.Join(tmp, "volumes", "agents-hub")
	home := filepath.Join(tmp, "home")
	works := filepath.Join(tmp, "works")
	for _, dir := range []string{volRoot, hubVol, home, filepath.Join(works, "ws-demo")} {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	t.Setenv("HOME", home)
	t.Setenv("LWT_VOLUMES_ROOT", filepath.Join(tmp, "volumes"))
	t.Setenv("LWT_VOLUME_AITOOLCLI", volRoot)
	t.Setenv("LWT_VOLUME_CLOUDCLI", "")
	t.Setenv("LWT_VOLUME_DSH", "")
	t.Setenv("LWT_VOLUME_PASEO", "")
	t.Setenv("LWT_VOLUME_ORCA", "")
	t.Setenv("LWT_VOLUME_DIR", hubVol)
	t.Setenv("AITOOL_ENDPOINT", "")
	t.Setenv("AITOOL_DATA_ROOT", "")
	t.Setenv("AITOOL_FILE_ROOT", "")
	t.Setenv("AITOOL_CLI_NO_AUTO_START", "")

	// One-shot in-memory signing key: only its public PEM is written where the
	// verifier can read it.
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	der, err := x509.MarshalPKIXPublicKey(pub)
	if err != nil {
		t.Fatal(err)
	}
	pubFile := filepath.Join(tmp, "trust.pub.pem")
	if err := os.WriteFile(pubFile, pem.EncodeToMemory(&pem.Block{Type: "PUBLIC KEY", Bytes: der}), 0o644); err != nil {
		t.Fatal(err)
	}
	t.Setenv("LWT_AITOOLCLI_TRUST_PUBKEY_FILE", pubFile)
	archiveBytes, err := os.ReadFile(archive)
	if err != nil {
		t.Fatal(err)
	}
	archiveSum := sha256.Sum256(archiveBytes)
	sums := []byte(hex.EncodeToString(archiveSum[:]) + "  aitoolcli-" + rid + ".tar.gz\n")
	sig := ed25519.Sign(priv, sums)
	sumsPath := filepath.Join(tmp, "SHA256SUMS")
	sigPath := filepath.Join(tmp, "SHA256SUMS.sig")
	if err := os.WriteFile(sumsPath, sums, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(sigPath, sig, 0o600); err != nil {
		t.Fatal(err)
	}

	port := aitoolTestFreePort(t)
	endpoint := fmt.Sprintf("http://127.0.0.1:%d/", port)

	// Local OpenAI-compatible upstream used by the ServiceHost probe and runs.
	var authMu sync.Mutex
	lastAuth := ""
	var chatMu sync.Mutex
	chatRequests := []string{}
	slowStarted := make(chan struct{})
	var slowStartedOnce sync.Once
	slowCancelled := make(chan struct{}, 1)
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		authMu.Lock()
		lastAuth = r.Header.Get("Authorization")
		authMu.Unlock()
		if r.Method == http.MethodGet && r.URL.Path == "/v1/models" {
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"data":[{"id":"model-a"},{"id":"model-b"}]}`)
			return
		}
		if r.Method == http.MethodPost && r.URL.Path == "/v1/chat/completions" {
			raw, _ := io.ReadAll(io.LimitReader(r.Body, 1<<20))
			chatMu.Lock()
			chatRequests = append(chatRequests, r.Header.Get("Authorization")+"|"+string(raw))
			chatMu.Unlock()
			var req struct {
				Model    string `json:"model"`
				Stream   bool   `json:"stream"`
				Messages []any  `json:"messages"`
			}
			_ = json.Unmarshal(raw, &req)
			if strings.Contains(string(raw), "SLOW_CANCEL_MARKER") {
				slowStartedOnce.Do(func() { close(slowStarted) })
				select {
				case <-r.Context().Done():
					select {
					case slowCancelled <- struct{}{}:
					default:
					}
					return
				case <-time.After(60 * time.Second):
					http.Error(w, "slow timeout", http.StatusGatewayTimeout)
					return
				}
			}
			model := req.Model
			if model == "" {
				model = "model-a"
			}
			if req.Stream {
				w.Header().Set("Content-Type", "text/event-stream")
				chunk1 := fmt.Sprintf(`{"id":"chatcmpl-1","object":"chat.completion.chunk","created":1,"model":"%s","choices":[{"index":0,"delta":{"role":"assistant","content":"PONG"},"finish_reason":null}]}`, model)
				chunk2 := fmt.Sprintf(`{"id":"chatcmpl-1","object":"chat.completion.chunk","created":1,"model":"%s","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}`, model)
				_, _ = io.WriteString(w, "data: "+chunk1+"\n\ndata: "+chunk2+"\n\ndata: [DONE]\n\n")
				return
			}
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, fmt.Sprintf(`{"id":"chatcmpl-1","object":"chat.completion","created":1,"model":"%s","choices":[{"index":0,"message":{"role":"assistant","content":"PONG"},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":1,"total_tokens":11}}`, model))
			return
		}
		http.NotFound(w, r)
	}))
	t.Cleanup(upstream.Close)

	srv, err := New(Config{Root: works, VolumeDir: hubVol, BridgeTok: testToken, Version: "test"})
	if err != nil {
		t.Fatalf("new server: %v", err)
	}
	t.Cleanup(func() { _ = srv.Close() })

	code, body := do(t, srv, http.MethodPut, "/config", map[string]any{
		"allowWrites":         true,
		"aitoolEndpoint":      endpoint,
		"aitoolWorkspaceRoot": works,
		"confirm":             true,
	})
	if code != http.StatusOK {
		t.Fatalf("config update = %d: %v", code, body)
	}

	// AC-2: nothing installed yet; probing must not report installed or fail.
	code, body = do(t, srv, http.MethodGet, "/agents/aitoolcli/runtime", nil)
	if code != http.StatusOK {
		t.Fatalf("runtime before install = %d: %v", code, body)
	}
	runtime, _ := body["runtime"].(map[string]any)
	if installed, _ := runtime["installed"].(bool); installed {
		t.Fatalf("runtime reported installed before install: %v", runtime)
	}
	code, body = do(t, srv, http.MethodGet, "/agents?refresh=1", nil)
	if code != http.StatusOK {
		t.Fatalf("agents before install = %d: %v", code, body)
	}
	if entry := aitoolAgentEntry(t, body); entry == nil || entry["installed"] == true {
		t.Fatalf("aitoolcli agent entry before install = %v", entry)
	}
	code, body = do(t, srv, http.MethodPost, "/agents/aitoolcli/runtime/ensure", map[string]any{"confirm": true})
	if code != http.StatusPreconditionFailed {
		t.Fatalf("ensure before install = %d, want 412: %v", code, body)
	}

	// P1: offline install through the Hub job uses trust-root signature check,
	// bounded extraction, manifest/ELF verification and isolated trial start.
	code, body = do(t, srv, http.MethodPost, "/agents/aitoolcli/install", map[string]any{
		"version": version, "confirm": true,
		"archivePath": archive, "sumsPath": sumsPath, "sigPath": sigPath,
	})
	if code != http.StatusAccepted {
		t.Fatalf("install start = %d: %v", code, body)
	}
	jobID, _ := body["jobId"].(string)
	if jobID == "" {
		t.Fatalf("install returned no job id: %v", body)
	}
	job := aitoolWaitJob(t, srv, jobID, 120*time.Second)
	if job["state"] != string(JobSucceeded) {
		t.Fatalf("install job state=%v error=%v result=%v", job["state"], job["error"], job["result"])
	}
	result, _ := job["result"].(map[string]any)
	if result["id"] != "aitoolcli" || result["action"] != "install" {
		t.Fatalf("unexpected install result envelope: %v", result)
	}
	installedResult, _ := result["result"].(map[string]any)
	if installedResult["version"] != version || installedResult["rid"] != rid {
		t.Fatalf("unexpected install result: %v", installedResult)
	}
	rt := srv.aitoolRuntime()
	versionDir, manifest, err := rt.resolveCurrent()
	if err != nil || manifest == nil || manifest.Version != version {
		t.Fatalf("current after install = %q %v %v", versionDir, manifest, err)
	}
	if filepath.Base(versionDir) != version {
		t.Fatalf("current points at %s, want versions/%s", versionDir, version)
	}
	if entries, readErr := os.ReadDir(rt.stagingRoot()); readErr == nil {
		for _, entry := range entries {
			if entry.IsDir() && strings.HasPrefix(entry.Name(), "install-") {
				t.Fatalf("staging directory %s was not cleaned up", entry.Name())
			}
		}
	}
	if err := filepath.Walk(versionDir, func(path string, info os.FileInfo, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		rel, _ := filepath.Rel(versionDir, path)
		if rel == ".aitool" || strings.HasPrefix(rel, ".aitool"+string(os.PathSeparator)) ||
			filepath.Base(path) == "aitool.db" || filepath.Base(path) == "host.lock" {
			return fmt.Errorf("runtime data leaked into version tree: %s", rel)
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}

	// AC-1: catalog reports the installed version from the runtime tree.
	code, body = do(t, srv, http.MethodGet, "/agents?refresh=1", nil)
	if code != http.StatusOK {
		t.Fatalf("agents after install = %d: %v", code, body)
	}
	entry := aitoolAgentEntry(t, body)
	if entry == nil {
		t.Fatal("aitoolcli missing from /agents")
	}
	if entry["installed"] != true || entry["version"] != version || entry["source"] != "runtime" {
		t.Fatalf("aitoolcli entry after install = %v", entry)
	}
	expectedCLI := filepath.Join(versionDir, "aitoolcli")
	if entry["path"] != expectedCLI {
		t.Fatalf("aitoolcli path = %v, want %s", entry["path"], expectedCLI)
	}

	// Shared host readiness: ensure starts one managed loopback host whose
	// handshake matches the persisted data root identity.
	code, body = do(t, srv, http.MethodPost, "/agents/aitoolcli/runtime/ensure", map[string]any{"confirm": true})
	if code != http.StatusOK {
		t.Fatalf("ensure = %d: %v", code, body)
	}
	service, _ := body["service"].(map[string]any)
	if service["healthy"] != true || service["managed"] != true || service["version"] != version ||
		service["endpoint"] != endpoint || service["installed"] != true {
		t.Fatalf("unexpected ensure service state: %v", service)
	}
	expectedRootID, expectedInstance := computeAitoolIdentity(rt.dataRoot)
	if service["instanceId"] != expectedInstance || service["dataRootId"] != expectedRootID {
		t.Fatalf("ensure identity = %v/%v, want %s/%s", service["instanceId"], service["dataRootId"], expectedInstance, expectedRootID)
	}
	pidFloat, _ := service["pid"].(float64)
	pid := int(pidFloat)
	if pid <= 0 || !hostPIDMatches(pid, versionDir) {
		t.Fatalf("ensure did not report a live managed ServiceHost pid: %v", service["pid"])
	}
	hs, err := probeAitoolEndpoint(t.Context(), endpoint)
	if err != nil {
		t.Fatalf("real handshake probe: %v", err)
	}
	if hs.ServiceID != "local-service" || hs.ServiceVersion != version || hs.APIVersion != "v1" ||
		hs.InstanceID != expectedInstance || hs.DataRootID != expectedRootID || hs.AuthRequired {
		t.Fatalf("real handshake mismatch: %+v", hs)
	}
	code, body = do(t, srv, http.MethodPost, "/agents/aitoolcli/runtime/ensure", map[string]any{"confirm": true})
	if code != http.StatusOK {
		t.Fatalf("second ensure = %d: %v", code, body)
	}
	service2, _ := body["service"].(map[string]any)
	if pid2, _ := service2["pid"].(float64); int(pid2) != pid || service2["shared"] == true {
		t.Fatalf("second ensure replaced the shared host: first pid=%d second=%v", pid, service2)
	}

	// AC-4/P2: provider rendering writes pointers only, then sync pushes the
	// key into the real ServiceHost secret store and probe reads its catalog.
	syntheticKey := "sk-test-aitool-local-123"
	code, body = do(t, srv, http.MethodPut, "/providers/gw", map[string]any{
		"type": "custom", "id": "gw", "label": "AITool Local", "kind": "openai",
		"baseUrl": upstream.URL + "/v1", "model": "model-a",
		"agents": []string{"aitoolcli"}, "apiKey": syntheticKey, "confirm": true,
	})
	if code != http.StatusOK {
		t.Fatalf("save provider = %d: %v", code, body)
	}
	code, preview := do(t, srv, http.MethodPost, "/providers/gw/preview", nil)
	if code != http.StatusOK {
		t.Fatalf("provider preview = %d: %v", code, preview)
	}
	renderedList, _ := preview["rendered"].([]any)
	if len(renderedList) != 1 {
		t.Fatalf("preview rendered = %v", preview["rendered"])
	}
	rendered, _ := renderedList[0].(map[string]any)
	previewContent, _ := rendered["content"].(string)
	if strings.Contains(previewContent, syntheticKey) {
		t.Fatal("provider preview leaked the synthetic API key")
	}
	if !strings.Contains(previewContent, endpoint) || !strings.Contains(previewContent, expectedInstance) {
		t.Fatalf("preview context does not carry managed endpoint/instance:\n%s", previewContent)
	}
	code, body = do(t, srv, http.MethodPost, "/providers/gw/activate", map[string]any{"confirm": true})
	if code != http.StatusAccepted {
		t.Fatalf("provider activate = %d: %v", code, body)
	}
	activateJobID, _ := body["jobId"].(string)
	activateJob := aitoolWaitJob(t, srv, activateJobID, 30*time.Second)
	if activateJob["state"] != string(JobSucceeded) {
		t.Fatalf("provider activate job state=%v error=%v", activateJob["state"], activateJob["error"])
	}
	contextPath := rt.contextConfigPath()
	contextInfo, err := os.Stat(contextPath)
	if err != nil {
		t.Fatalf("context.json missing: %v", err)
	}
	if contextInfo.Mode().Perm() != 0o600 {
		t.Fatalf("context.json mode = %04o, want 0600", contextInfo.Mode().Perm())
	}
	contextRaw, err := os.ReadFile(contextPath)
	if err != nil {
		t.Fatal(err)
	}
	var contextDoc map[string]any
	if err := json.Unmarshal(contextRaw, &contextDoc); err != nil {
		t.Fatalf("context.json invalid: %v", err)
	}
	if suspiciousAitoolSecretKey(contextDoc) {
		t.Fatalf("context.json tripped secret guard: %s", contextRaw)
	}
	if strings.Contains(string(contextRaw), syntheticKey) {
		t.Fatal("context.json leaked the synthetic API key")
	}
	if contextDoc["activeProfile"] != "gw" || contextDoc["defaultModel"] != "gw/model-a" {
		t.Fatalf("context.json pointers = %s", contextRaw)
	}
	profiles, _ := contextDoc["profiles"].(map[string]any)
	profileEntry, _ := profiles["gw"].(map[string]any)
	if profileEntry["endpoint"] != endpoint || profileEntry["instanceId"] != expectedInstance ||
		profileEntry["tokenEnvVar"] != "AITOOL_API_TOKEN" {
		t.Fatalf("context.json managed profile = %v (want endpoint %s instance %s)", profileEntry, endpoint, expectedInstance)
	}
	secretsInfo, err := os.Stat(filepath.Join(hubVol, "provider-secrets.json"))
	if err != nil {
		t.Fatalf("provider-secrets.json missing: %v", err)
	}
	if secretsInfo.Mode().Perm() != 0o600 {
		t.Fatalf("provider-secrets.json mode = %04o, want 0600", secretsInfo.Mode().Perm())
	}
	code, configBody := do(t, srv, http.MethodGet, "/config", nil)
	if code != http.StatusOK {
		t.Fatalf("GET /config = %d: %v", code, configBody)
	}
	if raw, _ := json.Marshal(configBody); strings.Contains(string(raw), syntheticKey) {
		t.Fatal("GET /config echoed the synthetic API key")
	}

	code, body = do(t, srv, http.MethodGet, "/agents/aitoolcli/service/providers", nil)
	if code != http.StatusOK {
		t.Fatalf("service providers before sync = %d: %v", code, body)
	}
	code, body = do(t, srv, http.MethodPost, "/agents/aitoolcli/service/providers/sync", map[string]any{
		"profileId": "gw", "apiKey": syntheticKey, "model": "model-a",
		"models": []string{"model-a", "model-b"}, "confirm": true,
	})
	if code != http.StatusOK {
		t.Fatalf("provider sync = %d: %v", code, body)
	}
	if body["ok"] != true || body["defaultModel"] != "model-a" || body["secretUpdated"] != true ||
		body["secretVersion"] == nil || body["secretVersion"].(float64) <= 0 {
		t.Fatalf("unexpected provider sync response: %v", body)
	}
	if raw, _ := json.Marshal(body); strings.Contains(string(raw), syntheticKey) {
		t.Fatal("provider sync response leaked the synthetic API key")
	}
	code, body = do(t, srv, http.MethodGet, "/agents/aitoolcli/service/providers", nil)
	if code != http.StatusOK {
		t.Fatalf("service providers after sync = %d: %v", code, body)
	}
	if raw, _ := json.Marshal(body); strings.Contains(string(raw), syntheticKey) {
		t.Fatal("service providers discovery leaked the synthetic API key")
	}
	items, _ := body["items"].([]any)
	if len(items) != 1 {
		t.Fatalf("service providers items = %v", body["items"])
	}
	item, _ := items[0].(map[string]any)
	if item["id"] != "gw" || item["baseUri"] != upstream.URL+"/v1" || item["defaultModel"] != "model-a" ||
		item["hasSecret"] != true || item["catalogAvailable"] != true || item["modelCount"] != float64(2) {
		t.Fatalf("unexpected service provider view: %v", item)
	}
	for _, forbidden := range []string{"secretId", "secretVersion", "apiKeyReference"} {
		if _, exists := item[forbidden]; exists {
			t.Fatalf("service provider view exposed %s: %v", forbidden, item)
		}
	}

	code, body = do(t, srv, http.MethodPost, "/agents/aitoolcli/service/providers/probe", map[string]any{"profileId": "gw"})
	if code != http.StatusOK {
		t.Fatalf("provider probe = %d: %v", code, body)
	}
	if body["ok"] != true || body["connected"] != true || body["modelCatalogAvailable"] != true || body["modelCount"] != float64(2) {
		t.Fatalf("unexpected provider probe response: %v", body)
	}
	authMu.Lock()
	gotAuth := lastAuth
	authMu.Unlock()
	if gotAuth != "Bearer "+syntheticKey {
		t.Fatalf("ServiceHost probe did not forward the stored key to upstream: %q", gotAuth)
	}

	// Real Hub run: invoke aitoolcli through /agents/aitoolcli/run against the
	// local mock OpenAI upstream and assert the PONG result.
	wsDemo := filepath.Join(works, "ws-demo")
	code, body = do(t, srv, http.MethodPost, "/agents/aitoolcli/run", map[string]any{
		"workspace": wsDemo,
		"model":     "gw/model-a",
		"prompt":    "Reply with PONG",
		"confirm":   true,
	})
	if code != http.StatusAccepted {
		t.Fatalf("aitool run start = %d: %v", code, body)
	}
	runJobID, _ := body["jobId"].(string)
	if runJobID == "" {
		t.Fatalf("aitool run returned no job id: %v", body)
	}
	runJob := aitoolWaitJob(t, srv, runJobID, 60*time.Second)
	if runJob["state"] != string(JobSucceeded) {
		t.Fatalf("aitool run job state=%v error=%v result=%v", runJob["state"], runJob["error"], runJob["result"])
	}
	runResult, _ := runJob["result"].(map[string]any)
	if runResult["exitCode"] != float64(0) || runResult["result"] != "PONG" || runResult["status"] != "completed" {
		t.Fatalf("unexpected aitool run result: %v", runResult)
	}
	if runResult["runId"] == nil || runResult["runId"] == "" || runResult["sessionId"] == nil || runResult["sessionId"] == "" {
		t.Fatalf("aitool run result missing run/session id: %v", runResult)
	}
	if runResult["declaredModel"] != "model-a" && runResult["model"] != "model-a" {
		t.Fatalf("aitool run model mismatch: %v", runResult)
	}
	chatMu.Lock()
	chatCount := len(chatRequests)
	var lastChat string
	if chatCount > 0 {
		lastChat = chatRequests[chatCount-1]
	}
	chatMu.Unlock()
	if chatCount == 0 {
		t.Fatal("mock upstream received no chat completions request")
	}
	if !strings.Contains(lastChat, "Bearer "+syntheticKey) || !strings.Contains(lastChat, "Reply with PONG") {
		t.Fatalf("mock upstream chat request unexpected: %s", lastChat)
	}

	// Second slow run: cancel the Hub job while the upstream request is in
	// flight and verify the CLI cancels the server-side run (exit 7).
	code, body = do(t, srv, http.MethodPost, "/agents/aitoolcli/run", map[string]any{
		"workspace": wsDemo,
		"model":     "gw/model-a",
		"prompt":    "SLOW_CANCEL_MARKER wait forever",
		"confirm":   true,
	})
	if code != http.StatusAccepted {
		t.Fatalf("slow aitool run start = %d: %v", code, body)
	}
	slowJobID, _ := body["jobId"].(string)
	if slowJobID == "" {
		t.Fatalf("slow aitool run returned no job id: %v", body)
	}
	select {
	case <-slowStarted:
	case <-time.After(30 * time.Second):
		t.Fatalf("slow aitool run never reached the mock upstream (job=%v)", func() map[string]any {
			_, b := do(t, srv, http.MethodGet, "/jobs/"+slowJobID, nil)
			return b
		}())
	}
	code, body = do(t, srv, http.MethodPost, "/jobs/"+slowJobID+"/cancel", nil)
	if code != http.StatusOK {
		t.Fatalf("cancel slow run = %d: %v", code, body)
	}
	cancelJob := aitoolWaitJob(t, srv, slowJobID, 30*time.Second)
	if cancelJob["state"] != string(JobCancelled) {
		t.Fatalf("slow run job state after cancel = %v (want cancelled): %v", cancelJob["state"], cancelJob)
	}
	cancelResult, _ := cancelJob["result"].(map[string]any)
	if cancelResult["cancelled"] != true || cancelResult["exitCode"] != float64(7) {
		t.Fatalf("unexpected cancelled run result: %v", cancelResult)
	}
	select {
	case <-slowCancelled:
	case <-time.After(10 * time.Second):
		t.Fatal("mock upstream never observed cancellation of the slow request")
	}

	// P1 shim: owned wrapper resolves the version once, points at the persistent
	// data root, disables CLI auto-start for managed use, and runs the real CLI.
	shim := aitoolShimPath(home)
	shimInfo, err := os.Stat(shim)
	if err != nil {
		t.Fatalf("shim missing: %v", err)
	}
	if shimInfo.Mode().Perm()&0o111 == 0 {
		t.Fatalf("shim not executable: %04o", shimInfo.Mode().Perm())
	}
	shimRaw, err := os.ReadFile(shim)
	if err != nil {
		t.Fatal(err)
	}
	shimText := string(shimRaw)
	for _, want := range []string{agentShimMarker, "readlink -f", "AITOOL_DATA_ROOT", "AITOOL_SERVICE_HOST_PATH", "AITOOL_CLI_NO_AUTO_START"} {
		if !strings.Contains(shimText, want) {
			t.Fatalf("shim missing %q:\n%s", want, shimText)
		}
	}
	out, err := runAitoolShim(shim, home, "--version")
	if err != nil {
		t.Fatalf("shim --version failed: %v (%s)", err, out)
	}
	if strings.TrimSpace(out) != "AITool.CliHost "+version {
		t.Fatalf("shim --version = %q", out)
	}
	out, err = runAitoolShim(shim, home, "status")
	if err != nil {
		t.Fatalf("shim status failed: %v (%s)", err, out)
	}
	if !strings.Contains(out, `"serviceVersion":"`+version+`"`) || !strings.Contains(out, `"instanceId":"`+expectedInstance+`"`) {
		t.Fatalf("shim status output did not reach the managed host: %s", out)
	}

	// P3 real bridge: the shipped plugins/aitoolcli-web/lib/bridge.js runs in a
	// real Node process and talks HTTP to the real Hub server over TCP. The
	// fake identity service mirrors the platform /api/Auth/Check contract.
	probeInternalSecret := "synthetic-internal-secret"
	identity := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/Auth/Check" {
			http.NotFound(w, r)
			return
		}
		if r.Header.Get("X-LWT-Internal-Secret") != probeInternalSecret {
			w.WriteHeader(http.StatusUnauthorized)
			_, _ = io.WriteString(w, "{}")
			return
		}
		name := ""
		switch r.Header.Get("Cookie") {
		case "lwt_token=user-a":
			name = "user-a"
		case "lwt_token=user-b":
			name = "user-b"
		}
		if name == "" {
			w.WriteHeader(http.StatusUnauthorized)
			_, _ = io.WriteString(w, "{}")
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]string{"userName": name})
	}))
	t.Cleanup(identity.Close)

	var hubHitsMu sync.Mutex
	hubHits := map[string]map[int]bool{}
	recordHit := func(method, path string, code int) {
		hubHitsMu.Lock()
		defer hubHitsMu.Unlock()
		key := method + " " + path
		if hubHits[key] == nil {
			hubHits[key] = map[int]bool{}
		}
		hubHits[key][code] = true
	}
	hubHTTP := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		rec := httptest.NewRecorder()
		srv.Handler().ServeHTTP(rec, r)
		recordHit(r.Method, r.URL.Path, rec.Code)
		for key, values := range rec.Header() {
			w.Header()[key] = values
		}
		w.WriteHeader(rec.Code)
		_, _ = w.Write(rec.Body.Bytes())
	}))
	t.Cleanup(hubHTTP.Close)

	// Real HTTP auth on the Hub: unauthenticated and wrong-token requests fail
	// closed before the bridge itself is exercised.
	for _, tc := range []struct {
		name  string
		token string
	}{
		{name: "no token"},
		{name: "wrong token", token: "synthetic-wrong-token"},
	} {
		req, reqErr := http.NewRequestWithContext(t.Context(), http.MethodGet, hubHTTP.URL+"/agents/aitoolcli/runtime", nil)
		if reqErr != nil {
			t.Fatal(reqErr)
		}
		if tc.token != "" {
			req.Header.Set("X-Agents-Hub-Token", tc.token)
		}
		resp, respErr := http.DefaultClient.Do(req)
		if respErr != nil {
			t.Fatalf("hub direct request (%s): %v", tc.name, respErr)
		}
		_, _ = io.Copy(io.Discard, resp.Body)
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusUnauthorized {
			t.Fatalf("hub direct request with %s = %d, want 401", tc.name, resp.StatusCode)
		}
	}

	bridgeDir, err := filepath.Abs(filepath.Join("..", "..", "..", "aitoolcli-web"))
	if err != nil {
		t.Fatal(err)
	}
	bridgeJS := filepath.Join(bridgeDir, "lib", "bridge.js")
	if info, statErr := os.Stat(bridgeJS); statErr != nil || info.IsDir() {
		t.Fatalf("real bridge.js missing at %s: %v", bridgeJS, statErr)
	}
	runtimeLib := filepath.Join(filepath.Dir(bridgeDir), "_runtime", "lib")
	nodeBin, err := exec.LookPath("node")
	if err != nil {
		t.Fatalf("node is required to exercise the real aitoolcli-web bridge: %v", err)
	}
	probeScript := filepath.Join(tmp, "aitool-bridge-probe.cjs")
	if err := os.WriteFile(probeScript, []byte(aitoolBridgeProbeScript), 0o600); err != nil {
		t.Fatal(err)
	}

	probeCtx, cancelProbe := context.WithTimeout(t.Context(), 180*time.Second)
	defer cancelProbe()
	probeCmd := exec.CommandContext(probeCtx, nodeBin, probeScript)
	probeCmd.Env = []string{
		"PATH=/usr/bin:/bin",
		"HOME=" + home,
		"LWT_PROBE_BRIDGE=" + bridgeJS,
		"LWT_PROBE_WORKSPACE=" + wsDemo,
		"LWT_PROBE_VERSION=" + version,
		"LWT_HOST_INTERNAL_URL=" + identity.URL,
		"LWT_INTERNAL_SECRET=" + probeInternalSecret,
		"AGENTS_HUB_URL=" + hubHTTP.URL,
		"AGENTS_HUB_TOKEN=" + testToken,
		"LWT_RUNTIME_LIB=" + runtimeLib,
		"AITOOLCLI_WEB_VOLUME_DIR=" + filepath.Join(tmp, "volumes", "aitoolcli-web"),
	}
	probeResultPath := filepath.Join(tmp, "aitool-bridge-probe-result.json")
	probeCmd.Env = append(probeCmd.Env, "LWT_PROBE_RESULT="+probeResultPath)
	probeOut, probeErr := probeCmd.CombinedOutput()
	probeRaw, readErr := os.ReadFile(probeResultPath)
	if readErr != nil {
		t.Fatalf("bridge probe produced no result file (err=%v read=%v): %s", probeErr, readErr, probeOut)
	}
	var probeResult struct {
		OK    bool   `json:"ok"`
		Error string `json:"error"`
		Steps []struct {
			Name   string          `json:"name"`
			OK     bool            `json:"ok"`
			Detail json.RawMessage `json:"detail"`
		} `json:"steps"`
	}
	if err := json.Unmarshal(probeRaw, &probeResult); err != nil {
		t.Fatalf("bridge probe result invalid (err=%v): %.500s", err, probeRaw)
	}
	seenSteps := map[string]bool{}
	for _, step := range probeResult.Steps {
		seenSteps[step.Name] = true
		if !step.OK {
			t.Fatalf("bridge probe step %s failed: %.2000s", step.Name, step.Detail)
		}
	}
	if probeErr != nil || !probeResult.OK {
		t.Fatalf("bridge probe failed (err=%v error=%s): %s", probeErr, probeResult.Error, probeOut)
	}
	for _, want := range []string{
		"status_requires_session", "status_ok", "status_providers", "status_no_token_leak",
		"run_rejects_outside_workspace", "run_rejects_empty_prompt", "run_submit",
		"run_query_other_user_forbidden", "run_query_pong", "run_query_fields",
	} {
		if !seenSteps[want] {
			t.Fatalf("bridge probe missing step %q", want)
		}
	}
	if strings.Contains(string(probeOut), testToken) || strings.Contains(string(probeOut), syntheticKey) {
		t.Fatal("bridge probe output leaked a synthetic token or key")
	}
	// Actual Hub routes and auth outcomes exercised over TCP by the bridge.
	hubHitsMu.Lock()
	hits := map[string]map[int]bool{}
	for key, codes := range hubHits {
		copied := map[int]bool{}
		for code := range codes {
			copied[code] = true
		}
		hits[key] = copied
	}
	hubHitsMu.Unlock()
	requireHit := func(method, path string, code int) {
		t.Helper()
		if !hits[method+" "+path][code] {
			t.Fatalf("hub missed %s %s -> %d; hits=%v", method, path, code, hits)
		}
	}
	requireHit(http.MethodGet, "/agents/aitoolcli/runtime", http.StatusUnauthorized)
	requireHit(http.MethodGet, "/agents/aitoolcli/runtime", http.StatusOK)
	requireHit(http.MethodGet, "/config", http.StatusOK)
	requireHit(http.MethodGet, "/agents/aitoolcli/service/providers", http.StatusOK)
	requireHit(http.MethodPost, "/agents/aitoolcli/run", http.StatusBadRequest)
	requireHit(http.MethodPost, "/agents/aitoolcli/run", http.StatusAccepted)
	jobHits := 0
	for key, codes := range hits {
		if strings.HasPrefix(key, "GET /jobs/") && codes[http.StatusOK] {
			jobHits++
		}
	}
	if jobHits == 0 {
		t.Fatalf("hub missed authenticated GET /jobs/{id} -> 200 from the bridge; hits=%v", hits)
	}

	// Stop the owned host: processes exit, port closes, host info clears.
	rt.stopOwnedHost(srv.Settings())
	if hostPIDMatches(pid, versionDir) {
		t.Fatalf("ServiceHost pid %d still alive after stop", pid)
	}
	if _, err := probeAitoolEndpoint(t.Context(), endpoint); err == nil {
		t.Fatal("ServiceHost handshake still served after stop")
	}
	if _, err := os.Stat(rt.hostInfoFile()); !os.IsNotExist(err) {
		t.Fatalf("host info file survived stop: %v", err)
	}
	// The managed shim must refuse to auto-start a second host when stopped.
	if out, err := runAitoolShim(shim, home, "status"); err == nil {
		t.Fatalf("shim status succeeded with no host (auto-started?): %s", out)
	}
	if _, err := probeAitoolEndpoint(t.Context(), endpoint); err == nil {
		t.Fatal("shim auto-started a ServiceHost after managed stop")
	}

	// Restart the shared host over the same data root: persisted provider and
	// DB remain visible and the identity matches.
	code, body = do(t, srv, http.MethodPost, "/agents/aitoolcli/runtime/ensure", map[string]any{"confirm": true})
	if code != http.StatusOK {
		t.Fatalf("ensure after stop = %d: %v", code, body)
	}
	service3, _ := body["service"].(map[string]any)
	newPIDFloat, _ := service3["pid"].(float64)
	newPID := int(newPIDFloat)
	if newPID <= 0 || newPID == pid || !hostPIDMatches(newPID, versionDir) || service3["healthy"] != true {
		t.Fatalf("re-ensure did not start a fresh healthy host: %v", service3)
	}
	code, body = do(t, srv, http.MethodGet, "/agents/aitoolcli/service/providers", nil)
	if code != http.StatusOK {
		t.Fatalf("providers after restart = %d: %v", code, body)
	}
	itemsAfter, _ := body["items"].([]any)
	if len(itemsAfter) != 1 {
		t.Fatalf("persisted provider missing after restart: %v", body["items"])
	}
	// Closing the server stops the owned host again.
	if err := srv.Close(); err != nil {
		t.Fatalf("server close: %v", err)
	}
	if hostPIDMatches(newPID, versionDir) {
		t.Fatalf("ServiceHost pid %d still alive after server close", newPID)
	}
	if _, err := probeAitoolEndpoint(t.Context(), endpoint); err == nil {
		t.Fatal("ServiceHost handshake still served after server close")
	}
}

func aitoolTestFreePort(t *testing.T) int {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	port := ln.Addr().(*net.TCPAddr).Port
	_ = ln.Close()
	return port
}

func aitoolAgentEntry(t *testing.T, body map[string]any) map[string]any {
	t.Helper()
	agents, _ := body["agents"].([]any)
	for _, raw := range agents {
		item, _ := raw.(map[string]any)
		if item["id"] == "aitoolcli" {
			return item
		}
	}
	return nil
}

func aitoolWaitJob(t *testing.T, srv *Server, id string, timeout time.Duration) map[string]any {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		code, body := do(t, srv, http.MethodGet, "/jobs/"+id, nil)
		if code != http.StatusOK {
			t.Fatalf("job status = %d: %v", code, body)
		}
		job, _ := body["job"].(map[string]any)
		state, _ := job["state"].(string)
		if state != "queued" && state != "running" {
			return job
		}
		time.Sleep(100 * time.Millisecond)
	}
	t.Fatalf("job %s did not finish in %s", id, timeout)
	return nil
}

func runAitoolShim(shim, home string, args ...string) (string, error) {
	cmd := exec.Command(shim, args...)
	cmd.Env = []string{"PATH=/usr/bin:/bin", "HOME=" + home}
	out, err := cmd.CombinedOutput()
	return string(out), err
}

// aitoolBridgeProbeScript runs the shipped aitoolcli-web bridge in a real Node
// process against the Hub over HTTP. It prints one JSON result line prefixed
// with a marker so the Go test can assert each step and the Hub-side auth/path
// observations.
const aitoolBridgeProbeScript = `'use strict';
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

const steps = [];
function step(name, ok, detail) { steps.push({ name, ok: Boolean(ok), detail }); }

function request(base, method, urlPath, { headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const target = new URL(urlPath, base);
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body), 'utf8');
    const req = http.request({
      hostname: target.hostname,
      port: target.port || 80,
      path: target.pathname + target.search,
      method,
      timeout: 30000,
      headers: {
        ...headers,
        ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': payload.length } : {})
      }
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let data = null;
        try { data = raw ? JSON.parse(raw) : null; } catch { data = { raw }; }
        resolve({ status: res.statusCode || 0, data, raw });
      });
    });
    req.on('timeout', () => req.destroy(new Error('timeout ' + method + ' ' + urlPath)));
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

(async () => {
  let ok = false;
  let error = '';
  let base = '';
  try {
    const bridge = require(process.env.LWT_PROBE_BRIDGE);
    const { server } = bridge.createServer();
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    base = 'http://127.0.0.1:' + server.address().port;
    const version = process.env.LWT_PROBE_VERSION;
    const ws = process.env.LWT_PROBE_WORKSPACE;

    const health = await request(base, 'GET', '/health');
    step('health', health.status === 200 && health.data && health.data.ok === true, health);

    const noSession = await request(base, 'GET', '/status');
    step('status_requires_session', noSession.status === 401 && noSession.data && noSession.data.code === 'UNAUTHORIZED', noSession);

    const status = await request(base, 'GET', '/status', { headers: { Cookie: 'lwt_token=user-a' } });
    const runtime = status.data && status.data.runtime;
    const providers = (status.data && status.data.providers && status.data.providers.items) || [];
    step('status_ok', status.status === 200 && status.data.ok === true &&
      status.data.user && status.data.user.userName === 'user-a' &&
      runtime && runtime.installed === true && runtime.version === version &&
      status.data.hub && status.data.hub.ok === true, status);

    const gw = providers.find((p) => p.id === 'gw');
    step('status_providers', status.status === 200 && status.data.providers.ok === true &&
      Boolean(gw) && Array.isArray(gw.models) && gw.models.some((m) => m.id === 'model-a'), providers);

    const noToken = !status.raw.includes(process.env.AGENTS_HUB_TOKEN) && !status.raw.includes(process.env.LWT_INTERNAL_SECRET);
    step('status_no_token_leak', noToken, { ok: noToken });

    const outside = await request(base, 'POST', '/agent/run', {
      headers: { Cookie: 'lwt_token=user-a' },
      body: { prompt: 'Reply with PONG', workspace: '/etc', model: 'gw/model-a' }
    });
    step('run_rejects_outside_workspace', outside.status === 400 && outside.data && outside.data.code === 'WORKSPACE_NOT_ALLOWED', outside);

    const emptyPrompt = await request(base, 'POST', '/agent/run', {
      headers: { Cookie: 'lwt_token=user-a' },
      body: { prompt: '', workspace: ws, model: 'gw/model-a' }
    });
    step('run_rejects_empty_prompt', emptyPrompt.status === 400 && emptyPrompt.data && emptyPrompt.data.code === 'INVALID_RUN_REQUEST', emptyPrompt);

    const submitted = await request(base, 'POST', '/agent/run', {
      headers: { Cookie: 'lwt_token=user-a' },
      body: { prompt: 'Reply with PONG', workspace: ws, model: 'gw/model-a', extraArgs: ['--token', 'x'] }
    });
    const jobId = submitted.data && submitted.data.jobId;
    step('run_submit', submitted.status === 202 && submitted.data && submitted.data.ok === true &&
      submitted.data.user === 'user-a' && typeof jobId === 'string' && jobId.length > 0, submitted);

    const otherUser = await request(base, 'GET', '/agent/run/' + encodeURIComponent(jobId || 'none'), {
      headers: { Cookie: 'lwt_token=user-b' }
    });
    step('run_query_other_user_forbidden', otherUser.status === 403 && otherUser.data && otherUser.data.code === 'JOB_FORBIDDEN', otherUser);

    let job = null;
    let last = null;
    const deadline = Date.now() + 90000;
    while (Date.now() < deadline) {
      last = await request(base, 'GET', '/agent/run/' + encodeURIComponent(jobId), {
        headers: { Cookie: 'lwt_token=user-a' }
      });
      if (last.status !== 200 || !last.data) break;
      job = last.data;
      if (job.state === 'succeeded' || job.state === 'failed' || job.state === 'cancelled' || job.state === 'interrupted') break;
      await new Promise((r) => setTimeout(r, 200));
    }
    const result = job && job.result;
    step('run_query_pong', Boolean(job) && job.state === 'succeeded' &&
      result && result.result === 'PONG' && result.status === 'completed' && result.exitCode === 0, last);

    step('run_query_fields', Boolean(job) && job.jobId === jobId && job.state === 'succeeded' &&
      job.error === null && Boolean(job.result) && job.result.result === 'PONG', { jobId: job && job.jobId, state: job && job.state, error: job && job.error });

    ok = steps.every((s) => s.ok);
    await new Promise((resolve) => server.close(resolve));
  } catch (err) {
    error = (err && err.stack) || String(err);
  }
  const out = path.resolve(process.env.LWT_PROBE_RESULT || '');
  fs.writeFileSync(out, JSON.stringify({ ok, error, steps }));
  process.stdout.write((ok ? 'bridge probe ok\n' : 'bridge probe failed: ' + error + '\n'));
  process.exit(ok ? 0 : 1);
})();
`
