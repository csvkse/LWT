package store

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"linuxwebtool.local/ai-gateway/internal/auth"
	"linuxwebtool.local/ai-gateway/internal/config"
)

var (
	ErrNotFound = errors.New("not found")
	ErrConflict = errors.New("conflict")
)

const (
	maxLogs   = 500
	maxAudits = 500
)

type Channel struct {
	ID                     string            `json:"id"`
	Name                   string            `json:"name"`
	UpstreamProtocol       string            `json:"upstreamProtocol"`
	BaseURL                string            `json:"baseUrl"`
	AuthStyle              string            `json:"authStyle"`
	Enabled                bool              `json:"enabled"`
	AllowInsecureHTTP      bool              `json:"allowInsecureHttp"`
	AllowPrivate           bool              `json:"allowPrivate"`
	Priority               int               `json:"priority"`
	AllowedModels          []string          `json:"allowedModels,omitempty"`
	ExtraHeaders           map[string]string `json:"extraHeaders,omitempty"`
	TimeoutMs              int               `json:"timeoutMs,omitempty"`
	AllowPassthroughModels bool              `json:"allowPassthroughModels,omitempty"`
	SyncedModels           []string          `json:"syncedModels,omitempty"`
	ModelsSyncedAt         string            `json:"modelsSyncedAt,omitempty"`
	CreatedAt              string            `json:"createdAt"`
	UpdatedAt              string            `json:"updatedAt"`
}

type AliasTarget struct {
	ChannelID     string `json:"channelId"`
	UpstreamModel string `json:"upstreamModel"`
	Priority      int    `json:"priority"`
}

type Alias struct {
	Alias           string        `json:"alias"`
	Enabled         bool          `json:"enabled"`
	Strategy        string        `json:"strategy"`
	Targets         []AliasTarget `json:"targets"`
	ContextWindow   int           `json:"contextWindow,omitempty"`
	MaxOutputTokens int           `json:"maxOutputTokens,omitempty"`
	UpdatedAt       string        `json:"updatedAt"`
}

type ClientKey struct {
	ID               string   `json:"id"`
	Name             string   `json:"name"`
	KeyHash          string   `json:"keyHash"`
	Status           string   `json:"status"`
	AllowedAliases   []string `json:"allowedAliases,omitempty"`
	AllowedProtocols []string `json:"allowedProtocols,omitempty"`
	RateLimitRpm     int      `json:"rateLimitRpm,omitempty"`
	CreatedAt        string   `json:"createdAt"`
	LastUsedAt       string   `json:"lastUsedAt,omitempty"`
}

type LogEntry struct {
	RequestID        string `json:"requestId"`
	ClientKeyID      string `json:"clientKeyId"`
	Alias            string `json:"alias"`
	ChannelID        string `json:"channelId"`
	UpstreamModel    string `json:"upstreamModel"`
	IngressProtocol  string `json:"ingressProtocol"`
	UpstreamProtocol string `json:"upstreamProtocol"`
	Stream           bool   `json:"stream"`
	HTTPStatus       int    `json:"httpStatus"`
	ErrorCode        string `json:"errorCode,omitempty"`
	LatencyMs        int64  `json:"latencyMs"`
	TTFBMs           int64  `json:"ttfbMs"`
	BytesIn          int    `json:"bytesIn"`
	BytesOut         int64  `json:"bytesOut"`
	PromptTokens     int    `json:"promptTokens"`
	CompletionTokens int    `json:"completionTokens"`
	TotalTokens      int    `json:"totalTokens"`
	// Optional request-level usage observability fields. They are omitted for
	// old/error logs and for zero values so existing ring entries stay replayable.
	ResponseID      string `json:"responseId,omitempty"`
	TraceID         string `json:"traceId,omitempty"`
	CacheRead       int    `json:"cacheRead,omitempty"`
	CacheCreation   int    `json:"cacheCreation,omitempty"`
	UsageSource     string `json:"usageSource,omitempty"`
	ClientCancelled bool   `json:"clientCancelled"`
	CreatedAt       string `json:"createdAt"`
}

type AuditEntry struct {
	ID        int64  `json:"id"`
	Action    string `json:"action"`
	Target    string `json:"target"`
	Result    string `json:"result"`
	CreatedAt string `json:"createdAt"`
}

// Snapshot is an immutable view of configuration used by the data plane.
type Snapshot struct {
	Version  uint64
	Settings config.Settings
	Channels map[string]Channel
	Aliases  map[string]Alias
	Clients  map[string]ClientKey
	Secrets  map[string]SecretRecord
	vault    *Vault
}

const keyPoolPrefix = "lwt-keypool:v1:"

func (s *Snapshot) HasKey(channelID string) bool {
	_, ok := s.Secrets[channelID]
	return ok
}

// DecryptChannelKey returns the primary channel key for backwards compatibility.
func (s *Snapshot) DecryptChannelKey(channelID string) (string, error) {
	keys, err := s.DecryptChannelKeys(channelID)
	if err != nil {
		return "", err
	}
	if len(keys) == 0 {
		return "", ErrNotFound
	}
	return keys[0], nil
}

// DecryptChannelKeys returns all keys in the channel key pool (or the single key).
func (s *Snapshot) DecryptChannelKeys(channelID string) ([]string, error) {
	rec, ok := s.Secrets[channelID]
	if !ok {
		return nil, ErrNotFound
	}
	raw, err := s.vault.Decrypt(channelID, rec)
	if err != nil {
		return nil, err
	}
	return parseKeyPool(raw), nil
}

// KeyCount returns the number of configured keys without exposing plaintext.
func (s *Snapshot) KeyCount(channelID string) int {
	keys, err := s.DecryptChannelKeys(channelID)
	if err != nil {
		return 0
	}
	return len(keys)
}

func parseKeyPool(raw string) []string {
	if strings.HasPrefix(raw, keyPoolPrefix) {
		var keys []string
		if err := json.Unmarshal([]byte(strings.TrimPrefix(raw, keyPoolPrefix)), &keys); err == nil && len(keys) > 0 {
			return keys
		}
	}
	if raw == "" {
		return nil
	}
	return []string{raw}
}

func encryptChannelKeys(vault *Vault, channelID string, keys []string) (SecretRecord, error) {
	normalized := normalizeKeyPool(keys)
	if len(normalized) == 0 {
		return SecretRecord{}, errors.New("no channel keys provided")
	}
	if len(normalized) == 1 {
		return vault.Encrypt(channelID, normalized[0])
	}
	b, err := json.Marshal(normalized)
	if err != nil {
		return SecretRecord{}, err
	}
	return vault.Encrypt(channelID, keyPoolPrefix+string(b))
}

func normalizeKeyPool(keys []string) []string {
	out := make([]string, 0, len(keys))
	seen := map[string]bool{}
	for _, k := range keys {
		k = strings.TrimSpace(k)
		if k == "" || seen[k] {
			continue
		}
		seen[k] = true
		out = append(out, k)
	}
	return out
}

func (s *Snapshot) ActiveClientCount() int {
	n := 0
	for _, c := range s.Clients {
		if c.Status == "active" {
			n++
		}
	}
	return n
}

// SortedAliases returns aliases sorted by name.
func (s *Snapshot) SortedAliases() []Alias {
	out := make([]Alias, 0, len(s.Aliases))
	for _, a := range s.Aliases {
		out = append(out, a)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Alias < out[j].Alias })
	return out
}

type Store struct {
	dir         string
	vault       *Vault
	adminToken  string
	mu          sync.Mutex
	snap        atomic.Pointer[Snapshot]
	logs        []LogEntry
	audits      []AuditEntry
	nextAuditID int64
}

// Load opens or initializes a state directory.
func Load(dir, adminTokenOverride string) (*Store, error) {
	if dir == "" {
		return nil, errors.New("state dir is required")
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, fmt.Errorf("create state dir: %w", err)
	}
	_ = os.Chmod(dir, 0o700)
	vault, err := OpenOrCreateVault(dir)
	if err != nil {
		return nil, err
	}
	s := &Store{dir: dir, vault: vault}

	settings := config.DefaultSettings()
	found, err := readJSON(dir, "settings.json", &settings)
	if err != nil {
		return nil, err
	}
	settings = settings.Normalize()
	if err := settings.Validate(); err != nil {
		return nil, fmt.Errorf("invalid settings.json: %w", err)
	}
	if !found {
		if err := writeJSONAtomic(dir, "settings.json", settings); err != nil {
			return nil, err
		}
	}

	channels := map[string]Channel{}
	if _, err := readJSON(dir, "channels.json", &channels); err != nil {
		return nil, err
	}
	aliases := map[string]Alias{}
	if _, err := readJSON(dir, "routes.json", &aliases); err != nil {
		return nil, err
	}
	clients := map[string]ClientKey{}
	if _, err := readJSON(dir, "clients.json", &clients); err != nil {
		return nil, err
	}
	secrets := map[string]SecretRecord{}
	if _, err := readJSON(dir, "secrets.json", &secrets); err != nil {
		return nil, err
	}
	if _, err := readJSON(dir, "logs.ring.json", &s.logs); err != nil {
		return nil, err
	}
	if len(s.logs) > maxLogs {
		s.logs = s.logs[len(s.logs)-maxLogs:]
	}
	if _, err := readJSON(dir, "audit.json", &s.audits); err != nil {
		return nil, err
	}
	if len(s.audits) > maxAudits {
		s.audits = s.audits[len(s.audits)-maxAudits:]
	}
	for _, a := range s.audits {
		if a.ID > s.nextAuditID {
			s.nextAuditID = a.ID
		}
	}
	if channels == nil {
		channels = map[string]Channel{}
	}
	if aliases == nil {
		aliases = map[string]Alias{}
	}
	if clients == nil {
		clients = map[string]ClientKey{}
	}
	if secrets == nil {
		secrets = map[string]SecretRecord{}
	}

	s.adminToken, err = loadOrCreateAdminToken(dir, adminTokenOverride)
	if err != nil {
		return nil, err
	}

	s.snap.Store(&Snapshot{
		Version:  1,
		Settings: settings,
		Channels: channels,
		Aliases:  aliases,
		Clients:  clients,
		Secrets:  secrets,
		vault:    vault,
	})
	return s, nil
}

func loadOrCreateAdminToken(dir, override string) (string, error) {
	if override != "" {
		return override, nil
	}
	for _, name := range []string{"control.token", "admin.token"} {
		if data, err := os.ReadFile(filepath.Join(dir, name)); err == nil {
			if tok := strings.TrimSpace(string(data)); tok != "" {
				_ = os.Chmod(filepath.Join(dir, name), 0o600)
				return tok, nil
			}
		} else if !os.IsNotExist(err) {
			return "", fmt.Errorf("read %s: %w", name, err)
		}
	}
	buf := make([]byte, 32)
	if _, err := rand.Read(buf); err != nil {
		return "", err
	}
	tok := "lwt_ctl_" + hex.EncodeToString(buf)
	if err := writeFileAtomic(dir, "control.token", []byte(tok), 0o600); err != nil {
		return "", err
	}
	return tok, nil
}

func (s *Store) Dir() string         { return s.dir }
func (s *Store) Snapshot() *Snapshot { return s.snap.Load() }
func (s *Store) AdminToken() string  { return s.adminToken }

func (s *Store) publish(settings config.Settings, channels map[string]Channel, aliases map[string]Alias, clients map[string]ClientKey, secrets map[string]SecretRecord) *Snapshot {
	old := s.snap.Load()
	ns := &Snapshot{
		Version:  old.Version + 1,
		Settings: settings,
		Channels: cloneChannels(channels),
		Aliases:  cloneAliases(aliases),
		Clients:  cloneClients(clients),
		Secrets:  cloneSecrets(secrets),
		vault:    s.vault,
	}
	s.snap.Store(ns)
	return ns
}

func (s *Store) UpdateSettings(fn func(*config.Settings) error) (config.Settings, uint64, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	old := s.snap.Load()
	next := old.Settings
	if err := fn(&next); err != nil {
		return old.Settings, old.Version, err
	}
	next = next.Normalize()
	if err := next.Validate(); err != nil {
		return old.Settings, old.Version, err
	}
	if next.DataPlaneEnabled && old.ActiveClientCount() == 0 {
		return old.Settings, old.Version, fmt.Errorf("%w: data plane requires at least one active client key", ErrConflict)
	}
	if err := writeJSONAtomic(s.dir, "settings.json", next); err != nil {
		return old.Settings, old.Version, err
	}
	ns := s.publish(next, old.Channels, old.Aliases, old.Clients, old.Secrets)
	return next, ns.Version, nil
}

// PutChannel creates or updates a channel. apiKey empty preserves an existing key;
// clearKey removes it. The plaintext key is never returned or persisted.
func (s *Store) PutChannel(in Channel, apiKey string, clearKey bool) (Channel, uint64, error) {
	return s.PutChannelWithKeys(in, apiKey, nil, clearKey)
}

// PutChannelWithKeys supports an optional multi-key pool. apiKeys and apiKey are
// mutually exclusive; both are encrypted with AES-256-GCM before persistence.
func (s *Store) PutChannelWithKeys(in Channel, apiKey string, apiKeys []string, clearKey bool) (Channel, uint64, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	old := s.snap.Load()
	now := time.Now().UTC().Format(time.RFC3339)
	ch := in
	if prev, ok := old.Channels[in.ID]; ok {
		ch.CreatedAt = prev.CreatedAt
		if len(ch.SyncedModels) == 0 && ch.ModelsSyncedAt == "" {
			ch.SyncedModels = append([]string(nil), prev.SyncedModels...)
			ch.ModelsSyncedAt = prev.ModelsSyncedAt
		}
	} else {
		ch.CreatedAt = now
	}
	if ch.CreatedAt == "" {
		ch.CreatedAt = now
	}
	ch.UpdatedAt = now

	channels := cloneChannels(old.Channels)
	channels[ch.ID] = ch
	secrets := cloneSecrets(old.Secrets)
	secretsChanged := false
	if clearKey {
		if _, ok := secrets[ch.ID]; ok {
			delete(secrets, ch.ID)
			secretsChanged = true
		}
	} else if len(apiKeys) > 0 {
		rec, err := encryptChannelKeys(s.vault, ch.ID, apiKeys)
		if err != nil {
			return Channel{}, old.Version, err
		}
		secrets[ch.ID] = rec
		secretsChanged = true
	} else if apiKey != "" {
		rec, err := s.vault.Encrypt(ch.ID, apiKey)
		if err != nil {
			return Channel{}, old.Version, err
		}
		secrets[ch.ID] = rec
		secretsChanged = true
	}
	if err := writeJSONAtomic(s.dir, "channels.json", channels); err != nil {
		return Channel{}, old.Version, err
	}
	if secretsChanged {
		if err := writeJSONAtomic(s.dir, "secrets.json", secrets); err != nil {
			return Channel{}, old.Version, err
		}
	}
	ns := s.publish(old.Settings, channels, old.Aliases, old.Clients, secrets)
	return ch, ns.Version, nil
}

// UpdateChannelModels persists the cached upstream model list for a channel.
func (s *Store) UpdateChannelModels(id string, models []string, syncedAt string) (Channel, uint64, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	old := s.snap.Load()
	ch, ok := old.Channels[id]
	if !ok {
		return Channel{}, old.Version, ErrNotFound
	}
	ch.SyncedModels = append([]string(nil), models...)
	ch.ModelsSyncedAt = syncedAt
	channels := cloneChannels(old.Channels)
	channels[id] = ch
	if err := writeJSONAtomic(s.dir, "channels.json", channels); err != nil {
		return Channel{}, old.Version, err
	}
	ns := s.publish(old.Settings, channels, old.Aliases, old.Clients, old.Secrets)
	return ch, ns.Version, nil
}

func (s *Store) DeleteChannel(id string) (uint64, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	old := s.snap.Load()
	if _, ok := old.Channels[id]; !ok {
		return old.Version, ErrNotFound
	}
	for _, a := range old.Aliases {
		for _, t := range a.Targets {
			if t.ChannelID == id {
				return old.Version, fmt.Errorf("%w: channel referenced by alias %q", ErrConflict, a.Alias)
			}
		}
	}
	channels := cloneChannels(old.Channels)
	delete(channels, id)
	secrets := cloneSecrets(old.Secrets)
	_, hadSecret := secrets[id]
	delete(secrets, id)
	if err := writeJSONAtomic(s.dir, "channels.json", channels); err != nil {
		return old.Version, err
	}
	if hadSecret {
		if err := writeJSONAtomic(s.dir, "secrets.json", secrets); err != nil {
			return old.Version, err
		}
	}
	ns := s.publish(old.Settings, channels, old.Aliases, old.Clients, secrets)
	return ns.Version, nil
}

func (s *Store) PutAlias(in Alias) (Alias, uint64, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	old := s.snap.Load()
	if len(in.Targets) == 0 {
		return Alias{}, old.Version, errors.New("alias requires at least one target")
	}
	for _, t := range in.Targets {
		if _, ok := old.Channels[t.ChannelID]; !ok {
			return Alias{}, old.Version, fmt.Errorf("unknown channel %q", t.ChannelID)
		}
		if strings.TrimSpace(t.UpstreamModel) == "" {
			return Alias{}, old.Version, errors.New("upstreamModel is required")
		}
	}
	a := in
	if a.ContextWindow < 0 || a.MaxOutputTokens < 0 {
		return Alias{}, old.Version, errors.New("contextWindow and maxOutputTokens must be non-negative")
	}
	if a.Strategy == "" {
		a.Strategy = "priority"
	}
	a.UpdatedAt = time.Now().UTC().Format(time.RFC3339)
	aliases := cloneAliases(old.Aliases)
	aliases[a.Alias] = a
	if err := writeJSONAtomic(s.dir, "routes.json", aliases); err != nil {
		return Alias{}, old.Version, err
	}
	ns := s.publish(old.Settings, old.Channels, aliases, old.Clients, old.Secrets)
	return a, ns.Version, nil
}

// PutAliases validates and persists a batch of aliases atomically.
func (s *Store) PutAliases(in []Alias) (created, updated int, version uint64, err error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	old := s.snap.Load()
	if len(in) == 0 {
		return 0, 0, old.Version, errors.New("aliases must not be empty")
	}
	aliases := cloneAliases(old.Aliases)
	now := time.Now().UTC().Format(time.RFC3339)
	for _, item := range in {
		if item.Alias == "" || len(item.Alias) > 200 || strings.ContainsAny(item.Alias, " \t\r\n") {
			return 0, 0, old.Version, errors.New("alias is required and must not contain whitespace")
		}
		if len(item.Targets) == 0 {
			return 0, 0, old.Version, fmt.Errorf("alias %q requires at least one target", item.Alias)
		}
		for _, t := range item.Targets {
			if _, ok := old.Channels[t.ChannelID]; !ok {
				return 0, 0, old.Version, fmt.Errorf("unknown channel %q", t.ChannelID)
			}
			if strings.TrimSpace(t.UpstreamModel) == "" {
				return 0, 0, old.Version, fmt.Errorf("alias %q requires upstreamModel", item.Alias)
			}
		}
		a := item
		if a.ContextWindow < 0 || a.MaxOutputTokens < 0 {
			return 0, 0, old.Version, fmt.Errorf("alias %q contextWindow and maxOutputTokens must be non-negative", a.Alias)
		}
		if a.Strategy == "" {
			a.Strategy = "priority"
		}
		if a.Strategy != "priority" {
			return 0, 0, old.Version, errors.New("only strategy=priority is supported")
		}
		if _, exists := aliases[a.Alias]; exists {
			updated++
		} else {
			created++
		}
		a.UpdatedAt = now
		aliases[a.Alias] = a
	}
	if err := writeJSONAtomic(s.dir, "routes.json", aliases); err != nil {
		return 0, 0, old.Version, err
	}
	ns := s.publish(old.Settings, old.Channels, aliases, old.Clients, old.Secrets)
	return created, updated, ns.Version, nil
}

func (s *Store) DeleteAlias(alias string) (uint64, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	old := s.snap.Load()
	if _, ok := old.Aliases[alias]; !ok {
		return old.Version, ErrNotFound
	}
	aliases := cloneAliases(old.Aliases)
	delete(aliases, alias)
	if err := writeJSONAtomic(s.dir, "routes.json", aliases); err != nil {
		return old.Version, err
	}
	ns := s.publish(old.Settings, old.Channels, aliases, old.Clients, old.Secrets)
	return ns.Version, nil
}

func (s *Store) CreateClient(name string, allowedAliases, allowedProtocols []string, rpm int) (ClientKey, string, uint64, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	old := s.snap.Load()
	plaintext, hash, err := auth.GenerateClientKey()
	if err != nil {
		return ClientKey{}, "", old.Version, err
	}
	idBuf := make([]byte, 8)
	if _, err := rand.Read(idBuf); err != nil {
		return ClientKey{}, "", old.Version, err
	}
	now := time.Now().UTC().Format(time.RFC3339)
	ck := ClientKey{
		ID:               "ck_" + hex.EncodeToString(idBuf),
		Name:             name,
		KeyHash:          hash,
		Status:           "active",
		AllowedAliases:   append([]string(nil), allowedAliases...),
		AllowedProtocols: append([]string(nil), allowedProtocols...),
		RateLimitRpm:     rpm,
		CreatedAt:        now,
	}
	clients := cloneClients(old.Clients)
	clients[ck.ID] = ck
	if err := writeJSONAtomic(s.dir, "clients.json", clients); err != nil {
		return ClientKey{}, "", old.Version, err
	}
	ns := s.publish(old.Settings, old.Channels, old.Aliases, clients, old.Secrets)
	return ck, plaintext, ns.Version, nil
}

func (s *Store) RevokeClient(id string) (uint64, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	old := s.snap.Load()
	ck, ok := old.Clients[id]
	if !ok {
		return old.Version, ErrNotFound
	}
	if ck.Status == "revoked" {
		return old.Version, nil
	}
	ck.Status = "revoked"
	clients := cloneClients(old.Clients)
	clients[id] = ck
	if err := writeJSONAtomic(s.dir, "clients.json", clients); err != nil {
		return old.Version, err
	}
	ns := s.publish(old.Settings, old.Channels, old.Aliases, clients, old.Secrets)
	return ns.Version, nil
}

// TouchClientLastUsed updates lastUsedAt in memory without an extra disk write.
func (s *Store) TouchClientLastUsed(id string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	old := s.snap.Load()
	ck, ok := old.Clients[id]
	if !ok {
		return
	}
	now := time.Now().UTC().Format(time.RFC3339)
	if ck.LastUsedAt == now {
		return
	}
	ck.LastUsedAt = now
	clients := cloneClients(old.Clients)
	clients[id] = ck
	ns := &Snapshot{
		Version:  old.Version + 1,
		Settings: old.Settings,
		Channels: old.Channels,
		Aliases:  old.Aliases,
		Clients:  clients,
		Secrets:  old.Secrets,
		vault:    old.vault,
	}
	s.snap.Store(ns)
}

func (s *Store) AppendLog(e LogEntry) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.logs = append(s.logs, e)
	if len(s.logs) > maxLogs {
		s.logs = append([]LogEntry(nil), s.logs[len(s.logs)-maxLogs:]...)
	}
	return writeJSONAtomic(s.dir, "logs.ring.json", s.logs)
}

func (s *Store) Logs(limit int) []LogEntry {
	s.mu.Lock()
	defer s.mu.Unlock()
	if limit <= 0 {
		limit = 100
	}
	if limit > maxLogs {
		limit = maxLogs
	}
	n := len(s.logs)
	start := 0
	if n > limit {
		start = n - limit
	}
	out := make([]LogEntry, n-start)
	copy(out, s.logs[start:])
	return out
}

func (s *Store) AppendAudit(action, target, result string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.nextAuditID++
	s.audits = append(s.audits, AuditEntry{
		ID:        s.nextAuditID,
		Action:    action,
		Target:    target,
		Result:    result,
		CreatedAt: time.Now().UTC().Format(time.RFC3339),
	})
	if len(s.audits) > maxAudits {
		s.audits = append([]AuditEntry(nil), s.audits[len(s.audits)-maxAudits:]...)
	}
	return writeJSONAtomic(s.dir, "audit.json", s.audits)
}

func (s *Store) Audits(limit int) []AuditEntry {
	s.mu.Lock()
	defer s.mu.Unlock()
	if limit <= 0 {
		limit = 100
	}
	if limit > maxAudits {
		limit = maxAudits
	}
	n := len(s.audits)
	start := 0
	if n > limit {
		start = n - limit
	}
	out := make([]AuditEntry, n-start)
	copy(out, s.audits[start:])
	return out
}

func cloneChannels(in map[string]Channel) map[string]Channel {
	out := make(map[string]Channel, len(in))
	for k, v := range in {
		if v.AllowedModels != nil {
			v.AllowedModels = append([]string(nil), v.AllowedModels...)
		}
		if v.SyncedModels != nil {
			v.SyncedModels = append([]string(nil), v.SyncedModels...)
		}
		if v.ExtraHeaders != nil {
			h := make(map[string]string, len(v.ExtraHeaders))
			for hk, hv := range v.ExtraHeaders {
				h[hk] = hv
			}
			v.ExtraHeaders = h
		}
		out[k] = v
	}
	return out
}

func cloneAliases(in map[string]Alias) map[string]Alias {
	out := make(map[string]Alias, len(in))
	for k, v := range in {
		v.Targets = append([]AliasTarget(nil), v.Targets...)
		out[k] = v
	}
	return out
}

func cloneClients(in map[string]ClientKey) map[string]ClientKey {
	out := make(map[string]ClientKey, len(in))
	for k, v := range in {
		v.AllowedAliases = append([]string(nil), v.AllowedAliases...)
		v.AllowedProtocols = append([]string(nil), v.AllowedProtocols...)
		out[k] = v
	}
	return out
}

func cloneSecrets(in map[string]SecretRecord) map[string]SecretRecord {
	out := make(map[string]SecretRecord, len(in))
	for k, v := range in {
		out[k] = v
	}
	return out
}

func readJSON(dir, name string, dst any) (bool, error) {
	data, err := os.ReadFile(filepath.Join(dir, name))
	if err != nil {
		if os.IsNotExist(err) {
			return false, nil
		}
		return false, fmt.Errorf("read %s: %w", name, err)
	}
	if len(strings.TrimSpace(string(data))) == 0 {
		return false, nil
	}
	if err := json.Unmarshal(data, dst); err != nil {
		return false, fmt.Errorf("parse %s: %w", name, err)
	}
	return true, nil
}

func writeJSONAtomic(dir, name string, v any) error {
	data, err := json.MarshalIndent(v, "", "  ")
	if err != nil {
		return err
	}
	data = append(data, '\n')
	return writeFileAtomic(dir, name, data, 0o600)
}

func writeFileAtomic(dir, name string, data []byte, perm os.FileMode) error {
	tmp, err := os.CreateTemp(dir, ".tmp-*")
	if err != nil {
		return fmt.Errorf("create temp for %s: %w", name, err)
	}
	tmpName := tmp.Name()
	cleanup := func() {
		_ = tmp.Close()
		_ = os.Remove(tmpName)
	}
	if err := tmp.Chmod(perm); err != nil && !errors.Is(err, os.ErrInvalid) {
		// best effort on platforms without POSIX permissions
	}
	if _, err := tmp.Write(data); err != nil {
		cleanup()
		return fmt.Errorf("write %s: %w", name, err)
	}
	if err := tmp.Sync(); err != nil {
		cleanup()
		return fmt.Errorf("sync %s: %w", name, err)
	}
	if err := tmp.Close(); err != nil {
		_ = os.Remove(tmpName)
		return fmt.Errorf("close %s: %w", name, err)
	}
	target := filepath.Join(dir, name)
	if err := os.Rename(tmpName, target); err != nil {
		_ = os.Remove(tmpName)
		return fmt.Errorf("replace %s: %w", name, err)
	}
	_ = os.Chmod(target, perm)
	return nil
}
