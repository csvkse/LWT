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

// hostBrokerTransport delegates SSH exec / tar upload / artifact download to the LWT host's
// brokered endpoints so the plugin NEVER sees or decrypts raw SSH private keys.
type hostBrokerTransport struct {
	host       model.HostConfig
	notifier   *notify.Client
	httpClient *http.Client
}

func newHostBrokerTransport(host model.HostConfig, nt *notify.Client) Transport {
	return &hostBrokerTransport{
		host:       host,
		notifier:   nt,
		httpClient: &http.Client{Timeout: 10 * time.Minute},
	}
}

func (t *hostBrokerTransport) Name() string            { return model.BackendHostBroker }
func (t *hostBrokerTransport) HostFingerprint() string { return t.host.HostKeyFingerprint }

func (t *hostBrokerTransport) Exec(ctx context.Context, script string) (ExecResult, error) {
	payload, _ := json.Marshal(map[string]any{
		"command":        script,
		"timeoutSeconds": 180,
	})
	endpoint := fmt.Sprintf("%s/api/PluginHostBroker/RemoteHosts/%s/exec",
		t.notifier.HostBaseURL(), url.PathEscape(t.host.RemoteHostID))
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
		return ExecResult{}, fmt.Errorf("host_broker exec HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(body)))
	}
	var out struct {
		ExitCode int    `json:"exitCode"`
		StdOut   string `json:"stdOut"`
		StdErr   string `json:"stdErr"`
	}
	if err := json.Unmarshal(body, &out); err != nil {
		return ExecResult{}, fmt.Errorf("解析 host_broker 响应失败: %w", err)
	}
	return ExecResult{ExitCode: out.ExitCode, Stdout: out.StdOut, Stderr: out.StdErr}, nil
}

func (t *hostBrokerTransport) UploadTarGzip(ctx context.Context, remoteDestDir string, tarGzReader io.Reader) error {
	endpoint := fmt.Sprintf("%s/api/PluginHostBroker/RemoteHosts/%s/upload-tar?destDir=%s",
		t.notifier.HostBaseURL(), url.PathEscape(t.host.RemoteHostID), url.QueryEscape(remoteDestDir))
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
		return fmt.Errorf("host_broker upload-tar HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(body)))
	}
	return nil
}

func (t *hostBrokerTransport) DownloadFile(ctx context.Context, remoteFilePath string, w io.Writer) error {
	endpoint := fmt.Sprintf("%s/api/PluginHostBroker/RemoteHosts/%s/download-file?path=%s",
		t.notifier.HostBaseURL(), url.PathEscape(t.host.RemoteHostID), url.QueryEscape(remoteFilePath))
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
		return fmt.Errorf("host_broker download-file HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(body)))
	}
	_, err = io.Copy(w, resp.Body)
	return err
}
