package hub

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"maps"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"linuxwebtool.local/agents-hub/internal/interop"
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
	s.migrateLegacyMultiTargetProviders()
	cfg := s.Settings()
	keys, err := s.store.ProviderSecretState()
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "SECRETS_READ_FAILED", err.Error())
		return
	}
	views := make([]ProviderView, 0, len(cfg.Providers))
	for _, p := range cfg.Providers {
		if len(p.Agents) != 1 {
			continue
		}
		views = append(views, ProviderView{
			ProviderProfile: p,
			HasKey:          keys[p.ID],
			Active:          slicesContainsProvider(cfg.ActiveByAgent, p.ID),
		})
	}
	targets := s.resolveTargets()
	targets[provider.AgentUIAssistant] = provider.PluginTargetUIAssistant
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":            true,
		"providers":     views,
		"active":        cfg.ActiveProvider,
		"activeByAgent": cfg.ActiveByAgent,
		"agents":        provider.SupportedAgents(),
		"targets":       targets,
	})
}

// migrateLegacyMultiTargetProviders automatically splits any legacy multi-agent
// profiles into per-agent entries and drops obsolete empty-agent drafts.
func (s *Server) migrateLegacyMultiTargetProviders() {
	s.providerMu.Lock()
	defer s.providerMu.Unlock()
	cfg := s.Settings()
	needsMigration := false
	for _, p := range cfg.Providers {
		if len(p.Agents) != 1 {
			needsMigration = true
			break
		}
	}
	if !needsMigration {
		return
	}

	next := cfg
	next.Providers = make([]store.ProviderProfile, 0, len(cfg.Providers))
	if next.ActiveByAgent == nil {
		next.ActiveByAgent = map[string]string{}
	} else {
		next.ActiveByAgent = maps.Clone(next.ActiveByAgent)
	}
	usedIDs := map[string]bool{}
	for _, p := range cfg.Providers {
		if len(p.Agents) == 1 {
			next.Providers = append(next.Providers, p)
			usedIDs[p.ID] = true
		}
	}
	allSecrets, _ := s.store.LoadProviderSecrets()
	for _, p := range cfg.Providers {
		if len(p.Agents) <= 1 {
			continue
		}
		origKey := allSecrets[p.ID]
		for _, agent := range p.Agents {
			newID := p.ID + "-" + agent
			if usedIDs[newID] {
				continue
			}
			usedIDs[newID] = true
			cloned := p
			cloned.ID = newID
			cloned.Agents = []string{agent}
			next.Providers = append(next.Providers, cloned)
			if origKey != "" {
				_ = s.store.SaveProviderSecret(newID, origKey)
			}
			if cfg.ActiveProvider == p.ID || cfg.ActiveByAgent[agent] == p.ID {
				next.ActiveByAgent[agent] = newID
			}
		}
	}
	if err := s.store.SaveSettings(next); err == nil {
		s.settings = next
	}
}

func legacyProviderAgents(cfg store.Settings) []string {
	legacy, _ := findProfile(cfg, cfg.ActiveProvider)
	return legacy.Agents
}

func slicesContainsProvider(active map[string]string, id string) bool {
	for _, current := range active {
		if current == id {
			return true
		}
	}
	return false
}

// ProviderUpsertRequest carries a profile and, optionally, its API key.
type ProviderUpsertRequest struct {
	Type          string   `json:"type"`
	ID            string   `json:"id"`
	Label         string   `json:"label"`
	Kind          string   `json:"kind"`
	BaseURL       string   `json:"baseUrl"`
	Model         string   `json:"model"`
	SmallModel    string   `json:"smallModel"`
	ContextWindow int      `json:"contextWindow"`
	Agents        []string `json:"agents"`
	KeyEnv        string   `json:"keyEnv"`
	APIKey        string   `json:"apiKey"`
	Confirm       bool     `json:"confirm"`
}

// handlePutProvider creates or replaces a provider profile and optionally stores
// its key. The key is written to provider-secrets.json, never to settings.json.
func (s *Server) handlePutProvider(w http.ResponseWriter, r *http.Request) {
	s.providerMu.Lock()
	defer s.providerMu.Unlock()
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
	if id := r.PathValue("id"); id != strings.TrimSpace(req.ID) {
		writeErr(w, http.StatusBadRequest, "INVALID_PROFILE", "provider id does not match the request URL")
		return
	}

	normalized, err := provider.Normalize(provider.Profile{
		ID: req.ID, Label: req.Label, Kind: req.Kind, BaseURL: req.BaseURL, Type: req.Type,
		Model: req.Model, SmallModel: req.SmallModel, ContextWindow: req.ContextWindow, Agents: req.Agents, KeyEnv: req.KeyEnv,
	})
	if err != nil {
		writeErr(w, http.StatusBadRequest, "INVALID_PROFILE", err.Error())
		return
	}

	if len(normalized.Agents) != 1 {
		writeErr(w, http.StatusBadRequest, "INVALID_PROFILE", "each provider must belong to exactly one agent")
		return
	}

	if normalized.Type == "official_api_key" && len(normalized.Agents) == 0 && strings.TrimSpace(req.APIKey) != "" {
		writeErr(w, http.StatusBadRequest, "NO_TARGETS", "choose the platform before saving its official API key")
		return
	}
	s.mu.Lock()
	original := s.settings
	next := original
	active := slicesContainsProvider(next.ActiveByAgent, normalized.ID)
	activeAgent := ""
	if active {
		for agent, activeID := range next.ActiveByAgent {
			if activeID == normalized.ID {
				activeAgent = agent
				break
			}
		}
	}
	next.Providers = append([]store.ProviderProfile(nil), next.Providers...)
	replaced := false
	for i, existing := range next.Providers {
		if existing.ID == normalized.ID {
			if (existing.Type == "official_api_key" || normalized.Type == "official_api_key") &&
				(existing.Type != normalized.Type || (!slices.Equal(existing.Agents, normalized.Agents) && len(existing.Agents) != 0)) {
				s.mu.Unlock()
				writeErr(w, http.StatusConflict, "OFFICIAL_PLATFORM_CHANGED", "create a new profile for a different credential type or platform")
				return
			}
			next.Providers[i] = toStored(normalized)
			replaced = true
			break
		}
	}
	if !replaced {
		next.Providers = append(next.Providers, toStored(normalized))
	}
	s.mu.Unlock()

	if active {
		// Editing the active provider must keep the target agents consistent:
		// moving the profile to a different agent would leave the old agent's
		// active mapping pointing at a profile that no longer targets it.
		if activeAgent == "" || len(normalized.Agents) != 1 || normalized.Agents[0] != activeAgent {
			writeErr(w, http.StatusConflict, "PROVIDER_ACTIVE_AGENT_CHANGED", "deactivate this provider before changing its agent")
			return
		}
		apiKey := strings.TrimSpace(req.APIKey)
		secretTouched := false
		keys, err := s.store.LoadProviderSecrets()
		if err != nil {
			writeErr(w, http.StatusInternalServerError, "SECRETS_READ_FAILED", err.Error())
			return
		}
		oldKey := keys[normalized.ID]
		if apiKey != "" {
			if err := s.store.SaveProviderSecret(normalized.ID, apiKey); err != nil {
				s.audit("provider-update", normalized.ID, "credential write failed", false)
				writeErr(w, http.StatusInternalServerError, "SECRET_SAVE_FAILED", "could not save provider credential")
				return
			}
			secretTouched = true
		}
		s.providerEditOldKey = oldKey
		s.providerEditOldKeySet = true
		applied, err := s.applyProviderLocked(r.Context(), next, normalized.ID, activeAgent, "")
		s.providerEditOldKey = ""
		s.providerEditOldKeySet = false
		if err != nil {
			var rollbackErr error
			rollbackErr = errors.Join(rollbackErr, s.store.SaveSettings(original))
			if secretTouched {
				rollbackErr = errors.Join(rollbackErr, s.store.SaveProviderSecret(normalized.ID, oldKey))
			}
			s.audit("provider-update", normalized.ID, err.Error(), false)
			message := err.Error()
			if rollbackErr != nil {
				message += "; rollback incomplete: " + rollbackErr.Error()
			}
			writeErr(w, http.StatusConflict, "REAPPLY_FAILED", message)
			return
		}
		s.audit("provider-update", normalized.ID, fmt.Sprintf("active reapply kind=%s model=%s agents=%s keySet=%t",
			normalized.Kind, normalized.Model, strings.Join(normalized.Agents, ","), apiKey != ""), true)
		writeJSON(w, http.StatusOK, map[string]any{
			"ok":        true,
			"provider":  toStored(normalized),
			"reapplied": true,
			"apply":     applied,
		})
		return
	}

	if err := s.store.SaveSettings(next); err != nil {
		s.audit("provider-save", normalized.ID, err.Error(), false)
		writeErr(w, http.StatusInternalServerError, "SAVE_FAILED", err.Error())
		return
	}
	// An empty apiKey leaves any stored key untouched, so a profile edit does
	// not silently forget the credential.
	if strings.TrimSpace(req.APIKey) != "" {
		if err := s.store.SaveProviderSecret(normalized.ID, strings.TrimSpace(req.APIKey)); err != nil {
			restoreErr := s.store.SaveSettings(s.Settings())
			s.audit("provider-secret", normalized.ID, "credential write failed", false)
			message := "could not save provider credential"
			if restoreErr != nil {
				message += "; could not restore settings on disk"
			}
			writeErr(w, http.StatusInternalServerError, "SECRET_SAVE_FAILED", message)
			return
		}
	}
	s.mu.Lock()
	s.settings = next
	s.mu.Unlock()

	s.audit("provider-save", normalized.ID, fmt.Sprintf("kind=%s model=%s agents=%s keySet=%t",
		normalized.Kind, normalized.Model, strings.Join(normalized.Agents, ","), req.APIKey != ""), true)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "provider": toStored(normalized)})
}

// handleDeleteProvider removes a provider and its stored key.
func (s *Server) handleDeleteProvider(w http.ResponseWriter, r *http.Request) {
	s.providerMu.Lock()
	defer s.providerMu.Unlock()
	if !s.requireWrites(w) {
		return
	}
	id := r.PathValue("id")
	s.mu.Lock()
	next := s.settings
	if slicesContainsProvider(next.ActiveByAgent, id) {
		s.mu.Unlock()
		writeErr(w, http.StatusConflict, "PROVIDER_ACTIVE", "switch to another provider before deleting this profile")
		return
	}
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
	s.mu.Unlock()

	if !found {
		writeErr(w, http.StatusNotFound, "PROVIDER_NOT_FOUND", "no provider named "+id)
		return
	}
	if err := s.store.SaveSettings(next); err != nil {
		writeErr(w, http.StatusInternalServerError, "SAVE_FAILED", err.Error())
		return
	}
	if err := s.store.SaveProviderSecret(id, ""); err != nil {
		restoreErr := s.store.SaveSettings(s.Settings())
		message := "could not delete provider credential"
		if restoreErr != nil {
			message += "; could not restore settings on disk"
		}
		writeErr(w, http.StatusInternalServerError, "SECRET_DELETE_FAILED", message)
		return
	}
	s.mu.Lock()
	s.settings = next
	s.mu.Unlock()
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
	current := ""
	if len(profile.Agents) == 1 {
		current = cfg.ActiveByAgent[profile.Agents[0]]
	}
	if len(profile.Agents) == 1 && provider.IsPluginAgent(profile.Agents[0]) {
		keys, err := s.store.LoadProviderSecrets()
		if err != nil {
			writeErr(w, http.StatusInternalServerError, "SECRETS_READ_FAILED", err.Error())
			return
		}
		hasKey := keys[profile.ID] != ""
		rendered, message := pluginProviderPreview(profile.Agents[0], profile, hasKey)
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "rendered": rendered, "currentProvider": current, "message": message})
		return
	}
	if profile.Type == "official_api_key" {
		if slices.Equal(profile.Agents, []string{provider.AgentAgy}) {
			keys, err := s.store.LoadProviderSecrets()
			if err != nil {
				writeErr(w, http.StatusInternalServerError, "SECRETS_READ_FAILED", err.Error())
				return
			}
			rendered, err := s.renderAll(s.resolveTargets(), profile, keys[profile.ID])
			if err != nil {
				writeErr(w, http.StatusConflict, "RENDER_FAILED", err.Error())
				return
			}
			message := "将写入 Antigravity CLI 的 ~/.gemini/antigravity-cli/settings.json。"
			if keys[profile.ID] != "" {
				message += "API Key 将写入 ~/.gemini/antigravity-cli/env.sh 的 GEMINI_API_KEY，新开终端运行 agy 即自动加载。"
			} else {
				message += "API Key 留空：将删除 env.sh，使用 agy login 走 Google OAuth 登录。"
			}
			writeJSON(w, http.StatusOK, map[string]any{"ok": true, "rendered": rendered, "currentProvider": current, "message": message})
			return
		}
		message := "This agent has no official credential configuration adapter."
		if slices.Equal(profile.Agents, []string{provider.AgentCmdc}) {
			message = "将备份并替换 Command Code 原生登录凭据。新开的 cmdc 会话读取此配置；终端环境变量 COMMAND_CODE_API_KEY 仍优先。"
		}
		result := map[string]any{"ok": true, "rendered": []any{}, "currentProvider": current, "message": message}
		if slices.Equal(profile.Agents, []string{provider.AgentCmdc}) {
			result["rendered"] = []map[string]string{{"agent": provider.AgentCmdc, "path": cmdcAuthPath(), "content": message}}
		}
		writeJSON(w, http.StatusOK, result)
		return
	}
	keys, err := s.store.LoadProviderSecrets()
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "SECRETS_READ_FAILED", err.Error())
		return
	}
	rendered, err := s.renderAll(s.resolveTargets(), profile, keys[profile.ID])
	if err != nil {
		writeErr(w, http.StatusConflict, "RENDER_FAILED", err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "rendered": rendered, "currentProvider": current})
}

// handleProviderActivate renders the provider into every targeted agent file and
// marks it active. This is the only endpoint that writes agent configuration.
func (s *Server) handleProviderActivate(w http.ResponseWriter, r *http.Request) {
	if !s.requireWrites(w) {
		return
	}
	var req struct {
		Confirm        bool   `json:"confirm"`
		ReviewedLegacy string `json:"reviewedLegacy"`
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
	if len(profile.Agents) == 0 {
		writeErr(w, http.StatusBadRequest, "NO_TARGETS", "select an agent before applying this provider")
		return
	}
	if len(profile.Agents) != 1 {
		writeErr(w, http.StatusConflict, "LEGACY_PROFILE", "save a single-target copy before applying this provider")
		return
	}
	if profile.Type == "official_api_key" && profile.Agents[0] != provider.AgentCmdc && profile.Agents[0] != provider.AgentAgy {
		writeErr(w, http.StatusConflict, "OFFICIAL_LAUNCH_UNSUPPORTED", "the official key is not connected to this CLI startup environment")
		return
	}
	job := s.jobs.start("provider-activate", func(ctx context.Context, report func(percent int, message string)) (any, error) {
		report(5, "applying provider")
		return s.applyProvider(ctx, id, profile.Agents[0], req.ReviewedLegacy)
	})
	writeJSON(w, http.StatusAccepted, map[string]any{"ok": true, "jobId": job})
}

func (s *Server) handleProviderDeactivate(w http.ResponseWriter, r *http.Request) {
	if !s.requireWrites(w) {
		return
	}
	var req struct {
		Confirm bool `json:"confirm"`
	}
	if err := decodeBody(r, &req); err != nil || !req.Confirm {
		writeErr(w, http.StatusBadRequest, "CONFIRM_REQUIRED", "set confirm=true to deactivate a provider")
		return
	}
	id := r.PathValue("id")
	job := s.jobs.start("provider-deactivate", func(ctx context.Context, report func(int, string)) (any, error) {
		report(5, "restoring provider configuration")
		return s.deactivateProvider(ctx, id)
	})
	writeJSON(w, http.StatusAccepted, map[string]any{"ok": true, "jobId": job})
}

func (s *Server) deactivateProvider(ctx context.Context, id string) (any, error) {
	s.providerMu.Lock()
	defer s.providerMu.Unlock()
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	cfg := s.Settings()
	profile, found := findProfile(cfg, id)
	if !cfg.AllowWrites || !found || len(profile.Agents) != 1 || cfg.ActiveByAgent[profile.Agents[0]] != id {
		return nil, fmt.Errorf("provider is not active or writes are disabled")
	}
	if profile.Agents[0] == provider.AgentUIAssistant {
		return s.deactivatePluginProviderLocked(ctx, cfg, profile, id)
	}
	agent := profile.Agents[0]
	if s.accountRecoveryPending(agent) {
		return nil, fmt.Errorf("account recovery is pending (RECOVERY_PENDING); inspect and roll back official subscription accounts before deactivating the provider")
	}
	records, err := s.store.LoadProviderRecovery()
	if err != nil {
		return nil, err
	}
	record, found := records[agent]
	if !found {
		// Legacy providers activated before recovery baselines were tracked
		// have no file snapshot to restore; clear managed settings fields (for
		// Claude this removes a stale gateway override) before clearing active
		// state so the user is never permanently stuck unable to deactivate.
		if agent == provider.AgentClaude {
			for _, path := range s.agentMirrorTargets(agent) {
				current, readErr := readProviderFile(path)
				if readErr != nil {
					return nil, readErr
				}
				if len(strings.TrimSpace(string(current))) == 0 {
					continue
				}
				next, revertErr := provider.RevertManaged(agent, toProviderProfile(profile), nil, current)
				if revertErr != nil {
					return nil, revertErr
				}
				if restoreErr := restoreProviderTarget(provider.TargetSet{agent: path}, agent, next); restoreErr != nil {
					return nil, restoreErr
				}
			}
		}
		cfg.ActiveByAgent = maps.Clone(cfg.ActiveByAgent)
		delete(cfg.ActiveByAgent, agent)
		if cfg.ActiveProvider == id {
			cfg.ActiveProvider = ""
		}
		if err := s.store.SaveSettings(cfg); err != nil {
			return nil, err
		}
		s.mu.Lock()
		s.settings = cfg
		s.mu.Unlock()
		s.audit("provider-deactivate", id, "agent="+agent+" legacy-no-baseline", true)
		return map[string]any{"agent": agent, "legacyCleared": true}, nil
	}
	if err := checkProviderRecovery(record, s.resolveTargets()[agent], agent); err != nil {
		return nil, err
	}
	current := map[string][]byte{}
	planned := map[string][]byte{}
	for file, snapshot := range record.Files {
		current[file], err = readProviderFile(file)
		if err != nil {
			return nil, err
		}
		if file == cmdcAuthPath() {
			planned[file] = snapshot.Original
			continue
		}
		if providerFingerprint(current[file]) != snapshot.Applied && provider.IsMergeSafeConfig(agent, file) {
			next, revertErr := provider.RevertManaged(agent, toProviderProfile(profile), snapshot.Original, current[file])
			if revertErr != nil {
				return nil, fmt.Errorf("could not clear provider fields from %s: %w", file, revertErr)
			}
			planned[file] = next
			continue
		}
		planned[file] = snapshot.Original
	}
	pending := record
	pending.Pending = true
	records[agent] = pending
	if err := s.store.SaveProviderRecovery(records); err != nil {
		return nil, err
	}
	restored := []string{}
	rollback := func(cause error) error {
		var restoreErr error
		for _, file := range restored {
			restoreErr = errors.Join(restoreErr, restoreProviderTarget(provider.TargetSet{agent: file}, agent, current[file]))
		}
		if restoreErr == nil {
			records[agent] = record
			restoreErr = s.store.SaveProviderRecovery(records)
		}
		return errors.Join(cause, restoreErr)
	}
	for file := range record.Files {
		if err := restoreProviderTarget(provider.TargetSet{agent: file}, agent, planned[file]); err != nil {
			return nil, rollback(err)
		}
		restored = append(restored, file)
	}
	if agent == provider.AgentAgy {
		if paths := s.agentMirrorTargets(agent); len(paths) > 0 {
			envPath := filepath.Join(filepath.Dir(paths[0]), "env.sh")
			if _, tracked := record.Files[envPath]; !tracked {
				if err := os.Remove(envPath); err != nil && !os.IsNotExist(err) {
					return nil, rollback(err)
				}
			}
			if err := removeAgySourceBlocks(envPath); err != nil {
				return nil, rollback(err)
			}
		}
	}
	oldSettings := cfg
	cfg.ActiveByAgent = maps.Clone(cfg.ActiveByAgent)
	delete(cfg.ActiveByAgent, agent)
	// ActiveProvider is the legacy single-agent field. Clear it whenever it
	// still names the provider being removed so reads no longer report the
	// agent as active through the legacy path.
	if cfg.ActiveProvider == id {
		cfg.ActiveProvider = ""
	}
	if err := s.store.SaveSettings(cfg); err != nil {
		return nil, rollback(err)
	}
	delete(records, agent)
	if err := s.store.SaveProviderRecovery(records); err != nil {
		if restoreErr := s.store.SaveSettings(oldSettings); restoreErr != nil {
			return nil, errors.Join(err, restoreErr)
		}
		return nil, rollback(err)
	}
	s.mu.Lock()
	s.settings = cfg
	s.mu.Unlock()
	s.audit("provider-deactivate", id, "agent="+agent, true)
	return map[string]any{"agent": agent}, nil
}

func (s *Server) applyProvider(ctx context.Context, id, agent, reviewedLegacy string) (any, error) {
	s.providerMu.Lock()
	defer s.providerMu.Unlock()
	return s.applyProviderLocked(ctx, s.Settings(), id, agent, reviewedLegacy)
}

// applyProviderLocked performs activation under providerMu. cfg is the settings
// snapshot to persist on success, which lets an in-place active-provider edit
// include the updated profile in the same transaction.
func (s *Server) applyProviderLocked(ctx context.Context, cfg store.Settings, id, agent, reviewedLegacy string) (any, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	profile, ok := findProfile(cfg, id)
	if !cfg.AllowWrites || !ok || len(profile.Agents) != 1 || profile.Agents[0] != agent {
		return nil, fmt.Errorf("provider or write permission changed before activation")
	}
	if provider.IsPluginAgent(agent) {
		return s.applyPluginProviderLocked(ctx, cfg, profile, id)
	}
	if cfg.ActiveByAgent[agent] == "" && slices.Contains(legacyProviderAgents(cfg), agent) && reviewedLegacy != cfg.ActiveProvider {
		return nil, fmt.Errorf("legacy activation must be reviewed before applying providers")
	}
	if s.accountRecoveryPending(agent) {
		return nil, fmt.Errorf("account recovery is pending (RECOVERY_PENDING); inspect and roll back official subscription accounts before activating a provider")
	}
	official := profile.Type == "official_api_key"
	if official && agent != provider.AgentCmdc && agent != provider.AgentAgy {
		return nil, fmt.Errorf("this agent has no official credential configuration adapter")
	}
	// Write every file the agent reads so the terminal CLI and CloudCLI/Paseo
	// see identical configuration. One agent may span several files.
	mainPaths := s.agentMirrorTargets(agent)
	for _, path := range mainPaths {
		if err := validateProviderPath(path); err != nil {
			return nil, err
		}
	}
	for other := range cfg.ActiveByAgent {
		if other == agent {
			continue
		}
		for _, left := range mainPaths {
			for _, right := range s.agentMirrorTargets(other) {
				if sameProviderPath(left, right) {
					return nil, fmt.Errorf("configuration is also used by %s", other)
				}
			}
		}
	}
	keys, err := s.store.LoadProviderSecrets()
	if err != nil {
		return nil, fmt.Errorf("could not load provider secrets")
	}
	if (agent == provider.AgentClaude || agent == provider.AgentDsh) &&
		keys[cfg.ActiveByAgent[agent]] != "" && keys[id] == "" {
		return nil, fmt.Errorf("stop the current provider before switching to a profile without a key")
	}
	mainOriginals := make(map[string][]byte, len(mainPaths))
	for _, path := range mainPaths {
		mainOriginals[path], err = readProviderFile(path)
		if err != nil {
			return nil, err
		}
	}
	records, err := s.store.LoadProviderRecovery()
	if err != nil {
		return nil, err
	}
	previous, existed := records[agent]
	if err := checkProviderRecovery(previous, mainPaths[0], agent); err != nil {
		return nil, err
	}
	_, managedNativeAuth := previous.Files[cmdcAuthPath()]
	// extras holds companion files: cmdc's native auth.json, dsh's secrets.json,
	// or the .claude.json onboarding marker.
	extras := provider.TargetSet{}
	var extraOriginals map[string][]byte
	switch {
	case agent == provider.AgentCmdc && (official || managedNativeAuth):
		extras["secret"] = cmdcAuthPath()
	case agent == provider.AgentDsh && keys[id] != "":
		extras["secret"] = filepath.Join(filepath.Dir(mainPaths[0]), "secrets.json")
	case agent == provider.AgentCodex && keys[id] != "":
		for i, cfgPath := range mainPaths {
			extras[fmt.Sprintf("auth-%d", i)] = filepath.Join(filepath.Dir(cfgPath), "auth.json")
		}
	case agent == provider.AgentAgy:
		extras["env"] = filepath.Join(filepath.Dir(mainPaths[0]), "env.sh")
	}
	if len(extras) > 0 {
		extraOriginals = make(map[string][]byte, len(extras))
		for key, path := range extras {
			extraOriginals[key], err = readProviderFile(path)
			if err != nil {
				return nil, err
			}
		}
	}
	if agent == provider.AgentCmdc && !official {
		baseline := mainOriginals[mainPaths[0]]
		if snapshot, ok := previous.Files[mainPaths[0]]; ok {
			baseline = snapshot.Original
		}
		if provider.HasCmdcProvider(baseline, id) {
			return nil, fmt.Errorf("cmdc already has an unmanaged provider with this id")
		}
	}
	var nativeAuth []byte
	if official && agent == provider.AgentCmdc {
		nativeAuth, err = provider.RenderCmdcAuth(keys[id])
		if err != nil {
			return nil, err
		}
	} else if !official && agent == provider.AgentCmdc {
		if snapshot, managed := previous.Files[extras["secret"]]; managed {
			nativeAuth = snapshot.Original
		} else {
			extras = nil
		}
	}
	record := store.ProviderRecovery{Pending: true, Files: maps.Clone(previous.Files)}
	if record.Files == nil {
		record.Files = map[string]store.ProviderFileRecovery{}
	}
	if !official {
		for _, path := range mainPaths {
			if _, found := record.Files[path]; !found {
				record.Files[path] = store.ProviderFileRecovery{Original: mainOriginals[path]}
			}
		}
	}
	for key, path := range extras {
		if _, found := record.Files[path]; !found {
			record.Files[path] = store.ProviderFileRecovery{Original: extraOriginals[key]}
		}
	}
	records[agent] = record
	if err := s.store.SaveProviderRecovery(records); err != nil {
		return nil, err
	}
	written := map[string][]byte{}
	rollback := func(cause error) error {
		var err error
		for path, original := range written {
			err = errors.Join(err, restoreProviderTarget(provider.TargetSet{agent: path}, agent, original))
		}
		if err == nil {
			if existed {
				records[agent] = previous
			} else {
				delete(records, agent)
			}
			err = s.store.SaveProviderRecovery(records)
		}
		if err != nil {
			return errors.Join(cause, fmt.Errorf("rollback failed; inspect the target configuration: %w", err))
		}
		return cause
	}
	if !official || agent == provider.AgentAgy {
		for _, path := range mainPaths {
			content, err := s.renderProvider(agent, profile, keys[id], mainOriginals[path])
			if err != nil {
				return nil, rollback(err)
			}
			if _, err := provider.WriteTarget(provider.TargetSet{agent: path}, agent, content); err != nil {
				return nil, rollback(err)
			}
			written[path] = mainOriginals[path]
			if _, statErr := os.Stat(path); statErr != nil {
				return nil, rollback(fmt.Errorf("write %s reported success but file is missing: %w", path, statErr))
			}
		}
	}
	if agent == provider.AgentAgy {
		if err := applyAgyEnv(mainPaths, profile, keys[id]); err != nil {
			return nil, rollback(err)
		}
		if envKey, ok := extras["env"]; ok {
			written[envKey] = extraOriginals[envKey]
		}
	}
	for key, path := range extras {
		var writeErr error
		switch {
		case agent == provider.AgentCmdc:
			writeErr = restoreProviderTarget(provider.TargetSet{key: path}, key, nativeAuth)
		case agent == provider.AgentDsh:
			writeErr = provider.WriteDshSecret(mainPaths[0], keys[id])
		case agent == provider.AgentCodex:
			writeErr = provider.EnsureCodexAuthFile(path, keys[id])
		case agent == provider.AgentAgy:
			writeErr = nil
		default:
			writeErr = provider.EnsureClaudeOnboardingFile(path)
		}
		if writeErr != nil {
			return nil, rollback(fmt.Errorf("could not update the agent credential configuration"))
		}
		written[key] = extraOriginals[key]
	}
	// Mark Claude onboarding complete in live .claude.json runtime state files.
	// Never track .claude.json in recovery fingerprints because Claude Code
	// mutates it on every CLI invocation (startup counters, tipsHistory, etc.).
	if agent == provider.AgentClaude && keys[id] != "" {
		for _, statePath := range s.claudeStateFiles() {
			_ = provider.EnsureClaudeOnboardingFile(statePath)
			delete(record.Files, statePath)
		}
	}
	if err := ctx.Err(); err != nil {
		return nil, rollback(err)
	}
	for file, snapshot := range record.Files {
		applied, err := readProviderFile(file)
		if err != nil {
			return nil, rollback(err)
		}
		snapshot.Applied = providerFingerprint(applied)
		record.Files[file] = snapshot
	}
	oldSettings := cfg
	cfg.ActiveByAgent = maps.Clone(cfg.ActiveByAgent)
	if cfg.ActiveByAgent == nil {
		cfg.ActiveByAgent = map[string]string{}
	}
	cfg.ActiveByAgent[agent] = id
	if err := s.store.SaveSettings(cfg); err != nil {
		return nil, rollback(err)
	}
	record.Pending = false
	records[agent] = record
	if err := s.store.SaveProviderRecovery(records); err != nil {
		if restoreErr := s.store.SaveSettings(oldSettings); restoreErr != nil {
			return nil, errors.Join(err, restoreErr)
		}
		return nil, rollback(err)
	}
	s.mu.Lock()
	s.settings = cfg
	s.mu.Unlock()
	s.audit("provider-activate", id, "agent="+agent, true)
	primary := mainPaths[0]
	if official && agent != provider.AgentAgy {
		primary = extras["secret"]
	}
	outPaths := append([]string{}, mainPaths...)
	if extras["secret"] != "" {
		outPaths = append(outPaths, extras["secret"])
	}
	return map[string]any{
		"agent":          agent,
		"path":           primary,
		"paths":          outPaths,
		"registeredOnly": !official && (agent == provider.AgentCmdc || agent == provider.AgentOpencode || agent == provider.AgentCodex),
	}, nil
}

func cmdcAuthPath() string {
	return filepath.Join(filepath.Dir(provider.DefaultTargets(os.Getenv("HOME"))[provider.AgentCmdc]), "auth.json")
}

// pluginModelPreview is the redacted representation of what the interop
// adapter will push to ui-assistant. The API key is never included.
type pluginModelPreview struct {
	Provider      string `json:"provider"`
	BaseURL       string `json:"baseUrl"`
	Model         string `json:"model"`
	ContextWindow int    `json:"contextWindow,omitempty"`
	APIKey        string `json:"apiKey,omitempty"`
}

func pluginProviderPreview(agent string, profile store.ProviderProfile, hasKey bool) ([]map[string]string, string) {
	preview := pluginModelPreview{
		Provider:      "openai-compatible",
		BaseURL:       profile.BaseURL,
		Model:         profile.Model,
		ContextWindow: profile.ContextWindow,
	}
	if hasKey {
		preview.APIKey = "***"
	}
	raw, _ := json.MarshalIndent(preview, "", "  ")
	content := string(append(raw, '\n'))
	message := "将通过宿主互调网关写入 ui-assistant 模型配置。"
	if hasKey {
		message += "API Key 已脱敏为 ***，激活时会发送给 ui-assistant 加密保存。"
	} else {
		message += "未配置 Key：激活时不会覆盖 ui-assistant 已有 Key（若两端都无 Key，激活成功后仍会提示缺少 Key）。"
	}
	rendered := []map[string]string{{
		"agent":   agent,
		"path":    "plugin:ui-assistant/api/internal/integration/model",
		"content": content,
	}}
	return rendered, message
}

// applyPluginProviderLocked applies a profile to a plugin-backed agent through
// the interop gateway. ActiveByAgent is updated only after the plugin accepts
// the configuration; no file-based ProviderRecovery snapshot is written.
func (s *Server) applyPluginProviderLocked(ctx context.Context, cfg store.Settings, profile store.ProviderProfile, id string) (any, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	agent := profile.Agents[0]
	client, err := interop.NewFromEnv()
	if err != nil {
		return nil, err
	}
	keys, err := s.store.LoadProviderSecrets()
	if err != nil {
		return nil, fmt.Errorf("could not load provider secrets")
	}
	apiKey := keys[id]

	previousCfg := s.Settings()
	previousID := previousCfg.ActiveByAgent[agent]
	previousProfile, hasPrevious := findProfile(previousCfg, previousID)
	previousKey := keys[previousID]
	if previousID == id && s.providerEditOldKeySet {
		previousKey = s.providerEditOldKey
	}

	status, err := client.ApplyModel(ctx, interop.ApplyModelRequest{
		Source:        interop.SourceAgentsHub,
		ProfileID:     id,
		Provider:      "openai-compatible",
		BaseURL:       profile.BaseURL,
		Model:         profile.Model,
		ContextWindow: profile.ContextWindow,
		APIKey:        apiKey,
		ClearKey:      false,
	})
	if err != nil {
		return nil, err
	}

	next := cfg
	next.ActiveByAgent = maps.Clone(cfg.ActiveByAgent)
	if next.ActiveByAgent == nil {
		next.ActiveByAgent = map[string]string{}
	}
	next.ActiveByAgent[agent] = id
	if saveErr := s.store.SaveSettings(next); saveErr != nil {
		var rollbackErr error
		if hasPrevious {
			_, rollbackErr = client.ApplyModel(ctx, interop.ApplyModelRequest{
				Source:        interop.SourceAgentsHub,
				ProfileID:     previousID,
				Provider:      "openai-compatible",
				BaseURL:       previousProfile.BaseURL,
				Model:         previousProfile.Model,
				ContextWindow: previousProfile.ContextWindow,
				APIKey:        previousKey,
				ClearKey:      false,
			})
		} else {
			_, rollbackErr = client.RestoreModel(ctx)
		}
		if rollbackErr != nil {
			return nil, errors.Join(fmt.Errorf("save provider settings: %w", saveErr), fmt.Errorf("rollback ui-assistant model: %w", rollbackErr))
		}
		return nil, fmt.Errorf("save provider settings: %w", saveErr)
	}
	s.mu.Lock()
	s.settings = next
	s.mu.Unlock()
	s.audit("provider-activate", id, fmt.Sprintf("agent=%s profileId=%s model=%s keySet=%t",
		agent, id, profile.Model, apiKey != ""), true)
	return map[string]any{
		"agent":          agent,
		"path":           provider.PluginTargetUIAssistant,
		"paths":          []string{provider.PluginTargetUIAssistant},
		"registeredOnly": false,
		"applied":        status,
	}, nil
}

// deactivatePluginProviderLocked restores ui-assistant's pre-management model
// configuration and only clears ActiveByAgent after the plugin accepts it.
func (s *Server) deactivatePluginProviderLocked(ctx context.Context, cfg store.Settings, profile store.ProviderProfile, id string) (any, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	agent := profile.Agents[0]
	client, err := interop.NewFromEnv()
	if err != nil {
		return nil, err
	}
	if _, err := client.RestoreModel(ctx); err != nil {
		return nil, err
	}
	next := cfg
	next.ActiveByAgent = maps.Clone(cfg.ActiveByAgent)
	delete(next.ActiveByAgent, agent)
	if next.ActiveProvider == id {
		next.ActiveProvider = ""
	}
	if err := s.store.SaveSettings(next); err != nil {
		// The plugin already restored its pre-management config; re-apply the
		// still-active profile so local and remote state stay consistent.
		keys, keysErr := s.store.LoadProviderSecrets()
		var reapplyErr error
		if keysErr == nil {
			_, reapplyErr = client.ApplyModel(ctx, interop.ApplyModelRequest{
				Source:        interop.SourceAgentsHub,
				ProfileID:     id,
				Provider:      "openai-compatible",
				BaseURL:       profile.BaseURL,
				Model:         profile.Model,
				ContextWindow: profile.ContextWindow,
				APIKey:        keys[id],
				ClearKey:      false,
			})
		} else {
			reapplyErr = keysErr
		}
		if reapplyErr != nil {
			return nil, errors.Join(fmt.Errorf("save provider settings: %w", err), fmt.Errorf("reapply ui-assistant model: %w", reapplyErr))
		}
		return nil, fmt.Errorf("save provider settings: %w", err)
	}
	s.mu.Lock()
	s.settings = next
	s.mu.Unlock()
	s.audit("provider-deactivate", id, "agent="+agent, true)
	return map[string]any{"agent": agent}, nil
}

const agyEnvBlockStart = "# >>> agents-hub: agy env >>>"
const agyEnvBlockEnd = "# <<< agents-hub: agy env <<<"

// shellQuoteSingle renders a value as a single-quoted POSIX shell word.
func shellQuoteSingle(value string) string {
	return "'" + strings.ReplaceAll(value, "'", `'"'"'`) + "'"
}

// applyAgyEnv writes ~/.gemini/antigravity-cli/env.sh with GEMINI_API_KEY (and
// GOOGLE_GEMINI_BASE_URL for custom Gemini gateways), and sources it from
// ~/.bashrc and ~/.profile. When apiKey is empty (Google OAuth mode) the env
// file is removed so the CLI falls back to `agy login`.
func applyAgyEnv(mainPaths []string, profile store.ProviderProfile, apiKey string) error {
	envPath := filepath.Join(filepath.Dir(mainPaths[0]), "env.sh")
	if apiKey == "" {
		if err := os.Remove(envPath); err != nil && !os.IsNotExist(err) {
			return err
		}
		return removeAgySourceBlocks(envPath)
	}
	var b strings.Builder
	quotedKey := shellQuoteSingle(apiKey)
	b.WriteString("export GEMINI_API_KEY=")
	b.WriteString(quotedKey)
	b.WriteString("\n")
	if profile.Type == "custom" && strings.TrimSpace(profile.BaseURL) != "" {
		b.WriteString("export GOOGLE_GEMINI_BASE_URL=" + shellQuoteSingle(provider.AgyGatewayRoot(profile.BaseURL)) + "\n")
	}
	if err := writeFileAtomic(envPath, []byte(b.String()), 0o600); err != nil {
		return err
	}
	home := filepath.Dir(filepath.Dir(filepath.Dir(envPath)))
	for _, rc := range []string{filepath.Join(home, ".bashrc"), filepath.Join(home, ".profile")} {
		if err := ensureAgySourceBlock(rc); err != nil {
			return err
		}
	}
	return nil
}

// removeAgySourceBlocks removes the managed source block from the rc files
// for the home that owns envPath, preserving any user content around it.
func removeAgySourceBlocks(envPath string) error {
	home := filepath.Dir(filepath.Dir(filepath.Dir(envPath)))
	for _, rc := range []string{filepath.Join(home, ".bashrc"), filepath.Join(home, ".profile")} {
		existing, err := os.ReadFile(rc)
		if os.IsNotExist(err) {
			continue
		}
		if err != nil {
			return err
		}
		start := strings.Index(string(existing), agyEnvBlockStart)
		if start < 0 {
			continue
		}
		endRel := strings.Index(string(existing[start:]), agyEnvBlockEnd)
		if endRel < 0 {
			continue
		}
		end := start + endRel + len(agyEnvBlockEnd)
		if end < len(existing) && existing[end] == '\n' {
			end++
		}
		cleaned := append(append([]byte{}, existing[:start]...), existing[end:]...)
		if err := writeFileAtomic(rc, cleaned, 0o644); err != nil {
			return err
		}
	}
	return nil
}

// ensureAgySourceBlock appends a managed source block to rc so new shells
// load the agy env file. Existing blocks are left untouched.
func ensureAgySourceBlock(rc string) error {
	existing, err := os.ReadFile(rc)
	if err != nil && !os.IsNotExist(err) {
		return err
	}
	if strings.Contains(string(existing), agyEnvBlockStart) {
		return nil
	}
	block := agyEnvBlockStart + "\n" +
		`[ -f "$HOME/.gemini/antigravity-cli/env.sh" ] && . "$HOME/.gemini/antigravity-cli/env.sh"` + "\n" +
		agyEnvBlockEnd + "\n"
	content := existing
	if len(content) > 0 && content[len(content)-1] != '\n' {
		content = append(content, '\n')
	}
	content = append(content, []byte(block)...)
	return writeFileAtomic(rc, content, 0o644)
}

func isNativeAuthPath(file string) bool {
	if file == cmdcAuthPath() {
		return true
	}
	return filepath.Base(file) == "auth.json" && filepath.Base(filepath.Dir(file)) == ".codex"
}

func readProviderFile(file string) ([]byte, error) {
	if err := checkProviderFilePath(file, isNativeAuthPath(file)); err != nil {
		return nil, err
	}
	content, err := os.ReadFile(file)
	if os.IsNotExist(err) {
		return nil, nil
	}
	return content, err
}

func providerFingerprint(content []byte) string {
	if content == nil {
		return "missing"
	}
	return fmt.Sprintf("%x", sha256.Sum256(content))
}

func checkProviderRecovery(record store.ProviderRecovery, target, agent string) error {
	if record.Pending {
		return fmt.Errorf("provider recovery is pending; inspect the target before retrying")
	}
	if len(record.Files) != 0 {
		_, nativeAuthOnly := record.Files[cmdcAuthPath()]
		if _, ok := record.Files[target]; !ok && !(nativeAuthOnly && len(record.Files) == 1) {
			return fmt.Errorf("provider target path changed after activation")
		}
	}
	for file, snapshot := range record.Files {
		// Claude Code mutates .claude.json on every CLI run; never block
		// deactivate/activate if a legacy recovery record tracked it.
		if filepath.Base(file) == ".claude.json" {
			continue
		}
		current, err := readProviderFile(file)
		if err != nil {
			return err
		}
		if providerFingerprint(current) == snapshot.Applied {
			continue
		}
		// CLIs and manual edits legitimately change unrelated fields after
		// activation. Renderers merge provider-owned fields into the current
		// disk content, so only structural damage (invalid JSON) blocks the
		// operation; otherwise refresh the Applied fingerprint on success.
		if agent == provider.AgentCmdc && filepath.Base(file) == "auth.json" {
			return fmt.Errorf("native cmdc login changed %s after activation; review it before deactivating", file)
		}
		if agent == provider.AgentCodex && filepath.Base(file) == "auth.json" {
			return fmt.Errorf("codex auth.json changed outside AgentHub (for example a native codex login); review it before deactivating")
		}
		if provider.IsMergeSafeConfig(agent, file) {
			if err := provider.ValidateMergeConfig(agent, file, current); err != nil {
				return err
			}
			continue
		}
		return fmt.Errorf("provider configuration changed outside AgentHub")
	}
	return nil
}

func validateProviderPath(filename string) error {
	return checkProviderFilePath(filename, false)
}

func checkProviderFilePath(filename string, nativeCmdcAuth bool) error {
	if !filepath.IsAbs(filename) {
		return fmt.Errorf("provider configuration path must be absolute")
	}
	if _, denied := denyName(filename); denied && !nativeCmdcAuth {
		return fmt.Errorf("provider configuration path is reserved")
	}
	for current := filename; ; current = filepath.Dir(current) {
		info, err := os.Lstat(current)
		if err == nil && info.Mode()&os.ModeSymlink != 0 {
			return fmt.Errorf("provider configuration path traverses a symbolic link")
		}
		if err != nil && !os.IsNotExist(err) {
			return err
		}
		if filepath.Dir(current) == current {
			break
		}
	}
	return nil
}

func sameProviderPath(a, b string) bool {
	left, leftErr := os.Stat(a)
	right, rightErr := os.Stat(b)
	return filepath.Clean(a) == filepath.Clean(b) ||
		(leftErr == nil && rightErr == nil && os.SameFile(left, right))
}

func restoreProviderTarget(targets provider.TargetSet, agent string, original []byte) error {
	if original == nil {
		err := os.Remove(targets[agent])
		if os.IsNotExist(err) {
			return nil
		}
		return err
	}
	_, err := provider.WriteTarget(targets, agent, original)
	return err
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
		ID: p.ID, Label: p.Label, Kind: p.Kind, BaseURL: p.BaseURL, Type: p.Type,
		Model: p.Model, SmallModel: p.SmallModel, ContextWindow: p.ContextWindow, Agents: p.Agents, KeyEnv: p.KeyEnv,
	}
}

func toProviderProfile(p store.ProviderProfile) provider.Profile {
	return provider.Profile{
		ID: p.ID, Label: p.Label, Kind: p.Kind, BaseURL: p.BaseURL, Type: p.Type,
		Model: p.Model, SmallModel: p.SmallModel, ContextWindow: p.ContextWindow, Agents: p.Agents, KeyEnv: p.KeyEnv,
	}
}

// renderProvider renders one provider profile for an agent. For aitoolcli the
// non-secret context.json must carry the Hub-managed loopback endpoint and the
// data-root instance id that the real ServiceHost handshake reports, otherwise
// the CLI would point at the default port or a stale instance.
func (s *Server) renderProvider(agent string, profile store.ProviderProfile, apiKey string, existing []byte) ([]byte, error) {
	content, err := provider.Render(agent, toProviderProfile(profile), apiKey, existing)
	if err != nil || agent != provider.AgentAitoolCLI {
		return content, err
	}
	return s.applyAitoolContextPointers(content)
}

func (s *Server) applyAitoolContextPointers(content []byte) ([]byte, error) {
	root := map[string]any{}
	if err := json.Unmarshal(content, &root); err != nil || root == nil {
		return content, nil
	}
	endpoint := resolveAitoolEndpoint(s.Settings())
	_, instance := computeAitoolIdentity(s.aitoolRuntime().dataRoot)
	if current, ok := root["endpoint"].(string); ok && strings.TrimSpace(current) != "" {
		root["endpoint"] = endpoint
	}
	if profiles, ok := root["profiles"].(map[string]any); ok {
		for _, raw := range profiles {
			entry, ok := raw.(map[string]any)
			if !ok {
				continue
			}
			entry["endpoint"] = endpoint
			entry["instanceId"] = instance
		}
	}
	out, err := json.MarshalIndent(root, "", "  ")
	if err != nil {
		return content, nil
	}
	return append(out, '\n'), nil
}

// renderAll produces the preview payload for every targeted agent.
func (s *Server) renderAll(targets provider.TargetSet, profile store.ProviderProfile, apiKey string) ([]map[string]any, error) {
	out := make([]map[string]any, 0, len(profile.Agents))
	for _, agent := range profile.Agents {
		_, path, err := provider.ReadTarget(targets, agent)
		if err != nil {
			return nil, err
		}
		// Never include existing file content, which can hold unrelated credentials.
		content, err := s.renderProvider(agent, profile, apiKey, nil)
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

	volume := s.resolveSiblingVolume("cloudcli", "LWT_VOLUME_CLOUDCLI", cfg.CloudcliVolume, true)
	if volume != "" {
		// Mirror the layout the CloudCLI plugin actually launches with:
		// home/.config/opencode (XDG_CONFIG_HOME). Claude and Codex are handled
		// by agentMirrorTargets: the home file is primary and the cloud volume
		// file is written in lockstep, because the terminal claude/codex read
		// the operator's home while CloudCLI reads inside its volume.
		home := filepath.Join(volume, "home")
		if info, err := os.Stat(home); err == nil && info.IsDir() {
			targets[provider.AgentOpencode] = filepath.Join(home, ".config", "opencode", "opencode.json")
		}
	}

	// dsh keeps its config inside the plugin volume. The platform-projected path
	// is authoritative; the sibling lookup covers a container where the env var
	// was not projected (older host, manual launch).
	dshVolume := s.resolveSiblingVolume("dsh", "LWT_VOLUME_DSH", "", false)
	if dshVolume != "" {
		if info, err := os.Stat(dshVolume); err == nil && info.IsDir() {
			targets[provider.AgentDsh] = filepath.Join(dshVolume, "config.json")
		}
	}
	targets[provider.AgentAitoolCLI] = s.aitoolRuntime().contextConfigPath()

	for agent, path := range cfg.ProviderTargets {
		if strings.TrimSpace(path) != "" {
			targets[agent] = strings.TrimSpace(path)
		}
	}
	return targets
}

// homeTarget resolves an agent's config under an explicit home directory.
func homeTarget(agent, home string) string {
	return provider.DefaultTargets(home)[agent]
}

// agentMirrorTargets returns every config file an agent reads so a single
// provider can be applied to all launch contexts at once:
//
//	claude  <home>/.claude/settings.json  +  <cloudHome>/.claude/settings.json
//	codex   <home>/.codex/config.toml     +  <cloudHome>/.codex/config.toml
//	opencode <home>/.config/...           +  <cloudHome>/.config/...
//
// The terminal CLI reads the operator's home, while CloudCLI/Paseo launch with
// CLAUDE_CONFIG_DIR / CODEX_HOME pointing inside their own volume. Writing only
// one of them leaves the other context with a stale or missing gateway config.
// An explicit providerTargets override stays authoritative on its own.
func (s *Server) agentMirrorTargets(agent string) []string {
	if override := strings.TrimSpace(s.Settings().ProviderTargets[agent]); override != "" {
		return []string{override}
	}
	if agent == provider.AgentAitoolCLI {
		return []string{s.resolveTargets()[provider.AgentAitoolCLI]}
	}
	home := agentHomeDir()
	if home == "" {
		home = "/root"
	}
	primary := homeTarget(agent, home)
	out := []string{primary}
	volume := strings.TrimSpace(s.resolveCloudcliVolume(s.Settings()))
	if volume == "" {
		return out
	}
	cloudHome := filepath.Join(volume, "home")
	if info, err := os.Stat(cloudHome); err != nil || !info.IsDir() {
		return out
	}
	mirror := homeTarget(agent, cloudHome)
	if mirror != primary {
		out = append(out, mirror)
	}
	return out
}

// claudeStateFiles lists the .claude.json files Claude Code consults for its
// onboarding state: the operator's home (standard terminal mode) plus the
// CloudCLI CLAUDE_CONFIG_DIR locations the plugin can launch with.
func (s *Server) claudeStateFiles() []string {
	home := agentHomeDir()
	if home == "" {
		home = "/root"
	}
	out := []string{filepath.Join(home, ".claude.json")}
	volume := strings.TrimSpace(s.resolveCloudcliVolume(s.Settings()))
	if volume == "" {
		return out
	}
	cloudHome := filepath.Join(volume, "home")
	if info, err := os.Stat(cloudHome); err != nil || !info.IsDir() {
		return out
	}
	out = append(out,
		filepath.Join(cloudHome, ".claude.json"),
		filepath.Join(cloudHome, ".claude", ".claude.json"),
	)
	return out
}

// ProviderReconcileSummary reports what ReconcileActiveProviderMirrors checked
// and repaired without ever containing credential values.
type ProviderReconcileSummary struct {
	Checked  int      `json:"checked"`
	Repaired []string `json:"repaired"`
	Linked   []string `json:"linked,omitempty"`
	Skipped  []string `json:"skipped,omitempty"`
	Warnings []string `json:"warnings,omitempty"`
	Errors   []string `json:"errors,omitempty"`
}

const claudeSettingsWarnBytes = 32 * 1024

func inspectClaudeSettingsHygiene(path string, raw []byte) []string {
	if len(raw) == 0 {
		return nil
	}
	var warnings []string
	if len(raw) > claudeSettingsWarnBytes {
		warnings = append(warnings, fmt.Sprintf("%s is large (%d bytes > %d bytes; check external hook bloat)", path, len(raw), claudeSettingsWarnBytes))
	}
	var doc map[string]any
	if json.Unmarshal(raw, &doc) != nil {
		return warnings
	}
	hooks, _ := doc["hooks"].(map[string]any)
	dupes := 0
	for _, rawEvent := range hooks {
		seen := map[string]bool{}
		for _, entry := range toAnySlice(rawEvent) {
			em, ok := entry.(map[string]any)
			if !ok {
				continue
			}
			for _, h := range toAnySlice(em["hooks"]) {
				hm, ok := h.(map[string]any)
				if !ok {
					continue
				}
				cmd, _ := hm["command"].(string)
				if cmd == "" {
					continue
				}
				if seen[cmd] {
					dupes++
				} else {
					seen[cmd] = true
				}
			}
		}
	}
	if dupes > 0 {
		warnings = append(warnings, fmt.Sprintf("%s contains %d duplicate hook command(s)", path, dupes))
	}
	return warnings
}

func toAnySlice(value any) []any {
	items, _ := value.([]any)
	return items
}

// claudeManagedEnvAligned reports whether existing settings.json already carries
// the exact managed env keys rendered into desired. Unmanaged keys (hooks,
// statusLine, theme, permissions, custom env vars) are ignored so external
// writers like Paseo/Orca never trigger unnecessary rewrites.
func claudeManagedEnvAligned(existing, desired []byte) (bool, error) {
	if len(strings.TrimSpace(string(existing))) == 0 {
		return false, nil
	}
	var curRoot map[string]any
	if err := json.Unmarshal(existing, &curRoot); err != nil || curRoot == nil {
		return false, fmt.Errorf("existing settings.json is not a valid JSON object")
	}
	var wantRoot map[string]any
	if err := json.Unmarshal(desired, &wantRoot); err != nil || wantRoot == nil {
		return false, fmt.Errorf("rendered settings.json is not a valid JSON object")
	}
	curEnv, _ := curRoot["env"].(map[string]any)
	wantEnv, _ := wantRoot["env"].(map[string]any)
	for _, key := range provider.ClaudeManagedEnvKeys {
		curVal, curOK := curEnv[key]
		wantVal, wantOK := wantEnv[key]
		if curOK != wantOK {
			return false, nil
		}
		if curOK && fmt.Sprint(curVal) != fmt.Sprint(wantVal) {
			return false, nil
		}
	}
	return true, nil
}

// ensureAgentMirrorLinks links shared prompt and skills entries into secondary
// CloudCLI agent directories when missing. Existing files or symlinks are never
// replaced. For codex/skills (which holds a CLI-managed .system directory),
// individual skill directories are symlinked cleanly without touching .system.
func (s *Server) ensureAgentMirrorLinks(cfg store.Settings, agent, mirrorSettingsPath string) []string {
	home := agentHomeDir()
	if home == "" {
		home = "/root"
	}
	mirrorDir := filepath.Dir(mirrorSettingsPath)
	primaryDir := filepath.Dir(homeTarget(agent, home))
	if sameProviderPath(mirrorDir, primaryDir) {
		return nil
	}
	if info, err := os.Stat(mirrorDir); err != nil || !info.IsDir() {
		return nil
	}
	var linked []string
	tryLink := func(src, dst string) {
		if src == "" {
			return
		}
		if _, err := os.Lstat(dst); !os.IsNotExist(err) {
			return
		}
		if _, err := os.Stat(src); err != nil {
			return
		}
		if err := os.Symlink(src, dst); err == nil {
			linked = append(linked, dst)
		}
	}
	skillsSrc := ""
	if root := strings.TrimSpace(cfg.Root); root != "" {
		cand := filepath.Join(root, "skills")
		if info, err := os.Stat(cand); err == nil && info.IsDir() {
			skillsSrc = cand
		}
	}
	if skillsSrc == "" {
		cand := filepath.Join(primaryDir, "skills")
		if _, err := os.Stat(cand); err == nil {
			skillsSrc = cand
		}
	}
	switch agent {
	case provider.AgentClaude:
		tryLink(skillsSrc, filepath.Join(mirrorDir, "skills"))
		tryLink(filepath.Join(primaryDir, "CLAUDE.md"), filepath.Join(mirrorDir, "CLAUDE.md"))
	case provider.AgentCodex:
		tryLink(filepath.Join(primaryDir, "AGENTS.md"), filepath.Join(mirrorDir, "AGENTS.md"))
		dstSkills := filepath.Join(mirrorDir, "skills")
		if info, err := os.Lstat(dstSkills); os.IsNotExist(err) {
			tryLink(skillsSrc, dstSkills)
		} else if err == nil && info.IsDir() && info.Mode()&os.ModeSymlink == 0 && skillsSrc != "" {
			if entries, readErr := os.ReadDir(skillsSrc); readErr == nil {
				for _, entry := range entries {
					name := entry.Name()
					if strings.HasPrefix(name, ".") {
						continue
					}
					tryLink(filepath.Join(skillsSrc, name), filepath.Join(dstSkills, name))
				}
			}
		}
	case provider.AgentOpencode:
		tryLink(skillsSrc, filepath.Join(mirrorDir, "skills"))
	}
	return linked
}

// ReconcileActiveProviderMirrors repairs missing or drifted managed provider
// fields across mirror config files for claude, opencode, codex, and dsh without
// touching unmanaged fields (hooks, statusLine, permissions, custom env/providers,
// or MCP sections). It also reconciles shared prompt/skills links for all mirror
// homes even when no custom provider is active.
func (s *Server) ReconcileActiveProviderMirrors() ProviderReconcileSummary {
	s.providerMu.Lock()
	defer s.providerMu.Unlock()

	summary := ProviderReconcileSummary{Repaired: []string{}}
	cfg := s.Settings()
	if !cfg.AllowWrites {
		return summary
	}

	// Ensure shared prompt/skills links exist on mirror homes (including
	// Orca's internal codex-runtime-home) regardless of active providers.
	for _, agent := range []string{provider.AgentClaude, provider.AgentCodex, provider.AgentOpencode} {
		for _, path := range s.agentMirrorTargets(agent) {
			if links := s.ensureAgentMirrorLinks(cfg, agent, path); len(links) > 0 {
				summary.Linked = append(summary.Linked, links...)
			}
		}
	}
	if orcaCodexHome := s.accountOrcaCodexRuntimeHome(); orcaCodexHome != "" {
		if links := s.ensureAgentMirrorLinks(cfg, provider.AgentCodex, filepath.Join(orcaCodexHome, "config.toml")); len(links) > 0 {
			summary.Linked = append(summary.Linked, links...)
		}
	}

	if len(cfg.ActiveByAgent) == 0 {
		if len(summary.Linked) > 0 {
			s.audit("provider-reconcile", "mirrors", fmt.Sprintf("repaired=0 linked=%d errors=0", len(summary.Linked)), true)
		}
		return summary
	}
	accountRecovery, err := s.store.LoadAccountRecovery()
	if err != nil {
		summary.Errors = append(summary.Errors, "load account recovery: "+err.Error())
		return summary
	}
	providerRecovery, err := s.store.LoadProviderRecovery()
	if err != nil {
		summary.Errors = append(summary.Errors, "load provider recovery: "+err.Error())
		return summary
	}
	keys, err := s.store.LoadProviderSecrets()
	if err != nil {
		summary.Errors = append(summary.Errors, "load provider secrets: "+err.Error())
		return summary
	}

	recoveryDirty := false
	for _, agent := range []string{provider.AgentClaude, provider.AgentCodex, provider.AgentOpencode, provider.AgentCmdc, provider.AgentAgy, provider.AgentDsh, provider.AgentAitoolCLI} {
		activeID := strings.TrimSpace(cfg.ActiveByAgent[agent])
		if activeID == "" {
			continue
		}
		if accountRecovery[agent].Pending || providerRecovery[agent].Pending {
			summary.Skipped = append(summary.Skipped, agent+": recovery pending")
			continue
		}
		profile, ok := findProfile(cfg, activeID)
		if !ok || len(profile.Agents) != 1 || profile.Agents[0] != agent {
			continue
		}
		official := profile.Type == "official_api_key"
		if official && agent != provider.AgentCmdc && agent != provider.AgentAgy {
			continue
		}
		apiKey := keys[activeID]
		mainPaths := s.agentMirrorTargets(agent)
		record := providerRecovery[agent]
		if record.Files == nil {
			record.Files = map[string]store.ProviderFileRecovery{}
		}

		// Reconcile cmdc official API key auth.json when missing or drifted.
		if official && agent == provider.AgentCmdc {
			if apiKey == "" {
				continue
			}
			authPath := cmdcAuthPath()
			summary.Checked++
			if err := checkProviderFilePath(authPath, true); err != nil {
				summary.Errors = append(summary.Errors, authPath+": "+err.Error())
				continue
			}
			existing, readErr := readProviderFile(authPath)
			if readErr != nil {
				summary.Errors = append(summary.Errors, authPath+": "+readErr.Error())
				continue
			}
			aligned := false
			if len(existing) > 0 {
				var doc map[string]any
				if json.Unmarshal(existing, &doc) == nil {
					if got, _ := doc["apiKey"].(string); got == apiKey {
						aligned = true
					}
				}
			}
			if !aligned {
				rendered, err := provider.RenderCmdcAuth(apiKey)
				if err != nil {
					summary.Errors = append(summary.Errors, authPath+": "+err.Error())
					continue
				}
				if err := restoreProviderTarget(provider.TargetSet{"secret": authPath}, "secret", rendered); err != nil {
					summary.Errors = append(summary.Errors, authPath+": "+err.Error())
					continue
				}
				snap, existed := record.Files[authPath]
				if !existed {
					snap.Original = existing
				}
				snap.Applied = providerFingerprint(rendered)
				record.Files[authPath] = snap
				providerRecovery[agent] = record
				recoveryDirty = true
				summary.Repaired = append(summary.Repaired, authPath)
				log.Printf("[agents-hub] reconciled cmdc official auth.json (profile=%s)", activeID)
			}
			continue
		}

		for _, path := range mainPaths {
			summary.Checked++
			if err := validateProviderPath(path); err != nil {
				summary.Errors = append(summary.Errors, path+": "+err.Error())
				continue
			}
			existing, readErr := readProviderFile(path)
			if readErr != nil {
				summary.Errors = append(summary.Errors, path+": "+readErr.Error())
				continue
			}
			if agent == provider.AgentClaude && len(existing) > 0 {
				if warns := inspectClaudeSettingsHygiene(path, existing); len(warns) > 0 {
					summary.Warnings = append(summary.Warnings, warns...)
				}
			}
			merged, renderErr := s.renderProvider(agent, profile, apiKey, existing)
			if renderErr != nil {
				summary.Errors = append(summary.Errors, path+": "+renderErr.Error())
				continue
			}

			var aligned bool
			var alignErr error
			switch agent {
			case provider.AgentClaude:
				aligned, alignErr = claudeManagedEnvAligned(existing, merged)
			case provider.AgentOpencode:
				aligned, alignErr = provider.OpenCodeEntryAligned(existing, merged, profile.ID)
			case provider.AgentCodex:
				aligned = provider.CodexProfileAligned(existing, merged, profile.ID)
			case provider.AgentCmdc:
				aligned, alignErr = provider.CmdcEntryAligned(existing, merged, profile.ID)
			case provider.AgentAgy:
				aligned, alignErr = provider.AgySettingsAligned(existing, merged, toProviderProfile(profile))
			case provider.AgentDsh:
				aligned, alignErr = provider.DshConfigAligned(existing, merged)
			case provider.AgentAitoolCLI:
				aligned, alignErr = provider.AitoolConfigAligned(existing, merged, profile.ID)
			}
			if alignErr != nil {
				summary.Errors = append(summary.Errors, path+": "+alignErr.Error())
				continue
			}
			if aligned {
				continue
			}
			if _, writeErr := provider.WriteTarget(provider.TargetSet{agent: path}, agent, merged); writeErr != nil {
				summary.Errors = append(summary.Errors, path+": "+writeErr.Error())
				continue
			}
			snap, existed := record.Files[path]
			if !existed {
				snap.Original = existing
			}
			snap.Applied = providerFingerprint(merged)
			record.Files[path] = snap
			providerRecovery[agent] = record
			recoveryDirty = true
			summary.Repaired = append(summary.Repaired, path)
			log.Printf("[agents-hub] reconciled managed %s config in %s (profile=%s)", agent, path, activeID)
		}

		// Reconcile companion secret/env files for dsh, codex (custom), and agy.
		if agent == provider.AgentDsh && apiKey != "" && len(mainPaths) > 0 {
			secretPath := filepath.Join(filepath.Dir(mainPaths[0]), "secrets.json")
			raw, readErr := readProviderFile(secretPath)
			if readErr == nil {
				aligned := false
				if len(raw) > 0 {
					var doc map[string]any
					if json.Unmarshal(raw, &doc) == nil {
						if got, _ := doc["deepseekApiKey"].(string); got == apiKey {
							aligned = true
						}
					}
				}
				if !aligned {
					if err := provider.WriteDshSecret(mainPaths[0], apiKey); err != nil {
						summary.Errors = append(summary.Errors, secretPath+": "+err.Error())
					} else {
						summary.Repaired = append(summary.Repaired, secretPath)
						log.Printf("[agents-hub] reconciled dsh deepseekApiKey (profile=%s)", activeID)
					}
				}
			}
		}
		if agent == provider.AgentCodex && apiKey != "" {
			for _, cfgPath := range mainPaths {
				authPath := filepath.Join(filepath.Dir(cfgPath), "auth.json")
				raw, readErr := readProviderFile(authPath)
				if readErr != nil {
					continue
				}
				aligned := false
				if len(raw) > 0 {
					var doc map[string]any
					if json.Unmarshal(raw, &doc) == nil {
						if got, _ := doc["OPENAI_API_KEY"].(string); got == apiKey {
							aligned = true
						}
					}
				}
				if !aligned {
					if err := provider.EnsureCodexAuthFile(authPath, apiKey); err != nil {
						summary.Errors = append(summary.Errors, authPath+": "+err.Error())
					} else {
						summary.Repaired = append(summary.Repaired, authPath)
						log.Printf("[agents-hub] reconciled codex custom auth.json in %s (profile=%s)", authPath, activeID)
					}
				}
			}
		}
		if agent == provider.AgentAgy && len(mainPaths) > 0 {
			envPath := filepath.Join(filepath.Dir(mainPaths[0]), "env.sh")
			if apiKey == "" {
				if _, statErr := os.Stat(envPath); statErr == nil {
					if err := applyAgyEnv(mainPaths, profile, ""); err != nil {
						summary.Errors = append(summary.Errors, envPath+": "+err.Error())
					} else {
						summary.Repaired = append(summary.Repaired, envPath)
					}
				}
			} else {
				var expected strings.Builder
				expected.WriteString("export GEMINI_API_KEY=")
				expected.WriteString(shellQuoteSingle(apiKey))
				expected.WriteString("\n")
				if profile.Type == "custom" && strings.TrimSpace(profile.BaseURL) != "" {
					expected.WriteString("export GOOGLE_GEMINI_BASE_URL=" + shellQuoteSingle(provider.AgyGatewayRoot(profile.BaseURL)) + "\n")
				}
				raw, readErr := os.ReadFile(envPath)
				if readErr != nil || string(raw) != expected.String() {
					if err := applyAgyEnv(mainPaths, profile, apiKey); err != nil {
						summary.Errors = append(summary.Errors, envPath+": "+err.Error())
					} else {
						summary.Repaired = append(summary.Repaired, envPath)
						log.Printf("[agents-hub] reconciled agy env.sh (profile=%s)", activeID)
					}
				}
			}
		}

		if agent == provider.AgentClaude && apiKey != "" {
			for _, statePath := range s.claudeStateFiles() {
				_ = provider.EnsureClaudeOnboardingFile(statePath)
			}
		}
	}

	if recoveryDirty {
		if err := s.store.SaveProviderRecovery(providerRecovery); err != nil {
			summary.Errors = append(summary.Errors, "save provider recovery: "+err.Error())
		}
	}
	if len(summary.Repaired) > 0 || len(summary.Linked) > 0 {
		s.audit("provider-reconcile", "mirrors",
			fmt.Sprintf("repaired=%d linked=%d errors=%d", len(summary.Repaired), len(summary.Linked), len(summary.Errors)),
			len(summary.Errors) == 0)
	}
	return summary
}

// handleProvidersReconcile triggers an idempotent non-destructive account and
// provider mirror reconciliation pass.
func (s *Server) handleProvidersReconcile(w http.ResponseWriter, _ *http.Request) {
	s.ReconcileActiveAccountMirrors()
	summary := s.ReconcileActiveProviderMirrors()
	writeJSON(w, http.StatusOK, map[string]any{"ok": len(summary.Errors) == 0, "summary": summary})
}

// StartMirrorReconciler launches a lightweight periodic drift repair loop.
// It is called explicitly from main.go so unit tests stay deterministic.
func (s *Server) StartMirrorReconciler(interval time.Duration) {
	if interval <= 0 {
		return
	}
	s.reconcileOnce.Do(func() {
		s.reconcileStop = make(chan struct{})
		s.reconcileDone = make(chan struct{})
		go func() {
			defer close(s.reconcileDone)
			ticker := time.NewTicker(interval)
			defer ticker.Stop()
			for {
				select {
				case <-s.reconcileStop:
					return
				case <-ticker.C:
					s.ReconcileActiveAccountMirrors()
					s.ReconcileActiveProviderMirrors()
				}
			}
		}()
	})
}

// handleProviderTest probes a saved provider endpoint with an 8s timeout without echoing any secret.
func (s *Server) handleProviderTest(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	cfg := s.Settings()
	profile, ok := findProfile(cfg, id)
	if !ok {
		writeErr(w, http.StatusNotFound, "PROVIDER_NOT_FOUND", "no provider named "+id)
		return
	}
	if len(profile.Agents) == 1 && provider.IsPluginAgent(profile.Agents[0]) {
		client, err := interop.NewFromEnv()
		if err != nil {
			writeJSON(w, http.StatusOK, map[string]any{
				"ok": false, "statusCode": 0, "latencyMs": int64(0),
				"message": "ui-assistant 未运行或不可达：" + err.Error(),
			})
			return
		}
		statusCtx, cancel := context.WithTimeout(r.Context(), 2*time.Second)
		_, statusErr := client.Status(statusCtx)
		cancel()
		if statusErr != nil {
			writeJSON(w, http.StatusOK, map[string]any{
				"ok": false, "statusCode": 0, "latencyMs": int64(0),
				"message": "ui-assistant 未运行或不可达：" + statusErr.Error(),
			})
			return
		}
	}
	baseURL := strings.TrimRight(strings.TrimSpace(profile.BaseURL), "/")
	if baseURL == "" {
		writeJSON(w, http.StatusOK, map[string]any{
			"ok":         true,
			"statusCode": 0,
			"latencyMs":  int64(0),
			"message":    "官方 API Key 模式不配置自定义 Base URL，已跳过端点探测",
		})
		return
	}
	allSecrets, _ := s.store.LoadProviderSecrets()
	key := allSecrets[id]
	if key == "" && strings.TrimSpace(profile.KeyEnv) != "" {
		key = strings.TrimSpace(os.Getenv(strings.TrimSpace(profile.KeyEnv)))
	}

	isAgy := len(profile.Agents) == 1 && profile.Agents[0] == provider.AgentAgy
	probeURL := baseURL + "/models"
	if isAgy {
		probeURL = provider.AgyGatewayRoot(profile.BaseURL) + "/v1beta/models"
	}
	ctx, cancel := context.WithTimeout(r.Context(), 8*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, probeURL, nil)
	if err != nil {
		writeJSON(w, http.StatusOK, map[string]any{
			"ok": false, "statusCode": 0, "latencyMs": int64(0), "message": "无效的请求地址: " + err.Error(),
		})
		return
	}
	if key != "" {
		switch {
		case isAgy:
			req.Header.Set("x-goog-api-key", key)
		case strings.EqualFold(profile.Kind, "anthropic"):
			req.Header.Set("x-api-key", key)
			req.Header.Set("anthropic-version", "2023-06-01")
		default:
			req.Header.Set("Authorization", "Bearer "+key)
		}
	}
	start := time.Now()
	client := &http.Client{Timeout: 8 * time.Second}
	resp, err := client.Do(req)
	latency := time.Since(start).Milliseconds()
	if err != nil {
		writeJSON(w, http.StatusOK, map[string]any{
			"ok": false, "statusCode": 0, "latencyMs": latency, "message": "连接失败: " + err.Error(),
		})
		return
	}
	defer resp.Body.Close()

	reachable := resp.StatusCode >= 200 && resp.StatusCode < 500 && resp.StatusCode != 401 && resp.StatusCode != 403
	msg := fmt.Sprintf("HTTP %d (%dms)", resp.StatusCode, latency)
	if isAgy && (resp.StatusCode == 404 || resp.StatusCode == 405 || resp.StatusCode == 501) {
		reachable = false
		msg = fmt.Sprintf("端点可达，但网关未提供 Gemini 兼容探测路径 /v1beta/models（HTTP %d，%dms）；请确认 Base URL 与 Gemini 兼容性", resp.StatusCode, latency)
	} else if resp.StatusCode == 401 || resp.StatusCode == 403 {
		msg = fmt.Sprintf("鉴权失败 HTTP %d，请检查 API Key (%dms)", resp.StatusCode, latency)
	} else if resp.StatusCode >= 500 {
		msg = fmt.Sprintf("服务端错误 HTTP %d (%dms)", resp.StatusCode, latency)
	} else if resp.StatusCode == 404 {
		msg = fmt.Sprintf("端点已连通（/models 返回 404，属部分兼容网关常见行为，%dms）", latency)
	} else {
		msg = fmt.Sprintf("连接正常 HTTP %d (%dms)", resp.StatusCode, latency)
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":         reachable,
		"statusCode": resp.StatusCode,
		"latencyMs":  latency,
		"message":    msg,
	})
}
