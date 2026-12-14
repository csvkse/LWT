package hub

import (
	"context"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strings"

	"linuxwebtool.local/agents-hub/internal/provider"
	"linuxwebtool.local/agents-hub/internal/store"
)

// ProviderView is one provider as the console sees it: the non-secret profile
// plus whether a key is stored. The key itself is never included.
type ProviderView struct {
	store.ProviderProfile
	HasKey bool `json:"hasKey"`
	Active bool `json:"active"`
}

// handleProviders lists providers and the current active id.
func (s *Server) handleProviders(w http.ResponseWriter, _ *http.Request) {
	cfg := s.Settings()
	keys, err := s.store.ProviderSecretState()
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "SECRETS_READ_FAILED", err.Error())
		return
	}
	views := make([]ProviderView, 0, len(cfg.Providers))
	for _, p := range cfg.Providers {
		views = append(views, ProviderView{
			ProviderProfile: p,
			HasKey:          keys[p.ID],
			Active:          cfg.ActiveProvider == p.ID,
		})
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":        true,
		"providers": views,
		"active":    cfg.ActiveProvider,
		"agents":    provider.SupportedAgents(),
		// The resolved paths make it obvious where a profile would be written,
		// which is what tells an operator the config went somewhere the agent
		// does not read.
		"targets": s.resolveTargets(),
	})
}

// ProviderUpsertRequest carries a profile and, optionally, its API key.
type ProviderUpsertRequest struct {
	ID            string   `json:"id"`
	Label         string   `json:"label"`
	Kind          string   `json:"kind"`
	BaseURL       string   `json:"baseUrl"`
	Model         string   `json:"model"`
	SmallModel    string   `json:"smallModel"`
	ContextWindow int      `json:"contextWindow"`
	Agents        []string `json:"agents"`
	APIKey        string   `json:"apiKey"`
	Confirm       bool     `json:"confirm"`
}

// handlePutProvider creates or replaces a provider profile and optionally stores
// its key. The key is written to provider-secrets.json, never to settings.json.
func (s *Server) handlePutProvider(w http.ResponseWriter, r *http.Request) {
	if !s.requireWrites(w) {
		return
	}
	var req ProviderUpsertRequest
	if err := decodeBody(r, &req); err != nil {
		writeErr(w, http.StatusBadRequest, "BAD_JSON", err.Error())
		return
	}
	if !req.Confirm {
		writeErr(w, http.StatusBadRequest, "CONFIRM_REQUIRED", "set confirm=true to save a provider")
		return
	}

	normalized, err := provider.Normalize(provider.Profile{
		ID: req.ID, Label: req.Label, Kind: req.Kind, BaseURL: req.BaseURL,
		Model: req.Model, SmallModel: req.SmallModel, ContextWindow: req.ContextWindow, Agents: req.Agents,
	})
	if err != nil {
		writeErr(w, http.StatusBadRequest, "INVALID_PROFILE", err.Error())
		return
	}

	s.mu.Lock()
	next := s.settings
	replaced := false
	for i, existing := range next.Providers {
		if existing.ID == normalized.ID {
			next.Providers[i] = toStored(normalized)
			replaced = true
			break
		}
	}
	if !replaced {
		next.Providers = append(next.Providers, toStored(normalized))
	}
	s.settings = next
	s.mu.Unlock()

	if err := s.store.SaveSettings(next); err != nil {
		s.audit("provider-save", normalized.ID, err.Error(), false)
		writeErr(w, http.StatusInternalServerError, "SAVE_FAILED", err.Error())
		return
	}
	// An empty apiKey leaves any stored key untouched, so a profile edit does
	// not silently forget the credential.
	if strings.TrimSpace(req.APIKey) != "" {
		if err := s.store.SaveProviderSecret(normalized.ID, strings.TrimSpace(req.APIKey)); err != nil {
			s.audit("provider-secret", normalized.ID, err.Error(), false)
			writeErr(w, http.StatusInternalServerError, "SECRET_SAVE_FAILED", err.Error())
			return
		}
	}

	s.audit("provider-save", normalized.ID, fmt.Sprintf("kind=%s model=%s agents=%s keySet=%t",
		normalized.Kind, normalized.Model, strings.Join(normalized.Agents, ","), req.APIKey != ""), true)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "provider": toStored(normalized)})
}

// handleDeleteProvider removes a provider and its stored key.
func (s *Server) handleDeleteProvider(w http.ResponseWriter, r *http.Request) {
	if !s.requireWrites(w) {
		return
	}
	id := r.PathValue("id")
	s.mu.Lock()
	next := s.settings
	kept := make([]store.ProviderProfile, 0, len(next.Providers))
	found := false
	for _, p := range next.Providers {
		if p.ID == id {
			found = true
			continue
		}
		kept = append(kept, p)
	}
	next.Providers = kept
	if next.ActiveProvider == id {
		next.ActiveProvider = ""
	}
	s.settings = next
	s.mu.Unlock()

	if !found {
		writeErr(w, http.StatusNotFound, "PROVIDER_NOT_FOUND", "no provider named "+id)
		return
	}
	if err := s.store.SaveSettings(next); err != nil {
		writeErr(w, http.StatusInternalServerError, "SAVE_FAILED", err.Error())
		return
	}
	_ = s.store.SaveProviderSecret(id, "")
	s.audit("provider-delete", id, "removed", true)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

// handleProviderPreview renders one provider for every agent it targets and
// returns the file contents that apply would write, without touching disk.
func (s *Server) handleProviderPreview(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	cfg := s.Settings()
	profile, ok := findProfile(cfg, id)
	if !ok {
		writeErr(w, http.StatusNotFound, "PROVIDER_NOT_FOUND", "no provider named "+id)
		return
	}
	keys, err := s.store.LoadProviderSecrets()
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "SECRETS_READ_FAILED", err.Error())
		return
	}
	rendered, err := renderAll(s.resolveTargets(), profile, keys[profile.ID])
	if err != nil {
		writeErr(w, http.StatusConflict, "RENDER_FAILED", err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "rendered": rendered})
}

// handleProviderActivate renders the provider into every targeted agent file and
// marks it active. This is the only endpoint that writes agent configuration.
func (s *Server) handleProviderActivate(w http.ResponseWriter, r *http.Request) {
	if !s.requireWrites(w) {
		return
	}
	var req struct {
		Confirm bool `json:"confirm"`
	}
	if err := decodeBody(r, &req); err != nil {
		writeErr(w, http.StatusBadRequest, "BAD_JSON", err.Error())
		return
	}
	if !req.Confirm {
		writeErr(w, http.StatusBadRequest, "CONFIRM_REQUIRED", "set confirm=true to write agent configuration")
		return
	}

	id := r.PathValue("id")
	cfg := s.Settings()
	profile, ok := findProfile(cfg, id)
	if !ok {
		writeErr(w, http.StatusNotFound, "PROVIDER_NOT_FOUND", "no provider named "+id)
		return
	}
	keys, err := s.store.LoadProviderSecrets()
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "SECRETS_READ_FAILED", err.Error())
		return
	}

	targets := s.resolveTargets()
	job := s.jobs.start("provider-activate", func(ctx context.Context, report func(percent int, message string)) (any, error) {
		report(5, "rendering")
		applied := make([]string, 0, len(profile.Agents))
		failures := make([]string, 0)
		for i, agent := range profile.Agents {
			if ctx.Err() != nil {
				return nil, ctx.Err()
			}
			report(10+i*60/len(profile.Agents), "writing "+agent)
			existing, _, err := provider.ReadTarget(targets, agent)
			if err != nil {
				failures = append(failures, agent+": "+err.Error())
				continue
			}
			content, err := provider.Render(agent, toProviderProfile(profile), keys[profile.ID], existing)
			if err != nil {
				failures = append(failures, agent+": "+err.Error())
				continue
			}
			path, err := provider.WriteTarget(targets, agent, content)
			if err != nil {
				failures = append(failures, agent+": "+err.Error())
				continue
			}
			if agent == provider.AgentClaude && keys[profile.ID] != "" {
				_ = provider.EnsureClaudeOnboarding(path)
			}
			// dsh keeps its key in a separate secrets.json, so the rendered
			// config carries no credential and the secret needs its own write.
			if agent == provider.AgentDsh && keys[profile.ID] != "" {
				if err := provider.WriteDshSecret(path, keys[profile.ID]); err != nil {
					failures = append(failures, agent+": secrets.json: "+err.Error())
					continue
				}
			}
			applied = append(applied, path)
		}

		// Record the active id only when at least one agent was written, so the
		// UI never claims an activation that changed nothing.
		if len(applied) > 0 {
			s.mu.Lock()
			next := s.settings
			next.ActiveProvider = profile.ID
			s.settings = next
			s.mu.Unlock()
			_ = s.store.SaveSettings(next)
		}
		s.audit("provider-activate", profile.ID, fmt.Sprintf("applied=%d failures=%d", len(applied), len(failures)), len(failures) == 0)
		if len(failures) > 0 && len(applied) == 0 {
			return nil, fmt.Errorf("no agent was written: %s", strings.Join(failures, "; "))
		}
		report(100, "done")
		return map[string]any{"applied": applied, "failures": failures}, nil
	})
	writeJSON(w, http.StatusAccepted, map[string]any{"ok": true, "jobId": job})
}

func findProfile(cfg store.Settings, id string) (store.ProviderProfile, bool) {
	for _, p := range cfg.Providers {
		if p.ID == id {
			return p, true
		}
	}
	return store.ProviderProfile{}, false
}

func toStored(p provider.Profile) store.ProviderProfile {
	return store.ProviderProfile{
		ID: p.ID, Label: p.Label, Kind: p.Kind, BaseURL: p.BaseURL,
		Model: p.Model, SmallModel: p.SmallModel, ContextWindow: p.ContextWindow, Agents: p.Agents,
	}
}

func toProviderProfile(p store.ProviderProfile) provider.Profile {
	return provider.Profile{
		ID: p.ID, Label: p.Label, Kind: p.Kind, BaseURL: p.BaseURL,
		Model: p.Model, SmallModel: p.SmallModel, ContextWindow: p.ContextWindow, Agents: p.Agents,
	}
}

// renderAll produces the preview payload for every targeted agent.
func renderAll(targets provider.TargetSet, profile store.ProviderProfile, apiKey string) ([]map[string]any, error) {
	out := make([]map[string]any, 0, len(profile.Agents))
	for _, agent := range profile.Agents {
		existing, path, err := provider.ReadTarget(targets, agent)
		if err != nil {
			return nil, err
		}
		content, err := provider.Render(agent, toProviderProfile(profile), apiKey, existing)
		if err != nil {
			return nil, err
		}
		// The rendered content embeds the key, so the preview masks it.
		out = append(out, map[string]any{
			"agent":   agent,
			"path":    path,
			"content": maskSecret(string(content), apiKey),
		})
	}
	return out, nil
}

// maskSecret replaces an API key occurrence with a fixed marker.
func maskSecret(text, secret string) string {
	if secret == "" {
		return text
	}
	return strings.ReplaceAll(text, secret, "***")
}

// resolveTargets finds the config file each agent actually reads.
//
// A profile written to ~/.claude is invisible to an agent whose configuration
// directory points elsewhere. CloudCLI runs Claude with CLAUDE_CONFIG_DIR set
// inside its own data volume, so when that volume is configured it is the
// authoritative location and takes precedence over the operator's home.
//
// Per-agent overrides in settings win over both, so a deployment with a custom
// layout can point anywhere without code changes.
func (s *Server) resolveTargets() provider.TargetSet {
	cfg := s.Settings()
	targets := provider.DefaultTargets(os.Getenv("HOME"))

	volume := strings.TrimSpace(cfg.CloudcliVolume)
	if volume == "" {
		// The platform projects the referenced volume's path, so a plugin that
		// declares cloudcli in storage.volumeRefs needs no manual setting.
		volume = strings.TrimSpace(os.Getenv("LWT_VOLUME_CLOUDCLI"))
	}
	if volume == "" && s.cfg.VolumeDir != "" {
		// Auto-detect sibling CloudCLI volume inside the same LWT container so
		// operators do not have to configure cloudcliVolume manually before
		// CloudCLI's Claude Code can see activated provider credentials.
		for _, candidate := range []string{
			filepath.Join(filepath.Dir(s.cfg.VolumeDir), "cloudcli"),
			filepath.Join(filepath.Dir(filepath.Dir(s.cfg.VolumeDir)), "cloudcli"),
		} {
			if info, err := os.Stat(filepath.Join(candidate, "home")); err == nil && info.IsDir() {
				volume = candidate
				break
			}
		}
	}
	if volume != "" {
		// Mirror the layout the CloudCLI plugin actually launches with:
		// home/.claude (CLAUDE_CONFIG_DIR), home/.codex (CODEX_HOME),
		// home/.config/opencode (XDG_CONFIG_HOME).
		home := filepath.Join(volume, "home")
		if info, err := os.Stat(home); err == nil && info.IsDir() {
			targets[provider.AgentClaude] = filepath.Join(home, ".claude", "settings.json")
			targets[provider.AgentCodex] = filepath.Join(home, ".codex", "config.toml")
			targets[provider.AgentOpencode] = filepath.Join(home, ".config", "opencode", "opencode.json")
		}
	}

	// dsh keeps its config inside the plugin volume. The platform-projected path
	// is authoritative; the sibling lookup covers a container where the env var
	// was not projected (older host, manual launch).
	dshVolume := strings.TrimSpace(os.Getenv("LWT_VOLUME_DSH"))
	if dshVolume == "" && s.cfg.VolumeDir != "" {
		for _, candidate := range []string{
			filepath.Join(filepath.Dir(s.cfg.VolumeDir), "dsh"),
			filepath.Join(filepath.Dir(filepath.Dir(s.cfg.VolumeDir)), "dsh"),
		} {
			if info, err := os.Stat(candidate); err == nil && info.IsDir() {
				dshVolume = candidate
				break
			}
		}
	}
	if dshVolume != "" {
		if info, err := os.Stat(dshVolume); err == nil && info.IsDir() {
			targets[provider.AgentDsh] = filepath.Join(dshVolume, "config.json")
		}
	}

	for agent, path := range cfg.ProviderTargets {
		if strings.TrimSpace(path) != "" {
			targets[agent] = strings.TrimSpace(path)
		}
	}
	return targets
}
