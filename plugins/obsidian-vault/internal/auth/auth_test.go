package auth

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestPresetsAndCapabilities(t *testing.T) {
	if len(AllCapabilities()) != 12 {
		t.Fatalf("expected 12 capabilities, got %d", len(AllCapabilities()))
	}
	presets := Presets()
	for _, name := range []string{PresetReadonlyAssistant, PresetEditorAgent, PresetVaultMaintainer, PresetAdmin} {
		caps, ok := presets[name]
		if !ok || len(caps) == 0 {
			t.Fatalf("missing preset %s", name)
		}
	}
	ro, _ := PresetCapabilities(PresetReadonlyAssistant)
	for _, c := range ro {
		if IsWriteCapability(c) {
			t.Fatalf("readonly preset should not include write capability %s", c)
		}
	}
}

func TestTokenStoreLifecycleSecurityAndPersistence(t *testing.T) {
	stateDir := t.TempDir()
	ts, err := NewTokenStore(stateDir)
	if err != nil {
		t.Fatal(err)
	}

	// 1. 创建密钥，返回明文一次，磁盘 0600 且仅落盘 SHA-256 hex
	rec, rawKey, err := ts.Create(CreateKeyRequest{
		Name:   "Cursor 只读助手",
		Preset: PresetReadonlyAssistant,
		VaultScopes: []VaultScope{
			{VaultID: "vlt_main", AllowedPrefixes: []string{"Projects/"}},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(rawKey, TokenPrefix) || len(rawKey) != len(TokenPrefix)+48 {
		t.Fatalf("unexpected raw key format: %q", rawKey)
	}
	if rec.KeyHash != "" {
		t.Fatal("Create must return redacted record without KeyHash")
	}

	filePath := filepath.Join(stateDir, apiKeysFileName)
	fi, err := os.Stat(filePath)
	if err != nil {
		t.Fatal(err)
	}
	if fi.Mode().Perm() != 0o600 {
		t.Fatalf("expected api_keys.json perm 0600, got %o", fi.Mode().Perm())
	}
	diskBytes, _ := os.ReadFile(filePath)
	if strings.Contains(string(diskBytes), rawKey) {
		t.Fatal("plaintext token must NEVER be persisted to disk")
	}
	if !strings.Contains(string(diskBytes), HashToken(rawKey)) {
		t.Fatal("SHA-256 hash should be persisted to disk")
	}

	// 2. 列表脱敏
	list := ts.List()
	if len(list) != 1 || list[0].KeyHash != "" {
		t.Fatalf("List must return redacted records: %+v", list)
	}

	// 3. Verify 更新 lastUsedAt 并持久化
	verified, err := ts.Verify(rawKey)
	if err != nil {
		t.Fatalf("Verify failed: %v", err)
	}
	if verified.ID != rec.ID || verified.LastUsedAt == nil || verified.KeyHash != "" {
		t.Fatalf("unexpected verified record: %+v", verified)
	}

	// 重新加载确认持久化生效
	ts2, err := NewTokenStore(stateDir)
	if err != nil {
		t.Fatal(err)
	}
	reloaded, ok := ts2.Get(rec.ID)
	if !ok || reloaded.LastUsedAt == nil {
		t.Fatalf("expected reloaded key with LastUsedAt, got %v %+v", ok, reloaded)
	}

	// 4. 禁用后校验失败
	if _, err := ts2.SetEnabled(rec.ID, false); err != nil {
		t.Fatal(err)
	}
	if _, err := ts2.Verify(rawKey); !errors.Is(err, ErrTokenDisabled) {
		t.Fatalf("expected ErrTokenDisabled, got %v", err)
	}
	if _, err := ts2.SetEnabled(rec.ID, true); err != nil {
		t.Fatal(err)
	}

	// 5. 轮换后旧密钥立即失效、新密钥有效
	_, rotatedKey, err := ts2.Rotate(rec.ID)
	if err != nil {
		t.Fatal(err)
	}
	if rotatedKey == rawKey {
		t.Fatal("rotated key must differ from old key")
	}
	if _, err := ts2.Verify(rawKey); !errors.Is(err, ErrTokenInvalid) {
		t.Fatalf("expected old key invalid after rotate, got %v", err)
	}
	if _, err := ts2.Verify(rotatedKey); err != nil {
		t.Fatalf("expected rotated key valid, got %v", err)
	}

	// 6. 过期时间生效
	past := time.Now().UTC().Add(-time.Minute)
	if _, err := ts2.Update(rec.ID, UpdateKeyRequest{ExpiresAt: &past}); err != nil {
		t.Fatal(err)
	}
	if _, err := ts2.Verify(rotatedKey); !errors.Is(err, ErrTokenExpired) {
		t.Fatalf("expected ErrTokenExpired, got %v", err)
	}

	// 7. 删除
	if !ts2.Delete(rec.ID) {
		t.Fatal("expected Delete to return true")
	}
	if len(ts2.List()) != 0 {
		t.Fatal("expected empty store after Delete")
	}
}

func TestAuthorizerFailClosedAndDenyOverridesMatrix(t *testing.T) {
	now := time.Date(2027, 1, 2, 12, 0, 0, 0, time.UTC)
	az := &Authorizer{now: func() time.Time { return now }}

	future := now.Add(time.Hour)
	past := now.Add(-time.Minute)

	baseKey := &ApiKeyRecord{
		ID:           "obs_key_1",
		IsEnabled:    true,
		Channels:     []string{ChannelREST, ChannelMCP},
		Capabilities: []string{CapVaultRead, CapNoteRead, CapNoteWrite, CapMcpInvoke},
		AllowedTools: []string{"obsidian_read_*", "obsidian_patch_note"},
		IPAllowlist:  []string{"10.126.1.0/24", "127.0.0.1/32"},
		ExpiresAt:    &future,
		VaultScopes: []VaultScope{
			{
				VaultID:          "vlt_a",
				AllowedPrefixes:  []string{"Projects/LWT/", "Architecture/"},
				DeniedPrefixes:   []string{"Projects/LWT/Secrets/"},
				ReadOnlyOverride: true,
			},
			{
				VaultID:         "vlt_b",
				AllowedPrefixes: []string{"Drafts/"},
				DeniedPrefixes:  []string{"Drafts/Private/"},
			},
		},
	}

	// 1. 合法读请求（REST + IP 命中 CIDR + 允许前缀）
	d := az.Authorize(baseKey, AuthRequest{
		Channel:    ChannelREST,
		ClientIP:   "10.126.1.70:54321",
		Capability: CapNoteRead,
		VaultID:    "vlt_a",
		Path:       "Projects/LWT/design.md",
	})
	if !d.Allowed {
		t.Fatalf("expected allow, got %+v", d)
	}

	// 2. Deny-Overrides：命中的 deniedPrefixes 恒优先于 allowedPrefixes
	d = az.Authorize(baseKey, AuthRequest{
		Channel:    ChannelREST,
		ClientIP:   "10.126.1.70",
		Capability: CapNoteRead,
		VaultID:    "vlt_a",
		Path:       "Projects/LWT/Secrets/key.md",
	})
	if d.Allowed || d.Code != "prefix_denied" {
		t.Fatalf("expected prefix_denied, got %+v", d)
	}

	// 3. 超出 allowedPrefixes 拒绝
	d = az.Authorize(baseKey, AuthRequest{
		Channel:    ChannelREST,
		ClientIP:   "10.126.1.70",
		Capability: CapNoteRead,
		VaultID:    "vlt_a",
		Path:       "Other/doc.md",
	})
	if d.Allowed || d.Code != "prefix_not_allowed" {
		t.Fatalf("expected prefix_not_allowed, got %+v", d)
	}

	// 4. readOnlyOverride=true：同 Token 对 vlt_a 禁写，对 vlt_b 可写
	d = az.Authorize(baseKey, AuthRequest{
		Channel:    ChannelREST,
		ClientIP:   "127.0.0.1",
		Capability: CapNoteWrite,
		VaultID:    "vlt_a",
		Path:       "Projects/LWT/design.md",
	})
	if d.Allowed || d.Code != "readonly_override" {
		t.Fatalf("expected readonly_override on vlt_a, got %+v", d)
	}
	d = az.Authorize(baseKey, AuthRequest{
		Channel:    ChannelREST,
		ClientIP:   "127.0.0.1",
		Capability: CapNoteWrite,
		VaultID:    "vlt_b",
		Path:       "Drafts/note.md",
	})
	if !d.Allowed {
		t.Fatalf("expected write allow on vlt_b, got %+v", d)
	}

	// 5. 未授权 Vault 拒绝
	d = az.Authorize(baseKey, AuthRequest{
		Channel:    ChannelREST,
		ClientIP:   "127.0.0.1",
		Capability: CapNoteRead,
		VaultID:    "vlt_unknown",
		Path:       "a.md",
	})
	if d.Allowed || d.Code != "vault_denied" {
		t.Fatalf("expected vault_denied, got %+v", d)
	}

	// 6. Fail-Closed：allowAllVaults=false 且 vaultScopes 为空拒绝一切 Vault 访问
	emptyScopeKey := *baseKey
	emptyScopeKey.VaultScopes = nil
	d = az.Authorize(&emptyScopeKey, AuthRequest{
		Channel:    ChannelREST,
		ClientIP:   "127.0.0.1",
		Capability: CapNoteRead,
		VaultID:    "vlt_a",
		Path:       "a.md",
	})
	if d.Allowed || d.Code != "vault_denied" {
		t.Fatalf("expected fail-closed vault_denied, got %+v", d)
	}

	// 7. IP 白名单拒绝
	d = az.Authorize(baseKey, AuthRequest{
		Channel:    ChannelREST,
		ClientIP:   "192.168.1.5",
		Capability: CapNoteRead,
		VaultID:    "vlt_a",
		Path:       "Projects/LWT/design.md",
	})
	if d.Allowed || d.Code != "ip_denied" {
		t.Fatalf("expected ip_denied, got %+v", d)
	}

	// 8. 通道与 MCP 工具白名单校验
	restOnly := *baseKey
	restOnly.Channels = []string{ChannelREST}
	d = az.Authorize(&restOnly, AuthRequest{
		Channel:    ChannelMCP,
		ClientIP:   "127.0.0.1",
		Capability: CapNoteRead,
		VaultID:    "vlt_a",
		Path:       "Projects/LWT/design.md",
	})
	if d.Allowed || d.Code != "channel_denied" {
		t.Fatalf("expected channel_denied, got %+v", d)
	}
	d = az.Authorize(baseKey, AuthRequest{
		Channel:    ChannelMCP,
		ClientIP:   "127.0.0.1",
		Capability: CapNoteRead,
		ToolName:   "obsidian_trash_note",
		VaultID:    "vlt_a",
		Path:       "Projects/LWT/design.md",
	})
	if d.Allowed || d.Code != "tool_denied" {
		t.Fatalf("expected tool_denied, got %+v", d)
	}

	// 9. 系统强制隐式拒绝路径：即便 admin + AllowAllVaults=true 亦必须拒绝
	adminKey := &ApiKeyRecord{
		ID:             "obs_admin",
		IsEnabled:      true,
		Channels:       []string{ChannelREST, ChannelMCP},
		Capabilities:   AllCapabilities(),
		AllowAllVaults: true,
		AllowedTools:   []string{"*"},
	}
	for _, sysPath := range []string{".obsidian/app.json", ".git/HEAD", ".lwt-binding.json", "sub/.lwt-binding.json"} {
		d = az.Authorize(adminKey, AuthRequest{
			Channel:    ChannelREST,
			Capability: CapNoteRead,
			VaultID:    "vlt_any",
			Path:       sysPath,
		})
		if d.Allowed || d.Code != "system_path_denied" {
			t.Fatalf("expected system_path_denied for %q, got %+v", sysPath, d)
		}
	}

	// 10. 路径穿越与双重编码穿越
	for _, badPath := range []string{"../etc/passwd", "Projects/%2e%2e/secret.md", "Projects/%252e%252e/secret.md"} {
		d = az.Authorize(adminKey, AuthRequest{
			Channel:    ChannelREST,
			Capability: CapNoteRead,
			VaultID:    "vlt_any",
			Path:       badPath,
		})
		if d.Allowed || d.Code != "path_invalid" {
			t.Fatalf("expected path_invalid for %q, got %+v", badPath, d)
		}
	}

	// 11. 禁用与过期
	disabledKey := *baseKey
	disabledKey.IsEnabled = false
	if d := az.Authorize(&disabledKey, AuthRequest{Channel: ChannelREST, ClientIP: "127.0.0.1", Capability: CapVaultRead}); d.Allowed || d.Code != "token_disabled" {
		t.Fatalf("expected token_disabled, got %+v", d)
	}
	expiredKey := *baseKey
	expiredKey.ExpiresAt = &past
	if d := az.Authorize(&expiredKey, AuthRequest{Channel: ChannelREST, ClientIP: "127.0.0.1", Capability: CapVaultRead}); d.Allowed || d.Code != "token_expired" {
		t.Fatalf("expected token_expired, got %+v", d)
	}

	// 12. FilterPath 一致性
	if !az.FilterPath(baseKey, "vlt_a", "Projects/LWT/ok.md") {
		t.Fatal("expected FilterPath allow")
	}
	if az.FilterPath(baseKey, "vlt_a", "Projects/LWT/Secrets/x.md") || az.FilterPath(baseKey, "vlt_a", ".obsidian/app.json") {
		t.Fatal("expected FilterPath deny")
	}
}

func TestRateLimiterSlidingWindowAndWriteQuota(t *testing.T) {
	cur := time.Date(2027, 1, 2, 12, 0, 0, 0, time.UTC)
	rl := NewRateLimiter()
	rl.now = func() time.Time { return cur }

	cfg := RateLimitConfig{
		RequestsPerMinute: 4,
		WritesPerMinute:   2,
	}

	// 2 次写请求放行（同时消耗 2 次总配额和 2 次写配额）
	for i := 0; i < 2; i++ {
		if ok, _ := rl.Allow("tok_1", cfg, true); !ok {
			t.Fatalf("write #%d should be allowed", i+1)
		}
	}
	// 第 3 次写请求被写配额拒绝，且不应消耗总读配额
	if ok, retry := rl.Allow("tok_1", cfg, true); ok || retry <= 0 {
		t.Fatalf("3rd write should be denied with retry > 0, got ok=%v retry=%v", ok, retry)
	}
	// 剩余 2 次读请求仍应放行
	for i := 0; i < 2; i++ {
		if ok, _ := rl.Allow("tok_1", cfg, false); !ok {
			t.Fatalf("read #%d should still be allowed", i+1)
		}
	}
	// 第 5 次请求（读）超出总配额拒绝
	if ok, _ := rl.Allow("tok_1", cfg, false); ok {
		t.Fatal("expected total RPM limit exceeded")
	}

	// 独立 Token 不受影响
	if ok, _ := rl.Allow("tok_2", cfg, true); !ok {
		t.Fatal("tok_2 should have independent quota")
	}

	// 推进 61 秒后窗口滑动恢复
	cur = cur.Add(61 * time.Second)
	if ok, _ := rl.Allow("tok_1", cfg, true); !ok {
		t.Fatal("expected quota recovered after window elapsed")
	}

	// 并发竞态测试
	var wg sync.WaitGroup
	for i := 0; i < 20; i++ {
		wg.Add(1)
		go func(n int) {
			defer wg.Done()
			rl.Allow("tok_race", RateLimitConfig{RequestsPerMinute: 100, WritesPerMinute: 50}, n%2 == 0)
		}(i)
	}
	wg.Wait()
}

func TestAuditLoggerRotationRedactionAndQuery(t *testing.T) {
	stateDir := t.TempDir()
	// 设置极小阈值（300 字节）验证轮转及最多保留 5 份历史文件
	logger, err := NewAuditLoggerWithConfig(stateDir, 300, 5)
	if err != nil {
		t.Fatal(err)
	}

	secretToken := "lwt_obs_0123456789abcdef0123456789abcdef0123456789abcdef"
	for i := 0; i < 30; i++ {
		outcome := "allow"
		if i%3 == 0 {
			outcome = "deny"
		}
		err := logger.Log(AuditEntry{
			RequestID:  fmt.Sprintf("req-%02d", i),
			Channel:    ChannelREST,
			TokenID:    fmt.Sprintf("tok_%d", i%2),
			ClientIP:   "10.126.1.70",
			Action:     "note:write",
			VaultID:    "vlt_main",
			Path:       fmt.Sprintf("Projects/doc-%02d.md", i),
			Outcome:    outcome,
			Reason:     "attempted with " + secretToken,
			HTTPStatus: 200,
			LatencyMs:  5,
		})
		if err != nil {
			t.Fatal(err)
		}
	}

	// 验证轮转文件保留最多 5 份（.1 .. .5 存在，.6 不存在）
	if _, err := os.Stat(filepath.Join(stateDir, "audit.jsonl.1")); err != nil {
		t.Fatalf("expected audit.jsonl.1 after rotation: %v", err)
	}
	if _, err := os.Stat(filepath.Join(stateDir, "audit.jsonl.6")); !os.IsNotExist(err) {
		t.Fatalf("expected audit.jsonl.6 not to exist (max 5 backups)")
	}

	// 验证所有文件中均不含明文 Token
	matches, _ := filepath.Glob(filepath.Join(stateDir, "audit.jsonl*"))
	for _, fp := range matches {
		b, err := os.ReadFile(fp)
		if err != nil {
			t.Fatal(err)
		}
		if strings.Contains(string(b), secretToken) {
			t.Fatalf("plaintext token leaked into %s", fp)
		}
	}

	// 验证按条件倒序查询（最新优先）
	res, err := logger.Query(AuditQuery{
		TokenID: "tok_0",
		Outcome: "deny",
		Limit:   5,
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(res) == 0 {
		t.Fatal("expected matching audit entries")
	}
	for _, e := range res {
		if e.TokenID != "tok_0" || e.Outcome != "deny" {
			t.Fatalf("unexpected entry returned: %+v", e)
		}
		if strings.Contains(e.Reason, secretToken) || !strings.Contains(e.Reason, "[REDACTED_TOKEN]") {
			t.Fatalf("expected redacted reason, got %q", e.Reason)
		}
	}
}
