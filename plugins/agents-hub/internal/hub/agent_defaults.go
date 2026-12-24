package hub

import (
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strings"

	"linuxwebtool.local/agents-hub/internal/provider"
)

// handleGetAgentDefaults returns the schema and current values for an agent's
// default configuration.
func (s *Server) handleGetAgentDefaults(w http.ResponseWriter, r *http.Request) {
	agent := r.PathValue("id")
	adapter, ok := provider.GetDefaultsAdapter(agent)
	if !ok {
		writeErr(w, http.StatusNotFound, "AGENT_NOT_FOUND", "no defaults adapter for agent "+agent)
		return
	}
	home := agentHomeDir()
	if home == "" {
		home = "/root"
	}
	targets := s.resolveTargets()
	schema := adapter.Schema()
	values, err := adapter.Read(home, targets)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "DEFAULTS_READ_FAILED", err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":        true,
		"agent":     agent,
		"supported": len(schema) > 0,
		"summary":   adapter.Summary(),
		"paths":     adapter.TargetPaths(home, targets),
		"schema":    schema,
		"values":    values,
	})
}

// AgentDefaultsPutRequest is the body for PUT /agents/{id}/defaults.
type AgentDefaultsPutRequest struct {
	Values  map[string]any `json:"values"`
	Confirm bool           `json:"confirm"`
}

// handlePutAgentDefaults applies a set of default values for one agent.
func (s *Server) handlePutAgentDefaults(w http.ResponseWriter, r *http.Request) {
	if !s.requireWrites(w) {
		return
	}
	agent := r.PathValue("id")
	adapter, ok := provider.GetDefaultsAdapter(agent)
	if !ok {
		writeErr(w, http.StatusNotFound, "AGENT_NOT_FOUND", "no defaults adapter for agent "+agent)
		return
	}
	var req AgentDefaultsPutRequest
	if err := decodeBody(r, &req); err != nil {
		writeErr(w, http.StatusBadRequest, "BAD_JSON", err.Error())
		return
	}
	if !req.Confirm {
		writeErr(w, http.StatusBadRequest, "CONFIRM_REQUIRED", "set confirm=true to save defaults for "+agent)
		return
	}
	home := agentHomeDir()
	if home == "" {
		home = "/root"
	}
	targets := s.resolveTargets()

	s.providerMu.Lock()
	written, err := adapter.Apply(home, targets, req.Values)
	s.providerMu.Unlock()
	if err != nil {
		s.audit("agent-defaults-save", agent, err.Error(), false)
		writeErr(w, http.StatusBadRequest, "DEFAULTS_APPLY_FAILED", err.Error())
		return
	}

	if mirror := s.agentDefaultsMirror(agent, home, targets); mirror != nil {
		s.providerMu.Lock()
		mirrorWritten, mirrorErr := adapter.Apply(mirror.home, mirror.targets, req.Values)
		s.providerMu.Unlock()
		if mirrorErr != nil {
			s.audit("agent-defaults-save", agent, "mirror failed: "+mirrorErr.Error(), false)
		} else {
			written = append(written, mirrorWritten...)
		}
	}
	s.providerMu.Lock()
	if syncErr := s.syncProviderRecoveryFingerprints(agent, written); syncErr != nil {
		s.audit("agent-defaults-save", agent, "recovery sync failed: "+syncErr.Error(), false)
	}
	s.providerMu.Unlock()

	values, _ := adapter.Read(home, targets)
	s.audit("agent-defaults-save", agent, fmt.Sprintf("written=%s", strings.Join(written, ",")), true)
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":      true,
		"agent":   agent,
		"paths":   adapter.TargetPaths(home, targets),
		"written": written,
		"values":  values,
	})
}

type mirrorTargets struct {
	home    string
	targets provider.TargetSet
}

// allowedAgentConfigFiles returns the ordered, de-duplicated whitelist of
// config files an agent may read or write via the config-file endpoints.
func (s *Server) allowedAgentConfigFiles(agent string) []string {
	if provider.IsPluginAgent(agent) {
		// Plugin-managed agents have no local config file; never treat the
		// virtual "plugin:" target label as a path.
		return nil
	}
	targets := s.resolveTargets()
	home := agentHomeDir()
	if home == "" {
		home = "/root"
	}
	seen := map[string]bool{}
	var out []string
	add := func(p string) {
		if strings.TrimSpace(p) == "" || strings.HasPrefix(strings.TrimSpace(p), "plugin:") {
			return
		}
		cleaned := filepath.Clean(p)
		if seen[cleaned] {
			return
		}
		seen[cleaned] = true
		out = append(out, cleaned)
	}
	add(targets[agent])
	if adapter, ok := provider.GetDefaultsAdapter(agent); ok {
		for _, p := range adapter.TargetPaths(home, targets) {
			add(p)
		}
	}
	if agent == provider.AgentAitoolCLI {
		// Managed runs pin the volume context file; workspace project defaults
		// are the only other config allowed for this agent, limited to existing
		// workspace directories under the configured allow-listed root.
		root := strings.TrimSpace(s.Settings().AitoolWorkspaceRoot)
		if root != "" {
			if entries, err := os.ReadDir(root); err == nil {
				for _, entry := range entries {
					if !entry.IsDir() {
						continue
					}
					add(filepath.Join(root, entry.Name(), ".aitool", "project.defaults.json"))
				}
			}
		}
	}
	return out
}

func configFileFormat(path string) string {
	switch strings.ToLower(filepath.Ext(path)) {
	case ".json", ".jsonc":
		return "json"
	case ".toml":
		return "toml"
	default:
		return "text"
	}
}

func containsPath(list []string, target string) bool {
	for _, p := range list {
		if p == target {
			return true
		}
	}
	return false
}

// handleGetAgentConfigFile returns the whitelisted config files for an agent
// and the contents of the requested (or default) file.
func (s *Server) handleGetAgentConfigFile(w http.ResponseWriter, r *http.Request) {
	agent := r.PathValue("id")
	allowed := s.allowedAgentConfigFiles(agent)
	if len(allowed) == 0 {
		writeErr(w, http.StatusNotFound, "AGENT_NOT_FOUND", "no config file for agent "+agent)
		return
	}
	activePath := strings.TrimSpace(r.URL.Query().Get("path"))
	if activePath == "" {
		activePath = allowed[0]
	} else {
		activePath = filepath.Clean(activePath)
		if !containsPath(allowed, activePath) {
			writeErr(w, http.StatusForbidden, "PATH_NOT_ALLOWED", "path is not allowed for agent "+agent)
			return
		}
	}

	files := make([]map[string]any, 0, len(allowed))
	for _, p := range allowed {
		info, err := os.Stat(p)
		exists := err == nil && !info.IsDir()
		var size int64
		if exists {
			size = info.Size()
		}
		files = append(files, map[string]any{
			"path":   p,
			"name":   filepath.Base(p),
			"format": configFileFormat(p),
			"exists": exists,
			"size":   size,
		})
	}

	format := configFileFormat(activePath)
	exists := false
	size := int64(0)
	content := ""
	if info, err := os.Stat(activePath); err == nil {
		exists = !info.IsDir()
		if exists {
			size = info.Size()
			raw, readErr := os.ReadFile(activePath)
			if readErr != nil {
				writeErr(w, http.StatusInternalServerError, "CONFIG_READ_FAILED", readErr.Error())
				return
			}
			content = string(raw)
		}
	} else if !os.IsNotExist(err) {
		writeErr(w, http.StatusInternalServerError, "CONFIG_READ_FAILED", err.Error())
		return
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"ok":         true,
		"agent":      agent,
		"files":      files,
		"activePath": activePath,
		"format":     format,
		"exists":     exists,
		"size":       size,
		"content":    content,
	})
}

// AgentConfigFilePutRequest is the body for PUT /agents/{id}/config-file.
type AgentConfigFilePutRequest struct {
	Path    string `json:"path"`
	Content string `json:"content"`
	Confirm bool   `json:"confirm"`
}

// handlePutAgentConfigFile writes a whitelisted config file for an agent.
func (s *Server) handlePutAgentConfigFile(w http.ResponseWriter, r *http.Request) {
	if !s.requireWrites(w) {
		return
	}
	agent := r.PathValue("id")
	allowed := s.allowedAgentConfigFiles(agent)
	if len(allowed) == 0 {
		writeErr(w, http.StatusNotFound, "AGENT_NOT_FOUND", "no config file for agent "+agent)
		return
	}
	var req AgentConfigFilePutRequest
	if err := decodeBody(r, &req); err != nil {
		writeErr(w, http.StatusBadRequest, "BAD_JSON", err.Error())
		return
	}
	if !req.Confirm {
		writeErr(w, http.StatusBadRequest, "CONFIRM_REQUIRED", "set confirm=true to save config for "+agent)
		return
	}
	activePath := strings.TrimSpace(req.Path)
	if activePath == "" {
		activePath = allowed[0]
	} else {
		activePath = filepath.Clean(activePath)
		if !containsPath(allowed, activePath) {
			writeErr(w, http.StatusForbidden, "PATH_NOT_ALLOWED", "path is not allowed for agent "+agent)
			return
		}
	}
	if len(req.Content) > 1<<20 {
		writeErr(w, http.StatusBadRequest, "CONTENT_TOO_LARGE", "config content exceeds 1 MiB")
		return
	}
	if configFileFormat(activePath) == "json" && strings.TrimSpace(req.Content) != "" {
		if !json.Valid([]byte(req.Content)) {
			writeErr(w, http.StatusBadRequest, "INVALID_JSON", "config content is not valid JSON")
			return
		}
	}

	s.providerMu.Lock()
	err := atomicWriteConfigFile(activePath, []byte(req.Content))
	if err == nil {
		err = s.syncProviderRecoveryFingerprints(agent, []string{activePath})
	}
	s.providerMu.Unlock()
	if err != nil {
		s.audit("agent-config-file-save", agent, activePath+": "+err.Error(), false)
		writeErr(w, http.StatusInternalServerError, "CONFIG_WRITE_FAILED", err.Error())
		return
	}
	s.audit("agent-config-file-save", agent, activePath, true)
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":    true,
		"agent": agent,
		"path":  activePath,
		"size":  len(req.Content),
	})
}

// syncProviderRecoveryFingerprints refreshes Applied fingerprints for files
// written through AgentHub's own config editor or defaults editor, so an
// in-app manual save is not reported as an out-of-band configuration drift.
func (s *Server) syncProviderRecoveryFingerprints(agent string, paths []string) error {
	if len(paths) == 0 {
		return nil
	}
	records, err := s.store.LoadProviderRecovery()
	if err != nil {
		return err
	}
	record, ok := records[agent]
	if !ok || record.Pending || len(record.Files) == 0 {
		return nil
	}
	wanted := make(map[string]bool, len(paths))
	for _, p := range paths {
		wanted[filepath.Clean(p)] = true
	}
	changed := false
	for file, snapshot := range record.Files {
		if !wanted[filepath.Clean(file)] {
			continue
		}
		current, err := readProviderFile(file)
		if err != nil {
			return err
		}
		snapshot.Applied = providerFingerprint(current)
		record.Files[file] = snapshot
		changed = true
	}
	if !changed {
		return nil
	}
	records[agent] = record
	return s.store.SaveProviderRecovery(records)
}

func atomicWriteConfigFile(path string, content []byte) error {
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(dir, ".config-*.tmp")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	cleanup := func() {
		_ = tmp.Close()
		_ = os.Remove(tmpName)
	}
	if err := tmp.Chmod(0o600); err != nil {
		cleanup()
		return err
	}
	if _, err := tmp.Write(content); err != nil {
		cleanup()
		return err
	}
	if err := tmp.Close(); err != nil {
		_ = os.Remove(tmpName)
		return err
	}
	if err := osRename(tmpName, path); err != nil {
		_ = os.Remove(tmpName)
		return err
	}
	return nil
}

func osRename(src, dst string) error { return os.Rename(src, dst) }

// agentDefaultsMirror returns the CloudCLI-mirrored home/target set for the
// agents whose configs are also read from the CloudCLI volume. It returns nil
// for agents that are not mirrored or when no CloudCLI volume exists.
func (s *Server) agentDefaultsMirror(agent, home string, targets provider.TargetSet) *mirrorTargets {
	switch agent {
	case provider.AgentClaude, provider.AgentCodex, provider.AgentOpencode:
	default:
		return nil
	}
	volume := strings.TrimSpace(s.resolveCloudcliVolume(s.Settings()))
	if volume == "" {
		return nil
	}
	cloudHome := filepath.Join(volume, "home")
	if info, err := os.Stat(cloudHome); err != nil || !info.IsDir() {
		return nil
	}
	mirror := provider.DefaultTargets(cloudHome)
	// Respect an explicit per-agent override only for the primary target; the
	// mirror always uses the CloudCLI layout.
	if filepath.Clean(mirror[agent]) == filepath.Clean(targets[agent]) {
		return nil
	}
	return &mirrorTargets{home: cloudHome, targets: mirror}
}
