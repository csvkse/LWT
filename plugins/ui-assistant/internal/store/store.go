package store

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"unicode/utf8"

	"linuxwebtool.local/ui-assistant/internal/netguard"
	"linuxwebtool.local/ui-assistant/internal/policy"
	"linuxwebtool.local/ui-assistant/internal/vault"
)

const (
	configFileName = "config.json"
	modelKeyName   = "model-secret"

	// ModelBackupSecretName is the vault entry holding the pre-takeover model snapshot.
	ModelBackupSecretName = "agents-hub-model-backup"
	// ManagedByAgentsHub marks config ownership by the agents-hub integration.
	ManagedByAgentsHub = "agents-hub"
)

var (
	// ErrUnsupportedProvider is returned when a model apply requests a non openai-compatible provider.
	ErrUnsupportedProvider = errors.New("provider must be openai-compatible")
	// ErrInvalidConfig wraps configuration validation failures.
	ErrInvalidConfig = errors.New("invalid config")
	// ErrBackupFailed is returned when the pre-takeover snapshot cannot be written.
	ErrBackupFailed = errors.New("backup failed")
	// ErrStoreFailed is returned when persisting config or secrets fails.
	ErrStoreFailed = errors.New("store failed")
)

// Config is the persisted non-secret plugin configuration.
type Config struct {
	Provider                string      `json:"provider"`
	BaseURL                 string      `json:"baseUrl"`
	Model                   string      `json:"model"`
	Temperature             float64     `json:"temperature"`
	MaxOutputTokens         int         `json:"maxOutputTokens"`
	TopP                    float64     `json:"topP"`
	ReasoningEffort         string      `json:"reasoningEffort"`
	CustomSystemPrompt      string      `json:"customSystemPrompt"`
	AllowR3                 bool        `json:"allowR3"`
	AllowAutoApprove        bool        `json:"allowAutoApprove"`
	AllowLoopbackUpstream   bool        `json:"allowLoopbackUpstream"`
	DisabledToolGroups      []string    `json:"disabledToolGroups"`
	MaxSteps                int         `json:"maxSteps"`
	RequestTimeoutSec       int         `json:"requestTimeoutSec"`
	ToolTimeoutSec          int         `json:"toolTimeoutSec"`
	ApprovalTimeoutSec      int         `json:"approvalTimeoutSec"`
	MaxRetries              int         `json:"maxRetries"`
	ToolResultMaxBytes      int         `json:"toolResultMaxBytes"`
	ContextWindow           int         `json:"contextWindow"`
	AutoCompactEnabled      bool        `json:"autoCompactEnabled"`
	AutoCompactThresholdPct int         `json:"autoCompactThresholdPct"`
	CompactKeepRecentTurns  int         `json:"compactKeepRecentTurns"`
	DisableMicroCompact     bool        `json:"disableMicroCompact"`
	CompactStrategy         string      `json:"compactStrategy"`
	SessionIdleTTLMin       int         `json:"sessionIdleTtlMin"`
	DefaultMode             policy.Mode `json:"defaultMode"`
	ManagedBy               string      `json:"managedBy,omitempty"`
	ModelRevision           string      `json:"modelRevision,omitempty"`
}

// ConfigView is returned to browsers; the API key is never included.
type ConfigView struct {
	Config
	HasKey bool `json:"hasKey"`
}

// ConfigUpdate carries optional partial updates.
type ConfigUpdate struct {
	Provider                *string      `json:"provider"`
	BaseURL                 *string      `json:"baseUrl"`
	Model                   *string      `json:"model"`
	Temperature             *float64     `json:"temperature"`
	MaxOutputTokens         *int         `json:"maxOutputTokens"`
	TopP                    *float64     `json:"topP"`
	ReasoningEffort         *string      `json:"reasoningEffort"`
	CustomSystemPrompt      *string      `json:"customSystemPrompt"`
	AllowR3                 *bool        `json:"allowR3"`
	AllowAutoApprove        *bool        `json:"allowAutoApprove"`
	AllowLoopbackUpstream   *bool        `json:"allowLoopbackUpstream"`
	DisabledToolGroups      *[]string    `json:"disabledToolGroups"`
	MaxSteps                *int         `json:"maxSteps"`
	RequestTimeoutSec       *int         `json:"requestTimeoutSec"`
	ToolTimeoutSec          *int         `json:"toolTimeoutSec"`
	ApprovalTimeoutSec      *int         `json:"approvalTimeoutSec"`
	MaxRetries              *int         `json:"maxRetries"`
	ToolResultMaxBytes      *int         `json:"toolResultMaxBytes"`
	ContextWindow           *int         `json:"contextWindow"`
	AutoCompactEnabled      *bool        `json:"autoCompactEnabled"`
	AutoCompactThresholdPct *int         `json:"autoCompactThresholdPct"`
	CompactKeepRecentTurns  *int         `json:"compactKeepRecentTurns"`
	DisableMicroCompact     *bool        `json:"disableMicroCompact"`
	CompactStrategy         *string      `json:"compactStrategy"`
	SessionIdleTTLMin       *int         `json:"sessionIdleTtlMin"`
	DefaultMode             *policy.Mode `json:"defaultMode"`
}

// DefaultConfig returns backward-compatible safe defaults for all agent settings.
func DefaultConfig() Config {
	return Config{
		Provider:                "openai-compatible",
		BaseURL:                 "http://127.0.0.1:18096/v1",
		Model:                   "example-model",
		Temperature:             0.2,
		MaxOutputTokens:         4096,
		TopP:                    1.0,
		ReasoningEffort:         "off",
		CustomSystemPrompt:      "",
		AllowR3:                 false,
		AllowAutoApprove:        true,
		AllowLoopbackUpstream:   true,
		DisabledToolGroups:      []string{},
		MaxSteps:                25,
		RequestTimeoutSec:       60,
		ToolTimeoutSec:          30,
		ApprovalTimeoutSec:      120,
		MaxRetries:              1,
		ToolResultMaxBytes:      8192,
		ContextWindow:           128000,
		AutoCompactEnabled:      true,
		AutoCompactThresholdPct: 75,
		CompactKeepRecentTurns:  4,
		CompactStrategy:         "llm_summary",
		SessionIdleTTLMin:       60,
		DefaultMode:             policy.ModeReadOnly,
	}
}

// Validate checks ranges and SSRF policy for the model endpoint.
func (c Config) Validate() error {
	if c.Provider != "openai-compatible" {
		return errors.New("provider must be openai-compatible")
	}
	if _, err := netguard.ValidateBaseURL(c.BaseURL, c.AllowLoopbackUpstream); err != nil {
		return fmt.Errorf("baseUrl: %w", err)
	}
	if strings.TrimSpace(c.Model) == "" || len(c.Model) > 200 {
		return errors.New("model must be non-empty and <= 200 chars")
	}
	for _, r := range c.Model {
		if r < 0x20 || r == 0x7f {
			return errors.New("model contains control characters")
		}
	}
	if c.Temperature < 0 || c.Temperature > 2 {
		return errors.New("temperature must be between 0 and 2")
	}
	if c.MaxSteps < 1 || c.MaxSteps > 50 {
		return errors.New("maxSteps must be between 1 and 50")
	}
	if c.RequestTimeoutSec < 1 || c.RequestTimeoutSec > 300 {
		return errors.New("requestTimeoutSec must be between 1 and 300")
	}
	if c.ApprovalTimeoutSec < 1 || c.ApprovalTimeoutSec > 3600 {
		return errors.New("approvalTimeoutSec must be between 1 and 3600")
	}
	if !policy.ValidMode(c.DefaultMode) {
		return errors.New("defaultMode must be read_only, read_write or auto_approve")
	}
	if c.MaxOutputTokens < 0 || c.MaxOutputTokens > 65536 {
		return errors.New("maxOutputTokens must be between 0 and 65536")
	}
	if c.TopP < 0 || c.TopP > 1 {
		return errors.New("topP must be between 0 and 1")
	}
	switch c.ReasoningEffort {
	case "off", "low", "medium", "high":
	default:
		return errors.New("reasoningEffort must be off, low, medium or high")
	}
	if utf8.RuneCountInString(c.CustomSystemPrompt) > 4000 {
		return errors.New("customSystemPrompt must be <= 4000 characters")
	}
	if c.ToolTimeoutSec < 1 || c.ToolTimeoutSec > 300 {
		return errors.New("toolTimeoutSec must be between 1 and 300")
	}
	if c.MaxRetries < 0 || c.MaxRetries > 3 {
		return errors.New("maxRetries must be between 0 and 3")
	}
	if c.ToolResultMaxBytes < 1024 || c.ToolResultMaxBytes > 262144 {
		return errors.New("toolResultMaxBytes must be between 1024 and 262144")
	}
	if c.ContextWindow < 4096 || c.ContextWindow > 2000000 {
		return errors.New("contextWindow must be between 4096 and 2000000")
	}
	if c.AutoCompactThresholdPct < 50 || c.AutoCompactThresholdPct > 95 {
		return errors.New("autoCompactThresholdPct must be between 50 and 95")
	}
	if c.CompactKeepRecentTurns < 0 || c.CompactKeepRecentTurns > 20 {
		return errors.New("compactKeepRecentTurns must be between 0 and 20")
	}
	if c.CompactStrategy != "llm_summary" && c.CompactStrategy != "trim" {
		return errors.New("compactStrategy must be llm_summary or trim")
	}
	if c.SessionIdleTTLMin < 1 || c.SessionIdleTTLMin > 1440 {
		return errors.New("sessionIdleTtlMin must be between 1 and 1440")
	}
	if !c.AllowAutoApprove && c.DefaultMode == policy.ModeAutoApprove {
		return errors.New("defaultMode auto_approve requires allowAutoApprove=true")
	}
	if len(c.DisabledToolGroups) > 64 {
		return errors.New("disabledToolGroups must contain at most 64 entries")
	}
	for _, g := range c.DisabledToolGroups {
		switch normalizeGroup(g) {
		case "ui", "api", "mcp":
		default:
			return errors.New("disabledToolGroups only supports ui, api, mcp")
		}
	}
	return nil
}

func normalizeGroup(g string) string {
	return strings.ToLower(strings.TrimSpace(g))
}

func normalizeGroups(in []string) []string {
	out := make([]string, 0, len(in))
	seen := map[string]bool{}
	for _, g := range in {
		n := normalizeGroup(g)
		if n == "" || seen[n] {
			continue
		}
		seen[n] = true
		out = append(out, n)
	}
	return out
}

func cloneConfig(c Config) Config {
	cp := c
	cp.DisabledToolGroups = append([]string{}, c.DisabledToolGroups...)
	return cp
}

// IsToolGroupDisabled reports whether a tool source group (ui/api/mcp) is disabled.
func (c Config) IsToolGroupDisabled(group string) bool {
	group = normalizeGroup(group)
	for _, g := range c.DisabledToolGroups {
		if normalizeGroup(g) == group {
			return true
		}
	}
	return false
}

// Store owns config persistence and the encrypted model API key.
type Store struct {
	mu    sync.RWMutex
	dir   string
	path  string
	cfg   Config
	vault *vault.Vault
}

// Open loads config (or defaults) and opens the vault.
func Open(dir string) (*Store, error) {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, fmt.Errorf("create state dir: %w", err)
	}
	v, err := vault.Open(dir)
	if err != nil {
		return nil, err
	}
	s := &Store{dir: dir, path: filepath.Join(dir, configFileName), cfg: DefaultConfig(), vault: v}
	data, err := os.ReadFile(s.path)
	if errors.Is(err, os.ErrNotExist) {
		return s, nil
	}
	if err != nil {
		return nil, fmt.Errorf("read config: %w", err)
	}
	cfg := DefaultConfig()
	if err := json.Unmarshal(data, &cfg); err != nil {
		return nil, fmt.Errorf("parse config: %w", err)
	}
	cfg.DisabledToolGroups = normalizeGroups(cfg.DisabledToolGroups)
	if err := cfg.Validate(); err != nil {
		return nil, fmt.Errorf("stored config invalid: %w", err)
	}
	s.cfg = cfg
	return s, nil
}

// Dir returns the state directory backing the store.
func (s *Store) Dir() string {
	return s.dir
}

// Config returns a copy of the current config.
func (s *Store) Config() Config {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return cloneConfig(s.cfg)
}

// ConfigView returns config + hasKey only.
func (s *Store) ConfigView() ConfigView {
	s.mu.RLock()
	cfg := cloneConfig(s.cfg)
	s.mu.RUnlock()
	return ConfigView{Config: cfg, HasKey: s.vault.Has(modelKeyName)}
}

// Update applies a partial update after validation and atomically persists config.json.
func (s *Store) Update(u ConfigUpdate) (ConfigView, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	next := cloneConfig(s.cfg)
	if u.Provider != nil {
		next.Provider = strings.TrimSpace(*u.Provider)
	}
	if u.BaseURL != nil {
		next.BaseURL = strings.TrimSpace(*u.BaseURL)
	}
	if u.Model != nil {
		next.Model = strings.TrimSpace(*u.Model)
	}
	if u.Temperature != nil {
		next.Temperature = *u.Temperature
	}
	if u.MaxOutputTokens != nil {
		next.MaxOutputTokens = *u.MaxOutputTokens
	}
	if u.TopP != nil {
		next.TopP = *u.TopP
	}
	if u.ReasoningEffort != nil {
		next.ReasoningEffort = normalizeGroup(*u.ReasoningEffort)
	}
	if u.CustomSystemPrompt != nil {
		next.CustomSystemPrompt = *u.CustomSystemPrompt
	}
	if u.AllowR3 != nil {
		next.AllowR3 = *u.AllowR3
	}
	if u.AllowAutoApprove != nil {
		next.AllowAutoApprove = *u.AllowAutoApprove
	}
	if u.AllowLoopbackUpstream != nil {
		next.AllowLoopbackUpstream = *u.AllowLoopbackUpstream
	}
	if u.DisabledToolGroups != nil {
		next.DisabledToolGroups = normalizeGroups(*u.DisabledToolGroups)
	}
	if u.MaxSteps != nil {
		next.MaxSteps = *u.MaxSteps
	}
	if u.RequestTimeoutSec != nil {
		next.RequestTimeoutSec = *u.RequestTimeoutSec
	}
	if u.ToolTimeoutSec != nil {
		next.ToolTimeoutSec = *u.ToolTimeoutSec
	}
	if u.ApprovalTimeoutSec != nil {
		next.ApprovalTimeoutSec = *u.ApprovalTimeoutSec
	}
	if u.MaxRetries != nil {
		next.MaxRetries = *u.MaxRetries
	}
	if u.ToolResultMaxBytes != nil {
		next.ToolResultMaxBytes = *u.ToolResultMaxBytes
	}
	if u.ContextWindow != nil {
		next.ContextWindow = *u.ContextWindow
	}
	if u.AutoCompactEnabled != nil {
		next.AutoCompactEnabled = *u.AutoCompactEnabled
	}
	if u.AutoCompactThresholdPct != nil {
		next.AutoCompactThresholdPct = *u.AutoCompactThresholdPct
	}
	if u.CompactKeepRecentTurns != nil {
		next.CompactKeepRecentTurns = *u.CompactKeepRecentTurns
	}
	if u.DisableMicroCompact != nil {
		next.DisableMicroCompact = *u.DisableMicroCompact
	}
	if u.CompactStrategy != nil {
		next.CompactStrategy = strings.ToLower(strings.TrimSpace(*u.CompactStrategy))
	}
	if u.SessionIdleTTLMin != nil {
		next.SessionIdleTTLMin = *u.SessionIdleTTLMin
	}
	if u.DefaultMode != nil {
		next.DefaultMode = *u.DefaultMode
	}
	next.DisabledToolGroups = normalizeGroups(next.DisabledToolGroups)
	if err := next.Validate(); err != nil {
		return ConfigView{}, err
	}
	if err := WriteJSONAtomic(s.path, next); err != nil {
		return ConfigView{}, err
	}
	s.cfg = next
	return ConfigView{Config: cloneConfig(next), HasKey: s.vault.Has(modelKeyName)}, nil
}

// SetAPIKey validates and encrypts the model API key at 0600.
func (s *Store) SetAPIKey(key string) error {
	if err := validateAPIKey(key); err != nil {
		return err
	}
	return s.vault.Set(modelKeyName, key)
}

func validateAPIKey(key string) error {
	if len(strings.TrimSpace(key)) < 8 {
		return errors.New("apiKey must be at least 8 characters")
	}
	if strings.ContainsAny(key, "\r\n") {
		return errors.New("apiKey must be a single line")
	}
	return nil
}

// Vault exposes the underlying secret vault for other internal packages.
func (s *Store) Vault() *vault.Vault {
	return s.vault
}

// ModelBackup is the encrypted pre-takeover model snapshot.
type ModelBackup struct {
	Config Config `json:"config"`
	APIKey string `json:"apiKey,omitempty"`
}

// ModelApplyInput describes a model-only configuration takeover.
type ModelApplyInput struct {
	Provider      string
	BaseURL       string
	Model         string
	ContextWindow int
	APIKey        string
	ClearKey      bool
	ManagedBy     string
}

// ModelRevision computes a stable non-reversible revision for model settings.
func ModelRevision(cfg Config, apiKey string, hasKey bool) string {
	keyHash := ""
	if hasKey {
		sum := sha256.Sum256([]byte(apiKey))
		keyHash = hex.EncodeToString(sum[:])
	}
	payload := struct {
		Provider      string `json:"provider"`
		BaseURL       string `json:"baseUrl"`
		Model         string `json:"model"`
		ContextWindow int    `json:"contextWindow"`
		HasKey        bool   `json:"hasKey"`
		KeyHash       string `json:"keyHash"`
	}{
		Provider:      cfg.Provider,
		BaseURL:       cfg.BaseURL,
		Model:         cfg.Model,
		ContextWindow: cfg.ContextWindow,
		HasKey:        hasKey,
		KeyHash:       keyHash,
	}
	raw, _ := json.Marshal(payload)
	sum := sha256.Sum256(raw)
	return "sha256:" + hex.EncodeToString(sum[:])
}

// ModelRevision returns the current model revision from config and vault state.
func (s *Store) ModelRevision() string {
	s.mu.RLock()
	defer s.mu.RUnlock()
	key, err := s.vault.Get(modelKeyName)
	hasKey := err == nil
	return ModelRevision(s.cfg, key, hasKey)
}

// ApplyModel validates and atomically applies model settings and key changes.
// It never touches non-model configuration fields and never returns key material.
func (s *Store) ApplyModel(in ModelApplyInput) (ConfigView, error) {
	if strings.TrimSpace(in.Provider) != "openai-compatible" {
		return ConfigView{}, ErrUnsupportedProvider
	}
	s.mu.Lock()
	defer s.mu.Unlock()

	next := cloneConfig(s.cfg)
	next.Provider = strings.TrimSpace(in.Provider)
	next.BaseURL = strings.TrimSpace(in.BaseURL)
	next.Model = strings.TrimSpace(in.Model)
	if in.ContextWindow != 0 {
		if in.ContextWindow < 0 {
			return ConfigView{}, fmt.Errorf("%w: contextWindow must be positive", ErrInvalidConfig)
		}
		next.ContextWindow = in.ContextWindow
	}
	if err := next.Validate(); err != nil {
		return ConfigView{}, fmt.Errorf("%w: %v", ErrInvalidConfig, err)
	}
	newKey := in.APIKey != ""
	if newKey {
		if err := validateAPIKey(in.APIKey); err != nil {
			return ConfigView{}, fmt.Errorf("%w: %v", ErrInvalidConfig, err)
		}
	}

	oldCfg := cloneConfig(s.cfg)
	oldKey, oldKeyErr := s.vault.Get(modelKeyName)
	hadOldKey := oldKeyErr == nil
	if oldKeyErr != nil && !errors.Is(oldKeyErr, vault.ErrNotFound) {
		return ConfigView{}, fmt.Errorf("%w: read current model key", ErrStoreFailed)
	}

	keyAction := "keep"
	if newKey {
		keyAction = "set"
	} else if in.ClearKey && hadOldKey {
		keyAction = "delete"
	}

	rollbackKey := func() {
		switch keyAction {
		case "set", "delete":
			if hadOldKey {
				_ = s.vault.Set(modelKeyName, oldKey)
			} else {
				_ = s.vault.Delete(modelKeyName)
			}
		}
	}

	if keyAction == "set" {
		if err := s.vault.Set(modelKeyName, in.APIKey); err != nil {
			return ConfigView{}, fmt.Errorf("%w: write model key", ErrStoreFailed)
		}
	} else if keyAction == "delete" {
		if err := s.vault.Delete(modelKeyName); err != nil {
			return ConfigView{}, fmt.Errorf("%w: clear model key", ErrStoreFailed)
		}
	}

	backupCreated := false
	if s.cfg.ManagedBy != in.ManagedBy && !s.vault.Has(ModelBackupSecretName) {
		raw, merr := json.Marshal(ModelBackup{Config: oldCfg, APIKey: oldKey})
		if merr != nil {
			rollbackKey()
			return ConfigView{}, fmt.Errorf("%w: encode model backup", ErrBackupFailed)
		}
		if err := s.vault.Set(ModelBackupSecretName, string(raw)); err != nil {
			rollbackKey()
			return ConfigView{}, fmt.Errorf("%w: write model backup", ErrBackupFailed)
		}
		backupCreated = true
	}

	finalKey := oldKey
	finalHasKey := hadOldKey
	switch keyAction {
	case "set":
		finalKey, finalHasKey = in.APIKey, true
	case "delete":
		finalKey, finalHasKey = "", false
	}
	next.ManagedBy = in.ManagedBy
	next.ModelRevision = ModelRevision(next, finalKey, finalHasKey)
	if err := WriteJSONAtomic(s.path, next); err != nil {
		rollbackKey()
		if backupCreated {
			_ = s.vault.Delete(ModelBackupSecretName)
		}
		return ConfigView{}, fmt.Errorf("%w: write config", ErrStoreFailed)
	}
	s.cfg = next
	return ConfigView{Config: cloneConfig(next), HasKey: finalHasKey}, nil
}

// RestoreModel restores the pre-takeover snapshot when managedBy matches.
func (s *Store) RestoreModel(managedBy string) (bool, ConfigView, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.cfg.ManagedBy != managedBy {
		return false, ConfigView{}, nil
	}
	raw, err := s.vault.Get(ModelBackupSecretName)
	if err != nil {
		if errors.Is(err, vault.ErrNotFound) {
			return false, ConfigView{}, fmt.Errorf("%w: model backup is unavailable", ErrStoreFailed)
		}
		return false, ConfigView{}, fmt.Errorf("%w: read model backup", ErrStoreFailed)
	}
	var backup ModelBackup
	if err := json.Unmarshal([]byte(raw), &backup); err != nil {
		return false, ConfigView{}, fmt.Errorf("%w: model backup is invalid", ErrStoreFailed)
	}
	backup.Config.DisabledToolGroups = normalizeGroups(backup.Config.DisabledToolGroups)
	if err := backup.Config.Validate(); err != nil {
		return false, ConfigView{}, fmt.Errorf("%w: model backup is invalid", ErrStoreFailed)
	}
	if backup.APIKey != "" {
		if err := validateAPIKey(backup.APIKey); err != nil {
			return false, ConfigView{}, fmt.Errorf("%w: model backup is invalid", ErrStoreFailed)
		}
	}

	oldKey, oldKeyErr := s.vault.Get(modelKeyName)
	hadOldKey := oldKeyErr == nil
	if oldKeyErr != nil && !errors.Is(oldKeyErr, vault.ErrNotFound) {
		return false, ConfigView{}, fmt.Errorf("%w: read current model key", ErrStoreFailed)
	}

	keyChanged := false
	if backup.APIKey != "" {
		if err := s.vault.Set(modelKeyName, backup.APIKey); err != nil {
			return false, ConfigView{}, fmt.Errorf("%w: restore model key", ErrStoreFailed)
		}
		keyChanged = true
	} else if hadOldKey {
		if err := s.vault.Delete(modelKeyName); err != nil {
			return false, ConfigView{}, fmt.Errorf("%w: clear model key", ErrStoreFailed)
		}
		keyChanged = true
	}

	restored := cloneConfig(backup.Config)
	restored.ManagedBy = ""
	restored.ModelRevision = ""
	if err := WriteJSONAtomic(s.path, restored); err != nil {
		if keyChanged {
			if hadOldKey {
				_ = s.vault.Set(modelKeyName, oldKey)
			} else {
				_ = s.vault.Delete(modelKeyName)
			}
		}
		return false, ConfigView{}, fmt.Errorf("%w: write config", ErrStoreFailed)
	}
	s.cfg = restored
	_ = s.vault.Delete(ModelBackupSecretName)
	return true, ConfigView{Config: cloneConfig(restored), HasKey: backup.APIKey != ""}, nil
}

// APIKey decrypts the stored model key; vault.ErrNotFound when unset.
func (s *Store) APIKey() (string, error) {
	return s.vault.Get(modelKeyName)
}

// HasAPIKey reports whether a model key is stored.
func (s *Store) HasAPIKey() bool {
	return s.vault.Has(modelKeyName)
}

// WriteJSONAtomic marshals v and atomically replaces path with 0600 permissions.
func WriteJSONAtomic(path string, v any) error {
	data, err := json.MarshalIndent(v, "", "  ")
	if err != nil {
		return err
	}
	data = append(data, '\n')
	return WriteRawAtomic(path, data)
}

// WriteRawAtomic atomically replaces path with data using 0600 permissions.
func WriteRawAtomic(path string, data []byte) error {
	tmp, err := os.CreateTemp(filepath.Dir(path), ".config-*.tmp")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	defer os.Remove(tmpName)
	if err := tmp.Chmod(0o600); err != nil {
		tmp.Close()
		return err
	}
	if _, err := tmp.Write(data); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Sync(); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmpName, path); err != nil {
		return err
	}
	_ = os.Chmod(path, 0o600)
	return nil
}
