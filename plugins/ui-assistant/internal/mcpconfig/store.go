// Package mcpconfig validates, normalizes and persists MCP server metadata and
// their encrypted env/header secrets.
package mcpconfig

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"

	"linuxwebtool.local/ui-assistant/internal/netguard"
	"linuxwebtool.local/ui-assistant/internal/store"
	"linuxwebtool.local/ui-assistant/internal/vault"
)

const (
	// FileName is the non-secret MCP registry file inside the state directory.
	FileName = "mcp_servers.json"
	// SecretsSecretName is the vault entry holding encrypted env/header values.
	SecretsSecretName = "mcp-secrets"
	// SourceAgentsHub is the only accepted snapshot source.
	SourceAgentsHub = "agents-hub"

	MaxServers       = 64
	MaxSnapshotBytes = 256 << 10
	MaxArgs          = 64
	MaxArgBytes      = 4096
	MaxArgsBytes     = 64 << 10
	MaxEnvEntries    = 64
	MaxHeaderEntries = 64
	MaxKeyBytes      = 128
	MaxValueBytes    = 8192
	MaxNameBytes     = 120
	MaxDescBytes     = 1000
	MaxCommandBytes  = 512
	MaxURLBytes      = 2048
	MaxRevisionBytes = 256
)

var (
	idRe           = regexp.MustCompile(`^[A-Za-z0-9_-]{1,64}$`)
	envKeyRe       = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]{0,127}$`)
	headerKeyRe    = regexp.MustCompile("^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,128}$")
	shellMetaChars = " \t\r\n;|&$`<>(){}[]*?!~\\\"'"
)

// ValidationError reports an invalid MCP snapshot or server definition.
type ValidationError struct {
	Message string
}

func (e *ValidationError) Error() string { return e.Message }

func invalid(format string, args ...any) error {
	return &ValidationError{Message: fmt.Sprintf(format, args...)}
}

// SecretKeyRefs lists sensitive key names (never values) exposed by a server.
type SecretKeyRefs struct {
	Env     []string `json:"env,omitempty"`
	Headers []string `json:"headers,omitempty"`
}

// Server is the persisted non-secret MCP server record.
type Server struct {
	ID          string         `json:"id"`
	Name        string         `json:"name"`
	Description string         `json:"description,omitempty"`
	Transport   string         `json:"transport"`
	Command     string         `json:"command,omitempty"`
	Args        []string       `json:"args,omitempty"`
	URL         string         `json:"url,omitempty"`
	SecretKeys  *SecretKeyRefs `json:"secretKeys,omitempty"`
}

// ServerSecrets holds sensitive env/header values for one server (vault only).
type ServerSecrets struct {
	Env     map[string]string `json:"env,omitempty"`
	Headers map[string]string `json:"headers,omitempty"`
}

// ServerInput is one server entry in an inbound sync snapshot.
type ServerInput struct {
	ID          string            `json:"id"`
	Name        string            `json:"name"`
	Description string            `json:"description"`
	Transport   string            `json:"transport"`
	Command     string            `json:"command"`
	Args        []string          `json:"args"`
	URL         string            `json:"url"`
	Env         map[string]string `json:"env"`
	Headers     map[string]string `json:"headers"`
}

// Snapshot is the agents-hub owned complete server set.
type Snapshot struct {
	Source   string        `json:"source"`
	Revision string        `json:"revision"`
	Servers  []ServerInput `json:"servers"`
}

// Registry is the persisted mcp_servers.json document.
type Registry struct {
	SchemaVersion int      `json:"schemaVersion"`
	Source        string   `json:"source"`
	Revision      string   `json:"revision"`
	Servers       []Server `json:"servers"`
}

// Spec is a server merged with its decrypted secrets for runtime hooks.
type Spec struct {
	Server
	Env     map[string]string
	Headers map[string]string
}

// SyncResult describes the outcome of persisting a snapshot.
type SyncResult struct {
	Changed bool
	Saved   int
	Removed int
	Specs   []Spec
}

// Store persists the non-secret registry file and the encrypted secrets vault entry.
type Store struct {
	mu    sync.Mutex
	state *store.Store
	path  string
}

// New builds an MCP config store backed by the plugin state store.
func New(state *store.Store) *Store {
	return &Store{state: state, path: filepath.Join(state.Dir(), FileName)}
}

// Path returns the registry file path.
func (s *Store) Path() string { return s.path }

func (s *Store) loadRegistry() (Registry, bool, error) {
	data, err := os.ReadFile(s.path)
	if errors.Is(err, os.ErrNotExist) {
		return Registry{SchemaVersion: 1, Servers: []Server{}}, false, nil
	}
	if err != nil {
		return Registry{}, false, err
	}
	var reg Registry
	if err := json.Unmarshal(data, &reg); err != nil {
		return Registry{}, false, fmt.Errorf("parse %s: %w", FileName, err)
	}
	if reg.Servers == nil {
		reg.Servers = []Server{}
	}
	if len(reg.Servers) > MaxServers {
		return Registry{}, false, errors.New("stored mcp registry exceeds server limit")
	}
	return reg, true, nil
}

func (s *Store) loadSecrets() (map[string]ServerSecrets, error) {
	raw, err := s.state.Vault().Get(SecretsSecretName)
	if errors.Is(err, vault.ErrNotFound) {
		return map[string]ServerSecrets{}, nil
	}
	if err != nil {
		return nil, err
	}
	out := map[string]ServerSecrets{}
	if err := json.Unmarshal([]byte(raw), &out); err != nil {
		return nil, fmt.Errorf("parse %s: %w", SecretsSecretName, err)
	}
	if out == nil {
		out = map[string]ServerSecrets{}
	}
	return out, nil
}

// Load returns the persisted registry and decrypted server secrets.
func (s *Store) Load() (Registry, map[string]ServerSecrets, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	reg, _, err := s.loadRegistry()
	if err != nil {
		return Registry{}, nil, err
	}
	sec, err := s.loadSecrets()
	if err != nil {
		return Registry{}, nil, err
	}
	return reg, sec, nil
}

// Specs returns all persisted servers merged with decrypted secrets.
func (s *Store) Specs() ([]Spec, error) {
	reg, sec, err := s.Load()
	if err != nil {
		return nil, err
	}
	return buildSpecs(reg, sec), nil
}

func buildSpecs(reg Registry, sec map[string]ServerSecrets) []Spec {
	out := make([]Spec, 0, len(reg.Servers))
	for _, srv := range reg.Servers {
		sp := Spec{Server: srv}
		if ss, ok := sec[srv.ID]; ok {
			sp.Env = cloneMap(ss.Env)
			sp.Headers = cloneMap(ss.Headers)
		}
		out = append(out, sp)
	}
	return out
}

func cloneMap(in map[string]string) map[string]string {
	if len(in) == 0 {
		return nil
	}
	out := make(map[string]string, len(in))
	for k, v := range in {
		out[k] = v
	}
	return out
}

func sortedKeys(m map[string]string) []string {
	if len(m) == 0 {
		return nil
	}
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	return keys
}

// Normalize validates and canonicalizes a snapshot.
func Normalize(snap Snapshot) (Registry, map[string]ServerSecrets, error) {
	if strings.TrimSpace(snap.Source) != SourceAgentsHub {
		return Registry{}, nil, invalid("source must be %q", SourceAgentsHub)
	}
	if len(snap.Servers) > MaxServers {
		return Registry{}, nil, invalid("servers must contain at most %d entries", MaxServers)
	}
	if snap.Revision != "" {
		rev := strings.TrimSpace(snap.Revision)
		if rev == "" || len(rev) > MaxRevisionBytes || hasControl(rev) {
			return Registry{}, nil, invalid("revision must be a printable string of at most %d bytes", MaxRevisionBytes)
		}
	}

	total := 0
	addLen := func(n int) error {
		total += n
		if total > MaxSnapshotBytes {
			return invalid("snapshot exceeds %d bytes", MaxSnapshotBytes)
		}
		return nil
	}

	registry := Registry{SchemaVersion: 1, Source: SourceAgentsHub, Servers: make([]Server, 0, len(snap.Servers))}
	secrets := make(map[string]ServerSecrets)
	seen := make(map[string]bool, len(snap.Servers))

	for _, in := range snap.Servers {
		id := strings.TrimSpace(in.ID)
		if !idRe.MatchString(id) {
			return Registry{}, nil, invalid("server id must match ^[A-Za-z0-9_-]{1,64}$")
		}
		if seen[id] {
			return Registry{}, nil, invalid("duplicate server id %q", id)
		}
		seen[id] = true
		if err := addLen(len(id)); err != nil {
			return Registry{}, nil, err
		}

		name := strings.TrimSpace(in.Name)
		if name == "" || len(name) > MaxNameBytes || hasControl(name) {
			return Registry{}, nil, invalid("server %q: name must be non-empty and <= %d bytes without control characters", id, MaxNameBytes)
		}
		desc := strings.TrimSpace(in.Description)
		if len(desc) > MaxDescBytes || hasControl(desc) {
			return Registry{}, nil, invalid("server %q: description invalid", id)
		}
		if err := addLen(len(name) + len(desc)); err != nil {
			return Registry{}, nil, err
		}

		transport := strings.ToLower(strings.TrimSpace(in.Transport))
		srv := Server{ID: id, Name: name, Description: desc, Transport: transport}
		switch transport {
		case "stdio":
			cmd := strings.TrimSpace(in.Command)
			if cmd == "" || len(cmd) > MaxCommandBytes || hasControl(cmd) || strings.ContainsAny(cmd, shellMetaChars) {
				return Registry{}, nil, invalid("server %q: stdio command is invalid", id)
			}
			if strings.TrimSpace(in.URL) != "" {
				return Registry{}, nil, invalid("server %q: stdio server must not set url", id)
			}
			if len(in.Args) > MaxArgs {
				return Registry{}, nil, invalid("server %q: too many args (max %d)", id, MaxArgs)
			}
			args := make([]string, 0, len(in.Args))
			argBytes := 0
			for _, a := range in.Args {
				if len(a) > MaxArgBytes || hasControl(a) {
					return Registry{}, nil, invalid("server %q: arg is invalid or too long", id)
				}
				argBytes += len(a)
				if argBytes > MaxArgsBytes {
					return Registry{}, nil, invalid("server %q: args exceed %d bytes", id, MaxArgsBytes)
				}
				args = append(args, a)
			}
			if err := addLen(len(cmd) + argBytes); err != nil {
				return Registry{}, nil, err
			}
			srv.Command = cmd
			srv.Args = args
		case "http", "sse":
			rawURL := strings.TrimSpace(in.URL)
			if rawURL == "" || len(rawURL) > MaxURLBytes {
				return Registry{}, nil, invalid("server %q: url is required and <= %d bytes", id, MaxURLBytes)
			}
			if _, err := netguard.ValidateBaseURL(rawURL, true); err != nil {
				return Registry{}, nil, invalid("server %q: url: %v", id, err)
			}
			if strings.TrimSpace(in.Command) != "" || len(in.Args) > 0 {
				return Registry{}, nil, invalid("server %q: http/sse server must not set command or args", id)
			}
			if err := addLen(len(rawURL)); err != nil {
				return Registry{}, nil, err
			}
			srv.URL = rawURL
		default:
			return Registry{}, nil, invalid("server %q: transport must be stdio, http or sse", id)
		}

		if len(in.Env) > MaxEnvEntries {
			return Registry{}, nil, invalid("server %q: env must contain at most %d entries", id, MaxEnvEntries)
		}
		if len(in.Headers) > MaxHeaderEntries {
			return Registry{}, nil, invalid("server %q: headers must contain at most %d entries", id, MaxHeaderEntries)
		}
		env, err := validateMap(id, "env", in.Env, envKeyRe, false, addLen)
		if err != nil {
			return Registry{}, nil, err
		}
		headers, err := validateMap(id, "headers", in.Headers, headerKeyRe, true, addLen)
		if err != nil {
			return Registry{}, nil, err
		}

		if len(env) > 0 || len(headers) > 0 {
			refs := &SecretKeyRefs{Env: sortedKeys(env), Headers: sortedKeys(headers)}
			srv.SecretKeys = refs
			secrets[id] = ServerSecrets{Env: env, Headers: headers}
		}
		registry.Servers = append(registry.Servers, srv)
	}

	sort.Slice(registry.Servers, func(i, j int) bool {
		return registry.Servers[i].ID < registry.Servers[j].ID
	})
	return registry, secrets, nil
}

func validateMap(serverID, field string, in map[string]string, keyRe *regexp.Regexp, header bool, addLen func(int) error) (map[string]string, error) {
	if len(in) == 0 {
		return nil, nil
	}
	out := make(map[string]string, len(in))
	for k, v := range in {
		if len(k) == 0 || len(k) > MaxKeyBytes || !keyRe.MatchString(k) {
			return nil, invalid("server %q: %s key is invalid", serverID, field)
		}
		if len(v) > MaxValueBytes {
			return nil, invalid("server %q: %s value for %q is too long", serverID, field, k)
		}
		if strings.IndexByte(v, 0) >= 0 {
			return nil, invalid("server %q: %s value for %q contains NUL", serverID, field, k)
		}
		if header && strings.ContainsAny(v, "\r\n") {
			return nil, invalid("server %q: %s header %q must be a single line", serverID, field, k)
		}
		if err := addLen(len(k) + len(v)); err != nil {
			return nil, err
		}
		out[k] = v
	}
	return out, nil
}

func hasControl(s string) bool {
	for _, r := range s {
		if r < 0x20 || r == 0x7f {
			return true
		}
	}
	return false
}

func canonicalDocument(reg Registry, sec map[string]ServerSecrets) ([]byte, error) {
	cleanSec := make(map[string]ServerSecrets)
	for id, ss := range sec {
		if len(ss.Env) == 0 && len(ss.Headers) == 0 {
			continue
		}
		cleanSec[id] = ServerSecrets{Env: cloneMap(ss.Env), Headers: cloneMap(ss.Headers)}
	}
	payload := struct {
		Servers []Server                 `json:"servers"`
		Secrets map[string]ServerSecrets `json:"secrets"`
	}{
		Servers: reg.Servers,
		Secrets: cleanSec,
	}
	if payload.Servers == nil {
		payload.Servers = []Server{}
	}
	return json.Marshal(payload)
}

// RevisionFor computes a deterministic revision from normalized servers and secrets.
func RevisionFor(reg Registry, sec map[string]ServerSecrets) string {
	raw, _ := canonicalDocument(reg, sec)
	sum := sha256.Sum256(raw)
	return "sha256:" + hex.EncodeToString(sum[:])
}

func equalState(aReg Registry, aSec map[string]ServerSecrets, bReg Registry, bSec map[string]ServerSecrets) bool {
	aj, aerr := canonicalDocument(aReg, aSec)
	bj, berr := canonicalDocument(bReg, bSec)
	if aerr != nil || berr != nil {
		return false
	}
	return string(aj) == string(bj)
}

// Sync persists a complete agents-hub owned snapshot. It returns Changed=false
// when both revision and canonical server content are unchanged.
func (s *Store) Sync(snap Snapshot) (SyncResult, error) {
	newReg, newSec, err := Normalize(snap)
	if err != nil {
		return SyncResult{}, err
	}
	rev := strings.TrimSpace(snap.Revision)
	if rev == "" {
		rev = RevisionFor(newReg, newSec)
	}
	newReg.Revision = rev

	s.mu.Lock()
	defer s.mu.Unlock()

	oldReg, existed, err := s.loadRegistry()
	if err != nil {
		return SyncResult{}, err
	}
	oldSec, err := s.loadSecrets()
	if err != nil {
		return SyncResult{}, err
	}
	if oldReg.Source == newReg.Source && oldReg.Revision == newReg.Revision && equalState(oldReg, oldSec, newReg, newSec) {
		return SyncResult{Changed: false, Saved: 0, Removed: 0, Specs: buildSpecs(oldReg, oldSec)}, nil
	}

	oldBytes, oldMarshalErr := json.MarshalIndent(oldReg, "", "  ")
	if oldMarshalErr != nil {
		return SyncResult{}, oldMarshalErr
	}
	oldBytes = append(oldBytes, '\n')

	oldIDs := make(map[string]bool, len(oldReg.Servers))
	for _, srv := range oldReg.Servers {
		oldIDs[srv.ID] = true
	}
	removed := 0
	newIDs := make(map[string]bool, len(newReg.Servers))
	for _, srv := range newReg.Servers {
		newIDs[srv.ID] = true
	}
	for id := range oldIDs {
		if !newIDs[id] {
			removed++
		}
	}

	if err := store.WriteJSONAtomic(s.path, newReg); err != nil {
		return SyncResult{}, err
	}
	if err := s.writeSecretsLocked(newSec); err != nil {
		if existed {
			_ = store.WriteRawAtomic(s.path, oldBytes)
		} else {
			_ = os.Remove(s.path)
		}
		return SyncResult{}, err
	}
	return SyncResult{
		Changed: true,
		Saved:   len(newReg.Servers),
		Removed: removed,
		Specs:   buildSpecs(newReg, newSec),
	}, nil
}

func (s *Store) writeSecretsLocked(sec map[string]ServerSecrets) error {
	clean := make(map[string]ServerSecrets)
	for id, ss := range sec {
		if len(ss.Env) == 0 && len(ss.Headers) == 0 {
			continue
		}
		clean[id] = ServerSecrets{Env: cloneMap(ss.Env), Headers: cloneMap(ss.Headers)}
	}
	if len(clean) == 0 {
		return s.state.Vault().Delete(SecretsSecretName)
	}
	raw, err := json.Marshal(clean)
	if err != nil {
		return err
	}
	return s.state.Vault().Set(SecretsSecretName, string(raw))
}

// Clear removes all agents-hub managed servers and secrets, returning the count removed.
func (s *Store) Clear() (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	oldReg, existed, err := s.loadRegistry()
	if err != nil {
		return 0, err
	}
	if err := s.state.Vault().Delete(SecretsSecretName); err != nil {
		return 0, err
	}
	if existed {
		if err := os.Remove(s.path); err != nil && !errors.Is(err, os.ErrNotExist) {
			return 0, err
		}
	}
	return len(oldReg.Servers), nil
}
