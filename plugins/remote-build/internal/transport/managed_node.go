package transport

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"

	"linuxwebtool.local/remote-build/internal/model"
	"linuxwebtool.local/remote-build/internal/notify"
)

// managedNodeTransport delegates execution to a sibling LWT ManagedNode via the host broker
// (forwarded over /_agent/invoke/ without exposing AgentTokens to the plugin).
type managedNodeTransport struct {
	host       model.HostConfig
	notifier   *notify.Client
	httpClient *http.Client
}

func newManagedNodeTransport(host model.HostConfig, nt *notify.Client) Transport {
	return &managedNodeTransport{
		host:       host,
		notifier:   nt,
		httpClient: &http.Client{Timeout: 10 * time.Minute},
	}
}

func (t *managedNodeTransport) Name() string            { return model.BackendManagedNode }
func (t *managedNodeTransport) HostFingerprint() string { return "managed-node:" + t.host.ManagedNodeID }

func (t *managedNodeTransport) Exec(ctx context.Context, script string) (ExecResult, error) {
	payload, _ := json.Marshal(map[string]any{
		"command":        script,
		"timeoutSeconds": 180,
	})
	endpoint := fmt.Sprintf("%s/api/PluginHostBroker/Nodes/%s/exec",
		t.notifier.HostBaseURL(), url.PathEscape(t.host.ManagedNodeID))
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(payload))
	if err != nil {
		return ExecResult{}, err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-LWT-Internal-Secret", t.notifier.Secret())

	resp, err := t.httpClient.Do(req)
	if err != nil {
		return ExecResult{}, err
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return ExecResult{}, fmt.Errorf("managed_node exec HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(body)))
	}
	var out struct {
		ExitCode int    `json:"exitCode"`
		StdOut   string `json:"stdOut"`
		StdErr   string `json:"stdErr"`
	}
	if err := json.Unmarshal(body, &out); err != nil {
		return ExecResult{}, fmt.Errorf("解析 managed_node 响应失败: %w", err)
	}
	return ExecResult{ExitCode: out.ExitCode, Stdout: out.StdOut, Stderr: out.StdErr}, nil
}

func (t *managedNodeTransport) UploadTarGzip(ctx context.Context, remoteDestDir string, tarGzReader io.Reader) error {
	endpoint := fmt.Sprintf("%s/api/PluginHostBroker/Nodes/%s/upload-tar?destDir=%s",
		t.notifier.HostBaseURL(), url.PathEscape(t.host.ManagedNodeID), url.QueryEscape(remoteDestDir))
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, tarGzReader)
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/gzip")
	req.Header.Set("X-LWT-Internal-Secret", t.notifier.Secret())

	resp, err := t.httpClient.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 2048))
		return fmt.Errorf("managed_node upload-tar HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(body)))
	}
	return nil
}

func (t *managedNodeTransport) DownloadFile(ctx context.Context, remoteFilePath string, w io.Writer) error {
	endpoint := fmt.Sprintf("%s/api/PluginHostBroker/Nodes/%s/download-file?path=%s",
		t.notifier.HostBaseURL(), url.PathEscape(t.host.ManagedNodeID), url.QueryEscape(remoteFilePath))
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return err
	}
	req.Header.Set("X-LWT-Internal-Secret", t.notifier.Secret())

	resp, err := t.httpClient.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 2048))
		return fmt.Errorf("managed_node download-file HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(body)))
	}
	_, err = io.Copy(w, resp.Body)
	return err
}
