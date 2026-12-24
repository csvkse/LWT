package hub

import (
	"context"
	"fmt"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"linuxwebtool.local/agents-hub/internal/interop"
	"linuxwebtool.local/agents-hub/internal/provider"
	"linuxwebtool.local/agents-hub/internal/store"
)

// agentsCacheTTL bounds how long a probe result is served before a background
// revalidation. Probing spawns one subprocess per agent so caching it keeps
// tab switches and page loads instant.
const agentsCacheTTL = 60 * time.Second

// probeTimeout caps each individual agent probe so a wedged <bin> --version
// cannot stall the whole (parallel) detection pass.
const probeTimeout = 2 * time.Second

const defaultNPMRegistry = "https://registry.npmmirror.com"

type AgentDefinition struct {
	ID             string `json:"id"`
	Name           string `json:"name"`
	Kind           string `json:"kind"`
	Bin            string `json:"bin"`
	PackageManager string `json:"packageManager"`
	PackageName    string `json:"packageName"`
	ConfigPath     string `json:"configPath"`
	Description    string `json:"description"`
	Manageable     bool   `json:"manageable"`
}

type AgentStatus struct {
	ID             string `json:"id"`
	Name           string `json:"name"`
	Kind           string `json:"kind"`
	Bin            string `json:"bin"`
	PackageManager string `json:"packageManager"`
	PackageName    string `json:"packageName"`
	Installed      bool   `json:"installed"`
	Version        string `json:"version"`
	Path           string `json:"path"`
	Source         string `json:"source"`
	StatusError    string `json:"statusError,omitempty"`
	Manageable     bool   `json:"manageable"`
	ConfigPath     string `json:"configPath"`
	Description    string `json:"description"`
}

const (
	agentKindCLI    = "cli"
	agentKindPlugin = "plugin"
)

func agentKind(def AgentDefinition) string {
	if strings.TrimSpace(def.Kind) == "" {
		return agentKindCLI
	}
	return def.Kind
}

var agentCatalog = []AgentDefinition{
	{
		ID: "claude", Name: "Claude Code", Bin: "claude",
		PackageManager: "npm", PackageName: "@anthropic-ai/claude-code",
		ConfigPath: "~/.claude/settings.json", Description: "Anthropic Claude Code CLI", Manageable: true,
	},
	{
		ID: "codex", Name: "OpenAI Codex", Bin: "codex",
		PackageManager: "npm", PackageName: "@openai/codex",
		ConfigPath: "~/.codex/config.toml", Description: "OpenAI Codex CLI", Manageable: true,
	},
	{
		ID: "opencode", Name: "OpenCode", Bin: "opencode",
		PackageManager: "npm", PackageName: "opencode-ai",
		ConfigPath: "~/.config/opencode/opencode.json", Description: "OpenCode CLI", Manageable: true,
	}, {
		ID: "cmdc", Name: "Command Code", Bin: "cmdc",
		PackageManager: "npm", PackageName: "@command-code/cli",
		ConfigPath: "~/.commandcode/providers.json", Description: "Command Code CLI", Manageable: true,
	},
	{
		ID: "gemini", Name: "Gemini CLI", Bin: "gemini",
		PackageManager: "npm", PackageName: "@google/gemini-cli",
		ConfigPath: "~/.gemini/settings.json", Description: "Google Gemini CLI", Manageable: true,
	}, {
		ID: "qwen", Name: "Qwen Code", Bin: "qwen",
		PackageManager: "npm", PackageName: "@qwen-code/qwen-code",
		ConfigPath: "~/.qwen/settings.json", Description: "Qwen Code CLI", Manageable: true,
	},
	{
		ID: "pi", Name: "Pi Coding Agent", Bin: "pi",
		PackageManager: "npm", PackageName: "@mariozechner/pi-coding-agent",
		ConfigPath: "~/.pi/agent/settings.json", Description: "Pi Coding Agent CLI", Manageable: true,
	},
	{
		ID: "kimi", Name: "Kimi CLI", Bin: "kimi",
		PackageManager: "pip", PackageName: "kimi-cli",
		ConfigPath: "~/.kimi/config.toml", Description: "Kimi CLI", Manageable: true,
	},
	{
		ID: "agy", Name: "Antigravity CLI (agy)", Bin: "agy",
		PackageManager: "script", PackageName: "https://antigravity.google/cli/install.sh",
		ConfigPath:  "~/.gemini/antigravity-cli/settings.json",
		Description: "Google Antigravity CLI（支持 Google OAuth / Gemini API Key）", Manageable: true,
	},
	{
		ID: "aitoolcli", Name: "AITool CLI (aitoolcli)", Bin: "aitoolcli",
		PackageManager: "archive", PackageName: "aitoolcli-linux-<rid>.tar.gz",
		ConfigPath:  "~/.aitool/context.json",
		Description: "AITool Native AOT 无头客户端与完整运行时（ServiceHost + 插件 + Web 静态资源）", Manageable: true,
	},
	{
		ID: "ui-assistant", Name: "前端 UI 通用助手", Kind: agentKindPlugin,
		ConfigPath:  "plugin:ui-assistant",
		Description: "由 ui-assistant 插件托管的模型与 MCP 目标（不可安装/卸载）", Manageable: false,
	},
}

// AgentCatalog returns a copy of the supported Agent CLI catalog.
func AgentCatalog() []AgentDefinition {
	out := make([]AgentDefinition, len(agentCatalog))
	copy(out, agentCatalog)
	for i := range out {
		out[i].Kind = agentKind(out[i])
	}
	return out
}

func findAgentDefinition(id string) (AgentDefinition, bool) {
	for _, def := range agentCatalog {
		if def.ID == id {
			return def, true
		}
	}
	return AgentDefinition{}, false
}

func agentHomeDir() string {
	if home := strings.TrimSpace(os.Getenv("HOME")); home != "" {
		return home
	}
	if home, err := os.UserHomeDir(); err == nil {
		return home
	}
	return ""
}

func expandHome(path, home string) string {
	if home == "" {
		return path
	}
	if strings.HasPrefix(path, "~/") {
		return filepath.Join(home, filepath.FromSlash(strings.TrimPrefix(path, "~/")))
	}
	return path
}

func findAgentInHomeBin(bin, home string) (string, bool) {
	candidate := filepath.Join(home, ".local", "bin", bin)
	info, err := os.Stat(candidate)
	if err != nil || info.IsDir() {
		return "", false
	}
	return candidate, true
}

func (s *Server) handleAgents(w http.ResponseWriter, r *http.Request) {
	cfg := s.Settings()
	forceRefresh := r.URL.Query().Get("refresh") == "1"
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "agents": s.detectAgentsCached(cfg, forceRefresh)})
}

func (s *Server) resolveCloudcliVolume(cfg store.Settings) string {
	return s.resolveSiblingVolume("cloudcli", "LWT_VOLUME_CLOUDCLI", cfg.CloudcliVolume, false)
}

// detectAgents checks each catalog target against PATH, then CloudCLI's data
// volume. The agents are probed concurrently so the pass costs roughly the
// slowest single probe rather than the sum of all of them.
func (s *Server) detectAgents(cfg store.Settings) []AgentStatus {
	home := agentHomeDir()
	cloudcliVol := s.resolveCloudcliVolume(cfg)
	aitoolVol := s.resolveAitoolcliVolume(cfg)
	out := make([]AgentStatus, len(agentCatalog))
	var wg sync.WaitGroup
	for i, def := range agentCatalog {
		wg.Add(1)
		go func(idx int, def AgentDefinition) {
			defer wg.Done()
			out[idx] = s.probeAgentStatusWithRuntime(def, home, cloudcliVol, aitoolVol)
		}(i, def)
	}
	wg.Wait()
	return out
}

func (s *Server) resolveAitoolcliVolume(cfg store.Settings) string {
	if env := strings.TrimSpace(os.Getenv("LWT_VOLUME_AITOOLCLI")); env != "" {
		return env
	}
	if !s.aitoolInitialized() {
		return ""
	}
	vol := filepath.Dir(filepath.Dir(s.aitoolRuntime().root))
	if info, err := os.Stat(vol); err == nil && info.IsDir() {
		return vol
	}
	return ""
}

func (s *Server) probeAgentStatus(def AgentDefinition, home, cloudcliVol string) AgentStatus {
	return s.probeAgentStatusWithRuntime(def, home, cloudcliVol, "")
}

// probeAgentStatusWithRuntime resolves one catalog entry against PATH, the agy
// per-home binaries, the AITool runtime volume, or the CloudCLI volume.
func (s *Server) probeAgentStatusWithRuntime(def AgentDefinition, home, cloudcliVol, aitoolVol string) AgentStatus {
	status := AgentStatus{
		ID:             def.ID,
		Name:           def.Name,
		Kind:           agentKind(def),
		Bin:            def.Bin,
		PackageManager: def.PackageManager,
		PackageName:    def.PackageName,
		Manageable:     def.Manageable,
		ConfigPath:     expandHome(def.ConfigPath, home),
		Description:    def.Description,
	}
	if status.Kind == agentKindPlugin {
		return s.probePluginAgentStatus(status)
	}
	if def.ID == "aitoolcli" {
		return s.probeAitoolCliStatus(status, aitoolVol)
	}
	if path, err := exec.LookPath(def.Bin); err == nil {
		version, _ := versionOfWithin(path, probeTimeout)
		status.Installed = true
		status.Path = path
		status.Version = version
		status.Source = "path"
	} else if home != "" {
		if path, ok := findAgentInHomeBin(def.Bin, home); ok {
			version, _ := versionOfWithin(path, probeTimeout)
			status.Installed = true
			status.Path = path
			status.Version = version
			status.Source = "home"
		} else if def.ID == "agy" {
			for _, candidate := range []string{
				filepath.Join(home, ".agy", "bin", "agy"),
				filepath.Join(home, ".local", "bin", "agy"),
				filepath.Join(home, ".antigravity", "bin", "agy"),
			} {
				if info, err := os.Stat(candidate); err == nil && !info.IsDir() {
					version, _ := versionOfWithin(candidate, probeTimeout)
					status.Installed = true
					status.Path = candidate
					status.Version = version
					status.Source = "home"
					break
				}
			}
		} else if cloudcliVol != "" {
			if path, version := probeCloudcliAgent(cloudcliVol, def.ID); version != "" {
				status.Installed = true
				status.Path = path
				status.Version = version
				status.Source = "cloudcli"
			}
		}
	} else if cloudcliVol != "" {
		if path, version := probeCloudcliAgent(cloudcliVol, def.ID); version != "" {
			status.Installed = true
			status.Path = path
			status.Version = version
			status.Source = "cloudcli"
		}
	}
	return status
}

// probePluginAgentStatus checks a plugin-backed agent through the host interop
// gateway instead of PATH/exec probing. Failure leaves Installed=false and
// records the reason in StatusError so the catalog can show offline state.
func (s *Server) probePluginAgentStatus(status AgentStatus) AgentStatus {
	status.Source = agentKindPlugin
	client, err := interop.NewFromEnv()
	if err != nil {
		status.StatusError = err.Error()
		return status
	}
	ctx, cancel := context.WithTimeout(context.Background(), probeTimeout)
	defer cancel()
	probe, err := client.Status(ctx)
	if err != nil {
		status.StatusError = err.Error()
		return status
	}
	status.Installed = true
	status.Source = agentKindPlugin
	if target, ok := provider.PluginTarget(status.ID); ok {
		status.Path = target
	}
	version := strings.TrimSpace(probe.Version)
	if version == "" {
		version = "—"
	}
	status.Version = version
	return status
}

// detectAgentsCached serves agents from the TTL cache, coalescing concurrent
// callers onto a single probe pass. A forced refresh bypasses the TTL check.
func (s *Server) detectAgentsCached(cfg store.Settings, forceRefresh bool) []AgentStatus {
	s.agentsMu.Lock()
	fresh := !s.agentsCacheAt.IsZero() && time.Since(s.agentsCacheAt) < agentsCacheTTL
	if !forceRefresh && fresh {
		out := append([]AgentStatus(nil), s.agentsCache...)
		s.agentsMu.Unlock()
		return out
	}
	s.agentsMu.Unlock()

	// Single-flight: take ownership of the probe only if no refresh is running.
	s.agentsMu.Lock()
	if s.agentsRefreshing {
		// If we already have a warm (possibly stale) cache, return it immediately
		// so callers never block. Only wait when the cache is cold (startup race),
		// otherwise endpoints like POST /mcp/sync would falsely see every agent as
		// "not installed".
		if len(s.agentsCache) > 0 {
			out := append([]AgentStatus(nil), s.agentsCache...)
			s.agentsMu.Unlock()
			return out
		}
		done := s.agentsRefreshDone
		s.agentsMu.Unlock()
		if done != nil {
			select {
			case <-done:
			case <-time.After(15 * time.Second):
			}
		}
		s.agentsMu.Lock()
		out := append([]AgentStatus(nil), s.agentsCache...)
		s.agentsMu.Unlock()
		return out
	}
	s.agentsRefreshing = true
	done := make(chan struct{})
	s.agentsRefreshDone = done
	s.agentsMu.Unlock()

	result := s.detectAgents(cfg)

	s.agentsMu.Lock()
	s.agentsCache = result
	s.agentsCacheAt = time.Now()
	s.agentsRefreshing = false
	s.agentsRefreshDone = nil
	close(done)
	out := append([]AgentStatus(nil), s.agentsCache...)
	s.agentsMu.Unlock()
	return out
}

// invalidateAgentsCache drops the memoized probe so the next read re-detects.
func (s *Server) invalidateAgentsCache() {
	s.agentsMu.Lock()
	s.agentsCacheAt = time.Time{}
	s.agentsMu.Unlock()
}

// WarmCaches republishes owned global agent shims and pre-populates the agent
// probe cache so the first UI visit is served from memory. It is safe to call
// from a goroutine at startup.
func (s *Server) WarmCaches() {
	s.ensureAgentShims()
	_ = s.detectAgentsCached(s.Settings(), true)
}
func (s *Server) handleAgentInstall(w http.ResponseWriter, r *http.Request) {
	s.handleAgentAction(w, r, "install")
}

func (s *Server) handleAgentUpdate(w http.ResponseWriter, r *http.Request) {
	s.handleAgentAction(w, r, "update")
}

func (s *Server) handleAgentUninstall(w http.ResponseWriter, r *http.Request) {
	s.handleAgentAction(w, r, "uninstall")
}

func (s *Server) handleAgentAction(w http.ResponseWriter, r *http.Request, action string) {
	if !s.requireWrites(w) {
		return
	}
	id := r.PathValue("id")
	def, ok := findAgentDefinition(id)
	if !ok {
		writeErr(w, http.StatusNotFound, "AGENT_NOT_FOUND", "no supported agent named "+id)
		return
	}
	if !def.Manageable || agentKind(def) == agentKindPlugin {
		writeErr(w, http.StatusBadRequest, "AGENT_NOT_MANAGEABLE", fmt.Sprintf("agent %s is managed by its plugin and cannot be %sed", def.ID, action))
		return
	}
	var opts *aitoolInstallRequest
	if def.PackageManager == "archive" {
		var req aitoolInstallRequest
		if err := decodeBody(r, &req); err != nil {
			writeErr(w, http.StatusBadRequest, "BAD_JSON", err.Error())
			return
		}
		if action != "uninstall" {
			if !req.Confirm {
				writeErr(w, http.StatusBadRequest, "CONFIRM_REQUIRED", "set confirm=true to install or update "+def.ID)
				return
			}
		} else if !req.Confirm {
			writeErr(w, http.StatusBadRequest, "CONFIRM_REQUIRED", "set confirm=true to uninstall "+def.ID)
			return
		}
		opts = &req
	}
	kind := "agent-" + action
	job := s.jobs.start(kind, func(ctx context.Context, report func(int, string)) (any, error) {
		defer s.invalidateAgentsCache()
		if opts != nil {
			ctx = context.WithValue(ctx, aitoolInstallRequestKey{}, opts)
		}
		return s.runAgentAction(ctx, def, action, report)
	})
	writeJSON(w, http.StatusAccepted, map[string]any{
		"ok": true, "jobId": job, "id": def.ID, "action": action,
	})
}

func (s *Server) runAgentAction(ctx context.Context, def AgentDefinition, action string, report func(int, string)) (any, error) {
	if !def.Manageable || def.PackageName == "" {
		return nil, fmt.Errorf("agent %s does not support automated %s", def.ID, action)
	}
	if def.PackageManager == "archive" {
		return s.runAitoolCliArchiveAction(ctx, def, action, report)
	}

	var cmdName string
	var args []string
	env := append([]string{}, os.Environ()...)

	switch def.PackageManager {
	case "npm":
		npmPath, err := exec.LookPath("npm")
		if err != nil {
			return nil, fmt.Errorf("npm not found in PATH")
		}
		cmdName = npmPath
		hasRegistry := false
		for _, kv := range env {
			if strings.HasPrefix(strings.ToLower(kv), "npm_config_registry=") {
				hasRegistry = true
				break
			}
		}
		if !hasRegistry {
			env = append(env, "npm_config_registry="+defaultNPMRegistry)
		}
		env = append(env, "npm_config_audit=false", "npm_config_fund=false", "npm_config_update_notifier=false")
		switch action {
		case "install":
			args = []string{"install", "-g", def.PackageName}
		case "update":
			args = []string{"install", "-g", def.PackageName + "@latest"}
		case "uninstall":
			args = []string{"uninstall", "-g", def.PackageName}
		default:
			return nil, fmt.Errorf("unsupported action: %s", action)
		}
	case "pip":
		if uvPath, err := exec.LookPath("uv"); err == nil {
			cmdName = uvPath
			switch action {
			case "install":
				args = []string{"tool", "install", def.PackageName}
			case "update":
				args = []string{"tool", "upgrade", def.PackageName}
			case "uninstall":
				args = []string{"tool", "uninstall", def.PackageName}
			default:
				return nil, fmt.Errorf("unsupported action: %s", action)
			}
		} else if pipPath, err := exec.LookPath("pip3"); err == nil {
			cmdName = pipPath
			switch action {
			case "install":
				args = []string{"install", "--break-system-packages", def.PackageName}
			case "uninstall":
				args = []string{"uninstall", "-y", "--break-system-packages", def.PackageName}
			default:
				return nil, fmt.Errorf("unsupported action: %s", action)
			}
		} else {
			return nil, fmt.Errorf("neither uv nor pip3 found in PATH")
		}
	case "script":
		bashPath, err := exec.LookPath("bash")
		if err != nil {
			return nil, fmt.Errorf("bash not found in PATH")
		}
		cmdName = bashPath
		home := agentHomeDir()
		localBin := filepath.Join(home, ".local", "bin", "agy")
		switch action {
		case "install":
			script := fmt.Sprintf(`set -e
if command -v curl >/dev/null 2>&1; then
  curl -fsSL %s | bash
else
  wget -qO- %s | bash
fi
if [ -x %q ]; then
  ln -sf %q /usr/bin/agy || true
fi
`, def.PackageName, def.PackageName, localBin, localBin)
			args = []string{"-c", script}
		case "update":
			script := fmt.Sprintf(`set -e
if command -v agy >/dev/null 2>&1; then
  agy update
elif [ -x %q ]; then
  %q update
else
  curl -fsSL %s | bash
  if [ -x %q ]; then
    ln -sf %q /usr/bin/agy || true
  fi
fi
`, localBin, localBin, def.PackageName, localBin, localBin)
			args = []string{"-c", script}
		case "uninstall":
			script := fmt.Sprintf(`rm -f %q
if [ -f /usr/bin/agy ] || [ -L /usr/bin/agy ]; then
  rm -f /usr/bin/agy
fi
`, localBin)
			args = []string{"-c", script}
		default:
			return nil, fmt.Errorf("unsupported action: %s", action)
		}
	default:
		return nil, fmt.Errorf("unsupported package manager: %s", def.PackageManager)
	}

	report(15, fmt.Sprintf("%s %s (%s %s)", action, def.Name, filepath.Base(cmdName), strings.Join(args, " ")))
	cmd := exec.CommandContext(ctx, cmdName, args...)
	cmd.Env = env
	out, err := cmd.CombinedOutput()
	trimmed := strings.TrimSpace(string(out))
	if len(trimmed) > 4000 {
		trimmed = trimmed[len(trimmed)-4000:]
	}
	if err != nil {
		s.audit("agent-"+action, def.ID, err.Error(), false)
		if trimmed != "" {
			return map[string]any{"id": def.ID, "action": action, "output": trimmed}, fmt.Errorf("%s failed: %v\n%s", action, err, trimmed)
		}
		return nil, fmt.Errorf("%s failed: %v", action, err)
	}
	report(95, fmt.Sprintf("%s %s finished", action, def.Name))
	s.audit("agent-"+action, def.ID, def.PackageName, true)
	if def.PackageManager == "npm" {
		if spec, ok := agentShimSpecFor(def.ID); ok {
			home := agentHomeDir()
			if action == "uninstall" {
				removeOwnedAgentShim(home, spec)
			} else {
				_, _, _ = publishAgentShim(home, s.resolveCloudcliVolume(s.Settings()), spec)
			}
		}
	}
	agents := s.detectAgents(s.Settings())
	s.agentsMu.Lock()
	s.agentsCache = agents
	s.agentsCacheAt = time.Now()
	s.agentsMu.Unlock()
	var current *AgentStatus
	for i := range agents {
		if agents[i].ID == def.ID {
			current = &agents[i]
			break
		}
	}
	return map[string]any{
		"id":     def.ID,
		"action": action,
		"output": trimmed,
		"agent":  current,
	}, nil
}
