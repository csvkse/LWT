package auth

import (
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"lwt/obsidian-vault/internal/security"
)

const (
	apiKeysFileName   = "api_keys.json"
	TokenPrefix       = "lwt_obs_"
	tokenRandomBytes  = 24 // 192-bit 熵
	keyPrefixDispLen  = 12 // e.g. "lwt_obs_a9f3"
	defaultReqPerMin  = 120
	defaultWrtPerMin  = 20
	defaultMaxPayload = 2 * 1024 * 1024
)

var (
	ErrTokenNotFound = errors.New("api key not found")
	ErrTokenInvalid  = errors.New("invalid api key")
	ErrTokenDisabled = errors.New("api key is disabled")
	ErrTokenExpired  = errors.New("api key is expired")
)

// TokenStore 负责 API Key 的安全生成、SHA-256 哈希落盘（0600）、CRUD、轮换与恒定时间校验。
type TokenStore struct {
	mu               sync.RWMutex
	filePath         string
	keys             map[string]*ApiKeyRecord // id -> record (contains KeyHash)
	now              func() time.Time
	lastUsedDebounce time.Duration
	lastPersistedUse map[string]time.Time
}

// NewTokenStore 初始化并加载 {stateDir}/api_keys.json。
func NewTokenStore(stateDir string) (*TokenStore, error) {
	if err := os.MkdirAll(stateDir, 0o755); err != nil {
		return nil, err
	}
	ts := &TokenStore{
		filePath:         filepath.Join(stateDir, apiKeysFileName),
		keys:             make(map[string]*ApiKeyRecord),
		now:              func() time.Time { return time.Now().UTC() },
		lastUsedDebounce: time.Minute,
		lastPersistedUse: make(map[string]time.Time),
	}
	if err := ts.load(); err != nil {
		return nil, err
	}
	return ts, nil
}

func (s *TokenStore) load() error {
	raw, err := os.ReadFile(s.filePath)
	if err != nil {
		if os.IsNotExist(err) {
			return nil
		}
		return err
	}
	var list []ApiKeyRecord
	if err := json.Unmarshal(raw, &list); err != nil {
		return fmt.Errorf("failed to parse %s: %w", apiKeysFileName, err)
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	for i := range list {
		rec := list[i]
		if rec.ID == "" {
			continue
		}
		cp := rec
		s.keys[rec.ID] = &cp
	}
	return nil
}

func (s *TokenStore) persistLocked() error {
	list := make([]ApiKeyRecord, 0, len(s.keys))
	for _, rec := range s.keys {
		list = append(list, *rec)
	}
	sort.Slice(list, func(i, j int) bool {
		return list[i].CreatedAt.After(list[j].CreatedAt)
	})
	data, err := json.MarshalIndent(list, "", "  ")
	if err != nil {
		return err
	}
	if err := security.WriteFileAtomic(s.filePath, data, 0o600); err != nil {
		return err
	}
	return os.Chmod(s.filePath, 0o600)
}

// Create 创建新密钥，返回脱敏后的记录与仅展示一次的明文 Token（lwt_obs_<random>）。
func (s *TokenStore) Create(req CreateKeyRequest) (ApiKeyRecord, string, error) {
	name := strings.TrimSpace(req.Name)
	if name == "" {
		return ApiKeyRecord{}, "", errors.New("api key name is required")
	}

	rawKey, err := generateRawToken()
	if err != nil {
		return ApiKeyRecord{}, "", err
	}
	id, err := generateKeyID()
	if err != nil {
		return ApiKeyRecord{}, "", err
	}

	caps := normalizeCapabilities(req.Capabilities)
	if len(caps) == 0 && req.Preset != "" {
		if presetCaps, ok := PresetCapabilities(req.Preset); ok {
			caps = presetCaps
		} else {
			return ApiKeyRecord{}, "", fmt.Errorf("unknown preset: %s", req.Preset)
		}
	}

	channels := normalizeChannels(req.Channels)
	if len(channels) == 0 {
		channels = []string{ChannelREST, ChannelMCP}
	}

	allowedTools := req.AllowedTools
	if len(allowedTools) == 0 {
		allowedTools = []string{"*"}
	}

	rl := req.RateLimit
	if rl.RequestsPerMinute <= 0 {
		rl.RequestsPerMinute = defaultReqPerMin
	}
	if rl.WritesPerMinute <= 0 {
		rl.WritesPerMinute = defaultWrtPerMin
	}
	if rl.MaxPayloadBytes <= 0 {
		rl.MaxPayloadBytes = defaultMaxPayload
	}

	enabled := true
	if req.IsEnabled != nil {
		enabled = *req.IsEnabled
	}

	now := s.now()
	rec := &ApiKeyRecord{
		ID:             id,
		Name:           name,
		KeyPrefix:      rawKey[:keyPrefixDispLen],
		KeyHash:        HashToken(rawKey),
		IsEnabled:      enabled,
		Preset:         req.Preset,
		Channels:       channels,
		Capabilities:   caps,
		AllowAllVaults: req.AllowAllVaults,
		VaultScopes:    cloneVaultScopes(req.VaultScopes),
		AllowedTools:   append([]string(nil), allowedTools...),
		RateLimit:      rl,
		IPAllowlist:    append([]string(nil), req.IPAllowlist...),
		CreatedAt:      now,
		UpdatedAt:      now,
		ExpiresAt:      cloneTimePtr(req.ExpiresAt),
	}

	s.mu.Lock()
	s.keys[rec.ID] = rec
	err = s.persistLocked()
	if err != nil {
		delete(s.keys, rec.ID)
		s.mu.Unlock()
		return ApiKeyRecord{}, "", err
	}
	redacted := rec.Redacted()
	s.mu.Unlock()

	return redacted, rawKey, nil
}

// List 返回全部密钥的脱敏副本（不含 KeyHash），按创建时间倒序。
func (s *TokenStore) List() []ApiKeyRecord {
	s.mu.RLock()
	defer s.mu.RUnlock()
	out := make([]ApiKeyRecord, 0, len(s.keys))
	for _, rec := range s.keys {
		out = append(out, rec.Redacted())
	}
	sort.Slice(out, func(i, j int) bool {
		return out[i].CreatedAt.After(out[j].CreatedAt)
	})
	return out
}

// Get 按 ID 返回脱敏副本。
func (s *TokenStore) Get(id string) (ApiKeyRecord, bool) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	rec, ok := s.keys[id]
	if !ok {
		return ApiKeyRecord{}, false
	}
	return rec.Redacted(), true
}

// Update 更新密钥元数据与权限配置。
func (s *TokenStore) Update(id string, req UpdateKeyRequest) (ApiKeyRecord, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	rec, ok := s.keys[id]
	if !ok {
		return ApiKeyRecord{}, ErrTokenNotFound
	}
	backup := *rec

	if req.Name != nil {
		trimmed := strings.TrimSpace(*req.Name)
		if trimmed == "" {
			return ApiKeyRecord{}, errors.New("api key name cannot be empty")
		}
		rec.Name = trimmed
	}
	if req.Preset != nil {
		rec.Preset = *req.Preset
	}
	if req.Channels != nil {
		rec.Channels = normalizeChannels(req.Channels)
	}
	if req.Capabilities != nil {
		rec.Capabilities = normalizeCapabilities(req.Capabilities)
	} else if req.Preset != nil && *req.Preset != "" {
		if presetCaps, ok := PresetCapabilities(*req.Preset); ok {
			rec.Capabilities = presetCaps
		}
	}
	if req.AllowAllVaults != nil {
		rec.AllowAllVaults = *req.AllowAllVaults
	}
	if req.VaultScopes != nil {
		rec.VaultScopes = cloneVaultScopes(req.VaultScopes)
	}
	if req.AllowedTools != nil {
		rec.AllowedTools = append([]string(nil), req.AllowedTools...)
	}
	if req.RateLimit != nil {
		rec.RateLimit = *req.RateLimit
	}
	if req.IPAllowlist != nil {
		rec.IPAllowlist = append([]string(nil), req.IPAllowlist...)
	}
	if req.ClearExpiresAt {
		rec.ExpiresAt = nil
	} else if req.ExpiresAt != nil {
		rec.ExpiresAt = cloneTimePtr(req.ExpiresAt)
	}
	if req.IsEnabled != nil {
		rec.IsEnabled = *req.IsEnabled
	}
	rec.UpdatedAt = s.now()

	if err := s.persistLocked(); err != nil {
		*rec = backup
		return ApiKeyRecord{}, err
	}
	return rec.Redacted(), nil
}

// SetEnabled 启用或禁用指定密钥。
func (s *TokenStore) SetEnabled(id string, enabled bool) (ApiKeyRecord, error) {
	return s.Update(id, UpdateKeyRequest{IsEnabled: &enabled})
}

// Rotate 轮换密钥（立即作废旧哈希），返回更新后的脱敏记录与新明文 Token。
func (s *TokenStore) Rotate(id string) (ApiKeyRecord, string, error) {
	rawKey, err := generateRawToken()
	if err != nil {
		return ApiKeyRecord{}, "", err
	}

	s.mu.Lock()
	defer s.mu.Unlock()
	rec, ok := s.keys[id]
	if !ok {
		return ApiKeyRecord{}, "", ErrTokenNotFound
	}
	backup := *rec
	rec.KeyPrefix = rawKey[:keyPrefixDispLen]
	rec.KeyHash = HashToken(rawKey)
	rec.UpdatedAt = s.now()

	if err := s.persistLocked(); err != nil {
		*rec = backup
		return ApiKeyRecord{}, "", err
	}
	return rec.Redacted(), rawKey, nil
}

// Delete 删除指定密钥。
func (s *TokenStore) Delete(id string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if _, ok := s.keys[id]; !ok {
		return false
	}
	delete(s.keys, id)
	delete(s.lastPersistedUse, id)
	_ = s.persistLocked()
	return true
}

// Verify 按明文 Token 执行恒定时间哈希校验；校验通过后更新 lastUsedAt 并按防抖策略落盘。
func (s *TokenStore) Verify(rawToken string) (ApiKeyRecord, error) {
	rawToken = strings.TrimSpace(rawToken)
	if !strings.HasPrefix(rawToken, TokenPrefix) || len(rawToken) <= len(TokenPrefix) {
		return ApiKeyRecord{}, ErrTokenInvalid
	}
	candidateHash := []byte(HashToken(rawToken))

	s.mu.Lock()
	defer s.mu.Unlock()

	var matched *ApiKeyRecord
	for _, rec := range s.keys {
		if len(rec.KeyHash) == len(candidateHash) &&
			subtle.ConstantTimeCompare([]byte(rec.KeyHash), candidateHash) == 1 {
			matched = rec
		}
	}
	if matched == nil {
		return ApiKeyRecord{}, ErrTokenInvalid
	}
	if !matched.IsEnabled {
		return matched.Redacted(), ErrTokenDisabled
	}
	now := s.now()
	if matched.ExpiresAt != nil && !now.Before(*matched.ExpiresAt) {
		return matched.Redacted(), ErrTokenExpired
	}

	matched.LastUsedAt = &now
	lastPersist, hasPersisted := s.lastPersistedUse[matched.ID]
	if !hasPersisted || now.Sub(lastPersist) >= s.lastUsedDebounce {
		s.lastPersistedUse[matched.ID] = now
		_ = s.persistLocked()
	}
	return matched.Redacted(), nil
}

// HashToken 计算明文 Token 的 SHA-256 小写十六进制摘要。
func HashToken(rawToken string) string {
	sum := sha256.Sum256([]byte(rawToken))
	return hex.EncodeToString(sum[:])
}

func generateRawToken() (string, error) {
	b := make([]byte, tokenRandomBytes)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	return TokenPrefix + hex.EncodeToString(b), nil
}

func generateKeyID() (string, error) {
	b := make([]byte, 6)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	return "obs_key_" + hex.EncodeToString(b), nil
}

func normalizeCapabilities(list []string) []string {
	seen := make(map[string]bool, len(list))
	out := make([]string, 0, len(list))
	for _, c := range list {
		c = strings.TrimSpace(c)
		if c == "" || seen[c] || !IsValidCapability(c) {
			continue
		}
		seen[c] = true
		out = append(out, c)
	}
	return out
}

func normalizeChannels(list []string) []string {
	seen := make(map[string]bool, len(list))
	out := make([]string, 0, len(list))
	for _, ch := range list {
		ch = strings.ToLower(strings.TrimSpace(ch))
		if (ch != ChannelREST && ch != ChannelMCP) || seen[ch] {
			continue
		}
		seen[ch] = true
		out = append(out, ch)
	}
	return out
}

func cloneVaultScopes(scopes []VaultScope) []VaultScope {
	if scopes == nil {
		return nil
	}
	out := make([]VaultScope, len(scopes))
	for i, sc := range scopes {
		out[i] = VaultScope{
			VaultID:          strings.TrimSpace(sc.VaultID),
			AllowedPrefixes:  append([]string(nil), sc.AllowedPrefixes...),
			DeniedPrefixes:   append([]string(nil), sc.DeniedPrefixes...),
			ReadOnlyOverride: sc.ReadOnlyOverride,
		}
	}
	return out
}

func cloneTimePtr(t *time.Time) *time.Time {
	if t == nil {
		return nil
	}
	cp := t.UTC()
	return &cp
}
