package hub

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"maps"
	"net/http"
	"os"
	"path/filepath"
	"slices"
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
			Active:          slicesContainsProvider(cfg.ActiveByAgent, p.ID),
		})
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":            true,
		"providers":     views,
		"active":        cfg.ActiveProvider,
		"activeByAgent": cfg.ActiveByAgent,
		"legacyAgents":  legacyProviderAgents(cfg),
		"agents":        provider.SupportedAgents(),
		// The resolved paths make it obvious where a profile would be written,
		// which is what tells an operator the config went somewhere the agent
		// does not read.
		"targets": s.resolveTargets(),
	})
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

	if normalized.Type == "official_api_key" && len(normalized.Agents) == 0 && strings.TrimSpace(req.APIKey) != "" {
		writeErr(w, http.StatusBadRequest, "NO_TARGETS", "choose the platform before saving its official API key")
		return
	}
	s.mu.Lock()
	next := s.settings
	if slicesContainsProvider(next.ActiveByAgent, normalized.ID) {
		s.mu.Unlock()
		writeErr(w, http.StatusConflict, "PROVIDER_ACTIVE", "switch to another provider before editing this profile")
		return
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
	if profile.Type == "official_api_key" {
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
	rendered, err := renderAll(s.resolveTargets(), profile, keys[profile.ID])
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
	if profile.Type == "official_api_key" && profile.Agents[0] != provider.AgentCmdc {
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
	agent := profile.Agents[0]
	records, err := s.store.LoadProviderRecovery()
	if err != nil {
		return nil, err
	}
	record, found := records[agent]
	if !found && profile.Type != "official_api_key" {
		return nil, fmt.Errorf("provider has no recovery baseline")
	}
	if err := checkProviderRecovery(record, s.resolveTargets()[agent]); err != nil {
		return nil, err
	}
	current := map[string][]byte{}
	for file := range record.Files {
		current[file], err = readProviderFile(file)
		if err != nil {
			return nil, err
		}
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
	for file, snapshot := range record.Files {
		if err := restoreProviderTarget(provider.TargetSet{agent: file}, agent, snapshot.Original); err != nil {
			return nil, rollback(err)
		}
		restored = append(restored, file)
	}
	oldSettings := cfg
	cfg.ActiveByAgent = maps.Clone(cfg.ActiveByAgent)
	delete(cfg.ActiveByAgent, agent)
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
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	cfg := s.Settings()
	profile, ok := findProfile(cfg, id)
	if !cfg.AllowWrites || !ok || len(profile.Agents) != 1 || profile.Agents[0] != agent {
		return nil, fmt.Errorf("provider or write permission changed before activation")
	}
	targets := s.resolveTargets()
	filename := targets[agent]
	if cfg.ActiveByAgent[agent] == "" && slices.Contains(legacyProviderAgents(cfg), agent) && reviewedLegacy != cfg.ActiveProvider {
		return nil, fmt.Errorf("legacy activation must be reviewed before applying providers")
	}
	official := profile.Type == "official_api_key"
	if official && agent != provider.AgentCmdc {
		return nil, fmt.Errorf("this agent has no official credential configuration adapter")
	}
	if err := validateProviderPath(filename); err != nil {
		return nil, err
	}
	for other := range cfg.ActiveByAgent {
		if other != agent && sameProviderPath(filename, targets[other]) {
			return nil, fmt.Errorf("configuration is also used by %s", other)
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
	existing, _, err := provider.ReadTarget(targets, agent)
	if err != nil {
		return nil, err
	}
	content := existing
	if !official {
		content, err = provider.Render(agent, toProviderProfile(profile), keys[id], existing)
		if err != nil {
			return nil, err
		}
	}
	records, err := s.store.LoadProviderRecovery()
	if err != nil {
		return nil, err
	}
	previous, existed := records[agent]
	if err := checkProviderRecovery(previous, filename); err != nil {
		return nil, err
	}
	_, managedNativeAuth := previous.Files[cmdcAuthPath()]
	extras := provider.TargetSet{}
	switch {
	case agent == provider.AgentCmdc && (official || managedNativeAuth):
		extras["secret"] = cmdcAuthPath()
	case agent == provider.AgentDsh && keys[id] != "":
		extras["secret"] = filepath.Join(filepath.Dir(filename), "secrets.json")
	case agent == provider.AgentClaude && keys[id] != "":
		extras["secret"] = filepath.Join(filepath.Dir(filename), ".claude.json")
	}
	var extraOriginal []byte
	if extra := extras["secret"]; extra != "" {
		extraOriginal, err = readProviderFile(extra)
		if err != nil {
			return nil, err
		}
	}
	if agent == provider.AgentCmdc && !official {
		baseline := existing
		if snapshot, ok := previous.Files[filename]; ok {
			baseline = snapshot.Original
		}
		if provider.HasCmdcProvider(baseline, id) {
			return nil, fmt.Errorf("cmdc already has an unmanaged provider with this id")
		}
	}
	var nativeAuth []byte
	if official {
		nativeAuth, err = provider.RenderCmdcAuth(keys[id])
		if err != nil {
			return nil, err
		}
	} else if agent == provider.AgentCmdc {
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
	if _, found := record.Files[filename]; !found && !official {
		record.Files[filename] = store.ProviderFileRecovery{Original: existing}
	}
	if extra := extras["secret"]; extra != "" {
		if _, found := record.Files[extra]; !found {
			record.Files[extra] = store.ProviderFileRecovery{Original: extraOriginal}
		}
	}
	records[agent] = record
	if err := s.store.SaveProviderRecovery(records); err != nil {
		return nil, err
	}
	mainWritten := false
	extraWritten := false
	rollback := func(cause error) error {
		var err error
		if mainWritten {
			err = restoreProviderTarget(targets, agent, existing)
		}
		if extraWritten {
			err = errors.Join(err, restoreProviderTarget(extras, "secret", extraOriginal))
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
	if !official {
		if _, err := provider.WriteTarget(targets, agent, content); err != nil {
			return nil, rollback(err)
		}
		mainWritten = true
	}
	if extras["secret"] != "" {
		if agent == provider.AgentCmdc {
			err = restoreProviderTarget(extras, "secret", nativeAuth)
		} else if agent == provider.AgentDsh {
			err = provider.WriteDshSecret(filename, keys[id])
		} else {
			err = provider.EnsureClaudeOnboarding(filename)
		}
		if err != nil {
			return nil, rollback(fmt.Errorf("could not update the agent credential configuration"))
		}
		extraWritten = true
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
	if official {
		filename = extras["secret"]
	}
	return map[string]any{"agent": agent, "path": filename, "registeredOnly": !official && (agent == provider.AgentCmdc || agent == provider.AgentOpencode || agent == provider.AgentCodex)}, nil
}

func cmdcAuthPath() string {
	return filepath.Join(filepath.Dir(provider.DefaultTargets(os.Getenv("HOME"))[provider.AgentCmdc]), "auth.json")
}

func readProviderFile(file string) ([]byte, error) {
	if err := checkProviderFilePath(file, file == cmdcAuthPath()); err != nil {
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

func checkProviderRecovery(record store.ProviderRecovery, target string) error {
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
		current, err := readProviderFile(file)
		if err != nil {
			return err
		}
		if providerFingerprint(current) != snapshot.Applied {
			return fmt.Errorf("provider configuration changed outside AgentHub")
		}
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

// renderAll produces the preview payload for every targeted agent.
func renderAll(targets provider.TargetSet, profile store.ProviderProfile, apiKey string) ([]map[string]any, error) {
	out := make([]map[string]any, 0, len(profile.Agents))
	for _, agent := range profile.Agents {
		_, path, err := provider.ReadTarget(targets, agent)
		if err != nil {
			return nil, err
		}
		// Never include existing file content, which can hold unrelated credentials.
		content, err := provider.Render(agent, toProviderProfile(profile), apiKey, nil)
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
