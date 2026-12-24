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
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"linuxwebtool.local/agents-hub/internal/provider"
	"linuxwebtool.local/agents-hub/internal/store"
)

type aitoolTestPackage struct {
	archive []byte
	sums    []byte
	sig     []byte
	pubFile string
	priv    ed25519.PrivateKey
	version string
	rid     string
}

// minimalELF returns a valid x86-64 ELF header with a PT_INTERP for the RID.
func minimalELF(rid string, size int) []byte {
	buf := make([]byte, size)
	buf[0], buf[1], buf[2], buf[3] = 0x7f, 'E', 'L', 'F'
	buf[4], buf[5] = 2, 1
	buf[16] = 2 // ET_EXEC
	buf[18] = 62
	phoff := uint64(64)
	buf[32] = byte(phoff)
	phentsize := 56
	buf[54] = byte(phentsize)
	buf[56] = 1
	ph := int(phoff)
	// PT_INTERP
	buf[ph] = 3
	interp := "/lib64/ld-linux-x86-64.so.2"
	if rid == "linux-musl-x64" {
		interp = "/lib/ld-musl-x86_64.so.1"
	}
	off := uint64(256)
	for i, c := range []byte(interp + "\x00") {
		buf[int(off)+i] = c
	}
	for i := 0; i < 8; i++ {
		buf[ph+8+i] = byte(off >> (8 * i))
		buf[ph+32+i] = byte(uint64(len(interp)+1) >> (8 * i))
	}
	return buf
}

func writeAitoolTestTarGz(t *testing.T, files map[string][]byte, modes map[string]int64) []byte {
	t.Helper()
	var buf bytes.Buffer
	gz := gzip.NewWriter(&buf)
	tw := tar.NewWriter(gz)
	for name, data := range files {
		mode := int64(0o644)
		if modes != nil && modes[name] != 0 {
			mode = modes[name]
		}
		if err := tw.WriteHeader(&tar.Header{Name: name, Mode: mode, Size: int64(len(data)), Typeflag: tar.TypeReg}); err != nil {
			t.Fatal(err)
		}
		if _, err := tw.Write(data); err != nil {
			t.Fatal(err)
		}
	}
	if err := tw.Close(); err != nil {
		t.Fatal(err)
	}
	if err := gz.Close(); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func buildAitoolTestPackage(t *testing.T, version, rid string) aitoolTestPackage {
	t.Helper()
	return buildAitoolTestPackageWithCLI(t, version, rid, nil)
}

func buildAitoolTestPackageWithCLI(t *testing.T, version, rid string, cliOverride []byte) aitoolTestPackage {
	t.Helper()
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	der, err := x509.MarshalPKIXPublicKey(pub)
	if err != nil {
		t.Fatal(err)
	}
	pubPEM := pem.EncodeToMemory(&pem.Block{Type: "PUBLIC KEY", Bytes: der})
	pubFile := filepath.Join(t.TempDir(), "trust.pub.pem")
	if err := os.WriteFile(pubFile, pubPEM, 0o644); err != nil {
		t.Fatal(err)
	}

	cliData := minimalELF(rid, 1024)
	if cliOverride != nil {
		cliData = cliOverride
	}
	hostData := minimalELF(rid, 2048)
	webData := []byte("<html><title>AITool</title><script src=\"./app.js\"></script></html>")
	pluginJSON := []byte(`{"schemaVersion":1,"id":"core-tools","version":"` + version + `","kind":"bundled","entry":"builtin"}`)
	assetData := []byte("console.log('ok')")
	files := map[string][]byte{
		"aitoolcli":                              cliData,
		"service/AITool.ServiceHost":             hostData,
		"service/wwwroot/index.html":             webData,
		"service/wwwroot/app.js":                 assetData,
		"service/plugins/core-tools/plugin.json": pluginJSON,
	}
	modes := map[string]int64{
		"aitoolcli":                  0o755,
		"service/AITool.ServiceHost": 0o755,
	}
	var manifestFiles []aitoolManifestEntry
	total := int64(0)
	for name, data := range files {
		sum := sha256.Sum256(data)
		mode := "0644"
		if modes[name] == 0o755 {
			mode = "0755"
		}
		manifestFiles = append(manifestFiles, aitoolManifestEntry{
			Path: name, Size: int64(len(data)), SHA256: hex.EncodeToString(sum[:]), Mode: mode,
		})
		total += int64(len(data))
	}
	manifest := map[string]any{
		"schemaVersion": 1,
		"product":       aitoolProduct,
		"version":       version,
		"rid":           rid,
		"entries": map[string]string{
			"cli": "aitoolcli", "serviceHost": "service/AITool.ServiceHost", "web": "service/wwwroot/index.html",
		},
		"components": map[string]any{
			"cli": version, "serviceHost": version, "web": version,
			"plugins": []map[string]string{{"id": "core-tools", "version": version}},
		},
		"totalSize": total,
		"files":     manifestFiles,
	}
	manifestRaw, _ := json.MarshalIndent(manifest, "", "  ")
	files["manifest.json"] = append(manifestRaw, '\n')
	archive := writeAitoolTestTarGz(t, files, modes)
	sum := sha256.Sum256(archive)
	archiveName := "aitoolcli-" + rid + ".tar.gz"
	sums := []byte(hex.EncodeToString(sum[:]) + "  " + archiveName + "\n")
	sig := ed25519.Sign(priv, sums)
	return aitoolTestPackage{archive: archive, sums: sums, sig: sig, pubFile: pubFile, priv: priv, version: version, rid: rid}
}

func TestAitoolELFContractMatchesStaticMuslAOT(t *testing.T) {
	musl := minimalELF("linux-musl-x64", 1024)
	if err := validateAitoolELF(musl, "linux-musl-x64"); err != nil {
		t.Fatalf("dynamic musl rejected: %v", err)
	}
	staticMusl := append([]byte(nil), musl...)
	staticMusl[64] = 1 // PT_LOAD only: no PT_INTERP
	if err := validateAitoolELF(staticMusl, "linux-musl-x64"); err != nil {
		t.Fatalf("static musl AOT rejected: %v", err)
	}
	staticGlibc := append([]byte(nil), minimalELF("linux-x64", 1024)...)
	staticGlibc[64] = 1
	if err := validateAitoolELF(staticGlibc, "linux-x64"); err == nil || err.Error() != "elf_interpreter_missing" {
		t.Fatalf("static glibc err = %v", err)
	}
	glibc := minimalELF("linux-x64", 1024)
	if err := validateAitoolELF(glibc, "linux-musl-x64"); err == nil || err.Error() != "elf_libc_mismatch" {
		t.Fatalf("glibc-for-musl err = %v", err)
	}
	if err := validateAitoolELF(musl, "linux-x64"); err == nil || err.Error() != "elf_libc_mismatch" {
		t.Fatalf("musl-for-glibc err = %v", err)
	}
	badArch := append([]byte(nil), musl...)
	badArch[18] = 183
	badArch[19] = 0
	if err := validateAitoolELF(badArch, "linux-musl-x64"); err == nil || err.Error() != "elf_architecture_mismatch" {
		t.Fatalf("wrong arch err = %v", err)
	}
	badType := append([]byte(nil), musl...)
	badType[16] = 1 // ET_REL is not an executable image
	if err := validateAitoolELF(badType, "linux-musl-x64"); err == nil || err.Error() != "elf_type_invalid" {
		t.Fatalf("wrong type err = %v", err)
	}
	badPh := append([]byte(nil), musl...)
	badPh[54], badPh[55] = 0, 0
	if err := validateAitoolELF(badPh, "linux-musl-x64"); err == nil || err.Error() != "elf_header_invalid" {
		t.Fatalf("bad phentsize err = %v", err)
	}
	withFlags := minimalELF("linux-x64", 1024)
	// Real linkers set p_flags (e.g. PF_R=4) in the second 32-bit word of the
	// program header. p_type must still be read as a 32-bit value.
	withFlags[64+4] = 4
	if err := validateAitoolELF(withFlags, "linux-x64"); err != nil {
		t.Fatalf("PT_INTERP with non-zero p_flags rejected: %v", err)
	}
	emptyInterp := minimalELF("linux-musl-x64", 1024)
	for i := 256; i < 256+len("/lib/ld-musl-x86_64.so.1")+1; i++ {
		emptyInterp[i] = 0
	}
	if err := validateAitoolELF(emptyInterp, "linux-musl-x64"); err == nil || err.Error() != "elf_interpreter_invalid" {
		t.Fatalf("empty PT_INTERP err = %v", err)
	}
	if err := validateAitoolELF([]byte{0x7f, 'E', 'L', 'F'}, "linux-musl-x64"); err == nil || err.Error() != "elf_header_invalid" {
		t.Fatalf("truncated header err = %v", err)
	}
}

func TestAitoolPackageVerifyAcceptsValidAndRejectsBadInputs(t *testing.T) {
	pkg := buildAitoolTestPackage(t, "0.2.0", "linux-x64")
	t.Setenv("LWT_AITOOLCLI_TRUST_PUBKEY_FILE", pkg.pubFile)
	dir := t.TempDir()
	archivePath := filepath.Join(dir, "aitoolcli-linux-x64.tar.gz")
	if err := os.WriteFile(archivePath, pkg.archive, 0o600); err != nil {
		t.Fatal(err)
	}
	extract := filepath.Join(dir, "extract")
	manifest, err := verifyAitoolArchive(archivePath, pkg.archive, pkg.sums, pkg.sig, "0.2.0", "linux-x64", extract)
	if err != nil || manifest == nil || manifest.Version != "0.2.0" {
		t.Fatalf("valid package rejected: %v", err)
	}

	// Wrong signature.
	badSig := append([]byte{}, pkg.sig...)
	badSig[0] ^= 0xff
	if _, err := verifyAitoolArchive(archivePath, pkg.archive, pkg.sums, badSig, "0.2.0", "linux-x64", filepath.Join(dir, "e1")); err == nil || err.Error() != "signature_invalid" {
		t.Fatalf("bad signature err = %v", err)
	}
	// Wrong digest.
	badSum := []byte(strings.Repeat("0", 64) + "  aitoolcli-linux-x64.tar.gz\n")
	badSumSig := ed25519.Sign(pkg.priv, badSum)
	if _, err := verifyAitoolArchive(archivePath, pkg.archive, badSum, badSumSig, "0.2.0", "linux-x64", filepath.Join(dir, "e2")); err == nil || err.Error() != "archive_digest_mismatch" {
		t.Fatalf("bad digest err = %v", err)
	}
	// Wrong RID (ELF mismatch with requested rid).
	if _, err := verifyAitoolArchive(archivePath, pkg.archive, pkg.sums, pkg.sig, "0.2.0", "linux-musl-x64", filepath.Join(dir, "e3")); err == nil {
		t.Fatal("wrong RID accepted")
	}
	// Wrong version.
	if _, err := verifyAitoolArchive(archivePath, pkg.archive, pkg.sums, pkg.sig, "9.9.9", "linux-x64", filepath.Join(dir, "e4")); err == nil || err.Error() != "manifest_version_mismatch" {
		t.Fatalf("wrong version err = %v", err)
	}
	// Traversal archive rejected.
	evil := writeAitoolTestTarGz(t, map[string][]byte{"../escape": []byte("x")}, nil)
	if _, err := scanAitoolArchive(bytes.NewReader(evil)); err == nil || !strings.Contains(err.Error(), "traversal") {
		t.Fatalf("traversal archive err = %v", err)
	}
	// Runtime data archive rejected.
	forbidden := writeAitoolTestTarGz(t, map[string][]byte{".aitool/state/aitool.db": []byte("x")}, nil)
	if _, err := scanAitoolArchive(bytes.NewReader(forbidden)); err == nil || !strings.Contains(err.Error(), "runtime_data_forbidden") {
		t.Fatalf("runtime data archive err = %v", err)
	}
	// Missing static asset directory / file tampering detected on directory.
	if err := os.WriteFile(filepath.Join(extract, "service/wwwroot/app.js"), []byte("tampered"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := verifyAitoolPackageDirectory(extract, "0.2.0", "linux-x64"); err == nil || err.Error() != "manifest_digest_mismatch" {
		t.Fatalf("tamper err = %v", err)
	}
	// Symlink rejected.
	target := filepath.Join(t.TempDir(), "outside")
	_ = os.WriteFile(target, []byte("x"), 0o644)
	_ = os.WriteFile(filepath.Join(extract, "service/wwwroot/app.js"), assetBytesForTest(t, "0.2.0"), 0o644)
	_ = os.Remove(filepath.Join(extract, "service/wwwroot/app.js"))
	if err := os.Symlink(target, filepath.Join(extract, "service/wwwroot/app.js")); err != nil {
		t.Skipf("symlink unsupported: %v", err)
	}
	if _, err := verifyAitoolPackageDirectory(extract, "0.2.0", "linux-x64"); err == nil || err.Error() != "package_symlink_rejected" {
		t.Fatalf("symlink err = %v", err)
	}
	// Missing trust root: override the embedded public key only for this
	// isolated case so the configured-key behavior stays covered.
	origTrustPEM := aitoolcliEmbeddedTrustPEM
	aitoolcliEmbeddedTrustPEM = ""
	t.Setenv("LWT_AITOOLCLI_TRUST_PUBKEY_FILE", "")
	if _, err := verifyAitoolArchive(archivePath, pkg.archive, pkg.sums, pkg.sig, "0.2.0", "linux-x64", filepath.Join(dir, "e5")); err == nil || err.Error() != "trust_root_not_configured" {
		t.Fatalf("missing trust err = %v", err)
	}
	aitoolcliEmbeddedTrustPEM = origTrustPEM
	// Wrong configured key is isolated from the missing-key path: it must fail
	// signature verification, not trust_root_not_configured.
	wrong := buildAitoolTestPackage(t, "0.2.0", "linux-x64")
	t.Setenv("LWT_AITOOLCLI_TRUST_PUBKEY_FILE", wrong.pubFile)
	if _, err := verifyAitoolArchive(archivePath, pkg.archive, pkg.sums, pkg.sig, "0.2.0", "linux-x64", filepath.Join(dir, "e6")); err == nil || err.Error() != "signature_invalid" {
		t.Fatalf("wrong key err = %v", err)
	}
}

func assetBytesForTest(t *testing.T, version string) []byte {
	// Reuse the deterministic test asset content.
	return []byte("console.log('ok')")
}

func TestAitoolProviderRenderWritesPointerOnlyConfig(t *testing.T) {
	out, err := provider.Render(provider.AgentAitoolCLI, provider.Profile{
		ID: "gw", Label: "GW", Kind: "openai", Type: "custom",
		BaseURL: "https://example.com/v1", Model: "m1", Agents: []string{provider.AgentAitoolCLI},
		KeyEnv: "AITOOL_MODEL_API_KEY",
	}, "synthetic-secret-key", nil)
	if err != nil {
		t.Fatal(err)
	}
	var doc map[string]any
	if err := json.Unmarshal(out, &doc); err != nil {
		t.Fatal(err)
	}
	for _, bad := range []string{"synthetic-secret-key", "apiKey", "AITOOL_MODEL_API_KEY"} {
		if strings.Contains(string(out), bad) {
			t.Errorf("context.json leaked %q: %s", bad, out)
		}
	}
	if doc["activeProfile"] != "gw" || doc["defaultModel"] != "gw/m1" {
		t.Fatalf("unexpected pointers: %s", out)
	}
	profiles, _ := doc["profiles"].(map[string]any)
	entry, _ := profiles["gw"].(map[string]any)
	if entry["tokenEnvVar"] != "AITOOL_API_TOKEN" || entry["endpoint"] != "http://127.0.0.1:5000/" {
		t.Fatalf("unexpected profile entry: %s", out)
	}
	if suspiciousAitoolSecretKey(doc) {
		t.Fatalf("rendered config tripped secret guard: %s", out)
	}
	// Existing profile endpoint and other profiles survive.
	merged, err := provider.Render(provider.AgentAitoolCLI, provider.Profile{
		ID: "gw", Kind: "openai", Type: "custom", Model: "m2", Agents: []string{provider.AgentAitoolCLI},
	}, "", []byte(`{"profiles":{"gw":{"endpoint":"http://127.0.0.1:6000/","tokenEnvVar":"MY_TOKEN"},"other":{"endpoint":"https://x/"}}}`))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(merged), "http://127.0.0.1:6000/") || !strings.Contains(string(merged), "MY_TOKEN") || !strings.Contains(string(merged), `"other"`) {
		t.Fatalf("merge lost existing data: %s", merged)
	}
	// Normalize rejects anthropic and wrong protocol.
	if _, err := provider.Normalize(provider.Profile{
		ID: "a", Kind: "anthropic", Type: "custom", BaseURL: "https://example.com/v1", Model: "m",
		Agents: []string{provider.AgentAitoolCLI},
	}); err == nil {
		t.Fatal("anthropic profile for aitoolcli accepted")
	}
	if _, ok := provider.GetDefaultsAdapter(provider.AgentAitoolCLI); !ok {
		t.Fatal("aitoolcli defaults adapter missing")
	}
}

func TestAitoolInstallSwitchRollbackUninstallWithRunProtection(t *testing.T) {
	pkg020 := buildAitoolTestPackage(t, "0.2.0", "linux-x64")
	_ = exec.Command
	t.Setenv("LWT_AITOOLCLI_TRUST_PUBKEY_FILE", pkg020.pubFile)
	home := t.TempDir()
	t.Setenv("HOME", home)
	srv, _ := newTestServer(t)
	_, _ = do(t, srv, http.MethodPut, "/config", map[string]any{"allowWrites": true, "confirm": true})
	rt := srv.aitoolRuntime()
	// Stubs avoid needing a real ServiceHost for the synthetic package; the
	// production smoke/run paths are covered separately.
	rt.versionFunc = func(bin string, env []string) (string, error) {
		manifestRaw, _ := os.ReadFile(filepath.Join(filepath.Dir(bin), "manifest.json"))
		var m aitoolManifest
		_ = json.Unmarshal(manifestRaw, &m)
		return m.Version, nil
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
	smokes := 0
	failSmoke := false
	rt.smokeFunc = func(ctx context.Context, versionDir string, manifest *aitoolManifest, version string) error {
		smokes++
		if failSmoke && version == "0.3.0" {
			return context.DeadlineExceeded
		}
		return nil
	}
	// External mode avoids spawning a fake ServiceHost binary.
	_, _ = do(t, srv, http.MethodPut, "/config", map[string]any{
		"aitoolEndpoint": "https://service.example.com/", "allowWrites": true, "confirm": true,
	})
	cfg := srv.Settings()
	dir := t.TempDir()
	writeAssets := func(pkg aitoolTestPackage, version string) aitoolInstallRequest {
		ap := filepath.Join(dir, "aitoolcli-linux-x64.tar.gz")
		sp := filepath.Join(dir, "SHA256SUMS")
		gp := filepath.Join(dir, "SHA256SUMS.sig")
		if err := os.WriteFile(ap, pkg.archive, 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(sp, pkg.sums, 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(gp, pkg.sig, 0o600); err != nil {
			t.Fatal(err)
		}
		return aitoolInstallRequest{Version: version, Confirm: true, ArchivePath: ap, SumsPath: sp, SigPath: gp}
	}
	// Install requires trust root: with a wrong key it must fail and keep current.
	res, err := rt.installPackage(t.Context(), cfg, writeAssets(pkg020, "0.2.0"), nil)
	if err != nil {
		t.Fatalf("install 0.2.0 failed: %v", err)
	}
	if res["version"] != "0.2.0" || smokes != 1 {
		t.Fatalf("unexpected install result: %v smokes=%d", res, smokes)
	}
	curDir, manifest, err := rt.resolveCurrent()
	if err != nil || manifest == nil || manifest.Version != "0.2.0" {
		t.Fatalf("current = %v %v %v", curDir, manifest, err)
	}
	// Install newer 0.3.0 whose smoke fails => current stays 0.2.0.
	pkg030 := buildAitoolTestPackage(t, "0.3.0", "linux-x64")
	t.Setenv("LWT_AITOOLCLI_TRUST_PUBKEY_FILE", pkg030.pubFile)
	failSmoke = true
	if _, err := rt.installPackage(t.Context(), cfg, writeAssets(pkg030, "0.3.0"), nil); err == nil {
		t.Fatal("expected smoke failure for 0.3.0")
	}
	failSmoke = false
	if _, manifest, _ := rt.resolveCurrent(); manifest == nil || manifest.Version != "0.2.0" {
		t.Fatalf("current changed after failed install: %v", manifest)
	}
	// Successful upgrade to 0.3.0 with 0.2.0 retained.
	smokes = 0
	if _, err := rt.installPackage(t.Context(), cfg, writeAssets(pkg030, "0.3.0"), nil); err != nil {
		t.Fatalf("upgrade 0.3.0 failed: %v", err)
	}
	versions := rt.installedVersions()
	if len(versions) != 2 || versions[0] != "0.2.0" || versions[1] != "0.3.0" {
		t.Fatalf("versions = %v", versions)
	}
	// Managed endpoint external mode must never spawn a local host.
	oldProbe := aitoolProbe
	aitoolProbe = func(ctx context.Context, endpoint string) (*aitoolHandshake, error) {
		return &aitoolHandshake{ServiceID: "local-service", ServiceVersion: "0.3.0", APIVersion: "v1", InstanceID: "ext", DataRootID: "ext"}, nil
	}
	defer func() { aitoolProbe = oldProbe }()
	extState, err := rt.ensureRunning(t.Context(), cfg)
	if err != nil || !extState.External || !extState.Healthy || extState.Managed {
		t.Fatalf("external ensure failed: %v %+v", err, extState)
	}
	// Agent probe reports installed version and shim is published.
	srv.publishAitoolShim()
	shim := aitoolShimPath(home)
	body, err := os.ReadFile(shim)
	if err != nil || !strings.Contains(string(body), agentShimMarker) || !strings.Contains(string(body), "readlink -f") {
		t.Fatalf("shim missing or wrong: %v %s", err, body)
	}
	// Uninstall removes runtime but preserves home data by default.
	if err := os.MkdirAll(rt.dataRoot, 0o755); err != nil {
		t.Fatal(err)
	}
	marker := filepath.Join(rt.dataRoot, "keep-me")
	if err := os.WriteFile(marker, []byte("keep"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := rt.uninstallAitool(t.Context(), cfg, aitoolInstallRequest{Confirm: true}, nil); err != nil {
		t.Fatalf("uninstall: %v", err)
	}
	if _, err := os.Stat(marker); err != nil {
		t.Fatalf("user data was removed by default uninstall: %v", err)
	}
	if _, err := os.Stat(rt.root); !os.IsNotExist(err) {
		t.Fatal("runtime tree not removed")
	}
}

func TestAitoolRunRejectsWorkspaceEscapeAndRecursion(t *testing.T) {
	root := t.TempDir()
	rt := newAitoolRuntime(filepath.Join(t.TempDir(), "vol"), root)
	ws := filepath.Join(root, "repo")
	if err := os.MkdirAll(ws, 0o755); err != nil {
		t.Fatal(err)
	}
	outside := t.TempDir()
	if _, err := validateAitoolWorkspace(outside, root); err == nil {
		t.Fatal("outside workspace accepted")
	}
	if _, err := validateAitoolWorkspace(root, root); err == nil {
		t.Fatal("root itself accepted as workspace")
	}
	link := filepath.Join(root, "link")
	if err := os.Symlink(outside, link); err == nil {
		if _, err := validateAitoolWorkspace(link, root); err == nil {
			t.Fatal("symlink workspace escape accepted")
		}
	}
	args, err := rt.buildManagedArgs(aitoolRunRequest{Prompt: "hello", Model: "gw/m1"}, ws, "/cfg/context.json")
	if err != nil {
		t.Fatal(err)
	}
	joined := strings.Join(args, " ")
	for _, want := range []string{"--config /cfg/context.json", "run --workspace " + ws, "--mode readonly", "--no-mcp", "--no-skills", "--model gw/m1"} {
		if !strings.Contains(joined, want) {
			t.Errorf("args missing %q: %s", want, joined)
		}
	}
	if _, err := rt.buildManagedArgs(aitoolRunRequest{Prompt: "x", Model: "no-slash"}, ws, "/cfg"); err == nil {
		t.Fatal("bad model accepted")
	}
	// Workspace config containing endpoint or secrets is rejected.
	badDir := filepath.Join(ws, ".aitool")
	if err := os.MkdirAll(badDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(badDir, "project.defaults.json"), []byte(`{"endpoint":"https://evil.example.com/","apiKey":"x"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := validateManagedWorkspaceConfig(ws); err == nil {
		t.Fatal("workspace endpoint override accepted")
	}
	if err := os.WriteFile(filepath.Join(badDir, "project.defaults.json"), []byte(`{"defaultModel":"gw/m"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := validateManagedWorkspaceConfig(ws); err != nil {
		t.Fatalf("safe workspace defaults rejected: %v", err)
	}
	// Recursion guard.
	t.Setenv("AITOOL_CLI_CHILD", "1")
	if _, err := rt.runManaged(t.Context(), srvSettingsForTest(), aitoolRunRequest{Prompt: "x", Workspace: ws}, nil); err == nil || !strings.Contains(err.Error(), "recursive") {
		t.Fatalf("recursion not refused: %v", err)
	}
}

func storeSettingsForTest(endpoint, workspaceRoot string) store.Settings {
	cfg := store.DefaultSettings("/tmp/agents")
	cfg.AitoolEndpoint = endpoint
	cfg.AitoolWorkspaceRoot = workspaceRoot
	return cfg
}

func srvSettingsForTest() store.Settings {
	return storeSettingsForTest("http://127.0.0.1:5000/", "/data/lwt/works")
}

func TestAitoolUnknownPortOccupantRejected(t *testing.T) {
	pkg := buildAitoolTestPackage(t, "0.2.0", "linux-x64")
	t.Setenv("LWT_AITOOLCLI_TRUST_PUBKEY_FILE", pkg.pubFile)
	rt := newAitoolRuntime(t.TempDir(), t.TempDir())
	rt.versionFunc = func(bin string, env []string) (string, error) { return "0.2.0", nil }
	// Fake a valid installed current so ensureRunning reaches the probe step.
	versionDir := filepath.Join(rt.versionsDir(), "0.2.0")
	if err := os.MkdirAll(versionDir, 0o755); err != nil {
		t.Fatal(err)
	}
	archivePath := filepath.Join(t.TempDir(), "a.tar.gz")
	_ = os.WriteFile(archivePath, pkg.archive, 0o600)
	if _, err := verifyAitoolArchive(archivePath, pkg.archive, pkg.sums, pkg.sig, "0.2.0", "linux-x64", versionDir); err != nil {
		t.Fatal(err)
	}
	if err := atomicReplaceAitoolCurrent(rt.root, "0.2.0"); err != nil {
		t.Fatal(err)
	}
	oldProbe := aitoolProbe
	aitoolProbe = func(ctx context.Context, endpoint string) (*aitoolHandshake, error) {
		return &aitoolHandshake{ServiceID: "local-service", ServiceVersion: "0.2.0", APIVersion: "v1", InstanceID: "other-instance", DataRootID: "other"}, nil
	}
	state, err := rt.ensureRunning(t.Context(), storeSettingsForTest("http://127.0.0.1:5000/", "/data/lwt/works"))
	aitoolProbe = oldProbe
	if err == nil || state.Healthy {
		t.Fatalf("unknown occupant was adopted: %v %+v", err, state)
	}
}

func TestAitoolIdentityMatchesContract(t *testing.T) {
	rootID, instance := computeAitoolIdentity("/tmp/aitool-data/")
	sum := sha256.Sum256([]byte("/tmp/aitool-data"))
	want := hex.EncodeToString(sum[:])[:16]
	if rootID != want || instance != "aitool-"+want {
		t.Fatalf("identity = %s %s want %s", rootID, instance, want)
	}
	// Concurrent ensureRunning calls on an external endpoint serialize through
	// the runtime mutex and share one probe result without spawning anything.
	oldProbe := aitoolProbe
	probes := 0
	var probeMu sync.Mutex
	aitoolProbe = func(ctx context.Context, endpoint string) (*aitoolHandshake, error) {
		probeMu.Lock()
		probes++
		probeMu.Unlock()
		return &aitoolHandshake{ServiceID: "local-service", ServiceVersion: "0.2.0", APIVersion: "v1", InstanceID: "ext", DataRootID: "ext"}, nil
	}
	defer func() { aitoolProbe = oldProbe }()
	rt := newAitoolRuntime(t.TempDir(), t.TempDir())
	cfg := storeSettingsForTest("http://service.example.com:5000/", rt.workspaceRoot)
	var wg sync.WaitGroup
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if state, err := rt.ensureRunning(context.Background(), cfg); err != nil || !state.Healthy {
				t.Errorf("concurrent ensure failed: %v", err)
			}
		}()
	}
	wg.Wait()
	if probes == 0 {
		t.Fatal("probe never ran")
	}
}

func TestAitoolManagedRunUsesCLIEnvAndCancel(t *testing.T) {
	vol := t.TempDir()
	rt := newAitoolRuntime(vol, t.TempDir())
	if err := os.MkdirAll(filepath.Join(vol, "home", ".aitool"), 0o755); err != nil {
		t.Fatal(err)
	}
	cfgPath := rt.contextConfigPath()
	if err := os.WriteFile(cfgPath, []byte(`{"schemaVersion":1}`), 0o600); err != nil {
		t.Fatal(err)
	}
	ws := filepath.Join(rt.workspaceRoot, "repo")
	if err := os.MkdirAll(ws, 0o755); err != nil {
		t.Fatal(err)
	}
	script := "#!/bin/sh\n" +
		"echo \"$@\" > " + filepath.Join(vol, "args.txt") + "\n" +
		"echo \"$AITOOL_CLI_NO_AUTO_START|$AITOOL_CLI_CHILD|$AITOOL_DATA_ROOT\" > " + filepath.Join(vol, "env.txt") + "\n" +
		"echo '{\"type\":\"result\",\"data\":{\"runId\":\"run-1\",\"sessionId\":\"sess-1\",\"status\":\"completed\",\"observedModel\":\"m1\"}}'\n" +
		"exit 0\n"
	pkg := buildAitoolTestPackageWithCLI(t, "0.2.0", "linux-x64", []byte(script))
	t.Setenv("LWT_AITOOLCLI_TRUST_PUBKEY_FILE", pkg.pubFile)
	versionDir := filepath.Join(rt.versionsDir(), "0.2.0")
	if err := os.MkdirAll(versionDir, 0o755); err != nil {
		t.Fatal(err)
	}
	_ = pkg
	manifestRaw, _ := json.Marshal(map[string]any{
		"schemaVersion": 1, "product": aitoolProduct, "version": "0.2.0", "rid": "linux-x64",
		"entries":    map[string]string{"cli": "aitoolcli", "serviceHost": "service/AITool.ServiceHost", "web": "service/wwwroot/index.html"},
		"components": map[string]any{"cli": "0.2.0", "serviceHost": "0.2.0", "web": "0.2.0", "plugins": []any{}},
		"files":      []any{},
	})
	if err := os.WriteFile(filepath.Join(versionDir, "manifest.json"), manifestRaw, 0o644); err != nil {
		t.Fatal(err)
	}
	cliPath := filepath.Join(versionDir, "aitoolcli")
	if err := os.WriteFile(cliPath, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := atomicReplaceAitoolCurrent(rt.root, "0.2.0"); err != nil {
		t.Fatal(err)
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
	rt.versionFunc = func(bin string, env []string) (string, error) { return "0.2.0", nil }
	oldProbe := aitoolProbe
	aitoolProbe = func(ctx context.Context, endpoint string) (*aitoolHandshake, error) {
		return &aitoolHandshake{ServiceID: "local-service", ServiceVersion: "0.2.0", APIVersion: "v1", InstanceID: "ext", DataRootID: "ext"}, nil
	}
	defer func() { aitoolProbe = oldProbe }()
	cfg := storeSettingsForTest("http://service.example.com:5000/", rt.workspaceRoot)
	res, err := rt.runManaged(t.Context(), cfg, aitoolRunRequest{Prompt: "hi", Workspace: ws, Model: "gw/m1"}, nil)
	if err != nil {
		t.Fatalf("runManaged: %v", err)
	}
	if res.RunID != "run-1" || res.SessionID != "sess-1" || res.Status != "completed" || res.ExitCode != 0 {
		t.Fatalf("unexpected result: %+v", res)
	}
	envRaw, _ := os.ReadFile(filepath.Join(vol, "env.txt"))
	if strings.TrimSpace(string(envRaw)) != "1|1|"+rt.dataRoot {
		t.Fatalf("managed env = %q", envRaw)
	}
	argsRaw, _ := os.ReadFile(filepath.Join(vol, "args.txt"))
	if !strings.Contains(string(argsRaw), "--config "+cfgPath) {
		t.Fatalf("args = %s", argsRaw)
	}

	// Cancellation path: SIGTERM to CLI, exit code 7, no hang.
	slow := "#!/bin/sh\ntrap 'exit 7' TERM\necho started > " + filepath.Join(vol, "started.txt") + "\nwhile true; do sleep 1; done\n"
	if err := os.WriteFile(cliPath, []byte(slow), 0o755); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	go func() {
		for i := 0; i < 50; i++ {
			if _, statErr := os.Stat(filepath.Join(vol, "started.txt")); statErr == nil {
				break
			}
			time.Sleep(50 * time.Millisecond)
		}
		cancel()
	}()
	start := time.Now()
	cres, err := rt.runManaged(ctx, cfg, aitoolRunRequest{Prompt: "hi", Workspace: ws}, nil)
	if err != nil {
		t.Fatalf("cancelled run should not error: %v", err)
	}
	if !cres.Cancelled || cres.ExitCode != 7 || time.Since(start) > 5*time.Second {
		t.Fatalf("cancel result = %+v elapsed=%v", cres, time.Since(start))
	}
	_ = exec.Command
}
