// Package store persists the hub's own state as JSON files.
//
// The volume of data is tiny (settings, a capped audit trail, job records), so
// a database would add a dependency and a migration surface for no benefit. All
// writes are atomic (temp file + rename) and guarded by a mutex because the HTTP
// handlers run concurrently.
package store

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"sync"
	"time"
)

// Settings is the persisted, non-secret configuration.
type Settings struct {
	// Root is the .agents checkout the hub reads from.
	Root string `json:"root"`
	// Targets maps an agent id to the skills directory it should receive.
	Targets map[string]string `json:"targets"`
	// PromptSources maps an agent id to the prompt file the hub generates.
	PromptSources map[string]string `json:"promptSources"`
	// PromptMaster is the single source of truth for global prompts.
	PromptMaster string `json:"promptMaster"`
	// CloudcliVolume points at a CloudCLI install to align skills into.
	CloudcliVolume string `json:"cloudcliVolume"`
	// AllowWrites gates every mutating endpoint.
	AllowWrites bool `json:"allowWrites"`
	// Providers are named model endpoints rendered into agent configs. Their
	// API keys live in secrets.json, keyed by provider id.
	Providers []ProviderProfile `json:"providers"`
	// ActiveProvider is the provider id applied to the enabled agents.
	ActiveProvider string            `json:"activeProvider"`
	ActiveByAgent  map[string]string `json:"activeByAgent,omitempty"`
	// ProviderTargets overrides where a provider is rendered, per agent id.
	// Empty means "derive from the agent's own home / config directory".
	ProviderTargets map[string]string `json:"providerTargets,omitempty"`
	// AitoolEndpoint pins the AITool ServiceHost endpoint used by managed CLI
	// calls and runtime operations. Loopback values are managed locally; any
	// other value is external mode (probe only, never start/stop/upgrade).
	AitoolEndpoint string `json:"aitoolEndpoint,omitempty"`
	// AitoolWorkspaceRoot is the allow-listed root for managed aitoolcli runs.
	AitoolWorkspaceRoot string `json:"aitoolWorkspaceRoot,omitempty"`
	// AitoolCompactTier controls automatic context compaction tier: aggressive(60%), balanced(80%), conservative(90%), off.
	AitoolCompactTier string `json:"aitoolCompactTier,omitempty"`
	// AitoolCompactAtPercent overrides compaction percentage (20-95) when AitoolCompactThresholdTokens is not set.
	AitoolCompactAtPercent int `json:"aitoolCompactAtPercent,omitempty"`
	// AitoolCompactThresholdTokens sets an explicit absolute token threshold for automatic context compaction.
	AitoolCompactThresholdTokens int `json:"aitoolCompactThresholdTokens,omitempty"`
}

// ProviderProfile is the non-secret half of a model endpoint.
type ProviderProfile struct {
	Type          string   `json:"type,omitempty"`
	ID            string   `json:"id"`
	Label         string   `json:"label"`
	Kind          string   `json:"kind"`
	BaseURL       string   `json:"baseUrl"`
	Model         string   `json:"model"`
	SmallModel    string   `json:"smallModel,omitempty"`
	ContextWindow int      `json:"contextWindow,omitempty"`
	Agents        []string `json:"agents"`
	KeyEnv        string   `json:"keyEnv,omitempty"`
}

// DefaultSettings seeds the layout this deployment uses.
func DefaultSettings(root string) Settings {
	return Settings{
		Root: root,
		Targets: map[string]string{
			"claude":   "/root/.claude/skills",
			"cmdc":     "/root/.commandcode/skills",
			"codex":    "/root/.codex/skills",
			"opencode": "/root/.config/opencode/skills",
			"gemini":   "/root/.gemini/skills",
			"agy":      "/root/.gemini/skills",
			"aitool":   "/root/.aitool/skills",
		},
		PromptSources: map[string]string{
			"claude": "/root/.claude/CLAUDE.md",
			"codex":  "/root/.codex/AGENTS.md",
			"aitool": "/root/.aitool/AGENTS.md",
		},
		PromptMaster:   filepath.Join(root, "CLAUDE.md"),
		CloudcliVolume: "",
		AllowWrites:    false,
	}
}

// AuditEntry is one recorded mutation.
type AuditEntry struct {
	ID      int64  `json:"id"`
	Action  string `json:"action"`
	Target  string `json:"target"`
	Detail  string `json:"detail"`
	Success bool   `json:"success"`
	At      string `json:"at"`
}

// Store is safe for concurrent use.
type Store struct {
	mu      sync.Mutex
	dir     string
	nextID  int64
	auditAt string
}

type auditFile struct {
	NextID  int64        `json:"nextId"`
	Entries []AuditEntry `json:"entries"`
}

const (
	settingsFile = "settings.json"
	auditFileN   = "audit.json"
	maxAudit     = 500
)

// Open prepares the store directory.
func Open(dir string) (*Store, error) {
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return nil, fmt.Errorf("create store dir: %w", err)
	}
	s := &Store{dir: dir}
	// Seed the id counter so audit ids stay monotonic across restarts.
	if af, err := s.readAudit(); err == nil {
		s.nextID = af.NextID
	}
	return s, nil
}

// Close is a no-op kept for symmetry with a database-backed store.
func (s *Store) Close() error { return nil }

func (s *Store) path(name string) string { return filepath.Join(s.dir, name) }

// writeAtomic writes JSON via a temp file so a crash cannot truncate the state.
func (s *Store) writeAtomic(name string, value any) error {
	payload, err := json.MarshalIndent(value, "", "  ")
	if err != nil {
		return err
	}
	tmp := s.path(name) + ".tmp"
	if err := os.WriteFile(tmp, payload, 0o600); err != nil {
		return err
	}
	if err := os.Chmod(tmp, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, s.path(name))
}

func (s *Store) readJSON(name string, target any) error {
	raw, err := os.ReadFile(s.path(name))
	if err != nil {
		return err
	}
	return json.Unmarshal(raw, target)
}

// LoadSettings returns stored settings, writing defaults on first use.
func (s *Store) LoadSettings(defaultRoot string) (Settings, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	var cfg Settings
	err := s.readJSON(settingsFile, &cfg)
	if err == nil {
		s.normalize(&cfg, defaultRoot)
		return cfg, nil
	}
	if !os.IsNotExist(err) {
		return Settings{}, fmt.Errorf("load settings: %w", err)
	}
	cfg = DefaultSettings(defaultRoot)
	if err := s.writeAtomic(settingsFile, cfg); err != nil {
		return cfg, err
	}
	return cfg, nil
}

// normalize fills empty collections so callers never nil-check maps.
func (s *Store) normalize(cfg *Settings, defaultRoot string) {
	if cfg.Root == "" {
		cfg.Root = defaultRoot
	}
	// Merge built-in default targets into existing settings so stored files
	// from before a new agent target was added still receive it. Explicitly
	// configured paths win over the defaults.
	defaults := DefaultSettings(cfg.Root).Targets
	if cfg.Targets == nil {
		cfg.Targets = defaults
	} else {
		for agent, path := range defaults {
			if _, ok := cfg.Targets[agent]; !ok {
				cfg.Targets[agent] = path
			}
		}
	}
	if cfg.PromptSources == nil {
		cfg.PromptSources = DefaultSettings(cfg.Root).PromptSources
	}
	if cfg.PromptMaster == "" {
		cfg.PromptMaster = filepath.Join(cfg.Root, "CLAUDE.md")
	}
	if cfg.Providers == nil {
		cfg.Providers = []ProviderProfile{}
	}
	if cfg.ProviderTargets == nil {
		cfg.ProviderTargets = map[string]string{}
	}
	if cfg.AitoolWorkspaceRoot == "" {
		cfg.AitoolWorkspaceRoot = "/data/lwt/works"
	}
	if cfg.AitoolEndpoint == "" {
		cfg.AitoolEndpoint = "http://127.0.0.1:5000/"
	}
}

// SaveSettings persists settings atomically.
func (s *Store) SaveSettings(cfg Settings) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.normalize(&cfg, cfg.Root)
	return s.writeAtomic(settingsFile, cfg)
}

func (s *Store) readAudit() (auditFile, error) {
	var af auditFile
	err := s.readJSON(auditFileN, &af)
	return af, err
}

// Record logs a mutation and caps the trail.
func (s *Store) Record(action, target, detail string, success bool) error {
	s.mu.Lock()
	defer s.mu.Unlock()

	af, err := s.readAudit()
	if err != nil && !os.IsNotExist(err) {
		return err
	}
	if af.NextID == 0 {
		af.NextID = 1
	}
	entry := AuditEntry{
		ID:      af.NextID,
		Action:  action,
		Target:  target,
		Detail:  detail,
		Success: success,
		At:      time.Now().UTC().Format(time.RFC3339Nano),
	}
	af.NextID++
	af.Entries = append(af.Entries, entry)
	if len(af.Entries) > maxAudit {
		af.Entries = af.Entries[len(af.Entries)-maxAudit:]
	}
	s.nextID = af.NextID
	return s.writeAtomic(auditFileN, af)
}

// RecentAudit returns the newest entries first, capped at limit.
func (s *Store) RecentAudit(limit int) ([]AuditEntry, error) {
	if limit <= 0 || limit > maxAudit {
		limit = 100
	}
	s.mu.Lock()
	defer s.mu.Unlock()

	af, err := s.readAudit()
	if err != nil {
		if os.IsNotExist(err) {
			return []AuditEntry{}, nil
		}
		return nil, err
	}
	entries := append([]AuditEntry(nil), af.Entries...)
	sort.SliceStable(entries, func(i, j int) bool { return entries[i].ID > entries[j].ID })
	if len(entries) > limit {
		entries = entries[:limit]
	}
	return entries, nil
}

// Dir exposes the store directory for diagnostics.
func (s *Store) Dir() string { return s.dir }

// providerSecretsFile holds API keys keyed by provider id, mode 0600. It is kept
// separate from settings.json so a settings read or export can never carry a key.
const providerSecretsFile = "provider-secrets.json"

// ProviderRecovery is private state. Original can contain credentials and is
// stored separately from settings and all HTTP responses.
type ProviderRecovery struct {
	Pending bool                            `json:"pending"`
	Files   map[string]ProviderFileRecovery `json:"files"`
}

type ProviderFileRecovery struct {
	Original []byte `json:"original"`
	Applied  string `json:"applied"`
}

func (s *Store) LoadProviderRecovery() (map[string]ProviderRecovery, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	records := map[string]ProviderRecovery{}
	err := s.readJSON("provider-recovery.json", &records)
	if os.IsNotExist(err) {
		return records, nil
	}
	if records == nil && err == nil {
		return nil, fmt.Errorf("invalid provider recovery state")
	}
	return records, err
}

func (s *Store) SaveProviderRecovery(records map[string]ProviderRecovery) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.writeAtomic("provider-recovery.json", records)
}

// LoadProviderSecrets returns the stored keys. A missing file is empty.
func (s *Store) LoadProviderSecrets() (map[string]string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	var keys map[string]string
	err := s.readJSON(providerSecretsFile, &keys)
	if err != nil {
		if os.IsNotExist(err) {
			return map[string]string{}, nil
		}
		return nil, err
	}
	if keys == nil {
		keys = map[string]string{}
	}
	return keys, nil
}

// SaveProviderSecret stores or clears (empty value) one provider's key.
func (s *Store) SaveProviderSecret(providerID, apiKey string) error {
	s.mu.Lock()
	defer s.mu.Unlock()

	keys, err := s.readProviderSecretsLocked()
	if err != nil {
		return err
	}
	if apiKey == "" {
		delete(keys, providerID)
	} else {
		keys[providerID] = apiKey
	}
	return s.writeAtomic(providerSecretsFile, keys)
}

func (s *Store) readProviderSecretsLocked() (map[string]string, error) {
	var keys map[string]string
	err := s.readJSON(providerSecretsFile, &keys)
	if os.IsNotExist(err) {
		return map[string]string{}, nil
	}
	if err != nil {
		return nil, err
	}
	if keys == nil {
		keys = map[string]string{}
	}
	return keys, nil
}

// ProviderSecretState reports which providers have a key without revealing it.
func (s *Store) ProviderSecretState() (map[string]bool, error) {
	keys, err := s.LoadProviderSecrets()
	if err != nil {
		return nil, err
	}
	state := make(map[string]bool, len(keys))
	for id, value := range keys {
		state[id] = value != ""
	}
	return state, nil
}
