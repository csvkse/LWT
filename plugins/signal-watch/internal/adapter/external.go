package adapter

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"

	"lwt/plugins/signal-watch/internal/model"
	"lwt/plugins/signal-watch/internal/netsec"
)

type extRequestEnvelope struct {
	ProtocolVersion string          `json:"protocolVersion"`
	Action          string          `json:"action"`
	SourceID        string          `json:"sourceId"`
	Category        string          `json:"category"`
	Checkpoint      *model.Checkpoint `json:"checkpoint"`
	Limits          struct {
		MaxItems   int `json:"maxItems"`
		TimeoutSec int `json:"timeoutSec"`
	} `json:"limits"`
	Config json.RawMessage `json:"config"`
}

type extResponseEnvelope struct {
	ProtocolVersion string            `json:"protocolVersion"`
	Status          string            `json:"status"`
	ErrorCode       string            `json:"errorCode"`
	RetryAfterSec   int               `json:"retryAfterSec"`
	NextCheckpoint  *model.Checkpoint `json:"nextCheckpoint"`
	Items           []struct {
		ExternalUID  string            `json:"external_uid"`
		CanonicalURL string            `json:"canonical_url"`
		Title        string            `json:"title"`
		Summary      string            `json:"summary"`
		Body         string            `json:"body"`
		Authors      []string          `json:"authors"`
		PublishedAt  string            `json:"published_at"`
		Metrics      model.ItemMetrics `json:"metrics"`
		Metadata     map[string]any    `json:"metadata"`
	} `json:"items"`
}

// --- external_http ---

type externalHTTPConfig struct {
	Endpoint      string          `json:"endpoint"`
	SecretEnvRef  string          `json:"secretEnvRef"`
	AdapterConfig json.RawMessage `json:"adapterConfig"`
}

type ExternalHTTPAdapter struct {
	limiter *DomainRateLimiter
}

func NewExternalHTTPAdapter(lim *DomainRateLimiter) *ExternalHTTPAdapter {
	return &ExternalHTTPAdapter{limiter: lim}
}

func (a *ExternalHTTPAdapter) Type() string { return "external_http" }

func (a *ExternalHTTPAdapter) Capabilities() AdapterCapabilities {
	return AdapterCapabilities{SupportsCursor: true, SupportsETag: true, MaxItemsPerRun: 500}
}

func (a *ExternalHTTPAdapter) ValidateConfig(raw json.RawMessage, netCfg model.NetworkConfig) error {
	var cfg externalHTTPConfig
	if err := json.Unmarshal(raw, &cfg); err != nil {
		return fmt.Errorf("external_http config: %w", err)
	}
	if strings.TrimSpace(cfg.Endpoint) == "" {
		return fmt.Errorf("external_http: endpoint is required")
	}
	return netsec.ValidateNetworkConfig(cfg.Endpoint, netCfg)
}

func (a *ExternalHTTPAdapter) Fetch(ctx context.Context, req FetchRequest) (*FetchResult, error) {
	start := time.Now()
	var cfg externalHTTPConfig
	if err := json.Unmarshal(req.Source.Config, &cfg); err != nil {
		return nil, &AdapterError{Code: ErrCodeConfigInvalid, Message: err.Error()}
	}
	client, err := getClient(req)
	if err != nil {
		return nil, &AdapterError{Code: ErrCodeConfigInvalid, Message: err.Error()}
	}
	env := buildExtEnvelope(req, cfg.AdapterConfig)
	payload, _ := json.Marshal(env)

	hreq, err := http.NewRequestWithContext(ctx, http.MethodPost, cfg.Endpoint, bytes.NewReader(payload))
	if err != nil {
		return nil, &AdapterError{Code: ErrCodeConfigInvalid, Message: err.Error()}
	}
	hreq.Header.Set("Content-Type", "application/json")
	if cfg.SecretEnvRef != "" {
		if sec := os.Getenv(cfg.SecretEnvRef); sec != "" {
			mac := hmac.New(sha256.New, []byte(sec))
			_, _ = mac.Write(payload)
			hreq.Header.Set("X-SignalWatch-Signature", "sha256="+hex.EncodeToString(mac.Sum(nil)))
		}
	}

	resp, err := client.Do(hreq)
	if err != nil {
		return nil, &AdapterError{Code: ErrCodeTransient, Message: err.Error()}
	}
	defer resp.Body.Close()
	body, err := netsec.ReadBoundedBody(resp, netsec.MaxAPIBodyBytes)
	if err != nil {
		return nil, &AdapterError{Code: ErrCodeTransient, Message: err.Error()}
	}
	return decodeExtResponse(body, req.Source, start)
}

// --- external_exec ---

type externalExecConfig struct {
	Binary        string          `json:"binary"` // filename inside {stateDir}/adapters/ (no slashes, non-symlink)
	AllowedEnv    []string        `json:"allowedEnv"`
	AdapterConfig json.RawMessage `json:"adapterConfig"`
}

type ExternalExecAdapter struct{}

func NewExternalExecAdapter() *ExternalExecAdapter { return &ExternalExecAdapter{} }

func (a *ExternalExecAdapter) Type() string { return "external_exec" }

func (a *ExternalExecAdapter) Capabilities() AdapterCapabilities {
	return AdapterCapabilities{SupportsCursor: true, MaxItemsPerRun: 500}
}

func (a *ExternalExecAdapter) ValidateConfig(raw json.RawMessage, _ model.NetworkConfig) error {
	var cfg externalExecConfig
	if err := json.Unmarshal(raw, &cfg); err != nil {
		return fmt.Errorf("external_exec config: %w", err)
	}
	if cfg.Binary == "" || strings.ContainsAny(cfg.Binary, `/\`) || cfg.Binary == "." || cfg.Binary == ".." {
		return fmt.Errorf("external_exec: binary must be a plain filename inside {stateDir}/adapters/")
	}
	return nil
}

func (a *ExternalExecAdapter) Fetch(ctx context.Context, req FetchRequest) (*FetchResult, error) {
	start := time.Now()
	var cfg externalExecConfig
	if err := json.Unmarshal(req.Source.Config, &cfg); err != nil {
		return nil, &AdapterError{Code: ErrCodeConfigInvalid, Message: err.Error()}
	}
	if err := a.ValidateConfig(req.Source.Config, req.Source.Network); err != nil {
		return nil, &AdapterError{Code: ErrCodeConfigInvalid, Message: err.Error()}
	}

	adaptersDir := filepath.Clean(filepath.Join(req.StateDir, "adapters"))
	binPath := filepath.Clean(filepath.Join(adaptersDir, cfg.Binary))
	if !strings.HasPrefix(binPath, adaptersDir+string(os.PathSeparator)) {
		return nil, &AdapterError{Code: ErrCodeConfigInvalid, Message: "binary path escapes adapters dir"}
	}
	info, err := os.Lstat(binPath)
	if err != nil {
		return nil, &AdapterError{Code: ErrCodeConfigInvalid, Message: fmt.Sprintf("adapter binary not found: %v", err)}
	}
	if info.Mode()&os.ModeSymlink != 0 || info.IsDir() {
		return nil, &AdapterError{Code: ErrCodeConfigInvalid, Message: "adapter binary must be a regular non-symlink file"}
	}

	timeout := time.Duration(req.Source.Politeness.TimeoutSec) * time.Second
	if timeout <= 0 || timeout > 30*time.Second {
		timeout = 20 * time.Second
	}
	execCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	// Direct exec.CommandContext without sh -c; minimal isolated environment.
	cmd := exec.CommandContext(execCtx, binPath)
	envList := []string{"PATH=" + os.Getenv("PATH")}
	for _, k := range cfg.AllowedEnv {
		if k != "" && !strings.HasPrefix(strings.ToUpper(k), "LWT_") {
			if v, ok := os.LookupEnv(k); ok {
				envList = append(envList, k+"="+v)
			}
		}
	}
	cmd.Env = envList

	payload, _ := json.Marshal(buildExtEnvelope(req, cfg.AdapterConfig))
	cmd.Stdin = bytes.NewReader(append(payload, '\n'))
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr

	if err := cmd.Run(); err != nil {
		return nil, &AdapterError{Code: ErrCodeTransient, Message: fmt.Sprintf("exec failed: %v (%s)", err, truncateRunes(stderr.String(), 200))}
	}
	return decodeExtResponse(stdout.Bytes(), req.Source, start)
}

func buildExtEnvelope(req FetchRequest, adapterCfg json.RawMessage) extRequestEnvelope {
	env := extRequestEnvelope{
		ProtocolVersion: "1.0",
		Action:          "fetch",
		SourceID:        req.Source.ID,
		Category:        req.Source.Category,
		Checkpoint:      req.Checkpoint,
		Config:          adapterCfg,
	}
	maxItems := req.MaxItems
	if maxItems <= 0 {
		maxItems = 100
	}
	if req.DryRun && maxItems > 5 {
		maxItems = 5
	}
	env.Limits.MaxItems = maxItems
	env.Limits.TimeoutSec = req.Source.Politeness.TimeoutSec
	if env.Limits.TimeoutSec <= 0 {
		env.Limits.TimeoutSec = 20
	}
	return env
}

func decodeExtResponse(body []byte, src model.SourceConfig, start time.Time) (*FetchResult, error) {
	var res extResponseEnvelope
	if err := json.Unmarshal(body, &res); err != nil {
		return nil, &AdapterError{Code: ErrCodeTransient, Message: fmt.Sprintf("invalid external response json: %v", err)}
	}
	if res.Status != "ok" && res.ErrorCode != "" {
		return nil, &AdapterError{Code: res.ErrorCode, Message: res.Status, RetryAfterSec: res.RetryAfterSec}
	}
	now := time.Now().UTC()
	var items []*model.SignalItem
	for _, e := range res.Items {
		pub, ok := parseTimeFlexible(e.PublishedAt)
		if !ok {
			pub = now
		}
		items = append(items, &model.SignalItem{
			SourceID:           src.ID,
			SourceFamily:       src.SourceFamily,
			Category:           src.Category,
			Kind:               "external",
			ExternalUID:        firstStr(e.ExternalUID, e.CanonicalURL),
			CanonicalURL:       e.CanonicalURL,
			Title:              e.Title,
			Summary:            e.Summary,
			BodyText:           e.Body,
			Authors:            e.Authors,
			PublishedAt:        pub,
			PublishedEstimated: !ok,
			FetchedAt:          now,
			Metrics:            e.Metrics,
			Metadata:           e.Metadata,
		})
	}
	cp := res.NextCheckpoint
	if cp == nil {
		cp = &model.Checkpoint{SourceID: src.ID, WatermarkUnix: now.Unix(), Extra: map[string]any{}}
	} else {
		cp.SourceID = src.ID
	}
	return &FetchResult{
		Items:          items,
		NextCheckpoint: cp,
		LatencyMs:      time.Since(start).Milliseconds(),
	}, nil
}
