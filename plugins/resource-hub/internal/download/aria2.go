package download

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/netip"
	"net/url"
	"os"
	"strconv"
	"strings"
	"time"

	"linuxwebtool.local/resource-hub/internal/domain"
	"linuxwebtool.local/resource-hub/internal/security"
)

// Aria2Client is an optional, disabled-by-default JSON-RPC 2.0 adapter for an existing aria2 daemon.
// It never auto-installs or launches external binaries.
type Aria2Client struct {
	AllowHTTPForTest      bool
	AllowPrivateIPForTest bool
}

type aria2RPCRequest struct {
	JSONRPC string `json:"jsonrpc"`
	ID      string `json:"id"`
	Method  string `json:"method"`
	Params  []any  `json:"params"`
}

type aria2RPCResponse struct {
	ID     string          `json:"id"`
	Result json.RawMessage `json:"result"`
	Error  *struct {
		Code    int    `json:"code"`
		Message string `json:"message"`
	} `json:"error,omitempty"`
}

// GetVersion checks reachability of an explicitly configured aria2 RPC daemon.
func (c Aria2Client) GetVersion(ctx context.Context, cfg domain.Aria2Settings) (string, error) {
	raw, err := c.call(ctx, cfg, "aria2.getVersion", nil)
	if err != nil {
		return "", err
	}
	var out struct {
		Version string `json:"version"`
	}
	if err := json.Unmarshal(raw, &out); err != nil {
		return "", domain.ErrUpstream("ARIA2_DECODE_FAILED", "解析 aria2 响应失败", false, err)
	}
	return out.Version, nil
}

// AddURI delegates a server-validated HTTP download plan to aria2 into stateDir/partial.
func (c Aria2Client) AddURI(ctx context.Context, cfg domain.Aria2Settings, plan domain.DownloadPlan, outDir, outFilename string) (string, error) {
	if plan.Kind != "http" || plan.URL == "" {
		return "", domain.ErrBadRequest("ARIA2_PLAN_UNSUPPORTED", "aria2 仅支持服务端校验后的 HTTP 下载计划")
	}
	opts := map[string]any{
		"dir": outDir,
		"out": security.SanitizeFilename(outFilename),
	}
	if len(plan.Headers) > 0 {
		headers := make([]string, 0, len(plan.Headers))
		for k, v := range plan.Headers {
			headers = append(headers, fmt.Sprintf("%s: %s", k, v))
		}
		opts["header"] = headers
	}
	raw, err := c.call(ctx, cfg, "aria2.addUri", []any{[]string{plan.URL}, opts})
	if err != nil {
		return "", err
	}
	var gid string
	if err := json.Unmarshal(raw, &gid); err != nil {
		return "", domain.ErrUpstream("ARIA2_DECODE_FAILED", "解析 aria2 GID 失败", false, err)
	}
	return gid, nil
}

// Aria2TaskStatus is the normalized status returned by aria2.tellStatus.
type Aria2TaskStatus struct {
	GID             string `json:"gid"`
	Status          string `json:"status"`
	TotalLength     int64  `json:"totalLength"`
	CompletedLength int64  `json:"completedLength"`
	ErrorCode       string `json:"errorCode"`
	ErrorMessage    string `json:"errorMessage"`
}

// TellStatus queries download progress/state for a delegated aria2 GID.
func (c Aria2Client) TellStatus(ctx context.Context, cfg domain.Aria2Settings, gid string) (Aria2TaskStatus, error) {
	raw, err := c.call(ctx, cfg, "aria2.tellStatus", []any{
		gid,
		[]string{"gid", "status", "totalLength", "completedLength", "errorCode", "errorMessage"},
	})
	if err != nil {
		return Aria2TaskStatus{}, err
	}
	var wire struct {
		GID             string `json:"gid"`
		Status          string `json:"status"`
		TotalLength     string `json:"totalLength"`
		CompletedLength string `json:"completedLength"`
		ErrorCode       string `json:"errorCode"`
		ErrorMessage    string `json:"errorMessage"`
	}
	if err := json.Unmarshal(raw, &wire); err != nil {
		return Aria2TaskStatus{}, domain.ErrUpstream("ARIA2_DECODE_FAILED", "解析 aria2 状态响应失败", false, err)
	}
	tot, _ := strconv.ParseInt(wire.TotalLength, 10, 64)
	comp, _ := strconv.ParseInt(wire.CompletedLength, 10, 64)
	return Aria2TaskStatus{
		GID:             wire.GID,
		Status:          wire.Status,
		TotalLength:     tot,
		CompletedLength: comp,
		ErrorCode:       wire.ErrorCode,
		ErrorMessage:    security.RedactText(wire.ErrorMessage),
	}, nil
}

// ForceRemove terminates a delegated aria2 download when cancelled or paused.
func (c Aria2Client) ForceRemove(ctx context.Context, cfg domain.Aria2Settings, gid string) error {
	_, err := c.call(ctx, cfg, "aria2.forceRemove", []any{gid})
	return err
}

func (c Aria2Client) call(ctx context.Context, cfg domain.Aria2Settings, method string, params []any) (json.RawMessage, error) {
	if !cfg.Enabled {
		return nil, domain.ErrForbidden("ARIA2_DISABLED", "aria2 下载引擎默认关闭，请先在设置中显式启用")
	}
	endpoint := strings.TrimSpace(cfg.RPCEndpoint)
	if endpoint == "" {
		return nil, domain.ErrBadRequest("ARIA2_NOT_CONFIGURED", "未配置 aria2 RPC 地址")
	}

	u, err := url.Parse(endpoint)
	if err != nil {
		return nil, domain.ErrBadRequest("INVALID_ARIA2_ENDPOINT", "aria2 RPC 地址格式非法")
	}
	host := strings.ToLower(u.Hostname())
	isLoopback := host == "localhost"
	if ip, ierr := netip.ParseAddr(host); ierr == nil && ip.IsLoopback() {
		isLoopback = true
	}

	var client *http.Client
	if isLoopback {
		if !cfg.AllowLoopback {
			return nil, domain.ErrForbidden("ARIA2_LOOPBACK_NOT_ALLOWED", "访问本机回环 aria2 须显式开启 allowLoopback")
		}
		if u.Scheme != "http" && u.Scheme != "https" {
			return nil, domain.ErrForbidden("SCHEME_NOT_ALLOWED", "aria2 RPC 仅支持 http/https")
		}
		client = security.NewSafeHTTPClient(security.NetworkPolicy{
			AllowedHosts:          []string{host},
			Timeout:               10 * time.Second,
			AllowHTTPForTest:      true,
			AllowPrivateIPForTest: true,
		})
	} else {
		policy := security.NetworkPolicy{
			AllowedHosts:          cfg.AllowedHosts,
			Timeout:               10 * time.Second,
			AllowHTTPForTest:      c.AllowHTTPForTest,
			AllowPrivateIPForTest: c.AllowPrivateIPForTest,
		}
		if _, err := security.ValidateURL(endpoint, policy); err != nil {
			return nil, err
		}
		client = security.NewSafeHTTPClient(policy)
	}

	rpcParams := make([]any, 0, len(params)+1)
	if secretRef := strings.TrimSpace(cfg.SecretRef); secretRef != "" {
		tok := os.Getenv(strings.TrimPrefix(secretRef, "env:"))
		if tok != "" {
			rpcParams = append(rpcParams, "token:"+tok)
		}
	}
	rpcParams = append(rpcParams, params...)

	payload, err := json.Marshal(aria2RPCRequest{
		JSONRPC: "2.0",
		ID:      "lwt-rh",
		Method:  method,
		Params:  rpcParams,
	})
	if err != nil {
		return nil, err
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(payload))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("User-Agent", "LWT-ResourceHub/0.2")

	resp, err := client.Do(req)
	if err != nil {
		return nil, domain.ErrUpstream("ARIA2_RPC_FAILED", "连接 aria2 RPC 失败", true, err)
	}
	defer resp.Body.Close()

	body, err := io.ReadAll(io.LimitReader(resp.Body, 1024*1024))
	if err != nil {
		return nil, err
	}
	if resp.StatusCode != http.StatusOK {
		return nil, domain.ErrUpstream("ARIA2_HTTP_ERROR", fmt.Sprintf("aria2 返回 HTTP %d", resp.StatusCode), resp.StatusCode >= 500, nil)
	}
	var rpcResp aria2RPCResponse
	if err := json.Unmarshal(body, &rpcResp); err != nil {
		return nil, domain.ErrUpstream("ARIA2_DECODE_FAILED", "解析 aria2 JSON-RPC 失败", false, err)
	}
	if rpcResp.Error != nil {
		return nil, domain.ErrUpstream("ARIA2_RPC_ERROR",
			fmt.Sprintf("aria2 错误 (%d): %s", rpcResp.Error.Code, security.RedactText(rpcResp.Error.Message)), false, nil)
	}
	return rpcResp.Result, nil
}
