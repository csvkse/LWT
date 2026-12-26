package hub

import (
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"

	"linuxwebtool.local/agents-hub/internal/interop"
	"linuxwebtool.local/agents-hub/internal/mcp"
	"linuxwebtool.local/agents-hub/internal/provider"
)

// mcpStore resolves the MCP catalog directory inside the plugin state volume.
func (s *Server) mcpStore() (*mcp.Store, error) {
	dir := strings.TrimSpace(s.cfg.VolumeDir)
	if dir == "" {
		dir = s.store.Dir()
	}
	return mcp.OpenStore(filepath.Join(dir, "mcp"))
}

// mcpTargets builds the per-agent MCP targets. The primary ConfigPath stays in
// the operator's home (the standard terminal mode), while ExtraPaths mirror
// the CloudCLI/Paseo config directories (CLAUDE_CONFIG_DIR / CODEX_HOME inside
// the CloudCLI home) so every launch context reads the same MCP servers.
func (s *Server) mcpTargets() []mcp.AgentTarget {
	home := agentHomeDir()
	targets := mcp.DefaultTargets(home)

	cfg := s.Settings()
	volume := s.resolveSiblingVolume("cloudcli", "LWT_VOLUME_CLOUDCLI", cfg.CloudcliVolume, true)
	if volume != "" {
		cloudHome := filepath.Join(volume, "home")
		if info, err := os.Stat(cloudHome); err == nil && info.IsDir() {
			for i := range targets {
				switch targets[i].ID {
				case "claude":
					// Standard terminal mode reads ~/.claude.json. CloudCLI &
					// Paseo run with CLAUDE_CONFIG_DIR=<cloudHome>/.claude, so
					// Claude Code reads $CLAUDE_CONFIG_DIR/.claude.json there;
					// the legacy layout (a .claude.json directly in cloudHome)
					// is mirrored too. Every path is written on sync so all
					// contexts agree.
					for _, cloudPath := range []string{
						filepath.Join(cloudHome, ".claude.json"),
						filepath.Join(cloudHome, ".claude", ".claude.json"),
					} {
						if cloudPath != targets[i].ConfigPath {
							targets[i].ExtraPaths = append(targets[i].ExtraPaths, cloudPath)
						}
					}
				case "codex":
					// Codex reads CODEX_HOME/config.toml when set (CloudCLI &
					// Paseo point CODEX_HOME at <cloudHome>/.codex).
					cloudCodex := filepath.Join(cloudHome, ".codex", "config.toml")
					if cloudCodex != targets[i].ConfigPath {
						targets[i].ExtraPaths = append(targets[i].ExtraPaths, cloudCodex)
					}
					if orcaCodexHome := s.accountOrcaCodexRuntimeHome(); orcaCodexHome != "" {
						orcaCodexCfg := filepath.Join(orcaCodexHome, "config.toml")
						if orcaCodexCfg != targets[i].ConfigPath && orcaCodexCfg != cloudCodex {
							targets[i].ExtraPaths = append(targets[i].ExtraPaths, orcaCodexCfg)
						}
					}
				case "opencode":
					cloudOpencode := filepath.Join(cloudHome, ".config", "opencode", "opencode.json")
					if cloudOpencode != targets[i].ConfigPath {
						targets[i].ExtraPaths = append(targets[i].ExtraPaths, cloudOpencode)
					}
				}
			}
		}
	}
	// dsh's DSH_HOME is the plugin volume's home/; resolve it the same way the
	// provider targets do so the Cordis patch lands where the running harness
	// reads it.
	dshVolume := s.resolveSiblingVolume("dsh", "LWT_VOLUME_DSH", "", false)
	if dshVolume != "" {
		cordisPath := filepath.Join(dshVolume, "home", "profiles", "web", "cordis.patch.yml")
		for i := range targets {
			if targets[i].ID == "dsh" {
				targets[i].ConfigPath = cordisPath
				targets[i].ExtraPaths = nil
				break
			}
		}
	}
	// Plugin-backed targets are appended after the file layout adjustments so
	// CloudCLI/dsh path overrides never rewrite their virtual target.
	targets = append(targets, mcp.AgentTarget{
		ID:         provider.AgentUIAssistant,
		Name:       "前端 UI 通用助手",
		ConfigPath: provider.PluginTargetUIAssistant,
		Format:     provider.PluginTargetUIAssistant,
	})
	if endpoint := strings.TrimRight(strings.TrimSpace(resolveAitoolEndpoint(cfg)), "/"); endpoint != "" {
		targets = append(targets, mcp.AgentTarget{
			ID:         aitoolServiceMCPAgentID,
			Name:       "AITool ServiceHost",
			ConfigPath: endpoint + "/api/mcp/import",
			Format:     aitoolMCPPluginFormat,
		})
	}
	return targets
}

type mcpAgentView struct {
	ID         string `json:"id"`
	Name       string `json:"name"`
	Installed  bool   `json:"installed"`
	ConfigPath string `json:"configPath"`
	Format     string `json:"format"`
}

func (s *Server) mcpAgentViews(forceRefresh bool) []mcpAgentView {
	targets := s.mcpTargets()
	installed := map[string]bool{}
	for _, status := range s.detectAgentsCached(s.Settings(), forceRefresh) {
		installed[status.ID] = status.Installed
	}
	installed["dsh"] = s.dshInstalled()
	installed["aitool"] = installed["aitool"] || installed["aitoolcli"]
	installed[aitoolServiceMCPAgentID] = strings.TrimSpace(resolveAitoolEndpoint(s.Settings())) != ""
	out := make([]mcpAgentView, 0, len(targets))
	for _, target := range targets {
		out = append(out, mcpAgentView{
			ID:         target.ID,
			Name:       target.Name,
			Installed:  installed[target.ID],
			ConfigPath: target.ConfigPath,
			Format:     target.Format,
		})
	}
	return out
}

// dshInstalled reports whether the dsh harness is present: its binary on PATH,
// its plugin data directory, or the LWT_VOLUME_DSH-projected volume.
func (s *Server) dshInstalled() bool {
	if _, err := exec.LookPath("dsh"); err == nil {
		return true
	}
	if v := strings.TrimSpace(os.Getenv("LWT_VOLUME_DSH")); v != "" {
		if info, err := os.Stat(v); err == nil && info.IsDir() {
			return true
		}
	}
	candidates := []string{"/app/data/plugins/dsh"}
	if s.cfg.VolumeDir != "" {
		candidates = append(candidates,
			filepath.Join(filepath.Dir(s.cfg.VolumeDir), "dsh"),
			filepath.Join(filepath.Dir(filepath.Dir(s.cfg.VolumeDir)), "dsh"),
		)
	}
	for _, c := range candidates {
		if info, err := os.Stat(c); err == nil && info.IsDir() {
			return true
		}
	}
	return false
}

func (s *Server) installedAgentsMap(forceRefresh bool) map[string]bool {
	out := map[string]bool{}
	for _, status := range s.detectAgentsCached(s.Settings(), forceRefresh) {
		out[status.ID] = status.Installed
	}
	out["dsh"] = s.dshInstalled()
	out["aitool"] = out["aitool"] || out["aitoolcli"]
	out[aitoolServiceMCPAgentID] = strings.TrimSpace(resolveAitoolEndpoint(s.Settings())) != ""
	return out
}

// handleGetMCP returns the unified catalog, bindings, available agents and presets.
func (s *Server) handleGetMCP(w http.ResponseWriter, r *http.Request) {
	forceRefresh := r.URL.Query().Get("refresh") == "1"
	st, err := s.mcpStore()
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "STORE_OPEN_FAILED", err.Error())
		return
	}
	cat, err := st.Load()
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "CATALOG_READ_FAILED", err.Error())
		return
	}
	toolCache, err := st.LoadToolCache()
	if err != nil || toolCache == nil {
		toolCache = map[string]mcp.ProbeResult{}
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":        true,
		"servers":   cat.Servers,
		"bindings":  cat.Bindings,
		"agents":    s.mcpAgentViews(forceRefresh),
		"presets":   mcp.Presets(),
		"toolCache": toolCache,
	})
}

// handleGetMCPServerTools returns the last cached tool probe snapshot for one server.
func (s *Server) handleGetMCPServerTools(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimSpace(r.PathValue("id"))
	st, err := s.mcpStore()
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "STORE_OPEN_FAILED", err.Error())
		return
	}
	cat, err := st.Load()
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "CATALOG_READ_FAILED", err.Error())
		return
	}
	found := false
	for _, srv := range cat.Servers {
		if srv.ID == id {
			found = true
			break
		}
	}
	if !found {
		writeErr(w, http.StatusNotFound, "SERVER_NOT_FOUND", "no MCP server named "+id)
		return
	}
	cache, err := st.LoadToolCache()
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "CACHE_READ_FAILED", err.Error())
		return
	}
	res, ok := cache[id]
	if !ok {
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "serverId": id, "result": nil})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "serverId": id, "result": res})
}

// handleProbeMCPServer connects to one configured MCP server (with secrets
// merged in memory), lists its tools via MCP tools/list, and caches the result.
// Probe failures are returned as HTTP 200 with result.status="error" so the UI
// can render full diagnostic context inline.
func (s *Server) handleProbeMCPServer(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimSpace(r.PathValue("id"))
	st, err := s.mcpStore()
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "STORE_OPEN_FAILED", err.Error())
		return
	}
	full, err := st.LoadWithSecrets()
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "CATALOG_READ_FAILED", err.Error())
		return
	}
	var target mcp.Server
	found := false
	for _, srv := range full.Servers {
		if srv.ID == id {
			target = srv
			found = true
			break
		}
	}
	if !found {
		writeErr(w, http.StatusNotFound, "SERVER_NOT_FOUND", "no MCP server named "+id)
		return
	}
	result := mcp.ProbeServer(r.Context(), target, 0)
	s.mcpCacheMu.Lock()
	saveErr := st.SaveServerProbe(result)
	s.mcpCacheMu.Unlock()
	if saveErr != nil {
		s.audit("mcp-probe", id, "cache save failed: "+saveErr.Error(), false)
	} else {
		detail := fmt.Sprintf("status=%s tools=%d duration=%dms", result.Status, result.ToolCount, result.DurationMs)
		s.audit("mcp-probe", id, detail, result.Status == "ok")
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "result": result})
}

// handleProbeAllMCP probes every configured MCP server concurrently (bounded
// to 4 workers) and persists all results to the tool cache.
func (s *Server) handleProbeAllMCP(w http.ResponseWriter, r *http.Request) {
	st, err := s.mcpStore()
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "STORE_OPEN_FAILED", err.Error())
		return
	}
	full, err := st.LoadWithSecrets()
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "CATALOG_READ_FAILED", err.Error())
		return
	}
	var req struct {
		IDs []string `json:"ids"`
	}
	_ = decodeBody(r, &req)
	wanted := map[string]bool{}
	for _, id := range req.IDs {
		id = strings.TrimSpace(id)
		if id != "" {
			wanted[id] = true
		}
	}
	servers := make([]mcp.Server, 0, len(full.Servers))
	for _, srv := range full.Servers {
		if len(wanted) == 0 || wanted[srv.ID] {
			servers = append(servers, srv)
		}
	}

	results := make(map[string]mcp.ProbeResult, len(servers))
	var (
		mu  sync.Mutex
		wg  sync.WaitGroup
		sem = make(chan struct{}, 4)
	)
	for _, srv := range servers {
		wg.Add(1)
		sem <- struct{}{}
		go func(srv mcp.Server) {
			defer wg.Done()
			defer func() { <-sem }()
			res := mcp.ProbeServer(r.Context(), srv, 0)
			mu.Lock()
			results[srv.ID] = res
			mu.Unlock()
		}(srv)
	}
	wg.Wait()

	if len(results) > 0 {
		s.mcpCacheMu.Lock()
		cache, lerr := st.LoadToolCache()
		if lerr != nil || cache == nil {
			cache = map[string]mcp.ProbeResult{}
		}
		for id, res := range results {
			cache[id] = res
		}
		_ = st.SaveToolCache(cache)
		s.mcpCacheMu.Unlock()
	}

	okCount := 0
	totalTools := 0
	for _, res := range results {
		if res.Status == "ok" {
			okCount++
			totalTools += res.ToolCount
		}
	}
	s.audit("mcp-probe-all", "catalog", fmt.Sprintf("probed=%d ok=%d tools=%d", len(results), okCount, totalTools), okCount == len(results))
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":         true,
		"results":    results,
		"probed":     len(results),
		"succeeded":  okCount,
		"totalTools": totalTools,
	})
}

// handlePutMCPServer creates or updates one unified MCP server.
func (s *Server) handlePutMCPServer(w http.ResponseWriter, r *http.Request) {
	s.providerMu.Lock()
	defer s.providerMu.Unlock()
	if !s.requireWrites(w) {
		return
	}
	id := strings.TrimSpace(r.PathValue("id"))
	var req mcp.Server
	if err := decodeBody(r, &req); err != nil {
		writeErr(w, http.StatusBadRequest, "BAD_JSON", err.Error())
		return
	}
	if req.ID == "" {
		req.ID = id
	}
	if req.ID != id {
		writeErr(w, http.StatusBadRequest, "INVALID_SERVER", "server id does not match the request URL")
		return
	}
	st, err := s.mcpStore()
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "STORE_OPEN_FAILED", err.Error())
		return
	}
	saved, err := st.SaveServer(req)
	if err != nil {
		writeErr(w, http.StatusBadRequest, "INVALID_SERVER", err.Error())
		return
	}
	s.audit("mcp-save", saved.ID, "transport="+saved.Transport, true)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "server": saved})
}

// handleDeleteMCPServer removes a server, its secrets and its bindings.
func (s *Server) handleDeleteMCPServer(w http.ResponseWriter, r *http.Request) {
	s.providerMu.Lock()
	defer s.providerMu.Unlock()
	if !s.requireWrites(w) {
		return
	}
	id := strings.TrimSpace(r.PathValue("id"))
	st, err := s.mcpStore()
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "STORE_OPEN_FAILED", err.Error())
		return
	}
	found, err := st.DeleteServer(id)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "DELETE_FAILED", err.Error())
		return
	}
	if !found {
		writeErr(w, http.StatusNotFound, "SERVER_NOT_FOUND", "no MCP server named "+id)
		return
	}
	s.audit("mcp-delete", id, "removed", true)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

// handleImportMCP imports servers from pasted JSON ({ raw: "..." } or a direct
// { mcpServers: {...} } / flat map body).
func (s *Server) handleImportMCP(w http.ResponseWriter, r *http.Request) {
	s.providerMu.Lock()
	defer s.providerMu.Unlock()
	if !s.requireWrites(w) {
		return
	}
	var body json.RawMessage
	if err := decodeBody(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, "BAD_JSON", err.Error())
		return
	}
	raw := []byte(body)
	var envelope struct {
		Raw string `json:"raw"`
	}
	if err := json.Unmarshal(body, &envelope); err == nil && strings.TrimSpace(envelope.Raw) != "" {
		raw = []byte(envelope.Raw)
	}
	servers, err := mcp.ImportJSON(raw)
	if err != nil {
		writeErr(w, http.StatusBadRequest, "INVALID_IMPORT", err.Error())
		return
	}
	st, err := s.mcpStore()
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "STORE_OPEN_FAILED", err.Error())
		return
	}
	imported := make([]mcp.Server, 0, len(servers))
	for _, srv := range servers {
		saved, err := st.SaveServer(srv)
		if err != nil {
			writeErr(w, http.StatusBadRequest, "INVALID_IMPORT", err.Error())
			return
		}
		imported = append(imported, saved)
	}
	s.audit("mcp-import", "catalog", "count="+strconv.Itoa(len(imported)), true)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "imported": imported})
}

// handlePutMCPBindings replaces the mcpId -> agentIds binding map.
func (s *Server) handlePutMCPBindings(w http.ResponseWriter, r *http.Request) {
	s.providerMu.Lock()
	defer s.providerMu.Unlock()
	if !s.requireWrites(w) {
		return
	}
	var req struct {
		Bindings map[string][]string `json:"bindings"`
	}
	if err := decodeBody(r, &req); err != nil {
		writeErr(w, http.StatusBadRequest, "BAD_JSON", err.Error())
		return
	}
	st, err := s.mcpStore()
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "STORE_OPEN_FAILED", err.Error())
		return
	}
	cat, err := st.LoadWithSecrets()
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "CATALOG_READ_FAILED", err.Error())
		return
	}
	knownServers := map[string]bool{}
	for _, srv := range cat.Servers {
		knownServers[srv.ID] = true
	}
	knownAgents := map[string]bool{}
	for _, target := range s.mcpTargets() {
		knownAgents[target.ID] = true
	}
	next := map[string][]string{}
	for id, agents := range req.Bindings {
		if !knownServers[id] {
			writeErr(w, http.StatusBadRequest, "UNKNOWN_SERVER", "no MCP server named "+id)
			return
		}
		seen := map[string]bool{}
		cleaned := make([]string, 0, len(agents))
		for _, agent := range agents {
			agent = strings.ToLower(strings.TrimSpace(agent))
			if agent == "" || seen[agent] {
				continue
			}
			if !knownAgents[agent] {
				writeErr(w, http.StatusBadRequest, "UNKNOWN_AGENT", "unsupported agent "+agent)
				return
			}
			seen[agent] = true
			cleaned = append(cleaned, agent)
		}
		sort.Strings(cleaned)
		next[id] = cleaned
	}
	// Servers omitted from the request lose their bindings.
	for id := range knownServers {
		if _, ok := next[id]; !ok {
			next[id] = []string{}
		}
	}
	cat.Bindings = next
	if err := st.SaveCatalog(cat); err != nil {
		writeErr(w, http.StatusInternalServerError, "SAVE_FAILED", err.Error())
		return
	}
	s.audit("mcp-bindings", "catalog", "servers="+strconv.Itoa(len(next)), true)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "bindings": next})
}

// handlePreviewMCP renders the bound servers for one agent with secrets masked.
func (s *Server) handlePreviewMCP(w http.ResponseWriter, r *http.Request) {
	agent := strings.ToLower(strings.TrimSpace(r.URL.Query().Get("agent")))
	if agent == "" {
		writeErr(w, http.StatusBadRequest, "AGENT_REQUIRED", "agent query parameter is required")
		return
	}
	st, err := s.mcpStore()
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "STORE_OPEN_FAILED", err.Error())
		return
	}
	targets := s.mcpTargets()
	if target, ok := findMCPTarget(targets, agent); ok && mcp.IsPluginFormat(target.Format) {
		cat, err := st.Load()
		if err != nil {
			writeErr(w, http.StatusInternalServerError, "CATALOG_READ_FAILED", err.Error())
			return
		}
		desired := mcp.DesiredForAgent(cat, agent)
		if target.Format == aitoolMCPPluginFormat {
			content, err := s.previewAitoolServiceMCP(r.Context(), s.Settings(), desired)
			if err != nil {
				writeErr(w, http.StatusBadGateway, "PREVIEW_FAILED", err.Error())
				return
			}
			writeJSON(w, http.StatusOK, map[string]any{
				"ok":      true,
				"agent":   agent,
				"path":    target.ConfigPath,
				"format":  target.Format,
				"content": content,
			})
			return
		}
		snap, err := mcp.BuildSnapshot(desired)
		if err != nil {
			writeErr(w, http.StatusInternalServerError, "PREVIEW_FAILED", err.Error())
			return
		}
		raw, err := json.MarshalIndent(snap, "", "  ")
		if err != nil {
			writeErr(w, http.StatusInternalServerError, "PREVIEW_FAILED", err.Error())
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"ok":      true,
			"agent":   agent,
			"path":    target.ConfigPath,
			"format":  target.Format,
			"content": string(append(raw, '\n')),
		})
		return
	}
	path, format, content, err := st.Preview(agent, targets, true)
	if err != nil {
		writeErr(w, http.StatusBadRequest, "PREVIEW_FAILED", err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":      true,
		"agent":   agent,
		"path":    path,
		"format":  format,
		"content": content,
	})
}

func findMCPTarget(targets []mcp.AgentTarget, id string) (mcp.AgentTarget, bool) {
	for _, target := range targets {
		if target.ID == id {
			return target, true
		}
	}
	return mcp.AgentTarget{}, false
}

// handleSyncMCP writes the bound servers into every installed agent's config.
func (s *Server) handleSyncMCP(w http.ResponseWriter, r *http.Request) {
	s.providerMu.Lock()
	defer s.providerMu.Unlock()
	if !s.requireWrites(w) {
		return
	}
	var req struct {
		ForceAll bool     `json:"forceAll"`
		Agents   []string `json:"agents"`
	}
	if err := decodeBody(r, &req); err != nil {
		writeErr(w, http.StatusBadRequest, "BAD_JSON", err.Error())
		return
	}
	st, err := s.mcpStore()
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "STORE_OPEN_FAILED", err.Error())
		return
	}
	targets := s.mcpTargets()
	if len(req.Agents) > 0 {
		wanted := map[string]bool{}
		for _, a := range req.Agents {
			wanted[strings.ToLower(strings.TrimSpace(a))] = true
		}
		filtered := make([]mcp.AgentTarget, 0, len(targets))
		for _, target := range targets {
			if wanted[target.ID] {
				filtered = append(filtered, target)
			}
		}
		targets = filtered
	}
	fileTargets := make([]mcp.AgentTarget, 0, len(targets))
	pluginTargets := make([]mcp.AgentTarget, 0, len(targets))
	for _, target := range targets {
		if mcp.IsPluginFormat(target.Format) {
			pluginTargets = append(pluginTargets, target)
		} else {
			fileTargets = append(fileTargets, target)
		}
	}
	installed := s.installedAgentsMap(r.URL.Query().Get("refresh") == "1")
	results := make([]mcp.SyncResult, 0, len(targets))
	byAgent := map[string]mcp.SyncResult{}
	if len(fileTargets) > 0 {
		fileResults, err := st.Sync(fileTargets, installed, req.ForceAll)
		if err != nil {
			writeErr(w, http.StatusInternalServerError, "SYNC_FAILED", err.Error())
			return
		}
		for _, res := range fileResults {
			byAgent[res.Agent] = res
		}
	}
	for _, target := range pluginTargets {
		res := s.syncPluginMCP(r, st, target, installed, req.ForceAll)
		byAgent[target.ID] = res
	}
	for _, target := range targets {
		if res, ok := byAgent[target.ID]; ok {
			results = append(results, res)
		}
	}
	s.audit("mcp-sync", "catalog", "agents="+strconv.Itoa(len(results)), true)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "results": results})
}

// syncPluginMCP pushes the desired servers for one plugin-backed MCP target
// through the host interop gateway. The managed ledger is only updated after
// the plugin accepts the snapshot.
func (s *Server) syncPluginMCP(r *http.Request, st *mcp.Store, target mcp.AgentTarget, installed map[string]bool, forceAll bool) mcp.SyncResult {
	if target.Format == aitoolMCPPluginFormat {
		return s.syncAitoolServiceMCP(r.Context(), s.Settings(), st, target, installed, forceAll)
	}
	res := mcp.SyncResult{Agent: target.ID, Path: target.ConfigPath}
	if !forceAll && !installed[target.ID] {
		res.Status = "skipped"
		res.Error = "agent is not installed"
		return res
	}
	full, err := st.LoadWithSecrets()
	if err != nil {
		res.Status = "error"
		res.Error = err.Error()
		return res
	}
	ledger, err := st.LoadManaged()
	if err != nil {
		res.Status = "error"
		res.Error = err.Error()
		return res
	}
	desired := mcp.DesiredForAgent(full, target.ID)
	snap, err := mcp.BuildSnapshot(desired)
	if err != nil {
		res.Status = "error"
		res.Error = err.Error()
		return res
	}
	client, err := interop.NewFromEnv()
	if err != nil {
		res.Status = "error"
		res.Error = err.Error()
		return res
	}
	reqPayload := interop.MCPSyncRequest{
		Source:   interop.SourceAgentsHub,
		Revision: snap.Revision,
		Servers:  make([]interop.MCPServer, 0, len(snap.Servers)),
	}
	for _, srv := range snap.Servers {
		reqPayload.Servers = append(reqPayload.Servers, interop.MCPServer{
			ID:          srv.ID,
			Name:        srv.Name,
			Description: srv.Description,
			Transport:   srv.Transport,
			Command:     srv.Command,
			Args:        srv.Args,
			URL:         srv.URL,
			Env:         srv.Env,
			Headers:     srv.Headers,
		})
	}
	if _, err := client.SyncMCP(r.Context(), reqPayload); err != nil {
		res.Status = "error"
		res.Error = err.Error()
		s.audit("mcp-sync", target.ID, err.Error(), false)
		return res
	}
	written := make([]string, 0, len(desired))
	for id := range desired {
		written = append(written, id)
	}
	sort.Strings(written)
	previous := ledger[target.ID]
	prevSet := map[string]bool{}
	for _, id := range previous {
		prevSet[id] = true
	}
	removed := make([]string, 0)
	for id := range prevSet {
		if _, still := desired[id]; !still {
			removed = append(removed, id)
		}
	}
	sort.Strings(removed)
	if err := st.RecordManaged(target.ID, written); err != nil {
		res.Status = "error"
		res.Error = err.Error()
		return res
	}
	res.Status = "synced"
	res.Written = written
	res.Removed = removed
	s.audit("mcp-sync", target.ID, fmt.Sprintf("status=synced written=%d removed=%d", len(written), len(removed)), true)
	return res
}
