package hub

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"strings"
	"time"

	"linuxwebtool.local/agents-hub/internal/provider"
	"linuxwebtool.local/agents-hub/internal/store"
)

// AITool ServiceHost provider discovery and configuration (design §5.1/§5.2 P2).
// The ServiceHost is the single source of truth for AITool model profiles and
// keys; Agents Hub only reads them and can explicitly push one of its own
// profiles into the host with POST /api/secrets + PUT /api/providers/{id}.

var (
	errAitoolServiceRequiresHTTPS = errors.New("service_endpoint_requires_https")
	aitoolProfileIDRe             = regexp.MustCompile(`^[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)*$`)
	aitoolModelIDRe               = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._:/@+-]*$`)
)

type aitoolSecretReference struct {
	ID      string `json:"id"`
	Scope   string `json:"scope"`
	Version int64  `json:"version"`
}

func (r aitoolSecretReference) usable() bool {
	return strings.TrimSpace(r.ID) != "" && r.ID != "unconfigured" && r.Version > 0
}

type aitoolRemoteProvider struct {
	ID            string                 `json:"id"`
	BaseURI       string                 `json:"baseUri"`
	DefaultModel  string                 `json:"defaultModel"`
	DisplayName   string                 `json:"displayName,omitempty"`
	Type          string                 `json:"type,omitempty"`
	ModelsJSON    string                 `json:"modelsJson,omitempty"`
	SecretScope   string                 `json:"secretScope,omitempty"`
	SecretID      string                 `json:"secretId,omitempty"`
	SecretVersion int64                  `json:"secretVersion,omitempty"`
	APIKeyRef     *aitoolSecretReference `json:"apiKeyReference,omitempty"`
}

func (p aitoolRemoteProvider) secretRef() aitoolSecretReference {
	if p.APIKeyRef != nil {
		ref := *p.APIKeyRef
		if ref.Scope == "" {
			ref.Scope = "provider"
		}
		return ref
	}
	return aitoolSecretReference{ID: strings.TrimSpace(p.SecretID), Scope: p.SecretScope, Version: p.SecretVersion}
}

// aitoolRemoteView is the redacted shape returned to the UI. It never carries
// secret identifiers, secret versions or API key material.
type aitoolRemoteView struct {
	ID               string           `json:"id"`
	BaseURI          string           `json:"baseUri"`
	DefaultModel     string           `json:"defaultModel"`
	DisplayName      string           `json:"displayName,omitempty"`
	Type             string           `json:"type,omitempty"`
	Models           []map[string]any `json:"models"`
	CatalogAvailable bool             `json:"catalogAvailable"`
	ModelCount       int              `json:"modelCount"`
	HasSecret        bool             `json:"hasSecret"`
}

func aitoolServiceClient(cfg store.Settings) (*http.Client, string, string, error) {
	endpoint := strings.TrimRight(strings.TrimSpace(resolveAitoolEndpoint(cfg)), "/")
	if endpoint == "" {
		return nil, "", "", errors.New("invalid_endpoint")
	}
	local, err := loopbackAitoolEndpoint(endpoint)
	if err != nil {
		return nil, "", "", err
	}
	// Remote endpoints must use TLS: bearer tokens and API keys never travel
	// over plaintext HTTP to another host.
	if !local && !strings.HasPrefix(endpoint, "https://") {
		return nil, "", "", errAitoolServiceRequiresHTTPS
	}
	// Remote mode requires a bearer token from the environment; it is never
	// persisted or echoed. Local loopback hosts normally need none.
	client := &http.Client{
		Timeout: 8 * time.Second,
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			return errors.New("aitool_service_redirect_rejected")
		},
	}
	return client, endpoint, "AITOOL_API_TOKEN", nil
}

func aitoolServiceRequest(ctx context.Context, client *http.Client, method, url, tokenEnv string, body any) (int, []byte, error) {
	var reader io.Reader
	if body != nil {
		raw, err := json.Marshal(body)
		if err != nil {
			return 0, nil, err
		}
		reader = bytes.NewReader(raw)
	}
	req, err := http.NewRequestWithContext(ctx, method, url, reader)
	if err != nil {
		return 0, nil, err
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if token := strings.TrimSpace(os.Getenv(tokenEnv)); token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	resp, err := client.Do(req)
	if err != nil {
		return 0, nil, err
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	return resp.StatusCode, raw, nil
}

// redactAitoolSecrets removes any occurrence of the bearer token or supplied
// secrets from text that could end up in an HTTP response or audit trail.
func redactAitoolSecrets(text string, extra ...string) string {
	out := text
	secrets := append([]string{}, extra...)
	if token := strings.TrimSpace(os.Getenv("AITOOL_API_TOKEN")); token != "" {
		secrets = append(secrets, token)
	}
	for _, secret := range secrets {
		secret = strings.TrimSpace(secret)
		if secret != "" {
			out = strings.ReplaceAll(out, secret, "[REDACTED]")
		}
	}
	return out
}

// aitoolUpstreamErrorCode extracts a short, safe error code from a ServiceHost
// JSON error envelope without echoing arbitrary upstream body text.
func aitoolUpstreamErrorCode(raw []byte, extra ...string) string {
	var env struct {
		ErrorCode string `json:"errorCode"`
		Code      string `json:"code"`
		Error     string `json:"error"`
	}
	if json.Unmarshal(raw, &env) == nil {
		for _, candidate := range []string{env.ErrorCode, env.Code} {
			candidate = strings.TrimSpace(candidate)
			if candidate != "" && len(candidate) <= 64 && aitoolModelIDRe.MatchString(candidate) {
				return redactAitoolSecrets(candidate, extra...)
			}
		}
	}
	return "upstream_error"
}

func aitoolAllowedModelKeys() map[string]bool {
	return map[string]bool{
		"id": true, "name": true, "supportsTools": true, "supportsVision": true,
		"supportsStructuredOutput": true, "supportsThinking": true, "thinkingEfforts": true,
		"contextWindowTokens": true, "maxOutputTokens": true,
	}
}

func parseAitoolModelsJSON(raw string) ([]map[string]any, bool) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return nil, false
	}
	var entries []any
	if err := json.Unmarshal([]byte(trimmed), &entries); err != nil {
		return nil, false
	}
	allowed := aitoolAllowedModelKeys()
	seen := map[string]bool{}
	out := []map[string]any{}
	for _, entry := range entries {
		obj, ok := entry.(map[string]any)
		if !ok {
			continue
		}
		id, _ := obj["id"].(string)
		id = strings.TrimSpace(id)
		if id == "" {
			continue
		}
		if seen[id] {
			continue
		}
		seen[id] = true
		item := map[string]any{"id": id, "name": id}
		for key, value := range obj {
			if !allowed[key] || key == "id" {
				continue
			}
			item[key] = value
		}
		if name, _ := item["name"].(string); strings.TrimSpace(name) == "" {
			item["name"] = id
		}
		out = append(out, item)
	}
	return out, len(out) > 0
}

func aitoolModelFallback(defaultModel string) []map[string]any {
	defaultModel = strings.TrimSpace(defaultModel)
	if defaultModel == "" {
		return []map[string]any{}
	}
	return []map[string]any{{"id": defaultModel, "name": defaultModel}}
}

func aitoolProviderView(item aitoolRemoteProvider) aitoolRemoteView {
	models, catalog := parseAitoolModelsJSON(item.ModelsJSON)
	if !catalog {
		models = aitoolModelFallback(item.DefaultModel)
	}
	display := strings.TrimSpace(item.DisplayName)
	if display == "" {
		display = item.ID
	}
	kind := strings.TrimSpace(item.Type)
	if kind == "" {
		kind = "openai-compatible"
	}
	return aitoolRemoteView{
		ID:               item.ID,
		BaseURI:          item.BaseURI,
		DefaultModel:     item.DefaultModel,
		DisplayName:      display,
		Type:             kind,
		Models:           models,
		CatalogAvailable: catalog,
		ModelCount:       len(models),
		HasSecret:        item.secretRef().usable(),
	}
}

// discoverAitoolProviders lists the model profiles managed by the AITool
// ServiceHost. Secrets are never part of the response. When the host is not
// reachable the call returns a structured unavailable error instead of 500.
func (s *Server) discoverAitoolProviders(ctx context.Context, cfg store.Settings) ([]aitoolRemoteProvider, error) {
	items, err := s.discoverAitoolProvidersWithRefs(ctx, cfg)
	if err != nil {
		return nil, err
	}
	for i := range items {
		items[i].SecretID = ""
		items[i].SecretScope = ""
		items[i].SecretVersion = 0
		items[i].APIKeyRef = nil
	}
	return items, nil
}

// discoverAitoolProvidersWithRefs is the internal variant that keeps secret
// references for reuse during sync. Callers must never serialize it directly.
func (s *Server) discoverAitoolProvidersWithRefs(ctx context.Context, cfg store.Settings) ([]aitoolRemoteProvider, error) {
	client, endpoint, tokenEnv, err := aitoolServiceClient(cfg)
	if err != nil {
		return nil, err
	}
	status, raw, err := aitoolServiceRequest(ctx, client, http.MethodGet, endpoint+"/api/providers", tokenEnv, nil)
	if err != nil {
		return nil, fmt.Errorf("aitool_service_unreachable: %s", redactAitoolSecrets(err.Error()))
	}
	if status == http.StatusUnauthorized || status == http.StatusForbidden {
		return nil, fmt.Errorf("aitool_service_unauthorized: set %s for remote ServiceHost", tokenEnv)
	}
	if status != http.StatusOK {
		code := aitoolUpstreamErrorCode(raw)
		if status == http.StatusFound || status == http.StatusMovedPermanently || status == http.StatusSeeOther || status == http.StatusTemporaryRedirect || status == http.StatusPermanentRedirect {
			code = "redirect_rejected"
		}
		return nil, fmt.Errorf("aitool_service_status_%d: %s", status, code)
	}
	var items []aitoolRemoteProvider
	if err := json.Unmarshal(raw, &items); err != nil {
		return nil, fmt.Errorf("aitool_providers_invalid: %s", redactAitoolSecrets(err.Error()))
	}
	for i := range items {
		// The ServiceHost exposes the secret reference under apiKeyReference;
		// some older shapes also carried flat fields. Normalize both.
		if items[i].APIKeyRef != nil {
			if items[i].SecretID == "" {
				items[i].SecretID = items[i].APIKeyRef.ID
			}
			if items[i].SecretScope == "" {
				items[i].SecretScope = items[i].APIKeyRef.Scope
			}
			if items[i].SecretVersion == 0 {
				items[i].SecretVersion = items[i].APIKeyRef.Version
			}
		}
	}
	return items, nil
}

func writeAitoolServiceError(w http.ResponseWriter, status int, code string, err error) {
	if errors.Is(err, errAitoolServiceRequiresHTTPS) {
		writeErr(w, http.StatusBadRequest, "SERVICE_ENDPOINT_REQUIRES_HTTPS", "remote AITool ServiceHost endpoints must use https://")
		return
	}
	writeJSON(w, status, map[string]any{
		"ok":     false,
		"code":   code,
		"error":  redactAitoolSecrets(err.Error()),
		"items":  []aitoolRemoteView{},
		"source": "service-host",
	})
}

func (s *Server) handleAitoolProviders(w http.ResponseWriter, r *http.Request) {
	cfg := s.Settings()
	items, err := s.discoverAitoolProvidersWithRefs(r.Context(), cfg)
	if err != nil {
		writeAitoolServiceError(w, http.StatusServiceUnavailable, "AITOOL_PROVIDERS_UNAVAILABLE", err)
		return
	}
	views := make([]aitoolRemoteView, 0, len(items))
	for _, item := range items {
		views = append(views, aitoolProviderView(item))
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "items": views, "source": "service-host"})
}

type aitoolProviderSyncRequest struct {
	ProfileID  string   `json:"profileId"`
	APIKey     string   `json:"apiKey,omitempty"`
	Model      string   `json:"model,omitempty"`
	ModelsJSON string   `json:"modelsJson,omitempty"`
	Models     []string `json:"models,omitempty"`
	Confirm    bool     `json:"confirm"`
}

func validAitoolModelID(id string) bool {
	return id != "" && len(id) <= 200 && aitoolModelIDRe.MatchString(id)
}

func validateAitoolModelsList(models []string) ([]string, error) {
	out := make([]string, 0, len(models))
	seen := map[string]bool{}
	for _, raw := range models {
		id := strings.TrimSpace(raw)
		if !validAitoolModelID(id) {
			return nil, fmt.Errorf("invalid model id %q", raw)
		}
		if seen[id] {
			continue
		}
		seen[id] = true
		out = append(out, id)
	}
	return out, nil
}

func validateAitoolModelsJSON(raw string) (string, []map[string]any, error) {
	trimmed := strings.TrimSpace(raw)
	var entries []any
	if err := json.Unmarshal([]byte(trimmed), &entries); err != nil {
		return "", nil, errors.New("modelsJson must be a JSON array of model objects")
	}
	out := []map[string]any{}
	seen := map[string]bool{}
	for _, entry := range entries {
		obj, ok := entry.(map[string]any)
		if !ok {
			return "", nil, errors.New("modelsJson entries must be objects")
		}
		id, _ := obj["id"].(string)
		id = strings.TrimSpace(id)
		if !validAitoolModelID(id) {
			return "", nil, fmt.Errorf("invalid model id %q", id)
		}
		if seen[id] {
			continue
		}
		seen[id] = true
		if _, ok := obj["name"].(string); !ok || strings.TrimSpace(fmt.Sprint(obj["name"])) == "" {
			obj["name"] = id
		}
		out = append(out, obj)
	}
	if len(out) == 0 {
		return "", nil, errors.New("modelsJson must contain at least one model")
	}
	normalized, err := json.Marshal(out)
	if err != nil {
		return "", nil, err
	}
	return string(normalized), out, nil
}

// aitoolModelCatalog builds the modelsJson sent to ServiceHost, preserving
// metadata from the existing host catalog for models that stay selected.
// Models are always arrays of {id,name,...} entries accepted by AITool.
func aitoolModelCatalog(profile store.ProviderProfile, defaultModel string, modelsJSON string, models []string, existing []map[string]any) (string, error) {
	if strings.TrimSpace(modelsJSON) != "" {
		normalized, _, err := validateAitoolModelsJSON(modelsJSON)
		return normalized, err
	}
	if !validAitoolModelID(defaultModel) {
		return "", errors.New("invalid model id")
	}
	metadata := map[string]map[string]any{}
	for _, entry := range existing {
		id, _ := entry["id"].(string)
		id = strings.TrimSpace(id)
		if id != "" {
			metadata[id] = entry
		}
	}
	var order []string
	seen := map[string]bool{}
	add := func(id string) {
		id = strings.TrimSpace(id)
		if id == "" || seen[id] {
			return
		}
		seen[id] = true
		order = append(order, id)
	}
	if len(models) > 0 {
		validated, err := validateAitoolModelsList(models)
		if err != nil {
			return "", err
		}
		for _, id := range validated {
			add(id)
		}
		add(defaultModel)
	} else {
		for _, entry := range existing {
			if id, _ := entry["id"].(string); id != "" {
				add(id)
			}
		}
		add(profile.Model)
		add(defaultModel)
	}
	if len(order) == 0 {
		return "", errors.New("at least one model is required")
	}
	ordered := make([]map[string]any, 0, len(order))
	for _, id := range order {
		if template := metadata[id]; template != nil {
			copyEntry := map[string]any{}
			for k, v := range template {
				copyEntry[k] = v
			}
			if name, _ := copyEntry["name"].(string); strings.TrimSpace(name) == "" {
				copyEntry["name"] = id
			}
			ordered = append(ordered, copyEntry)
			continue
		}
		entry := map[string]any{
			"id":                  id,
			"name":                id,
			"supportsTools":       true,
			"thinkingEfforts":     []string{"low", "medium", "high"},
			"contextWindowTokens": 128000,
		}
		if profile.ContextWindow > 0 {
			entry["contextWindowTokens"] = profile.ContextWindow
		}
		ordered = append(ordered, entry)
	}
	raw, err := json.Marshal(ordered)
	if err != nil {
		return "", err
	}
	return string(raw), nil
}

func findRemoteProvider(items []aitoolRemoteProvider, id string) (*aitoolRemoteProvider, bool) {
	for i := range items {
		if items[i].ID == id {
			return &items[i], true
		}
	}
	return nil, false
}

// handleAitoolProvidersSync pushes one Agents Hub provider profile and its key
// into the AITool ServiceHost. The key is sent directly to the host secret
// store and never written into Agents Hub settings or rendered context files.
func (s *Server) handleAitoolProvidersSync(w http.ResponseWriter, r *http.Request) {
	if !s.requireWrites(w) {
		return
	}
	var req aitoolProviderSyncRequest
	if err := decodeBody(r, &req); err != nil {
		writeErr(w, http.StatusBadRequest, "BAD_JSON", err.Error())
		return
	}
	if !req.Confirm {
		writeErr(w, http.StatusBadRequest, "CONFIRM_REQUIRED", "set confirm=true to push a provider into AITool ServiceHost")
		return
	}
	cfg := s.Settings()
	profile, ok := findProfile(cfg, req.ProfileID)
	if !ok {
		writeErr(w, http.StatusNotFound, "PROVIDER_NOT_FOUND", "no provider named "+req.ProfileID)
		return
	}
	if len(profile.Agents) != 1 || profile.Agents[0] != provider.AgentAitoolCLI {
		writeErr(w, http.StatusBadRequest, "INVALID_PROFILE", "provider must target aitoolcli")
		return
	}
	if profile.Kind != "openai" || profile.Type != "custom" {
		writeErr(w, http.StatusBadRequest, "INVALID_PROFILE", "AITool ServiceHost accepts openai custom profiles")
		return
	}
	// Validate before any host call or secret write.
	defaultModel := strings.TrimSpace(req.Model)
	if defaultModel == "" {
		defaultModel = strings.TrimSpace(profile.Model)
	}
	if !validAitoolModelID(defaultModel) {
		writeErr(w, http.StatusBadRequest, "INVALID_MODEL", "model must be a non-empty provider model id without whitespace")
		return
	}
	if strings.TrimSpace(req.ModelsJSON) != "" {
		if _, _, err := validateAitoolModelsJSON(req.ModelsJSON); err != nil {
			writeErr(w, http.StatusBadRequest, "INVALID_MODELS", err.Error())
			return
		}
	} else if len(req.Models) > 0 {
		if _, err := validateAitoolModelsList(req.Models); err != nil {
			writeErr(w, http.StatusBadRequest, "INVALID_MODELS", err.Error())
			return
		}
	}
	client, endpoint, tokenEnv, err := aitoolServiceClient(cfg)
	if err != nil {
		if errors.Is(err, errAitoolServiceRequiresHTTPS) {
			writeErr(w, http.StatusBadRequest, "SERVICE_ENDPOINT_REQUIRES_HTTPS", "remote AITool ServiceHost endpoints must use https://")
			return
		}
		writeErr(w, http.StatusBadRequest, "AITOOL_ENDPOINT_INVALID", redactAitoolSecrets(err.Error()))
		return
	}
	keys, err := s.store.LoadProviderSecrets()
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "SECRETS_READ_FAILED", err.Error())
		return
	}
	apiKey := strings.TrimSpace(req.APIKey)
	if apiKey == "" {
		apiKey = strings.TrimSpace(keys[profile.ID])
	}
	// Read the existing host profile when reachable: its secret reference can be
	// reused without re-entering the key and its model catalog metadata is kept.
	var existing *aitoolRemoteProvider
	existingModels := []map[string]any{}
	existingItems, listErr := s.discoverAitoolProvidersWithRefs(r.Context(), cfg)
	if listErr == nil {
		if found, ok := findRemoteProvider(existingItems, profile.ID); ok {
			existing = found
			if parsed, valid := parseAitoolModelsJSON(found.ModelsJSON); valid {
				existingModels = parsed
			}
		}
	} else if apiKey == "" {
		if errors.Is(listErr, errAitoolServiceRequiresHTTPS) {
			writeErr(w, http.StatusBadRequest, "SERVICE_ENDPOINT_REQUIRES_HTTPS", "remote AITool ServiceHost endpoints must use https://")
			return
		}
	}
	var ref aitoolSecretReference
	secretUpdated := false
	if apiKey != "" {
		secretPayload := map[string]any{"scope": "provider", "id": profile.ID, "secret": apiKey}
		status, raw, err := aitoolServiceRequest(r.Context(), client, http.MethodPost, endpoint+"/api/secrets", tokenEnv, secretPayload)
		if err != nil {
			writeErr(w, http.StatusServiceUnavailable, "AITOOL_UNAVAILABLE", redactAitoolSecrets(err.Error(), apiKey))
			return
		}
		if status != http.StatusOK {
			writeErr(w, http.StatusBadGateway, "AITOOL_SECRET_FAILED", fmt.Sprintf("HTTP %d: %s", status, aitoolUpstreamErrorCode(raw, apiKey)))
			return
		}
		var secretRef struct {
			ID      string `json:"id"`
			Scope   string `json:"scope"`
			Version int64  `json:"version"`
		}
		if err := json.Unmarshal(raw, &secretRef); err != nil || secretRef.ID == "" || secretRef.Version <= 0 {
			writeErr(w, http.StatusBadGateway, "AITOOL_SECRET_INVALID", "unexpected secret reference response")
			return
		}
		if secretRef.Scope == "" {
			secretRef.Scope = "provider"
		}
		ref = aitoolSecretReference{ID: secretRef.ID, Scope: secretRef.Scope, Version: secretRef.Version}
		secretUpdated = true
	} else if existing != nil && existing.secretRef().usable() {
		ref = existing.secretRef()
	} else {
		writeErr(w, http.StatusBadRequest, "API_KEY_REQUIRED", "an API key is required to register the ServiceHost provider")
		return
	}
	modelsJSON, err := aitoolModelCatalog(profile, defaultModel, req.ModelsJSON, req.Models, existingModels)
	if err != nil {
		writeErr(w, http.StatusBadRequest, "INVALID_MODELS", err.Error())
		return
	}
	providerPayload := map[string]any{
		"baseUri":       profile.BaseURL,
		"defaultModel":  defaultModel,
		"secretScope":   ref.Scope,
		"secretId":      ref.ID,
		"secretVersion": ref.Version,
		"displayName":   profile.Label,
		"type":          "openai-compatible",
		"modelsJson":    modelsJSON,
	}
	status, raw, err := aitoolServiceRequest(r.Context(), client, http.MethodPut, endpoint+"/api/providers/"+url.PathEscape(profile.ID), tokenEnv, providerPayload)
	if err != nil {
		s.audit("aitool-provider-sync", profile.ID, redactAitoolSecrets(err.Error(), apiKey), false)
		writeErr(w, http.StatusServiceUnavailable, "AITOOL_UNAVAILABLE", redactAitoolSecrets(err.Error(), apiKey))
		return
	}
	if status != http.StatusOK {
		code := aitoolUpstreamErrorCode(raw, apiKey)
		s.audit("aitool-provider-sync", profile.ID, fmt.Sprintf("HTTP %d: %s", status, code), false)
		writeErr(w, http.StatusBadGateway, "AITOOL_PROVIDER_FAILED", fmt.Sprintf("HTTP %d: %s", status, code))
		return
	}
	s.audit("aitool-provider-sync", profile.ID, fmt.Sprintf("pushed profile to ServiceHost defaultModel=%s secretUpdated=%t", defaultModel, secretUpdated), true)
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":            true,
		"profileId":     profile.ID,
		"defaultModel":  defaultModel,
		"secretUpdated": secretUpdated,
		"secretVersion": ref.Version,
		"modelsJson":    modelsJSON,
		"endpoint":      endpoint,
	})
}

// handleAitoolProviderProbe asks the ServiceHost to probe a profile's model
// directory (GET /models upstream) and returns the normalized catalog result.
func (s *Server) handleAitoolProviderProbe(w http.ResponseWriter, r *http.Request) {
	cfg := s.Settings()
	var req struct {
		ProfileID string `json:"profileId"`
	}
	if err := decodeBody(r, &req); err != nil {
		writeErr(w, http.StatusBadRequest, "BAD_JSON", err.Error())
		return
	}
	profileID := strings.TrimSpace(req.ProfileID)
	if profileID == "" {
		profileID = strings.TrimSpace(r.URL.Query().Get("profileId"))
	}
	if profileID == "" {
		writeErr(w, http.StatusBadRequest, "PROFILE_ID_REQUIRED", "profileId is required")
		return
	}
	if !aitoolProfileIDRe.MatchString(profileID) {
		writeErr(w, http.StatusBadRequest, "INVALID_PROFILE_ID", "profileId contains invalid characters")
		return
	}
	client, endpoint, tokenEnv, err := aitoolServiceClient(cfg)
	if err != nil {
		if errors.Is(err, errAitoolServiceRequiresHTTPS) {
			writeErr(w, http.StatusBadRequest, "SERVICE_ENDPOINT_REQUIRES_HTTPS", "remote AITool ServiceHost endpoints must use https://")
			return
		}
		writeErr(w, http.StatusBadRequest, "AITOOL_ENDPOINT_INVALID", redactAitoolSecrets(err.Error()))
		return
	}
	status, raw, err := aitoolServiceRequest(r.Context(), client, http.MethodPost, endpoint+"/api/providers/probe", tokenEnv, map[string]any{"profileId": profileID})
	if err != nil {
		writeErr(w, http.StatusServiceUnavailable, "AITOOL_UNAVAILABLE", redactAitoolSecrets(err.Error()))
		return
	}
	if status != http.StatusOK {
		upstreamCode := aitoolUpstreamErrorCode(raw)
		switch {
		case status == http.StatusNotFound || upstreamCode == "provider_profile_not_found":
			writeErr(w, http.StatusNotFound, "PROVIDER_NOT_FOUND", "AITool ServiceHost has no provider named "+profileID)
		case upstreamCode == "provider_api_key_not_available":
			writeErr(w, http.StatusBadRequest, "API_KEY_NOT_AVAILABLE", "the ServiceHost provider has no stored API key; sync a key first")
		default:
			writeErr(w, http.StatusBadGateway, "AITOOL_PROBE_FAILED", fmt.Sprintf("HTTP %d: %s", status, upstreamCode))
		}
		return
	}
	var result struct {
		Connected             bool     `json:"connected"`
		ModelCatalogAvailable *bool    `json:"modelCatalogAvailable"`
		SelectedModelListed   *bool    `json:"selectedModelListed"`
		ModelCount            *int     `json:"modelCount"`
		Message               string   `json:"message"`
		ModelIDs              []string `json:"modelIds"`
		Capabilities          []string `json:"capabilities"`
		ProfileName           string   `json:"profileName"`
	}
	if err := json.Unmarshal(raw, &result); err != nil {
		writeErr(w, http.StatusBadGateway, "AITOOL_PROBE_INVALID", "unexpected provider probe response")
		return
	}
	models := []map[string]any{}
	for _, id := range result.ModelIDs {
		id = strings.TrimSpace(id)
		if id == "" {
			continue
		}
		models = append(models, map[string]any{"id": id, "name": id})
	}
	count := len(models)
	if result.ModelCount != nil && *result.ModelCount > count {
		count = *result.ModelCount
	}
	catalog := result.ModelCatalogAvailable != nil && *result.ModelCatalogAvailable && len(models) > 0
	ok := result.Connected
	if result.Connected && len(models) > 0 {
		ok = true
	}
	if result.Message == "" {
		if ok {
			result.Message = "模型目录探测完成"
		} else {
			result.Message = "模型目录探测失败"
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":                    ok,
		"profileId":             profileID,
		"connected":             result.Connected,
		"modelCatalogAvailable": catalog,
		"selectedModelListed":   result.SelectedModelListed,
		"modelCount":            count,
		"message":               redactAitoolSecrets(result.Message),
		"models":                models,
		"capabilities":          result.Capabilities,
		"profileName":           redactAitoolSecrets(result.ProfileName),
	})
}
