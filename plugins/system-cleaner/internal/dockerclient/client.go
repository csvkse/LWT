package dockerclient

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"strings"
	"time"

	"linuxwebtool.local/system-cleaner/internal/model"
)

// DefaultSocketPaths lists common Docker Engine Unix socket paths in priority order.
var DefaultSocketPaths = []string{"/var/run/docker.sock", "/run/docker.sock"}

// Client talks directly to Docker Engine API over Unix socket with zero external dependencies.
type Client struct {
	socketPath string
	httpClient *http.Client
}

// NewClient constructs a Unix-socket Docker Engine API client.
func NewClient(socketPath string) *Client {
	if socketPath == "" {
		socketPath = detectSocketPath()
	}
	tr := &http.Transport{
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			d := net.Dialer{Timeout: 3 * time.Second}
			return d.DialContext(ctx, "unix", socketPath)
		},
		DisableKeepAlives: true,
	}
	return &Client{
		socketPath: socketPath,
		httpClient: &http.Client{Transport: tr, Timeout: 60 * time.Second},
	}
}

func detectSocketPath() string {
	if dh := strings.TrimSpace(os.Getenv("DOCKER_HOST")); strings.HasPrefix(dh, "unix://") {
		return strings.TrimPrefix(dh, "unix://")
	}
	for _, p := range DefaultSocketPaths {
		if _, err := os.Stat(p); err == nil {
			return p
		}
	}
	return DefaultSocketPaths[0]
}

// SocketPath returns the configured Unix socket path.
func (c *Client) SocketPath() string { return c.socketPath }

// PingVersion checks daemon reachability and returns Docker version.
func (c *Client) PingVersion(ctx context.Context) (string, bool, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, "http://docker/version", nil)
	if err != nil {
		return "", false, err
	}
	resp, err := c.httpClient.Do(req)
	if err != nil {
		return "", false, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return "", false, fmt.Errorf("docker /version HTTP %d", resp.StatusCode)
	}
	var ver struct {
		Version string `json:"Version"`
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, 1<<20)).Decode(&ver); err != nil {
		return "", false, err
	}
	return ver.Version, true, nil
}

// AuditDiskUsage queries GET /system/df for a read-only storage breakdown (skipping heavy volume walks by default).
func (c *Client) AuditDiskUsage(ctx context.Context) model.DockerAudit {
	return c.AuditDiskUsageWithOptions(ctx, false)
}

// AuditDiskUsageWithOptions queries GET /system/df; when includeVolumes is false it restricts
// to image/container/build-cache metadata to avoid recursive host volume du I/O spikes.
func (c *Client) AuditDiskUsageWithOptions(ctx context.Context, includeVolumes bool) model.DockerAudit {
	audit := model.DockerAudit{
		SocketPath: c.socketPath,
		AuditedAt:  time.Now(),
	}
	ver, ok, err := c.PingVersion(ctx)
	if !ok {
		if err != nil {
			audit.Error = err.Error()
		}
		return audit
	}
	audit.Reachable = true
	audit.Version = ver

	dfURL := "http://docker/system/df?type=image&type=container&type=build-cache"
	if includeVolumes {
		dfURL = "http://docker/system/df"
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, dfURL, nil)
	if err != nil {
		audit.Error = err.Error()
		return audit
	}
	resp, err := c.httpClient.Do(req)
	if err != nil {
		audit.Error = err.Error()
		return audit
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 512))
		audit.Error = fmt.Sprintf("docker /system/df HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(body)))
		return audit
	}
	var df struct {
		Images []struct {
			RepoTags   []string `json:"RepoTags"`
			Size       int64    `json:"Size"`
			Containers int      `json:"Containers"`
		} `json:"Images"`
		Containers []struct {
			State  string `json:"State"`
			SizeRw int64  `json:"SizeRw"`
		} `json:"Containers"`
		Volumes []struct {
			Name      string `json:"Name"`
			UsageData *struct {
				Size     int64 `json:"Size"`
				RefCount int   `json:"RefCount"`
			} `json:"UsageData"`
		} `json:"Volumes"`
		BuildCache []struct {
			Size  int64 `json:"Size"`
			InUse bool  `json:"InUse"`
		} `json:"BuildCache"`
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, 16<<20)).Decode(&df); err != nil {
		audit.Error = err.Error()
		return audit
	}
	audit.ImagesCount = len(df.Images)
	for _, im := range df.Images {
		if im.Size > 0 {
			audit.ImagesTotalBytes += im.Size
		}
		dangling := len(im.RepoTags) == 0 || (len(im.RepoTags) == 1 && im.RepoTags[0] == "<none>:<none>")
		if im.Containers == 0 {
			audit.UnusedImagesCount++
			if im.Size > 0 {
				audit.UnusedImagesBytes += im.Size
			}
			if dangling {
				audit.DanglingImagesCount++
				if im.Size > 0 {
					audit.DanglingImagesBytes += im.Size
				}
			}
		}
	}
	audit.ContainersCount = len(df.Containers)
	for _, ct := range df.Containers {
		if ct.SizeRw > 0 {
			audit.ContainersRWBytes += ct.SizeRw
		}
		if ct.State != "running" {
			audit.StoppedContainers++
		}
	}
	audit.VolumesCount = len(df.Volumes)
	for _, v := range df.Volumes {
		if v.UsageData != nil {
			if v.UsageData.Size > 0 {
				audit.VolumesTotalBytes += v.UsageData.Size
			}
			if v.UsageData.RefCount == 0 {
				audit.UnusedVolumesCount++
				if isAnonymousVolumeName(v.Name) {
					audit.UnusedAnonVolumesCount++
					if v.UsageData.Size > 0 {
						audit.UnusedAnonVolumesBytes += v.UsageData.Size
					}
				} else {
					audit.UnusedNamedVolumesCount++
				}
			}
		}
	}
	audit.BuildCacheCount = len(df.BuildCache)
	for _, bc := range df.BuildCache {
		if bc.Size > 0 {
			audit.BuildCacheTotalBytes += bc.Size
			if !bc.InUse {
				audit.BuildCacheReclaim += bc.Size
			}
		}
	}
	return audit
}

// Prune executes a user-selected safe Docker prune operation over Unix socket.
func (c *Client) Prune(ctx context.Context, req model.DockerPruneRequest) (model.DockerPruneResult, error) {
	if !req.ConfirmAccepted {
		return model.DockerPruneResult{}, fmt.Errorf("未确认执行，已拒绝 Docker Prune 操作")
	}
	var endpoint string
	var msg string
	switch req.Target {
	case "dangling_images":
		filters := url.QueryEscape(`{"dangling":["true"]}`)
		endpoint = "http://docker/images/prune?filters=" + filters
		msg = "已清理未被使用的虚悬镜像 (<none>:<none>)"
	case "unused_images":
		filters := url.QueryEscape(`{"dangling":["false"]}`)
		endpoint = "http://docker/images/prune?filters=" + filters
		msg = "已清理未被任何容器使用的旧镜像（含带 tag 镜像）"
	case "build_cache":
		keep := req.KeepStorageGB
		if keep <= 0 {
			keep = 3
		}
		keepBytes := int64(keep) * 1024 * 1024 * 1024
		endpoint = fmt.Sprintf("http://docker/build/prune?keep-storage=%d", keepBytes)
		msg = fmt.Sprintf("已清理 BuildKit 缓存（保留 %dGB 热层）", keep)
	case "stopped_containers":
		endpoint = "http://docker/containers/prune"
		msg = "已清理已停止的容器"
	case "anonymous_volumes":
		endpoint = "http://docker/volumes/prune"
		msg = "已清理未被挂载的匿名孤儿卷（保留所有具名卷）"
	default:
		return model.DockerPruneResult{}, fmt.Errorf("不支持的清理目标: %s", req.Target)
	}
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, nil)
	if err != nil {
		return model.DockerPruneResult{}, err
	}
	resp, err := c.httpClient.Do(httpReq)
	if err != nil {
		return model.DockerPruneResult{}, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 512))
		return model.DockerPruneResult{}, fmt.Errorf("docker prune HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(body)))
	}
	var raw struct {
		SpaceReclaimed    int64           `json:"SpaceReclaimed"`
		ImagesDeleted     json.RawMessage `json:"ImagesDeleted"`
		CachesDeleted     json.RawMessage `json:"CachesDeleted"`
		ContainersDeleted json.RawMessage `json:"ContainersDeleted"`
		VolumesDeleted    json.RawMessage `json:"VolumesDeleted"`
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, 8<<20)).Decode(&raw); err != nil {
		return model.DockerPruneResult{}, err
	}
	count := countJSONArray(raw.ImagesDeleted) + countJSONArray(raw.CachesDeleted) + countJSONArray(raw.ContainersDeleted) + countJSONArray(raw.VolumesDeleted)
	return model.DockerPruneResult{
		Target:         req.Target,
		SpaceReclaimed: raw.SpaceReclaimed,
		ItemsDeleted:   count,
		ExecutedAt:     time.Now(),
		Message:        msg,
	}, nil
}

func isAnonymousVolumeName(name string) bool {
	if len(name) != 64 {
		return false
	}
	for i := 0; i < len(name); i++ {
		c := name[i]
		if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f')) {
			return false
		}
	}
	return true
}

func countJSONArray(raw json.RawMessage) int {
	if len(raw) == 0 || string(raw) == "null" {
		return 0
	}
	var arr []json.RawMessage
	if err := json.Unmarshal(raw, &arr); err != nil {
		return 0
	}
	return len(arr)
}
