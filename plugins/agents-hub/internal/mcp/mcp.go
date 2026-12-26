// Package mcp keeps a unified MCP server catalog and renders the bound
// servers into each coding agent's own configuration file.
//
// Non-secret catalog data lives in mcp_servers.json, secret env/header values
// live separately in mcp_secrets.json (mode 0600) with only a "***" marker in
// the catalog, and the per-agent ownership ledger lives in mcp_managed.json.
// Rendering is deliberately non-destructive: unrelated keys the operator set
// by hand, and user-authored MCP entries outside our managed set, survive.
package mcp

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
)

// Server is one MCP server definition shared by every agent.
type Server struct {
	// ID is the server key written into agent configs (letters, digits, -, _).
	ID          string            `json:"id"`
	Name        string            `json:"name"`
	Description string            `json:"description"`
	// Transport selects how the server is reached: "stdio", "http" or "sse".
	Transport string            `json:"transport"`
	Command   string            `json:"command,omitempty"`
	Args      []string          `json:"args,omitempty"`
	URL       string            `json:"url,omitempty"`
	Env       map[string]string `json:"env,omitempty"`
	Headers   map[string]string `json:"headers,omitempty"`
	// HasSecret is computed for public views; the secret values themselves
	// never leave mcp_secrets.json except when rendering a config.
	HasSecret bool `json:"hasSecret,omitempty"`
}

// Catalog is the unified store: servers plus the mcpId -> sorted agentIds map.
type Catalog struct {
	Servers  []Server            `json:"servers"`
	Bindings map[string][]string `json:"bindings"`
}

// AgentTarget describes where one agent reads its MCP configuration.
type AgentTarget struct {
	ID      string `json:"id"`
	Name    string `json:"name"`
	// ConfigPath is the resolved file path the renderer reads and writes.
	ConfigPath string `json:"configPath"`
	// Format selects the renderer: "json:mcpServers", "toml:mcp_servers" or
	// "json:mcp".
	Format string `json:"format"`
	// ExtraPaths lists additional files the agent reads (for example CloudCLI's
	// CLAUDE_CONFIG_DIR/.claude.json or CODEX_HOME/config.toml), mirrored on
	// every sync so both locations stay consistent.
	ExtraPaths []string `json:"extraPaths,omitempty"`
}

// Managed ledger: agentId -> mcpIds currently written into that agent's config.
type ManagedLedger map[string][]string

// PluginFormatPrefix marks formats that are synced over the host interop
// gateway instead of a local config file.
const PluginFormatPrefix = "plugin:"

// IsPluginFormat reports whether format targets a plugin sync adapter.
func IsPluginFormat(format string) bool {
	return strings.HasPrefix(strings.TrimSpace(format), PluginFormatPrefix)
}

const (
	serversFile = "mcp_servers.json"
	secretsFile = "mcp_secrets.json"
	managedFile = "mcp_managed.json"

	formatJSONServers = "json:mcpServers"
	formatJSONMCP     = "json:mcp"
	formatJSONCMDC    = "json:cmdc-mcpServers"
	formatTOMLServers = "toml:mcp_servers"
	formatDSHCordis   = "yaml:dsh-cordis"

	redacted    = "***"
	blockBegin  = "# BEGIN LWT_AGENTS_HUB_MCP"
	blockEnd    = "# END LWT_AGENTS_HUB_MCP"
	transportStdio = "stdio"
	transportHTTP  = "http"
	transportSSE   = "sse"
)

var (
	idChars     = regexp.MustCompile(`^[A-Za-z0-9_-]+$`)
	secretKeyRe = regexp.MustCompile(`(?i)(key|token|secret|pass|auth|cookie)`)
)

func isSecretKey(key string) bool { return secretKeyRe.MatchString(key) }

// Normalize validates a server and fills defaults. It returns a user-facing
// error rather than panicking so the HTTP layer can answer 400.
func Normalize(srv Server) (Server, error) {
	srv.ID = strings.TrimSpace(srv.ID)
	srv.Name = strings.TrimSpace(srv.Name)
	srv.Description = strings.TrimSpace(srv.Description)
	srv.Transport = strings.ToLower(strings.TrimSpace(srv.Transport))
	srv.Command = strings.TrimSpace(srv.Command)
	srv.URL = strings.TrimSpace(srv.URL)

	if srv.ID == "" {
		return srv, fmt.Errorf("id is required")
	}
	if !idChars.MatchString(srv.ID) {
		return srv, fmt.Errorf("id may only contain letters, digits, '-' and '_': %q", srv.ID)
	}
	if srv.Name == "" {
		srv.Name = srv.ID
	}
	if srv.Transport == "" {
		if srv.URL != "" {
			srv.Transport = transportHTTP
		} else {
			srv.Transport = transportStdio
		}
	}
	switch srv.Transport {
	case transportStdio:
		if srv.Command == "" {
			return srv, fmt.Errorf("command is required for a stdio server")
		}
		if srv.URL != "" {
			return srv, fmt.Errorf("a stdio server does not accept a url")
		}
	case transportHTTP, transportSSE:
		if !strings.HasPrefix(srv.URL, "http://") && !strings.HasPrefix(srv.URL, "https://") {
			return srv, fmt.Errorf("url must start with http:// or https://")
		}
		srv.Command = ""
		srv.Args = nil
		srv.Env = nil
	default:
		return srv, fmt.Errorf("unsupported transport %q", srv.Transport)
	}
	if srv.Transport == transportStdio {
		srv.Headers = nil
	}
	srv.Args = trimArgs(srv.Args)
	if len(srv.Args) == 0 {
		srv.Args = nil
	}
	return srv, nil
}

func trimArgs(args []string) []string {
	out := make([]string, 0, len(args))
	for _, a := range args {
		if strings.TrimSpace(a) != "" {
			out = append(out, a)
		}
	}
	return out
}

// DefaultTargets is the layout for agents started with the default HOME.
func DefaultTargets(home string) []AgentTarget {
	if strings.TrimSpace(home) == "" {
		home = "/root"
	}
	// dsh keeps its Cordis patch file under DSH_HOME, which the platform
	// projects as LWT_VOLUME_DSH (see plugins/dsh: DSH_HOME=<volume>/home).
	// The active profile is "web". ~/.dsh is written too when the projected
	// volume is unavailable so a standalone container still gets the patch.
	dshPaths := []string{filepath.Join(home, ".dsh", "profiles", "web", "cordis.patch.yml")}
	if volume := strings.TrimSpace(os.Getenv("LWT_VOLUME_DSH")); volume != "" {
		volPath := filepath.Join(volume, "home", "profiles", "web", "cordis.patch.yml")
		if volPath != dshPaths[0] {
			dshPaths = append([]string{volPath}, dshPaths...)
		}
	}
	// Antigravity CLI (agy) discovers global MCP servers from
	// ~/.gemini/config/mcp_config.json (see agy-customizations docs). Mirror to
	// Paseo and Orca managed HOMEs when present so sessions there see them.
	agyPaths := []string{filepath.Join(home, ".gemini", "config", "mcp_config.json")}
	addAgyMirror := func(envKey, slug string) {
		vol := strings.TrimSpace(os.Getenv(envKey))
		if vol == "" {
			if root := strings.TrimSpace(os.Getenv("LWT_VOLUMES_ROOT")); root != "" {
				candidate := filepath.Join(root, slug)
				if fi, err := os.Stat(candidate); err == nil && fi.IsDir() {
					vol = candidate
				}
			}
		}
		if vol == "" {
			return
		}
		volPath := filepath.Join(vol, "home", ".gemini", "config", "mcp_config.json")
		for _, existing := range agyPaths {
			if existing == volPath {
				return
			}
		}
		agyPaths = append(agyPaths, volPath)
	}
	addAgyMirror("LWT_VOLUME_PASEO", "paseo")
	addAgyMirror("LWT_VOLUME_ORCA", "orca")
	if len(agyPaths) > 1 {
		// Keep isolated workbench volumes ahead of operator home without slice aliasing.
		reordered := make([]string, 0, len(agyPaths))
		reordered = append(reordered, agyPaths[1:]...)
		reordered = append(reordered, agyPaths[0])
		agyPaths = reordered
	}
	aitoolHome := strings.TrimSpace(os.Getenv("AITOOL_PERSONAL_HOME"))
	if aitoolHome == "" {
		aitoolHome = filepath.Join(home, ".aitool")
	}
	return []AgentTarget{
		{ID: "claude", Name: "Claude Code", ConfigPath: filepath.Join(home, ".claude.json"), Format: formatJSONServers},
		{ID: "codex", Name: "OpenAI Codex", ConfigPath: filepath.Join(home, ".codex", "config.toml"), Format: formatTOMLServers},
		{ID: "opencode", Name: "OpenCode", ConfigPath: filepath.Join(home, ".config", "opencode", "opencode.json"), Format: formatJSONMCP},
		{ID: "cmdc", Name: "Command Code", ConfigPath: filepath.Join(home, ".commandcode", "mcp.json"), Format: formatJSONCMDC},
		{ID: "gemini", Name: "Gemini CLI", ConfigPath: filepath.Join(home, ".gemini", "settings.json"), Format: formatJSONServers},
		{ID: "agy", Name: "Antigravity CLI", ConfigPath: agyPaths[0], Format: formatJSONServers, ExtraPaths: agyPaths[1:]},
		{ID: "qwen", Name: "Qwen Code", ConfigPath: filepath.Join(home, ".qwen", "settings.json"), Format: formatJSONServers},
		{ID: "dsh", Name: "DeepSeek Harness (dsh)", ConfigPath: dshPaths[0], Format: formatDSHCordis, ExtraPaths: dshPaths[1:]},
		{ID: "aitool", Name: "AITool", ConfigPath: filepath.Join(aitoolHome, "mcp.json"), Format: formatJSONServers},
	}
}

// Presets returns the built-in browser MCP server definitions. They point at
// the local Chrome remote-debugging endpoint the platform browsers expose.
func Presets() []Server {
	return []Server{
		{
			ID:          "lwt-browser-playwright",
			Name:        "LWT Browser (Playwright)",
			Description: "Playwright MCP attached to the managed Chrome CDP endpoint.",
			Transport:   transportStdio,
			Command:     "npx",
			Args:        []string{"-y", "@playwright/mcp@latest", "--cdp-endpoint", "http://127.0.0.1:18093"},
		},
		{
			ID:          "lwt-browser-devtools",
			Name:        "LWT Browser (DevTools)",
			Description: "Chrome DevTools MCP attached to the managed Chrome CDP endpoint.",
			Transport:   transportStdio,
			Command:     "npx",
			Args:        []string{"-y", "chrome-devtools-mcp@latest", "--browserUrl", "http://127.0.0.1:18093"},
		},
	}
}

// Store persists the catalog, secrets and managed ledger inside a directory.
type Store struct {
	dir string
}

// OpenStore returns a Store rooted at dir, creating it if needed.
func OpenStore(dir string) (*Store, error) {
	dir = strings.TrimSpace(dir)
	if dir == "" {
		return nil, fmt.Errorf("mcp store directory is required")
	}
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return nil, err
	}
	return &Store{dir: dir}, nil
}

func (s *Store) path(name string) string { return filepath.Join(s.dir, name) }

// Load reads the catalog with secret values redacted. It never returns the
// real secret values; use LoadWithSecrets for rendering.
func (s *Store) Load() (Catalog, error) {
	full, err := s.LoadWithSecrets()
	if err != nil {
		return Catalog{}, err
	}
	return publicCatalog(full), nil
}

// LoadWithSecrets reads the catalog and merges the stored secret env/header
// values in. The secret file is the source of truth for secret keys.
func (s *Store) LoadWithSecrets() (Catalog, error) {
	cat, _, err := s.loadWithSecrets()
	return cat, err
}

func (s *Store) loadWithSecrets() (Catalog, map[string]serverSecrets, error) {
	secrets, err := s.readSecrets()
	if err != nil {
		return Catalog{}, nil, err
	}
	cat := Catalog{Servers: []Server{}, Bindings: map[string][]string{}}
	raw, err := os.ReadFile(s.path(serversFile))
	if err != nil && !os.IsNotExist(err) {
		return Catalog{}, nil, err
	}
	if len(raw) > 0 {
		if err := json.Unmarshal(raw, &cat); err != nil {
			return Catalog{}, nil, fmt.Errorf("existing %s is not valid JSON: %w", serversFile, err)
		}
	}
	if cat.Servers == nil {
		cat.Servers = []Server{}
	}
	if cat.Bindings == nil {
		cat.Bindings = map[string][]string{}
	}
	for i := range cat.Servers {
		applySecrets(&cat.Servers[i], secrets[cat.Servers[i].ID])
	}
	return cat, secrets, nil
}

type serverSecrets struct {
	Env     map[string]string `json:"env,omitempty"`
	Headers map[string]string `json:"headers,omitempty"`
}

func (ss serverSecrets) empty() bool { return len(ss.Env) == 0 && len(ss.Headers) == 0 }

func (s *Store) readSecrets() (map[string]serverSecrets, error) {
	out := map[string]serverSecrets{}
	raw, err := os.ReadFile(s.path(secretsFile))
	if err != nil {
		if os.IsNotExist(err) {
			return out, nil
		}
		return nil, err
	}
	if len(bytes.TrimSpace(raw)) == 0 {
		return out, nil
	}
	if err := json.Unmarshal(raw, &out); err != nil {
		return nil, fmt.Errorf("existing %s is not valid JSON: %w", secretsFile, err)
	}
	if out == nil {
		out = map[string]serverSecrets{}
	}
	return out, nil
}

func (s *Store) writeSecrets(secrets map[string]serverSecrets) error {
	for id, ss := range secrets {
		if ss.empty() {
			delete(secrets, id)
		}
	}
	data, err := marshalIndent(secrets)
	if err != nil {
		return err
	}
	return writeAtomic(s.path(secretsFile), data, 0o600)
}

func applySecrets(srv *Server, ss serverSecrets) {
	if srv.Env == nil && len(ss.Env) > 0 {
		srv.Env = map[string]string{}
	}
	for k, v := range ss.Env {
		srv.Env[k] = v
	}
	if srv.Headers == nil && len(ss.Headers) > 0 {
		srv.Headers = map[string]string{}
	}
	for k, v := range ss.Headers {
		srv.Headers[k] = v
	}
	if len(ss.Env) > 0 || len(ss.Headers) > 0 {
		srv.HasSecret = true
	}
}

// publicCatalog masks secret env/header values and marks HasSecret.
func publicCatalog(full Catalog) Catalog {
	out := Catalog{
		Servers:  make([]Server, 0, len(full.Servers)),
		Bindings: map[string][]string{},
	}
	for id, agents := range full.Bindings {
		sorted := append([]string(nil), agents...)
		sort.Strings(sorted)
		out.Bindings[id] = sorted
	}
	for _, srv := range full.Servers {
		out.Servers = append(out.Servers, RedactServer(srv))
	}
	return out
}

// RedactServer returns a copy with secret env/header values replaced by "***"
// and HasSecret set when any secret value is present.
func RedactServer(srv Server) Server {
	out := srv
	secret := srv.HasSecret
	if len(srv.Env) > 0 {
		out.Env = map[string]string{}
		for k, v := range srv.Env {
			if isSecretKey(k) {
				secret = true
				if v != redacted {
					out.Env[k] = redacted
				} else {
					out.Env[k] = redacted
				}
			} else {
				out.Env[k] = v
			}
		}
	}
	if len(srv.Headers) > 0 {
		out.Headers = map[string]string{}
		for k, v := range srv.Headers {
			if isSecretKey(k) {
				secret = true
				out.Headers[k] = redacted
			} else {
				out.Headers[k] = v
			}
		}
	}
	out.HasSecret = secret
	return out
}

// splitSecrets separates secret-valued env/headers from the public remainder.
// When an incoming secret value equals "***" the previously stored value is
// preserved so editing a server does not wipe the true secret.
func splitSecrets(in Server, existing serverSecrets) (Server, serverSecrets) {
	pub := in
	ss := serverSecrets{}
	if len(in.Env) > 0 {
		pub.Env = map[string]string{}
		ss.Env = map[string]string{}
		for k, v := range in.Env {
			if isSecretKey(k) {
				if v == redacted {
					if prev, ok := existing.Env[k]; ok {
						ss.Env[k] = prev
					}
				} else if v != "" {
					ss.Env[k] = v
				}
				pub.Env[k] = redacted
			} else {
				pub.Env[k] = v
			}
		}
		if len(pub.Env) == 0 {
			pub.Env = nil
		}
	}
	if len(in.Headers) > 0 {
		pub.Headers = map[string]string{}
		ss.Headers = map[string]string{}
		for k, v := range in.Headers {
			if isSecretKey(k) {
				if v == redacted {
					if prev, ok := existing.Headers[k]; ok {
						ss.Headers[k] = prev
					}
				} else if v != "" {
					ss.Headers[k] = v
				}
				pub.Headers[k] = redacted
			} else {
				pub.Headers[k] = v
			}
		}
		if len(pub.Headers) == 0 {
			pub.Headers = nil
		}
	}
	if len(ss.Env) == 0 {
		ss.Env = nil
	}
	if len(ss.Headers) == 0 {
		ss.Headers = nil
	}
	return pub, ss
}

// SaveServer creates or updates one server, preserving previously stored
// secret values when the incoming value is "***".
func (s *Store) SaveServer(in Server) (Server, error) {
	normalized, err := Normalize(in)
	if err != nil {
		return Server{}, err
	}
	cat, secrets, err := s.loadWithSecrets()
	if err != nil {
		return Server{}, err
	}
	existingSecrets := secrets[normalized.ID]
	var oldFull Server
	hasOld := false
	for _, existing := range cat.Servers {
		if existing.ID == normalized.ID {
			oldFull = existing
			hasOld = true
			break
		}
	}
	pub, ss := splitSecrets(normalized, existingSecrets)
	if len(ss.Env) > 0 || len(ss.Headers) > 0 {
		secrets[normalized.ID] = ss
	} else {
		delete(secrets, normalized.ID)
	}
	pub.HasSecret = len(ss.Env) > 0 || len(ss.Headers) > 0

	// Build the effective post-save server (with preserved secrets) to detect
	// whether connection settings changed and the cached probe should be cleared.
	// Clone maps before applying secrets so pub remains strictly redacted.
	newFull := pub
	if pub.Env != nil {
		newFull.Env = cloneStringMap(pub.Env)
	}
	if pub.Headers != nil {
		newFull.Headers = cloneStringMap(pub.Headers)
	}
	applySecrets(&newFull, ss)
	configChanged := hasOld && ServerConfigHash(oldFull) != ServerConfigHash(newFull)

	replaced := false
	for i := range cat.Servers {
		if cat.Servers[i].ID == pub.ID {
			cat.Servers[i] = pub
			replaced = true
			break
		}
	}
	if !replaced {
		cat.Servers = append(cat.Servers, pub)
	}
	sortServers(cat.Servers)
	if _, ok := cat.Bindings[pub.ID]; !ok {
		cat.Bindings[pub.ID] = []string{}
	}
	if err := s.writeSecrets(secrets); err != nil {
		return Server{}, err
	}
	if err := s.writeCatalog(cat); err != nil {
		return Server{}, err
	}
	if configChanged {
		_ = s.DeleteServerProbe(pub.ID)
	}
	return RedactServer(pub), nil
}

// SaveCatalog writes the catalog (non-secret fields only); existing secrets
// are left untouched.
func (s *Store) SaveCatalog(cat Catalog) error {
	if cat.Servers == nil {
		cat.Servers = []Server{}
	}
	if cat.Bindings == nil {
		cat.Bindings = map[string][]string{}
	}
	// Ensure every server in the catalog is stored without secret values.
	for i := range cat.Servers {
		cat.Servers[i] = RedactServer(cat.Servers[i])
	}
	return s.writeCatalog(cat)
}

func (s *Store) writeCatalog(cat Catalog) error {
	data, err := marshalIndent(cat)
	if err != nil {
		return err
	}
	return writeAtomic(s.path(serversFile), data, 0o600)
}

// DeleteServer removes a server, its secrets and its bindings.
func (s *Store) DeleteServer(id string) (bool, error) {
	cat, secrets, err := s.loadWithSecrets()
	if err != nil {
		return false, err
	}
	kept := make([]Server, 0, len(cat.Servers))
	found := false
	for _, srv := range cat.Servers {
		if srv.ID == id {
			found = true
			continue
		}
		kept = append(kept, srv)
	}
	cat.Servers = kept
	if found {
		delete(cat.Bindings, id)
		if _, ok := secrets[id]; ok {
			delete(secrets, id)
			if err := s.writeSecrets(secrets); err != nil {
				return false, err
			}
		}
		if err := s.writeCatalog(cat); err != nil {
			return false, err
		}
		_ = s.DeleteServerProbe(id)
	}
	return found, nil
}

// SyncServer is one server entry in a plugin sync snapshot. Field order is the
// canonical snapshot order; Servers are sorted by ID when built.
type SyncServer struct {
	ID          string            `json:"id"`
	Name        string            `json:"name"`
	Description string            `json:"description"`
	Transport   string            `json:"transport"`
	Command     string            `json:"command,omitempty"`
	Args        []string          `json:"args,omitempty"`
	URL         string            `json:"url,omitempty"`
	Env         map[string]string `json:"env,omitempty"`
	Headers     map[string]string `json:"headers,omitempty"`
}

// SyncSnapshot is the canonical, revisioned payload sent to plugin sync
// adapters. Revision hashes the canonical JSON (maps are key-sorted by
// encoding/json) and never exposes secret values by itself.
type SyncSnapshot struct {
	Source   string       `json:"source"`
	Revision string       `json:"revision"`
	Servers  []SyncServer `json:"servers"`
}

// BuildSnapshot converts the desired servers for one plugin agent into a
// deterministic snapshot with a sha256 revision.
func BuildSnapshot(desired map[string]Server) (SyncSnapshot, error) {
	ids := make([]string, 0, len(desired))
	for id := range desired {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	servers := make([]SyncServer, 0, len(ids))
	for _, id := range ids {
		srv := desired[id]
		entry := SyncServer{
			ID:          srv.ID,
			Name:        srv.Name,
			Description: srv.Description,
			Transport:   srv.Transport,
		}
		if entry.Name == "" {
			entry.Name = entry.ID
		}
		if srv.Transport == transportStdio {
			entry.Command = srv.Command
			if len(srv.Args) > 0 {
				entry.Args = append([]string(nil), srv.Args...)
			}
			if len(srv.Env) > 0 {
				entry.Env = cloneStringMap(srv.Env)
			}
		} else {
			entry.URL = srv.URL
			if len(srv.Headers) > 0 {
				entry.Headers = cloneStringMap(srv.Headers)
			}
		}
		servers = append(servers, entry)
	}
	canonical, err := json.Marshal(struct {
		Source  string       `json:"source"`
		Servers []SyncServer `json:"servers"`
	}{Source: "agents-hub", Servers: servers})
	if err != nil {
		return SyncSnapshot{}, err
	}
	sum := sha256.Sum256(canonical)
	return SyncSnapshot{
		Source:   "agents-hub",
		Revision: "sha256:" + hex.EncodeToString(sum[:]),
		Servers:  servers,
	}, nil
}

func cloneStringMap(in map[string]string) map[string]string {
	out := make(map[string]string, len(in))
	for k, v := range in {
		out[k] = v
	}
	return out
}

// DesiredForAgent returns the servers bound to agentID (with whatever secrets
// the catalog already carries) as id -> server.
func DesiredForAgent(cat Catalog, agentID string) map[string]Server {
	return desiredForAgent(cat, agentID)
}

// LoadManaged reads the managed ledger.
func (s *Store) LoadManaged() (ManagedLedger, error) {
	out := ManagedLedger{}
	raw, err := os.ReadFile(s.path(managedFile))
	if err != nil {
		if os.IsNotExist(err) {
			return out, nil
		}
		return nil, err
	}
	if len(bytes.TrimSpace(raw)) == 0 {
		return out, nil
	}
	if err := json.Unmarshal(raw, &out); err != nil {
		return nil, fmt.Errorf("existing %s is not valid JSON: %w", managedFile, err)
	}
	if out == nil {
		out = ManagedLedger{}
	}
	return out, nil
}

// RecordManaged updates the managed ledger entry for one agent and persists it.
func (s *Store) RecordManaged(agentID string, ids []string) error {
	ledger, err := s.LoadManaged()
	if err != nil {
		return err
	}
	cleaned := make([]string, 0, len(ids))
	seen := map[string]bool{}
	for _, id := range ids {
		if id == "" || seen[id] {
			continue
		}
		seen[id] = true
		cleaned = append(cleaned, id)
	}
	sort.Strings(cleaned)
	ledger[agentID] = cleaned
	return s.saveManaged(ledger)
}

func (s *Store) saveManaged(ledger ManagedLedger) error {
	data, err := marshalIndent(ledger)
	if err != nil {
		return err
	}
	return writeAtomic(s.path(managedFile), data, 0o600)
}

func sortServers(servers []Server) {
	sort.SliceStable(servers, func(i, j int) bool { return servers[i].ID < servers[j].ID })
}

// ImportJSON parses either { "mcpServers": { ... } } or a flat { "<id>": { ... } }
// map into normalized servers.
func ImportJSON(raw []byte) ([]Server, error) {
	trimmed := strings.TrimSpace(string(raw))
	if trimmed == "" {
		return nil, fmt.Errorf("empty JSON")
	}
	var root map[string]json.RawMessage
	if err := json.Unmarshal([]byte(trimmed), &root); err != nil {
		return nil, fmt.Errorf("invalid JSON: %w", err)
	}
	wrapped := false
	entries := root
	if inner, ok := root["mcpServers"]; ok {
		var w map[string]json.RawMessage
		if err := json.Unmarshal(inner, &w); err != nil {
			return nil, fmt.Errorf("mcpServers must be an object: %w", err)
		}
		entries = w
		wrapped = true
	}
	out := make([]Server, 0, len(entries))
	for id, rawEntry := range entries {
		var probe map[string]any
		if err := json.Unmarshal(rawEntry, &probe); err != nil {
			return nil, fmt.Errorf("server %q must be an object", id)
		}
		// Flat maps may carry envelope keys alongside servers; only accept
		// entries that look like an MCP server definition.
		_, hasCommand := probe["command"]
		_, hasURL := probe["url"]
		if !hasCommand && !hasURL {
			if wrapped {
				return nil, fmt.Errorf("server %q has neither command nor url", id)
			}
			continue
		}
		var srv Server
		if err := json.Unmarshal(rawEntry, &srv); err != nil {
			return nil, fmt.Errorf("server %q is invalid: %w", id, err)
		}
		if _, hasType := probe["type"]; hasType && srv.Transport == "" {
			srv.Transport = strings.ToLower(strings.TrimSpace(fmt.Sprint(probe["type"])))
		}
		srv.ID = id
		normalized, err := Normalize(srv)
		if err != nil {
			return nil, fmt.Errorf("server %q: %w", id, err)
		}
		out = append(out, normalized)
	}
	sortServers(out)
	return out, nil
}

// ---------- renderers ----------

// Preview returns the rendered content for one agent with secrets masked as
// "***". When redacted is false the real secret values are included.
func (s *Store) Preview(agentID string, targets []AgentTarget, redacted bool) (string, string, string, error) {
	target, ok := findTarget(targets, agentID)
	if !ok {
		return "", "", "", fmt.Errorf("unsupported agent %q", agentID)
	}
	if IsPluginFormat(target.Format) {
		return "", "", "", fmt.Errorf("plugin target requires HTTP sync adapter")
	}
	full, err := s.LoadWithSecrets()
	if err != nil {
		return "", "", "", err
	}
	ledger, err := s.LoadManaged()
	if err != nil {
		return "", "", "", err
	}
	rendered, err := renderOne(target, full, ledger[target.ID], redacted)
	if err != nil {
		return "", "", "", err
	}
	return target.ConfigPath, target.Format, string(rendered), nil
}

// SyncResult reports what happened to one agent's configuration file.
type SyncResult struct {
	Agent   string `json:"agent"`
	Path    string `json:"path"`
	Written []string `json:"written,omitempty"`
	Removed []string `json:"removed,omitempty"`
	Status  string `json:"status"`
	Error   string `json:"error,omitempty"`
}

// Sync writes every bound server into each installed agent's config file,
// leaving uninstalled agents untouched unless forceAll is true.
func (s *Store) Sync(targets []AgentTarget, installed map[string]bool, forceAll bool) ([]SyncResult, error) {
	full, err := s.LoadWithSecrets()
	if err != nil {
		return nil, err
	}
	ledger, err := s.LoadManaged()
	if err != nil {
		return nil, err
	}
	results := make([]SyncResult, 0, len(targets))
	for _, target := range targets {
		res := SyncResult{Agent: target.ID, Path: target.ConfigPath}
		if IsPluginFormat(target.Format) {
			res.Status = "error"
			res.Error = "plugin target requires HTTP sync adapter"
			results = append(results, res)
			continue
		}
		desired := desiredForAgent(full, target.ID)
		if !forceAll && installed != nil && !installed[target.ID] {
			res.Status = "skipped"
			if len(desired) > 0 {
				res.Error = "agent is not installed"
			}
			results = append(results, res)
			continue
		}
		prevManaged := ledger[target.ID]
		written, removed, err := syncTarget(target, desired, prevManaged)
		if err != nil {
			res.Status = "error"
			res.Error = err.Error()
			results = append(results, res)
			continue
		}
		ledger[target.ID] = sortedIDs(desired)
		res.Written = written
		res.Removed = removed
		res.Status = "synced"
		results = append(results, res)
	}
	if err := s.saveManaged(ledger); err != nil {
		return results, err
	}
	return results, nil
}

func sortedIDs(desired map[string]Server) []string {
	out := make([]string, 0, len(desired))
	for id := range desired {
		out = append(out, id)
	}
	sort.Strings(out)
	return out
}

// desiredForAgent returns the servers bound to this agent as id -> server
// (with real secret values), plus the sorted id order.
func desiredForAgent(cat Catalog, agentID string) map[string]Server {
	out := map[string]Server{}
	for id, agents := range cat.Bindings {
		for _, a := range agents {
			if a == agentID {
				if srv, ok := findServer(cat, id); ok {
					out[id] = srv
				}
				break
			}
		}
	}
	return out
}

// syncTarget writes the desired entries into the config file and mirrors the
// result to any extra path the agent also reads.
func syncTarget(target AgentTarget, desired map[string]Server, prevManaged []string) ([]string, []string, error) {
	var written, removed []string
	paths := append([]string{target.ConfigPath}, target.ExtraPaths...)
	for i, path := range paths {
		existing, err := os.ReadFile(path)
		if err != nil && !os.IsNotExist(err) {
			return written, removed, err
		}
		content, w, r, err := renderContent(target.Format, existing, desired, prevManaged, false)
		if err != nil {
			return written, removed, err
		}
		if err := writeAtomic(path, content, 0o600); err != nil {
			return written, removed, err
		}
		if i == 0 {
			written, removed = w, r
		}
	}
	return written, removed, nil
}

func renderOne(target AgentTarget, cat Catalog, prevManaged []string, redacted bool) ([]byte, error) {
	desired := map[string]Server{}
	for id, agents := range cat.Bindings {
		for _, a := range agents {
			if a == target.ID {
				if srv, ok := findServer(cat, id); ok {
					desired[id] = srv
				}
				break
			}
		}
	}
	existing, err := os.ReadFile(target.ConfigPath)
	if err != nil && !os.IsNotExist(err) {
		return nil, err
	}
	content, _, _, err := renderContent(target.Format, existing, desired, prevManaged, redacted)
	return content, err
}

func renderContent(format string, existing []byte, desired map[string]Server, prevManaged []string, redacted bool) ([]byte, []string, []string, error) {
	if IsPluginFormat(format) {
		return nil, nil, nil, fmt.Errorf("plugin target requires HTTP sync adapter")
	}
	prevSet := map[string]bool{}
	for _, id := range prevManaged {
		prevSet[id] = true
	}
	switch format {
	case formatJSONServers:
		return renderJSONServers(existing, desired, prevSet, redacted)
	case formatJSONMCP:
		return renderJSONMCP(existing, desired, prevSet, redacted)
	case formatJSONCMDC:
		return renderJSONCMDC(existing, desired, prevSet, redacted)
	case formatTOMLServers:
		return renderTOMLServers(existing, desired, prevSet, redacted)
	case formatDSHCordis:
		return renderDSHCordis(existing, desired, prevSet, redacted)
	default:
		return nil, nil, nil, fmt.Errorf("unsupported format %q", format)
	}
}

// dropStale removes stale entries (managed before, no longer desired). Entries
// in desired are never treated as stale, and user-authored entries not in
// prevSet are preserved untouched.
func dropStale(section map[string]any, prevSet map[string]bool, desired map[string]Server) []string {
	removed := []string{}
	for id := range prevSet {
		if _, stillBound := desired[id]; stillBound {
			continue
		}
		if _, existed := section[id]; existed {
			delete(section, id)
			removed = append(removed, id)
		}
	}
	return sortedStrings(removed)
}

func renderJSONServers(existing []byte, desired map[string]Server, prevSet map[string]bool, redacted bool) ([]byte, []string, []string, error) {
	root := map[string]any{}
	if trimmed := strings.TrimSpace(string(existing)); trimmed != "" {
		if err := json.Unmarshal([]byte(trimmed), &root); err != nil || root == nil {
			return nil, nil, nil, fmt.Errorf("existing config is not a JSON object: %w", err)
		}
	}
	section, _ := root["mcpServers"].(map[string]any)
	if section == nil {
		section = map[string]any{}
	}
	removed := dropStale(section, prevSet, desired)
	for id, srv := range desired {
		section[id] = jsonServerEntry(srv, redacted)
	}
	root["mcpServers"] = section
	data, err := marshalIndent(root)
	if err != nil {
		return nil, nil, nil, err
	}
	return data, sortedMapKeys(desired), removed, nil
}

func renderJSONMCP(existing []byte, desired map[string]Server, prevSet map[string]bool, redacted bool) ([]byte, []string, []string, error) {
	root := map[string]any{}
	if trimmed := strings.TrimSpace(string(existing)); trimmed != "" {
		cleaned := stripJSONComments(trimmed)
		if err := json.Unmarshal([]byte(cleaned), &root); err != nil || root == nil {
			return nil, nil, nil, fmt.Errorf("existing config is not a JSON object: %w", err)
		}
	}
	section, _ := root["mcp"].(map[string]any)
	if section == nil {
		section = map[string]any{}
	}
	removed := dropStale(section, prevSet, desired)
	for id, srv := range desired {
		section[id] = opencodeEntry(srv, redacted)
	}
	root["mcp"] = section
	data, err := marshalIndent(root)
	if err != nil {
		return nil, nil, nil, err
	}
	return data, sortedMapKeys(desired), removed, nil
}

func jsonServerEntry(srv Server, redacted bool) map[string]any {
	entry := map[string]any{}
	if srv.Transport == transportStdio {
		entry["command"] = srv.Command
		if len(srv.Args) > 0 {
			entry["args"] = srv.Args
		}
		if env := renderEnv(srv.Env, redacted); len(env) > 0 {
			entry["env"] = env
		}
		return entry
	}
	entry["type"] = srv.Transport
	entry["url"] = srv.URL
	if headers := renderEnv(srv.Headers, redacted); len(headers) > 0 {
		entry["headers"] = headers
	}
	return entry
}

func opencodeEntry(srv Server, redacted bool) map[string]any {
	entry := map[string]any{"enabled": true}
	if srv.Transport == transportStdio {
		cmd := append([]string{srv.Command}, srv.Args...)
		entry["type"] = "local"
		entry["command"] = cmd
		if env := renderEnv(srv.Env, redacted); len(env) > 0 {
			entry["environment"] = env
		}
		return entry
	}
	entry["type"] = "remote"
	entry["url"] = srv.URL
	if headers := renderEnv(srv.Headers, redacted); len(headers) > 0 {
		entry["headers"] = headers
	}
	return entry
}

func renderEnv(m map[string]string, redacted bool) map[string]string {
	if len(m) == 0 {
		return nil
	}
	out := make(map[string]string, len(m))
	for k, v := range m {
		if redacted && isSecretKey(k) {
			out[k] = "***"
		} else {
			out[k] = v
		}
	}
	return out
}

// renderTOMLServers preserves all non-managed content and rewrites only the
// block between the BEGIN/END markers.
func renderJSONCMDC(existing []byte, desired map[string]Server, prevSet map[string]bool, redacted bool) ([]byte, []string, []string, error) {
	root := map[string]any{}
	if trimmed := strings.TrimSpace(string(existing)); trimmed != "" {
		if err := json.Unmarshal([]byte(trimmed), &root); err != nil || root == nil {
			return nil, nil, nil, fmt.Errorf("existing config is not a JSON object: %w", err)
		}
	}
	section, _ := root["mcpServers"].(map[string]any)
	if section == nil {
		section = map[string]any{}
	}
	removed := dropStale(section, prevSet, desired)
	for id, srv := range desired {
		section[id] = cmdcServerEntry(srv, redacted)
	}
	root["mcpServers"] = section
	data, err := marshalIndent(root)
	if err != nil {
		return nil, nil, nil, err
	}
	return data, sortedMapKeys(desired), removed, nil
}

// cmdcServerEntry renders the shape `cmdc mcp add --scope user` writes into
// ~/.commandcode/mcp.json: transport + enabled are required for the server to
// show as enabled in `cmdc mcp list`; http servers use "http" (not "sse").
func cmdcServerEntry(srv Server, redacted bool) map[string]any {
	entry := map[string]any{"enabled": true}
	if srv.Transport == transportStdio {
		entry["transport"] = "stdio"
		entry["command"] = srv.Command
		if len(srv.Args) > 0 {
			entry["args"] = srv.Args
		}
		if env := renderEnv(srv.Env, redacted); len(env) > 0 {
			entry["env"] = env
		}
		return entry
	}
	entry["transport"] = "http"
	entry["url"] = srv.URL
	if headers := renderEnv(srv.Headers, redacted); len(headers) > 0 {
		entry["headers"] = headers
	}
	return entry
}

// dshServerName constrains server names to dsh-mcp-client's accepted pattern
// ([A-Za-z0-9_-]{1,32}); Normalize already enforces the character class.
func dshServerName(id string) string {
	if len(id) > 32 {
		return id[:32]
	}
	return id
}

// renderDSHCordis appends a managed block of Cordis `insert` patch entries to
// the profile's cordis.patch.yml (a top-level YAML array). Existing user
// entries and comments are preserved; only the block between the BEGIN/END
// markers is rewritten. When no servers are desired the block is dropped.
func renderDSHCordis(existing []byte, desired map[string]Server, prevSet map[string]bool, redacted bool) ([]byte, []string, []string, error) {
	text := string(existing)
	clean, hadBlock := stripManagedBlock(text)
	prev := previousManagedFromBlock(text)
	for id := range prevSet {
		prev[id] = true
	}
	removed := []string{}
	for id := range prev {
		if _, stillBound := desired[id]; !stillBound {
			removed = append(removed, id)
		}
	}
	if len(desired) == 0 {
		out := strings.TrimRight(clean, "\n")
		if out != "" {
			out += "\n"
		}
		return []byte(out), []string{}, sortedStrings(removed), nil
	}
	// The shipped cordis.patch.yml is `[]` when empty. Merging a block list
	// onto a flow-style empty array is invalid YAML, so restate the empty
	// array as nothing before appending (only when the file holds no other
	// content besides comments and the empty array literal).
	clean = stripEmptyFlowArray(clean)

	ids := sortedMapKeys(desired)
	var block strings.Builder
	for _, id := range ids {
		srv := desired[id]
		name := dshServerName(id)
		block.WriteString("- insert:\n")
		block.WriteString("    - id: lwt-mcp-" + name + "\n")
		block.WriteString("      name: '@deepseek-ai/dsh-mcp-client'\n")
		block.WriteString("      config:\n")
		block.WriteString("        serverName: " + name + "\n")
		if srv.Transport == transportStdio {
			block.WriteString("        transport: stdio\n")
			block.WriteString("        command: " + yamlQuote(srv.Command) + "\n")
			if len(srv.Args) == 0 {
				block.WriteString("        args: []\n")
			} else {
				block.WriteString("        args:\n")
				for _, a := range srv.Args {
					block.WriteString("          - " + yamlQuote(a) + "\n")
				}
			}
			env := renderEnv(srv.Env, redacted)
			if len(env) == 0 {
				block.WriteString("        env: {}\n")
			} else {
				block.WriteString("        env:\n")
				for _, k := range sortedKeys(env) {
					block.WriteString("          " + k + ": " + yamlQuote(env[k]) + "\n")
				}
			}
			block.WriteString("        cwd: !!js process.cwd()\n")
		} else {
			block.WriteString("        transport: streamable-http\n")
			block.WriteString("        url: " + yamlQuote(srv.URL) + "\n")
			headers := renderEnv(srv.Headers, redacted)
			if len(headers) == 0 {
				block.WriteString("        headers: {}\n")
			} else {
				block.WriteString("        headers:\n")
				for _, k := range sortedKeys(headers) {
					block.WriteString("          " + k + ": " + yamlQuote(headers[k]) + "\n")
				}
			}
		}
		block.WriteString("\n")
	}
	out := strings.TrimRight(clean, "\n")
	if out != "" {
		out += "\n"
	}
	out += blockBegin + "\n" + strings.TrimRight(block.String(), "\n") + "\n" + blockEnd + "\n"
	_ = hadBlock
	return []byte(out), ids, sortedStrings(removed), nil
}

// stripEmptyFlowArray removes a lone `[]` array literal (the shipped empty
// cordis.patch.yml) so a block-sequence managed section can be appended.
func stripEmptyFlowArray(text string) string {
	lines := strings.Split(text, "\n")
	hasArray := false
	kept := make([]string, 0, len(lines))
	for _, line := range lines {
		trimmed := strings.TrimSpace(line)
		if trimmed == "[]" {
			hasArray = true
			continue
		}
		if trimmed == "" || strings.HasPrefix(trimmed, "#") || !hasArray {
			kept = append(kept, line)
		}
	}
	if !hasArray {
		return text
	}
	return strings.Join(kept, "\n")
}

// yamlQuote renders a scalar as a JSON double-quoted string, which is valid
// YAML and escapes quotes, backslashes and control characters.
func yamlQuote(value string) string {
	raw, err := json.Marshal(value)
	if err != nil {
		return `"` + strings.ReplaceAll(value, `"`, `\"`) + `"`
	}
	return string(raw)
}

func renderTOMLServers(existing []byte, desired map[string]Server, prevSet map[string]bool, redacted bool) ([]byte, []string, []string, error) {
	text := string(existing)
	// Remove any existing managed block first, then repair damaged remnants
	// (orphan END markers with their preceding mcp_servers tables).
	clean, _ := stripManagedBlocks(text)
	clean = stripOrphanManagedEnd(clean)
	clean = stripTOMLServerSections(clean, desired)
	prev := previousManagedFromBlock(text)
	for id := range prevSet {
		prev[id] = true
	}
	removed := []string{}
	for id := range prev {
		if _, stillBound := desired[id]; !stillBound {
			removed = append(removed, id)
		}
	}
	if len(desired) == 0 {
		if err := validateTOMLDuplicateKeys(clean); err != nil {
			return nil, nil, nil, fmt.Errorf("refusing to write Codex TOML with duplicate keys: %w", err)
		}
		return []byte(clean), []string{}, sortedStrings(removed), nil
	}
	block := strings.Builder{}
	ids := sortedMapKeys(desired)
	for _, id := range ids {
		srv := desired[id]
		fmt.Fprintf(&block, "[mcp_servers.%s]\n", id)
		if srv.Transport == transportStdio {
			fmt.Fprintf(&block, "command = %q\n", srv.Command)
			block.WriteString("args = " + tomlStringArray(srv.Args) + "\n")
			if len(srv.Env) > 0 {
				block.WriteString("[mcp_servers." + id + ".env]\n")
				for _, k := range sortedKeys(srv.Env) {
					v := srv.Env[k]
					if redacted && isSecretKey(k) {
						v = "***"
					}
					fmt.Fprintf(&block, "%s = %q\n", k, v)
				}
			}
		} else {
			fmt.Fprintf(&block, "url = %q\n", srv.URL)
			fmt.Fprintf(&block, "transport = %q\n", srv.Transport)
			if len(srv.Headers) > 0 {
				block.WriteString("[mcp_servers." + id + ".headers]\n")
				for _, k := range sortedKeys(srv.Headers) {
					v := srv.Headers[k]
					if redacted && isSecretKey(k) {
						v = "***"
					}
					fmt.Fprintf(&block, "%s = %q\n", k, v)
				}
			}
		}
		block.WriteString("\n")
	}
	out := strings.TrimRight(clean, "\n")
	if out != "" {
		out += "\n\n"
	}
	out += blockBegin + "\n" + block.String() + blockEnd + "\n"
	if err := validateTOMLDuplicateKeys(out); err != nil {
		return nil, nil, nil, fmt.Errorf("refusing to write Codex TOML with duplicate keys: %w", err)
	}
	return []byte(out), ids, sortedStrings(removed), nil
}

// previousManagedFromBlock extracts the mcp server ids inside an existing
// managed block so removals are detected even when the ledger is absent.
func previousManagedFromBlock(text string) map[string]bool {
	out := map[string]bool{}
	start := strings.Index(text, blockBegin)
	if start < 0 {
		return out
	}
	endRel := strings.Index(text[start:], blockEnd)
	if endRel < 0 {
		return out
	}
	body := text[start : start+endRel]
	for _, line := range strings.Split(body, "\n") {
		trimmed := strings.TrimSpace(line)
		if !strings.HasPrefix(trimmed, "[mcp_servers.") {
			continue
		}
		rest := strings.TrimPrefix(trimmed, "[mcp_servers.")
		rest = strings.TrimSuffix(rest, "]")
		if rest == "" || strings.Contains(rest, ".") {
			continue
		}
		out[rest] = true
	}
	return out
}

// stripManagedBlock removes everything from blockBegin through blockEnd
// inclusive, preserving surrounding content.
func stripManagedBlock(text string) (string, bool) {
	start := strings.Index(text, blockBegin)
	if start < 0 {
		return text, false
	}
	endRel := strings.Index(text[start:], blockEnd)
	if endRel < 0 {
		return text, false
	}
	end := start + endRel + len(blockEnd)
	// Consume a trailing newline so repeated syncs don't accumulate blanks.
	if end < len(text) && text[end] == '\n' {
		end++
	}
	before := strings.TrimRight(text[:start], "\n")
	after := strings.TrimLeft(text[end:], "\n")
	switch {
	case before == "" && after == "":
		return "", true
	case before == "":
		return after, true
	case after == "":
		return before + "\n", true
	default:
		return before + "\n\n" + after, true
	}
}

// stripManagedBlocks repeatedly removes complete BEGIN..END managed blocks so
// repeated or duplicated blocks converge to a single clean managed section.
func stripManagedBlocks(text string) (string, bool) {
	changed := false
	for {
		clean, ok := stripManagedBlock(text)
		if !ok {
			return text, changed
		}
		text = clean
		changed = true
	}
}

// stripOrphanManagedEnd removes stray END markers left behind when a BEGIN
// marker was lost, together with the contiguous managed [mcp_servers.*] table
// sections immediately preceding them. Unrelated user tables and keys stay.
func stripOrphanManagedEnd(text string) string {
	for {
		lines := strings.Split(text, "\n")
		idx := -1
		for i, line := range lines {
			if strings.TrimSpace(line) == blockEnd {
				idx = i
				break
			}
		}
		if idx < 0 {
			return text
		}
		removeFrom := idx
		j := idx - 1
		for j >= 0 {
			for j >= 0 && strings.TrimSpace(lines[j]) == "" {
				j--
			}
			if j < 0 {
				break
			}
			h := j
			for h >= 0 {
				if _, ok := tomlSingleTableHeaderSegments(lines[h]); ok {
					break
				}
				h--
			}
			if h < 0 {
				break
			}
			segs, _ := tomlSingleTableHeaderSegments(lines[h])
			if !isMCPServerTableSegments(segs) {
				break
			}
			removeFrom = h
			j = h - 1
		}
		newLines := make([]string, 0, len(lines))
		newLines = append(newLines, lines[:removeFrom]...)
		newLines = append(newLines, lines[idx+1:]...)
		text = strings.Join(newLines, "\n")
	}
}

// stripTOMLServerSections removes any table sections for the servers we are
// about to write (both the main table and its .env/.headers subtables) that
// live outside the managed block. This prevents duplicate TOML table keys.
func stripTOMLServerSections(text string, desired map[string]Server) string {
	if len(desired) == 0 {
		return text
	}
	lines := strings.Split(text, "\n")
	out := make([]string, 0, len(lines))
	dropping := false
	for _, line := range lines {
		if segs, ok := tomlSingleTableHeaderSegments(line); ok {
			if len(segs) >= 2 && segs[0] == "mcp_servers" {
				if _, exists := desired[segs[1]]; exists {
					dropping = true
					continue
				}
			}
			dropping = false
		} else if isTOMLArrayTableHeader(line) {
			dropping = false
		}
		if dropping {
			continue
		}
		out = append(out, line)
	}
	return strings.Join(out, "\n")
}

func isMCPServerTableSegments(segs []string) bool {
	return len(segs) >= 2 && segs[0] == "mcp_servers"
}

func tomlHeaderInner(line string) (string, bool) {
	t := strings.TrimSpace(line)
	if strings.HasPrefix(t, "[[") {
		if !strings.HasSuffix(t, "]]") || len(t) < 4 {
			return "", false
		}
		return strings.TrimSpace(t[2 : len(t)-2]), true
	}
	if strings.HasPrefix(t, "[") && strings.HasSuffix(t, "]") && len(t) >= 2 {
		return strings.TrimSpace(t[1 : len(t)-1]), true
	}
	return "", false
}

func tomlSingleTableHeaderSegments(line string) ([]string, bool) {
	t := strings.TrimSpace(line)
	if strings.HasPrefix(t, "[[") {
		return nil, false
	}
	inner, ok := tomlHeaderInner(line)
	if !ok {
		return nil, false
	}
	segs := parseDottedKey(inner)
	if len(segs) == 0 {
		return nil, false
	}
	return segs, true
}

func isTOMLArrayTableHeader(line string) bool {
	t := strings.TrimSpace(line)
	return strings.HasPrefix(t, "[[") && strings.HasSuffix(t, "]]")
}

func parseDottedKey(s string) []string {
	var out []string
	var b strings.Builder
	var quote byte
	escaped := false
	flush := func() {
		seg := strings.TrimSpace(b.String())
		b.Reset()
		if seg != "" {
			out = append(out, unquoteTOMLKey(seg))
		}
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		if quote != 0 {
			b.WriteByte(c)
			if quote == '"' && c == '\\' && !escaped {
				escaped = true
				continue
			}
			if c == quote && !escaped {
				quote = 0
			}
			escaped = false
			continue
		}
		switch c {
		case '"', '\'':
			quote = c
			b.WriteByte(c)
		case '.':
			flush()
		default:
			b.WriteByte(c)
		}
	}
	flush()
	return out
}

func unquoteTOMLKey(seg string) string {
	if len(seg) >= 2 && seg[0] == '"' && seg[len(seg)-1] == '"' {
		if u, err := strconv.Unquote(seg); err == nil {
			return u
		}
		return seg[1 : len(seg)-1]
	}
	if len(seg) >= 2 && seg[0] == '\'' && seg[len(seg)-1] == '\'' {
		return seg[1 : len(seg)-1]
	}
	return seg
}

func stripTOMLComment(line string) string {
	var quote byte
	escaped := false
	for i := 0; i < len(line); i++ {
		c := line[i]
		if quote != 0 {
			if quote == '"' && c == '\\' && !escaped {
				escaped = true
				continue
			}
			if c == quote && !escaped {
				quote = 0
			}
			escaped = false
			continue
		}
		if c == '"' || c == '\'' {
			quote = c
			continue
		}
		if c == '#' {
			return line[:i]
		}
	}
	return line
}

func tomlEqualsIndex(line string) int {
	var quote byte
	escaped := false
	for i := 0; i < len(line); i++ {
		c := line[i]
		if quote != 0 {
			if quote == '"' && c == '\\' && !escaped {
				escaped = true
				continue
			}
			if c == quote && !escaped {
				quote = 0
			}
			escaped = false
			continue
		}
		if c == '"' || c == '\'' {
			quote = c
			continue
		}
		if c == '=' {
			return i
		}
	}
	return -1
}

func tomlBracketDelta(line string) int {
	depth := 0
	var quote byte
	escaped := false
	for i := 0; i < len(line); i++ {
		c := line[i]
		if quote != 0 {
			if quote == '"' && c == '\\' && !escaped {
				escaped = true
				continue
			}
			if c == quote && !escaped {
				quote = 0
			}
			escaped = false
			continue
		}
		switch c {
		case '"', '\'':
			quote = c
		case '[', '{':
			depth++
		case ']', '}':
			depth--
		}
	}
	return depth
}

// validateTOMLDuplicateKeys rejects generated TOML that defines the same table
// header or key path more than once. It is intentionally dependency-free and
// only guards the subset relevant to agent config files.
func validateTOMLDuplicateKeys(text string) error {
	lines := strings.Split(text, "\n")
	values := map[string]bool{}
	tables := map[string]bool{}
	var current []string
	arrayDepth := 0
	inBasicMulti, inLiteralMulti := false, false
	inArrayTable := false
	for _, raw := range lines {
		if inBasicMulti || inLiteralMulti {
			if inBasicMulti && strings.Contains(raw, `"""`) {
				inBasicMulti = false
			}
			if inLiteralMulti && strings.Contains(raw, `'''`) {
				inLiteralMulti = false
			}
			continue
		}
		line := stripTOMLComment(raw)
		trimmed := strings.TrimSpace(line)
		if trimmed == "" {
			continue
		}
		if arrayDepth > 0 {
			arrayDepth += tomlBracketDelta(trimmed)
			if arrayDepth < 0 {
				arrayDepth = 0
			}
			continue
		}
		if isTOMLArrayTableHeader(trimmed) {
			inner, _ := tomlHeaderInner(trimmed)
			segs := parseDottedKey(inner)
			if len(segs) > 0 {
				current = segs
			}
			inArrayTable = true
			continue
		}
		if segs, ok := tomlSingleTableHeaderSegments(trimmed); ok {
			norm := strings.Join(segs, "\x00")
			display := strings.Join(segs, ".")
			if tables[norm] {
				return fmt.Errorf("duplicate table [%s]", display)
			}
			if values[norm] {
				return fmt.Errorf("table [%s] conflicts with an existing key", display)
			}
			tables[norm] = true
			current = segs
			inArrayTable = false
			continue
		}
		eq := tomlEqualsIndex(trimmed)
		if eq <= 0 {
			continue
		}
		keySegs := parseDottedKey(strings.TrimSpace(trimmed[:eq]))
		if len(keySegs) == 0 {
			continue
		}
		valPart := strings.TrimSpace(trimmed[eq+1:])
		if strings.Count(valPart, `"""`)%2 == 1 {
			inBasicMulti = true
			continue
		}
		if strings.Count(valPart, `'''`)%2 == 1 {
			inLiteralMulti = true
			continue
		}
		if delta := tomlBracketDelta(valPart); delta > 0 {
			arrayDepth = delta
		}
		if inArrayTable {
			continue
		}
		full := make([]string, 0, len(current)+len(keySegs))
		full = append(full, current...)
		full = append(full, keySegs...)
		norm := strings.Join(full, "\x00")
		display := strings.Join(full, ".")
		if values[norm] {
			return fmt.Errorf("duplicate key %s", display)
		}
		if tables[norm] {
			return fmt.Errorf("key %s conflicts with an existing table", display)
		}
		values[norm] = true
	}
	return nil
}

func tomlStringArray(items []string) string {
	if len(items) == 0 {
		return "[]"
	}
	parts := make([]string, 0, len(items))
	for _, it := range items {
		parts = append(parts, fmt.Sprintf("%q", it))
	}
	return "[" + strings.Join(parts, ", ") + "]"
}

// ---------- helpers ----------

func findTarget(targets []AgentTarget, id string) (AgentTarget, bool) {
	for _, t := range targets {
		if t.ID == id {
			return t, true
		}
	}
	return AgentTarget{}, false
}

func findServer(cat Catalog, id string) (Server, bool) {
	for _, srv := range cat.Servers {
		if srv.ID == id {
			return srv, true
		}
	}
	return Server{}, false
}

func sortedMapKeys(m map[string]Server) []string {
	out := make([]string, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}

func sortedKeys(m map[string]string) []string {
	out := make([]string, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}

func sortedStrings(in []string) []string {
	out := append([]string(nil), in...)
	sort.Strings(out)
	return out
}

func marshalIndent(value any) ([]byte, error) {
	raw, err := json.MarshalIndent(value, "", "  ")
	if err != nil {
		return nil, err
	}
	return append(raw, '\n'), nil
}

func writeAtomic(path string, data []byte, mode os.FileMode) error {
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(dir, ".mcp-*.tmp")
	if err != nil {
		return err
	}
	name := tmp.Name()
	defer os.Remove(name)
	if _, err := tmp.Write(data); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if err := os.Chmod(name, mode); err != nil {
		return err
	}
	return os.Rename(name, path)
}

func stripJSONComments(input string) string {
	lines := strings.Split(input, "\n")
	out := make([]string, 0, len(lines))
	for _, line := range lines {
		if strings.HasPrefix(strings.TrimSpace(line), "//") {
			continue
		}
		out = append(out, line)
	}
	return strings.Join(out, "\n")
}
