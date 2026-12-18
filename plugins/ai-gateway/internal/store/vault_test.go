package store

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"linuxwebtool.local/ai-gateway/internal/auth"
	"linuxwebtool.local/ai-gateway/internal/config"
)

func TestVaultEncryptDecryptRoundTrip(t *testing.T) {
	dir := t.TempDir()
	v, err := OpenOrCreateVault(dir)
	if err != nil {
		t.Fatalf("OpenOrCreateVault: %v", err)
	}
	keyBytes, err := os.ReadFile(filepath.Join(dir, "secrets.key"))
	if err != nil {
		t.Fatalf("read secrets.key: %v", err)
	}
	if len(keyBytes) != keyLength {
		t.Fatalf("secrets.key length = %d, want %d", len(keyBytes), keyLength)
	}

	plaintext := "sk-proj-vault-secret-1234567890"
	rec, err := v.Encrypt("ch_one", plaintext)
	if err != nil {
		t.Fatalf("Encrypt: %v", err)
	}
	if rec.V != 1 || rec.Nonce == "" || rec.Ciphertext == "" {
		t.Fatalf("unexpected record: %+v", rec)
	}
	if strings.Contains(rec.Ciphertext, plaintext) || strings.Contains(rec.Nonce, plaintext) {
		t.Fatalf("ciphertext envelope leaked plaintext")
	}
	got, err := v.Decrypt("ch_one", rec)
	if err != nil {
		t.Fatalf("Decrypt: %v", err)
	}
	if got != plaintext {
		t.Fatalf("Decrypt = %q, want %q", got, plaintext)
	}

	rec2, err := v.Encrypt("ch_one", plaintext)
	if err != nil {
		t.Fatalf("second Encrypt: %v", err)
	}
	if rec2.Nonce == rec.Nonce {
		t.Fatalf("nonce was reused")
	}

	reopened, err := OpenOrCreateVault(dir)
	if err != nil {
		t.Fatalf("reopen vault: %v", err)
	}
	got, err = reopened.Decrypt("ch_one", rec)
	if err != nil || got != plaintext {
		t.Fatalf("Decrypt after reopen = %q, %v", got, err)
	}

	if _, err := v.Encrypt("ch_one", ""); err == nil {
		t.Fatalf("Encrypt(empty) succeeded, want error")
	}
}

func TestVaultDecryptRejectsTamperAndAAD(t *testing.T) {
	v, err := OpenOrCreateVault(t.TempDir())
	if err != nil {
		t.Fatalf("OpenOrCreateVault: %v", err)
	}
	rec, err := v.Encrypt("ch_a", "secret-value")
	if err != nil {
		t.Fatalf("Encrypt: %v", err)
	}

	ct, err := base64.StdEncoding.DecodeString(rec.Ciphertext)
	if err != nil {
		t.Fatalf("decode ciphertext: %v", err)
	}
	ct[0] ^= 0xff
	tampered := rec
	tampered.Ciphertext = base64.StdEncoding.EncodeToString(ct)
	if _, err := v.Decrypt("ch_a", tampered); err == nil {
		t.Fatalf("Decrypt accepted tampered ciphertext")
	}

	if _, err := v.Decrypt("ch_b", rec); err == nil {
		t.Fatalf("Decrypt accepted record with wrong channel AAD")
	}

	badVersion := rec
	badVersion.V = 2
	if _, err := v.Decrypt("ch_a", badVersion); err == nil {
		t.Fatalf("Decrypt accepted unsupported version")
	}

	badNonce := rec
	badNonce.Nonce = base64.StdEncoding.EncodeToString([]byte("short"))
	if _, err := v.Decrypt("ch_a", badNonce); err == nil {
		t.Fatalf("Decrypt accepted short nonce")
	}

	badBase64 := rec
	badBase64.Ciphertext = "%%%not-base64%%%"
	if _, err := v.Decrypt("ch_a", badBase64); err == nil {
		t.Fatalf("Decrypt accepted invalid base64 ciphertext")
	}
}

func TestVaultRejectsInvalidKeyFile(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "secrets.key"), []byte("too-short"), 0o600); err != nil {
		t.Fatalf("write invalid key: %v", err)
	}
	if _, err := OpenOrCreateVault(dir); err == nil {
		t.Fatalf("OpenOrCreateVault accepted wrong key length")
	}
}

func TestWriteJSONAtomicPreservesOldFileOnFailure(t *testing.T) {
	dir := t.TempDir()
	first := map[string]any{"name": "first", "count": 1}
	if err := writeJSONAtomic(dir, "state.json", first); err != nil {
		t.Fatalf("writeJSONAtomic: %v", err)
	}
	second := map[string]any{"name": "second", "count": 2}
	if err := writeJSONAtomic(dir, "state.json", second); err != nil {
		t.Fatalf("second writeJSONAtomic: %v", err)
	}
	var got map[string]any
	found, err := readJSON(dir, "state.json", &got)
	if err != nil || !found {
		t.Fatalf("readJSON = %v, %v", found, err)
	}
	if got["name"] != "second" {
		t.Fatalf("state.json name = %v, want second", got["name"])
	}
	temps, err := filepath.Glob(filepath.Join(dir, ".tmp-*"))
	if err != nil || len(temps) != 0 {
		t.Fatalf("temporary files left behind: %v, err=%v", temps, err)
	}

	before, err := os.ReadFile(filepath.Join(dir, "state.json"))
	if err != nil {
		t.Fatalf("read state.json: %v", err)
	}
	if err := writeJSONAtomic(dir, "state.json", map[string]any{"bad": make(chan int)}); err == nil {
		t.Fatalf("writeJSONAtomic with unmarshalable value succeeded")
	}
	after, err := os.ReadFile(filepath.Join(dir, "state.json"))
	if err != nil {
		t.Fatalf("read state.json after failed write: %v", err)
	}
	if !bytes.Equal(before, after) {
		t.Fatalf("failed write modified existing file")
	}

	if err := os.WriteFile(filepath.Join(dir, "broken.json"), []byte("{"), 0o600); err != nil {
		t.Fatalf("write broken.json: %v", err)
	}
	var dst map[string]any
	if _, err := readJSON(dir, "broken.json", &dst); err == nil {
		t.Fatalf("readJSON accepted malformed JSON")
	}
}

func TestStoreRestartRecoveryAndAtomicPersistence(t *testing.T) {
	dir := t.TempDir()
	st, err := Load(dir, "")
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	adminToken := st.AdminToken()
	if !strings.HasPrefix(adminToken, "lwt_ctl_") {
		t.Fatalf("unexpected admin token shape")
	}
	if st.Snapshot().Settings.DataPlaneEnabled {
		t.Fatalf("data plane should default to disabled")
	}

	channelKey := "sk-proj-restart-channel-1234567890"
	ch, _, err := st.PutChannel(Channel{
		ID:               "ch_one",
		Name:             "One",
		UpstreamProtocol: "openai_chat",
		BaseURL:          "https://api.example.test/v1",
		AuthStyle:        "bearer",
		Enabled:          true,
	}, channelKey, false)
	if err != nil {
		t.Fatalf("PutChannel: %v", err)
	}
	ck, clientKey, _, err := st.CreateClient("client-one", []string{"alias-one"}, []string{"openai_chat"}, 60)
	if err != nil {
		t.Fatalf("CreateClient: %v", err)
	}
	if _, _, err := st.PutAlias(Alias{
		Alias:   "alias-one",
		Enabled: true,
		Targets: []AliasTarget{{ChannelID: "ch_one", UpstreamModel: "up-model", Priority: 1}},
	}); err != nil {
		t.Fatalf("PutAlias: %v", err)
	}
	if _, _, err := st.UpdateSettings(func(s *config.Settings) error {
		s.DataPlaneEnabled = true
		s.MaxBodyBytes = 2 << 20
		return nil
	}); err != nil {
		t.Fatalf("UpdateSettings: %v", err)
	}
	if err := st.AppendLog(LogEntry{RequestID: "req_restart", Alias: "alias-one", HTTPStatus: 200}); err != nil {
		t.Fatalf("AppendLog: %v", err)
	}
	if err := st.AppendAudit("channel.put", ch.ID, "ok"); err != nil {
		t.Fatalf("AppendAudit: %v", err)
	}

	if err := filepath.WalkDir(dir, func(path string, d os.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return err
		}
		data, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		if bytes.Contains(data, []byte(channelKey)) || bytes.Contains(data, []byte(clientKey)) {
			t.Fatalf("plaintext secret leaked into %s", d.Name())
		}
		if strings.HasPrefix(d.Name(), ".tmp-") {
			t.Fatalf("temporary file left behind: %s", d.Name())
		}
		return nil
	}); err != nil {
		t.Fatalf("walk state dir: %v", err)
	}

	for _, name := range []string{"settings.json", "channels.json", "routes.json", "clients.json", "secrets.json", "logs.ring.json", "audit.json"} {
		data, err := os.ReadFile(filepath.Join(dir, name))
		if err != nil {
			t.Fatalf("read %s: %v", name, err)
		}
		var anyJSON any
		if err := json.Unmarshal(data, &anyJSON); err != nil {
			t.Fatalf("%s is not valid JSON: %v", name, err)
		}
	}
	secretFile, err := os.ReadFile(filepath.Join(dir, "secrets.json"))
	if err != nil {
		t.Fatalf("read secrets.json: %v", err)
	}
	if !bytes.Contains(secretFile, []byte("ciphertext")) {
		t.Fatalf("secrets.json missing ciphertext envelope")
	}

	restarted, err := Load(dir, "")
	if err != nil {
		t.Fatalf("reload Load: %v", err)
	}
	if restarted.AdminToken() != adminToken {
		t.Fatalf("admin token changed across restart")
	}
	snap := restarted.Snapshot()
	if !snap.Settings.DataPlaneEnabled || snap.Settings.MaxBodyBytes != 2<<20 {
		t.Fatalf("settings not persisted: %+v", snap.Settings)
	}
	restartedCh, ok := snap.Channels["ch_one"]
	if !ok || restartedCh.Name != "One" {
		t.Fatalf("channel not recovered: %+v", restartedCh)
	}
	if _, ok := snap.Aliases["alias-one"]; !ok {
		t.Fatalf("alias not recovered")
	}
	restartedClient, ok := snap.Clients[ck.ID]
	if !ok {
		t.Fatalf("client not recovered")
	}
	if restartedClient.KeyHash != auth.HashClientKey(clientKey) || !auth.MatchClientKey(clientKey, restartedClient.KeyHash) {
		t.Fatalf("client key hash mismatch after restart")
	}
	if !snap.HasKey("ch_one") {
		t.Fatalf("channel secret not recovered")
	}
	decrypted, err := snap.DecryptChannelKey("ch_one")
	if err != nil || decrypted != channelKey {
		t.Fatalf("DecryptChannelKey after restart = %q, %v", decrypted, err)
	}
	if logs := restarted.Logs(10); len(logs) != 1 || logs[0].RequestID != "req_restart" {
		t.Fatalf("logs not recovered: %+v", logs)
	}
	if audits := restarted.Audits(10); len(audits) != 1 || audits[0].Action != "channel.put" {
		t.Fatalf("audits not recovered: %+v", audits)
	}

	if _, _, err := restarted.PutChannel(Channel{
		ID:               "ch_one",
		Name:             "One",
		UpstreamProtocol: "openai_chat",
		BaseURL:          "https://api.example.test/v1",
		AuthStyle:        "bearer",
		Enabled:          true,
	}, "", false); err != nil {
		t.Fatalf("PutChannel preserve key: %v", err)
	}
	if got, err := restarted.Snapshot().DecryptChannelKey("ch_one"); err != nil || got != channelKey {
		t.Fatalf("empty apiKey did not preserve secret: %q, %v", got, err)
	}
	if _, _, err := restarted.PutChannel(Channel{
		ID:               "ch_one",
		Name:             "One",
		UpstreamProtocol: "openai_chat",
		BaseURL:          "https://api.example.test/v1",
		AuthStyle:        "bearer",
		Enabled:          true,
	}, "", true); err != nil {
		t.Fatalf("PutChannel clear key: %v", err)
	}
	if restarted.Snapshot().HasKey("ch_one") {
		t.Fatalf("clearKey did not remove secret")
	}
	if _, err := restarted.Snapshot().DecryptChannelKey("ch_one"); err == nil {
		t.Fatalf("DecryptChannelKey succeeded after clearKey")
	}
}
