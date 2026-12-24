package hub

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"linuxwebtool.local/agents-hub/internal/provider"
)

const syntheticGitHubToken = "synthetic-github-release-token-0001"

func TestAitoolOfficialLatestAndInstallUseGitHubAPIMetadataAndAssetIDs(t *testing.T) {
	pkg := buildAitoolTestPackage(t, "0.4.1", "linux-x64")
	t.Setenv("LWT_AITOOLCLI_TRUST_PUBKEY_FILE", pkg.pubFile)
	t.Setenv("LWT_AITOOLCLI_GITHUB_TOKEN", syntheticGitHubToken)
	t.Setenv("LWT_AITOOLCLI_GITHUB_TOKEN_FILE", "")

	oldReleaseBase, oldAPIBase := aitoolReleaseBase, aitoolGitHubAPIBase
	aitoolReleaseBase = aitoolReleaseBaseURL
	t.Cleanup(func() {
		aitoolReleaseBase = oldReleaseBase
		aitoolGitHubAPIBase = oldAPIBase
	})

	var mu sync.Mutex
	var paths, auths, accepts []string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		paths = append(paths, r.URL.Path)
		auths = append(auths, r.Header.Get("Authorization"))
		accepts = append(accepts, r.Header.Get("Accept"))
		mu.Unlock()
		switch r.URL.Path {
		case "/releases/latest":
			w.Header().Set("Content-Type", "application/json")
			fmt.Fprint(w, `{"tag_name":"v0.4.1"}`)
		case "/releases/tags/v0.4.1":
			w.Header().Set("Content-Type", "application/json")
			fmt.Fprint(w, `{"tag_name":"v0.4.1","assets":[
				{"id":101,"name":"aitoolcli-linux-x64.tar.gz"},
				{"id":102,"name":"SHA256SUMS"},
				{"id":103,"name":"SHA256SUMS.sig"}
			]}`)
		case "/releases/assets/101":
			if r.Header.Get("Accept") != "application/octet-stream" {
				t.Errorf("asset 101 Accept = %q", r.Header.Get("Accept"))
			}
			_, _ = w.Write(pkg.archive)
		case "/releases/assets/102":
			_, _ = w.Write(pkg.sums)
		case "/releases/assets/103":
			_, _ = w.Write(pkg.sig)
		default:
			t.Errorf("unexpected GitHub API path %q", r.URL.Path)
			http.NotFound(w, r)
		}
	}))
	defer server.Close()
	aitoolGitHubAPIBase = server.URL

	latest, err := resolveLatestAitoolVersion(t.Context())
	if err != nil || latest != "0.4.1" {
		t.Fatalf("latest = %q err=%v", latest, err)
	}

	rt := newAitoolRuntime(t.TempDir(), t.TempDir())
	rt.stateDir = t.TempDir()
	rt.versionFunc = func(bin string, env []string) (string, error) {
		raw, _ := os.ReadFile(filepath.Join(filepath.Dir(bin), "manifest.json"))
		var m aitoolManifest
		_ = json.Unmarshal(raw, &m)
		return m.Version, nil
	}
	rt.smokeFunc = func(ctx context.Context, versionDir string, manifest *aitoolManifest, version string) error {
		return nil
	}
	oldVerify := aitoolVerifyDir
	aitoolVerifyDir = func(dir, version, rid string) (*aitoolManifest, error) {
		raw, err := os.ReadFile(filepath.Join(dir, "manifest.json"))
		if err != nil {
			return nil, err
		}
		var m aitoolManifest
		if err := json.Unmarshal(raw, &m); err != nil {
			return nil, err
		}
		return &m, nil
	}
	defer func() { aitoolVerifyDir = oldVerify }()

	cfg := storeSettingsForTest("https://service.example.com/", rt.workspaceRoot)
	res, err := rt.installPackage(t.Context(), cfg, aitoolInstallRequest{Version: "0.4.1", Confirm: true}, nil)
	if err != nil {
		t.Fatalf("online official install: %v", err)
	}
	if res["version"] != "0.4.1" {
		t.Fatalf("install result = %v", res)
	}
	rawRes, _ := json.Marshal(res)
	if strings.Contains(string(rawRes), syntheticGitHubToken) {
		t.Fatalf("install result leaked token: %s", rawRes)
	}

	mu.Lock()
	defer mu.Unlock()
	for i, p := range paths {
		if strings.HasPrefix(p, "/releases/download") {
			t.Fatalf("direct release download used for official source: %s", p)
		}
		if !strings.HasPrefix(p, "/releases/") {
			t.Fatalf("unexpected path %q", p)
		}
		if auths[i] != "Bearer "+syntheticGitHubToken {
			t.Fatalf("%s Authorization = %q", p, auths[i])
		}
		if p == "/releases/assets/101" && accepts[i] != "application/octet-stream" {
			t.Fatalf("asset Accept = %q", accepts[i])
		}
	}
	wantPaths := []string{"/releases/latest", "/releases/tags/v0.4.1", "/releases/assets/101", "/releases/assets/102", "/releases/assets/103"}
	if len(paths) != len(wantPaths) {
		t.Fatalf("paths = %v, want %v", paths, wantPaths)
	}
	for i := range wantPaths {
		if paths[i] != wantPaths[i] {
			t.Fatalf("paths = %v, want %v", paths, wantPaths)
		}
	}
}

func TestAitoolOfficialPrivateHTMLResponseRejectedWithoutLeakingToken(t *testing.T) {
	t.Setenv("LWT_AITOOLCLI_GITHUB_TOKEN", "")
	t.Setenv("LWT_AITOOLCLI_GITHUB_TOKEN_FILE", "")

	oldReleaseBase, oldAPIBase := aitoolReleaseBase, aitoolGitHubAPIBase
	aitoolReleaseBase = aitoolReleaseBaseURL
	t.Cleanup(func() {
		aitoolReleaseBase = oldReleaseBase
		aitoolGitHubAPIBase = oldAPIBase
	})
	var sawAuth string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		sawAuth = r.Header.Get("Authorization")
		w.Header().Set("Content-Type", "text/html")
		_, _ = w.Write([]byte("<!doctype html><html><body>Not Found " + syntheticGitHubToken + "</body></html>"))
	}))
	defer server.Close()
	aitoolGitHubAPIBase = server.URL

	_, err := resolveLatestAitoolVersion(t.Context())
	if err == nil {
		t.Fatal("HTML response accepted as release metadata")
	}
	if sawAuth != "" {
		t.Fatalf("unexpected Authorization header %q", sawAuth)
	}
	msg := err.Error()
	if !strings.Contains(msg, "github_release_metadata_invalid") {
		// handler returns 200 HTML; JSON metadata parsing must fail with a safe code.
		t.Fatalf("unexpected error: %s", msg)
	}
	if strings.Contains(msg, "<html") || strings.Contains(msg, syntheticGitHubToken) {
		t.Fatalf("error leaked response or token: %s", msg)
	}
}

func TestAitoolGitHubAssetRedirectStripsAuthorization(t *testing.T) {
	var targetAuth, targetQuery string
	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		targetAuth = r.Header.Get("Authorization")
		targetQuery = r.URL.RawQuery
		_, _ = w.Write([]byte("redirected-asset-bytes"))
	}))
	defer target.Close()

	source := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/releases/assets/77" {
			http.NotFound(w, r)
			return
		}
		if r.Header.Get("Authorization") != "Bearer "+syntheticGitHubToken {
			t.Errorf("API request Authorization = %q", r.Header.Get("Authorization"))
		}
		http.Redirect(w, r, target.URL+"/objects/asset?synthetic=1", http.StatusFound)
	}))
	defer source.Close()

	oldAPIBase := aitoolGitHubAPIBase
	aitoolGitHubAPIBase = source.URL
	defer func() { aitoolGitHubAPIBase = oldAPIBase }()

	dest := filepath.Join(t.TempDir(), "asset.bin")
	if err := downloadAitoolGitHubAsset(t.Context(), 77, syntheticGitHubToken, "aitoolcli-linux-x64.tar.gz", dest); err != nil {
		t.Fatalf("download via redirect: %v", err)
	}
	raw, err := os.ReadFile(dest)
	if err != nil || string(raw) != "redirected-asset-bytes" {
		t.Fatalf("downloaded = %q err=%v", raw, err)
	}
	if targetAuth != "" {
		t.Fatalf("redirect target received Authorization %q", targetAuth)
	}
	if strings.Contains(targetQuery, syntheticGitHubToken) {
		t.Fatalf("redirect query leaked token: %s", targetQuery)
	}
}

func TestAitoolPublicMirrorUsesDirectDownloadWithoutCredentials(t *testing.T) {
	pkg := buildAitoolTestPackage(t, "0.5.0", "linux-x64")
	t.Setenv("LWT_AITOOLCLI_TRUST_PUBKEY_FILE", pkg.pubFile)
	t.Setenv("LWT_AITOOLCLI_GITHUB_TOKEN", syntheticGitHubToken)
	t.Setenv("LWT_AITOOLCLI_GITHUB_TOKEN_FILE", "")

	var mu sync.Mutex
	var auths []string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		auths = append(auths, r.Header.Get("Authorization"))
		mu.Unlock()
		switch r.URL.Path {
		case "/mirror/v0.5.0/aitoolcli-linux-x64.tar.gz":
			_, _ = w.Write(pkg.archive)
		case "/mirror/v0.5.0/SHA256SUMS":
			_, _ = w.Write(pkg.sums)
		case "/mirror/v0.5.0/SHA256SUMS.sig":
			_, _ = w.Write(pkg.sig)
		default:
			http.NotFound(w, r)
		}
	}))
	defer server.Close()

	oldReleaseBase, oldAPIBase := aitoolReleaseBase, aitoolGitHubAPIBase
	aitoolReleaseBase = server.URL + "/mirror"
	aitoolGitHubAPIBase = server.URL + "/should-not-be-called"
	t.Cleanup(func() {
		aitoolReleaseBase = oldReleaseBase
		aitoolGitHubAPIBase = oldAPIBase
	})

	rt := newAitoolRuntime(t.TempDir(), t.TempDir())
	rt.stateDir = t.TempDir()
	rt.versionFunc = func(bin string, env []string) (string, error) { return "0.5.0", nil }
	rt.smokeFunc = func(ctx context.Context, versionDir string, manifest *aitoolManifest, version string) error {
		return nil
	}
	oldVerify := aitoolVerifyDir
	aitoolVerifyDir = func(dir, version, rid string) (*aitoolManifest, error) {
		raw, err := os.ReadFile(filepath.Join(dir, "manifest.json"))
		if err != nil {
			return nil, err
		}
		var m aitoolManifest
		if err := json.Unmarshal(raw, &m); err != nil {
			return nil, err
		}
		return &m, nil
	}
	defer func() { aitoolVerifyDir = oldVerify }()

	cfg := storeSettingsForTest("https://service.example.com/", rt.workspaceRoot)
	if _, err := rt.installPackage(t.Context(), cfg, aitoolInstallRequest{Version: "0.5.0", Confirm: true}, nil); err != nil {
		t.Fatalf("mirror install: %v", err)
	}
	mu.Lock()
	defer mu.Unlock()
	if len(auths) != 3 {
		t.Fatalf("mirror requests = %d (%v)", len(auths), auths)
	}
	for _, auth := range auths {
		if auth != "" {
			t.Fatalf("mirror received Authorization %q", auth)
		}
	}
}

func TestAitoolGitHubCredentialFileAndIsolation(t *testing.T) {
	t.Setenv("LWT_AITOOLCLI_GITHUB_TOKEN", "")
	t.Setenv("LWT_AITOOLCLI_GITHUB_TOKEN_FILE", "")

	stateDir := t.TempDir()
	if tok, err := loadAitoolGitHubToken(stateDir); err != nil || tok != "" {
		t.Fatalf("missing default credential file = %q %v, want empty", tok, err)
	}
	defaultPath := filepath.Join(stateDir, filepath.FromSlash(aitoolGitHubTokenFileRel))
	if err := os.MkdirAll(filepath.Dir(defaultPath), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(defaultPath, []byte("synthetic-file-token\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(defaultPath, 0o400); err != nil {
		t.Fatal(err)
	}
	if tok, err := loadAitoolGitHubToken(stateDir); err != nil || tok != "synthetic-file-token" {
		t.Fatalf("default file token = %q err=%v", tok, err)
	}

	// Short-lived environment token takes precedence over the admin file.
	t.Setenv("LWT_AITOOLCLI_GITHUB_TOKEN", "synthetic-env-token")
	if tok, err := loadAitoolGitHubToken(stateDir); err != nil || tok != "synthetic-env-token" {
		t.Fatalf("env token = %q err=%v", tok, err)
	}

	// Explicit admin credential file path override.
	t.Setenv("LWT_AITOOLCLI_GITHUB_TOKEN", "")
	otherPath := filepath.Join(t.TempDir(), "github-release.token")
	if err := os.WriteFile(otherPath, []byte("synthetic-explicit-token\n"), 0o400); err != nil {
		t.Fatal(err)
	}
	t.Setenv("LWT_AITOOLCLI_GITHUB_TOKEN_FILE", otherPath)
	if tok, err := loadAitoolGitHubToken(stateDir); err != nil || tok != "synthetic-explicit-token" {
		t.Fatalf("explicit file token = %q err=%v", tok, err)
	}

	// Missing explicit file fails without echoing its path or contents.
	missing := filepath.Join(t.TempDir(), "private-path-name.token")
	t.Setenv("LWT_AITOOLCLI_GITHUB_TOKEN_FILE", missing)
	if _, err := loadAitoolGitHubToken(stateDir); err == nil || err.Error() != "github_credential_unreadable" {
		t.Fatalf("missing explicit file err = %v", err)
	}

	// Token and credential-file variables never reach AITool child processes.
	t.Setenv("LWT_AITOOLCLI_GITHUB_TOKEN", "synthetic-env-token")
	filtered := filteredAitoolEnv([]string{
		"PATH=/bin",
		"LWT_AITOOLCLI_GITHUB_TOKEN=synthetic-env-token",
		"LWT_AITOOLCLI_GITHUB_TOKEN_FILE=" + otherPath,
		"AITOOL_API_TOKEN=keep-me",
	})
	joined := strings.Join(filtered, "\n")
	if strings.Contains(joined, "synthetic-env-token") || strings.Contains(joined, otherPath) {
		t.Fatalf("filtered env leaked GitHub credential: %s", joined)
	}
	if !strings.Contains(joined, "AITOOL_API_TOKEN=keep-me") {
		t.Fatalf("filtered env removed explicit AITOOL_API_TOKEN: %s", joined)
	}

	out, err := provider.Render(provider.AgentAitoolCLI, provider.Profile{
		ID: "gw", Label: "GW", Kind: "openai", Type: "custom",
		BaseURL: "https://example.com/v1", Model: "m1", Agents: []string{provider.AgentAitoolCLI},
	}, "synthetic-model-key", nil)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(out), syntheticGitHubToken) || strings.Contains(string(out), "synthetic-env-token") {
		t.Fatalf("rendered profile leaked GitHub credential: %s", out)
	}
}

func TestAitoolGitHubCredentialInvalidRejected(t *testing.T) {
	t.Setenv("LWT_AITOOLCLI_GITHUB_TOKEN", "synthetic-token-with space")
	t.Setenv("LWT_AITOOLCLI_GITHUB_TOKEN_FILE", "")
	if _, err := loadAitoolGitHubToken(""); err == nil || err.Error() != "github_credential_invalid" {
		t.Fatalf("invalid env token err = %v", err)
	}
}
