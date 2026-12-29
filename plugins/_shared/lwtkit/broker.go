package lwtkit

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"strings"
	"time"
)

// BrokerRemoteHost mirrors LWT's BrokerRemoteHostDto (zero-secret-leakage).
type BrokerRemoteHost struct {
	Id                 string `json:"id"`
	Name               string `json:"name"`
	Host               string `json:"host"`
	Port               int    `json:"port"`
	Protocol           string `json:"protocol"`
	Username           string `json:"username"`
	AuthType           string `json:"authType"`
	HostKeyFingerprint string `json:"hostKeyFingerprint,omitempty"`
	Tags               string `json:"tags,omitempty"`
}

type BrokerExecResponse struct {
	ExitCode  int    `json:"exitCode"`
	StdOut    string `json:"stdOut"`
	StdErr    string `json:"stdErr"`
	ElapsedMs int64  `json:"elapsedMs"`
}

type BrokerConfirmPrepareResponse struct {
	ConfirmToken string    `json:"confirmToken"`
	ExpiresAt    time.Time `json:"expiresAt"`
	Preview      string    `json:"preview"`
}

// LwtBrokerClient talks to LWT WebHost's /api/PluginHostBroker/* using X-LWT-Internal-Secret.
type LwtBrokerClient struct {
	BaseURL        string
	InternalSecret string
	HTTPClient     *http.Client
}

func NewLwtBrokerClientFromEnv() *LwtBrokerClient {
	base := strings.TrimRight(os.Getenv("LWT_API_BASE"), "/")
	if base == "" {
		base = "http://127.0.0.1:5270"
	}
	secret := os.Getenv("LWT_INTERNAL_SECRET")
	if secret == "" {
		secret = os.Getenv("LWT_PLUGIN_SECRET")
	}
	return &LwtBrokerClient{
		BaseURL:        base,
		InternalSecret: secret,
		HTTPClient:     &http.Client{Timeout: 30 * time.Second},
	}
}

func (c *LwtBrokerClient) Enabled() bool {
	return c != nil && c.BaseURL != "" && c.InternalSecret != ""
}

func (c *LwtBrokerClient) ListRemoteHosts(ctx context.Context) ([]BrokerRemoteHost, error) {
	if !c.Enabled() {
		return []BrokerRemoteHost{}, nil
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, c.BaseURL+"/api/PluginHostBroker/RemoteHosts", nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("X-LWT-Internal-Secret", c.InternalSecret)
	resp, err := c.HTTPClient.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode >= 300 {
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 1024))
		return nil, fmt.Errorf("broker list remote hosts failed (%d): %s", resp.StatusCode, strings.TrimSpace(string(body)))
	}
	var hosts []BrokerRemoteHost
	if err := json.NewDecoder(resp.Body).Decode(&hosts); err != nil {
		return nil, err
	}
	return hosts, nil
}

func (c *LwtBrokerClient) ExecRemote(ctx context.Context, hostID, command string, timeoutSec int) (*BrokerExecResponse, error) {
	if !c.Enabled() {
		return nil, fmt.Errorf("LWT PluginHostBroker not configured (missing LWT_INTERNAL_SECRET)")
	}
	if timeoutSec <= 0 {
		timeoutSec = 30
	}
	payload, _ := json.Marshal(map[string]any{
		"command":        command,
		"timeoutSeconds": timeoutSec,
	})
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.BaseURL+"/api/PluginHostBroker/RemoteHosts/"+hostID+"/exec", bytes.NewReader(payload))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-LWT-Internal-Secret", c.InternalSecret)
	resp, err := c.HTTPClient.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode >= 300 {
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 1024))
		return nil, fmt.Errorf("broker exec failed (%d): %s", resp.StatusCode, strings.TrimSpace(string(body)))
	}
	var out BrokerExecResponse
	if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
		return nil, err
	}
	return &out, nil
}

func (c *LwtBrokerClient) PrepareConfirm(ctx context.Context, action, target, argsJSON, preview string, riskLevel int) (*BrokerConfirmPrepareResponse, error) {
	if !c.Enabled() {
		return nil, fmt.Errorf("LWT PluginHostBroker not configured")
	}
	payload, _ := json.Marshal(map[string]any{
		"action":            action,
		"target":            target,
		"argsCanonicalJson": argsJSON,
		"riskLevel":         riskLevel,
		"preview":           preview,
	})
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.BaseURL+"/api/PluginHostBroker/Confirm/prepare", bytes.NewReader(payload))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-LWT-Internal-Secret", c.InternalSecret)
	resp, err := c.HTTPClient.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode >= 300 {
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 1024))
		return nil, fmt.Errorf("confirm prepare failed (%d): %s", resp.StatusCode, strings.TrimSpace(string(body)))
	}
	var out BrokerConfirmPrepareResponse
	if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
		return nil, err
	}
	return &out, nil
}

func (c *LwtBrokerClient) ConsumeConfirm(ctx context.Context, token, action, target, argsJSON string) error {
	if !c.Enabled() {
		return fmt.Errorf("LWT PluginHostBroker not configured")
	}
	payload, _ := json.Marshal(map[string]any{
		"confirmToken":      token,
		"action":            action,
		"target":            target,
		"argsCanonicalJson": argsJSON,
	})
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.BaseURL+"/api/PluginHostBroker/Confirm/consume", bytes.NewReader(payload))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-LWT-Internal-Secret", c.InternalSecret)
	resp, err := c.HTTPClient.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode >= 300 {
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 1024))
		return fmt.Errorf("confirm consume failed (%d): %s", resp.StatusCode, strings.TrimSpace(string(body)))
	}
	return nil
}
