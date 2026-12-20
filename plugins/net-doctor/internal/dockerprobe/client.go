package dockerprobe

import (
	"archive/tar"
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"sort"
	"strings"
	"time"

	"linuxwebtool.local/net-doctor/internal/model"
)

// DefaultSocketPath is the standard Docker Engine Unix socket path.
const DefaultSocketPath = "/var/run/docker.sock"

// Client talks directly to Docker Engine API over Unix socket with zero external dependencies.
type Client struct {
	socketPath string
	httpClient *http.Client
}

// NewClient constructs a Unix-socket Docker Engine API client.
func NewClient(socketPath string) *Client {
	if socketPath == "" {
		socketPath = DefaultSocketPath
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
		httpClient: &http.Client{Transport: tr, Timeout: 40 * time.Second},
	}
}

// ProbeDaemon checks docker.sock connectivity and chooses the lightest local Linux probe image.
func (c *Client) ProbeDaemon(ctx context.Context) (version, preferredImage string, ok bool) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, "http://docker/version", nil)
	if err != nil {
		return "", "", false
	}
	resp, err := c.httpClient.Do(req)
	if err != nil {
		return "", "", false
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return "", "", false
	}
	var ver struct {
		Version string `json:"Version"`
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, 1<<20)).Decode(&ver); err != nil {
		return "", "", false
	}
	img, _ := c.pickProbeImage(ctx)
	return ver.Version, img, true
}

func (c *Client) pickProbeImage(ctx context.Context) (string, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, "http://docker/images/json", nil)
	if err != nil {
		return "", err
	}
	resp, err := c.httpClient.Do(req)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return "", fmt.Errorf("images/json HTTP %d", resp.StatusCode)
	}
	var imgs []struct {
		RepoTags []string `json:"RepoTags"`
		Size     int64    `json:"Size"`
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, 4<<20)).Decode(&imgs); err != nil {
		return "", err
	}

	preferred := []string{"nicolaka/netshoot:latest", "alpine:latest", "debian:bookworm-slim", "busybox:latest"}
	available := make(map[string]int64)
	for _, im := range imgs {
		for _, tag := range im.RepoTags {
			if tag == "" || tag == "<none>:<none>" {
				continue
			}
			available[tag] = im.Size
		}
	}
	for _, p := range preferred {
		if _, ok := available[p]; ok {
			return p, nil
		}
	}
	type cand struct {
		tag  string
		size int64
	}
	var all []cand
	for tag, sz := range available {
		all = append(all, cand{tag: tag, size: sz})
	}
	sort.Slice(all, func(i, j int) bool { return all[i].size < all[j].size })
	if len(all) > 0 {
		return all[0].tag, nil
	}
	return "", fmt.Errorf("no local Docker image available for ephemeral host probe")
}

// Inventory performs a read-only zero-container audit of Docker networks and running containers.
func (c *Client) Inventory(ctx context.Context) model.DockerInventory {
	inv := model.DockerInventory{Collected: time.Now()}
	ver, _, ok := c.ProbeDaemon(ctx)
	if !ok {
		inv.Error = "docker.sock 不可用或无法连接"
		return inv
	}
	inv.Version = ver

	// Networks
	if req, err := http.NewRequestWithContext(ctx, http.MethodGet, "http://docker/networks", nil); err == nil {
		if resp, err := c.httpClient.Do(req); err == nil {
			defer resp.Body.Close()
			var nets []struct {
				ID     string `json:"Id"`
				Name   string `json:"Name"`
				Driver string `json:"Driver"`
				IPAM   struct {
					Config []struct {
						Subnet string `json:"Subnet"`
					} `json:"Config"`
				} `json:"IPAM"`
			}
			if json.NewDecoder(io.LimitReader(resp.Body, 4<<20)).Decode(&nets) == nil {
				for _, n := range nets {
					var subs []string
					for _, cfg := range n.IPAM.Config {
						if cfg.Subnet != "" {
							subs = append(subs, cfg.Subnet)
						}
					}
					shortID := n.ID
					if len(shortID) > 12 {
						shortID = shortID[:12]
					}
					inv.Networks = append(inv.Networks, model.DockerNetSummary{
						ID:      shortID,
						Name:    n.Name,
						Driver:  n.Driver,
						Subnets: subs,
					})
				}
			}
		}
	}

	// Containers (network identity only — never read env/secrets!)
	if req, err := http.NewRequestWithContext(ctx, http.MethodGet, "http://docker/containers/json", nil); err == nil {
		if resp, err := c.httpClient.Do(req); err == nil {
			defer resp.Body.Close()
			var cs []struct {
				ID          string   `json:"Id"`
				Names       []string `json:"Names"`
				Image       string   `json:"Image"`
				HostConfig  struct {
					NetworkMode string `json:"NetworkMode"`
				} `json:"HostConfig"`
				NetworkSettings struct {
					Networks map[string]struct {
						IPAddress  string `json:"IPAddress"`
						MacAddress string `json:"MacAddress"`
					} `json:"Networks"`
				} `json:"NetworkSettings"`
			}
			if json.NewDecoder(io.LimitReader(resp.Body, 4<<20)).Decode(&cs) == nil {
				for _, item := range cs {
					shortID := item.ID
					if len(shortID) > 12 {
						shortID = shortID[:12]
					}
					name := shortID
					if len(item.Names) > 0 {
						name = strings.TrimPrefix(item.Names[0], "/")
					}
					cn := model.DockerContainerNet{
						ID:          shortID,
						Name:        name,
						Image:       item.Image,
						NetworkMode: item.HostConfig.NetworkMode,
					}
					for netName, info := range item.NetworkSettings.Networks {
						cn.Network = netName
						cn.IP = info.IPAddress
						cn.MAC = strings.ToLower(info.MacAddress)
						break
					}
					inv.Containers = append(inv.Containers, cn)
				}
			}
		}
	}

	return inv
}

// RunEphemeralHostProbe launches a short-lived least-privilege host-network container,
// injects the static net-doctor ELF via Docker Archive API, collects JSON output, and auto-removes it.
func (c *Client) RunEphemeralHostProbe(ctx context.Context, image, binaryPath string, opts model.PrivilegedOptions) (model.PrivilegedReport, error) {
	if image == "" {
		picked, err := c.pickProbeImage(ctx)
		if err != nil {
			return model.PrivilegedReport{}, err
		}
		image = picked
	}
	binData, err := os.ReadFile(binaryPath)
	if err != nil {
		return model.PrivilegedReport{}, fmt.Errorf("read probe binary: %w", err)
	}
	tarBuf, err := buildSingleFileTar("net-doctor", binData, 0o755)
	if err != nil {
		return model.PrivilegedReport{}, fmt.Errorf("pack probe archive: %w", err)
	}

	timeout := 30 * time.Second
	if opts.TimeoutSec > 0 && opts.TimeoutSec <= 25 {
		timeout = time.Duration(opts.TimeoutSec+18) * time.Second
	}
	pctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	optsBytes, _ := json.Marshal(opts)
	cmd := []string{
		"/tmp/net-doctor", "host-probe",
		"--opts", string(optsBytes),
	}
	createPayload := map[string]any{
		"Image":        image,
		"Cmd":          cmd,
		"Entrypoint":   []string{},
		"NetworkDisabled": false,
		"AttachStdout": true,
		"AttachStderr": true,
		"Tty":          false,
		"HostConfig": map[string]any{
			"NetworkMode": "host",
			"AutoRemove":  false, // Remove explicitly after fetching logs so we never race log read.
			"Privileged":  false, // Strict least privilege: only NET_RAW + NET_ADMIN.
			"CapAdd":      []string{"NET_RAW", "NET_ADMIN"},
			"Memory":      int64(128 * 1024 * 1024),
			"PidsLimit":   int64(64),
		},
	}
	bodyBytes, err := json.Marshal(createPayload)
	if err != nil {
		return model.PrivilegedReport{}, err
	}

	// 1. Create ephemeral container
	req, err := http.NewRequestWithContext(pctx, http.MethodPost, "http://docker/containers/create", bytes.NewReader(bodyBytes))
	if err != nil {
		return model.PrivilegedReport{}, err
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := c.httpClient.Do(req)
	if err != nil {
		return model.PrivilegedReport{}, fmt.Errorf("docker create failed: %w", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusCreated {
		msg, _ := io.ReadAll(io.LimitReader(resp.Body, 1024))
		return model.PrivilegedReport{}, fmt.Errorf("docker create HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(msg)))
	}
	var created struct {
		ID string `json:"Id"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&created); err != nil || created.ID == "" {
		return model.PrivilegedReport{}, fmt.Errorf("docker create invalid response")
	}
	cid := created.ID
	defer func() {
		dctx, dcancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer dcancel()
		dreq, err := http.NewRequestWithContext(dctx, http.MethodDelete, "http://docker/containers/"+cid+"?force=true", nil)
		if err == nil {
			if dresp, err := c.httpClient.Do(dreq); err == nil {
				_ = dresp.Body.Close()
			}
		}
	}()

	// 2. Upload static net-doctor ELF into /tmp
	ureq, err := http.NewRequestWithContext(pctx, http.MethodPut, "http://docker/containers/"+cid+"/archive?path=/tmp", bytes.NewReader(tarBuf))
	if err != nil {
		return model.PrivilegedReport{}, err
	}
	ureq.Header.Set("Content-Type", "application/x-tar")
	uresp, err := c.httpClient.Do(ureq)
	if err != nil {
		return model.PrivilegedReport{}, fmt.Errorf("docker archive upload failed: %w", err)
	}
	_ = uresp.Body.Close()
	if uresp.StatusCode != http.StatusOK {
		return model.PrivilegedReport{}, fmt.Errorf("docker archive upload HTTP %d", uresp.StatusCode)
	}

	// 3. Start container
	sreq, err := http.NewRequestWithContext(pctx, http.MethodPost, "http://docker/containers/"+cid+"/start", nil)
	if err != nil {
		return model.PrivilegedReport{}, err
	}
	sresp, err := c.httpClient.Do(sreq)
	if err != nil {
		return model.PrivilegedReport{}, fmt.Errorf("docker start failed: %w", err)
	}
	_ = sresp.Body.Close()
	if sresp.StatusCode != http.StatusNoContent && sresp.StatusCode != http.StatusNotModified {
		return model.PrivilegedReport{}, fmt.Errorf("docker start HTTP %d", sresp.StatusCode)
	}

	// 4. Wait for completion (MUST drain response body: Docker sends HTTP 200 headers before the container exits).
	wreq, err := http.NewRequestWithContext(pctx, http.MethodPost, "http://docker/containers/"+cid+"/wait", nil)
	if err != nil {
		return model.PrivilegedReport{}, err
	}
	wresp, err := c.httpClient.Do(wreq)
	if err != nil {
		return model.PrivilegedReport{}, fmt.Errorf("docker wait failed: %w", err)
	}
	waitBody, _ := io.ReadAll(io.LimitReader(wresp.Body, 4096))
	_ = wresp.Body.Close()
	if wresp.StatusCode != http.StatusOK {
		return model.PrivilegedReport{}, fmt.Errorf("docker wait HTTP %d: %s", wresp.StatusCode, strings.TrimSpace(string(waitBody)))
	}
	var waitRes struct {
		StatusCode int `json:"StatusCode"`
		Error      *struct {
			Message string `json:"Message"`
		} `json:"Error"`
	}
	_ = json.Unmarshal(waitBody, &waitRes)
	if waitRes.Error != nil && waitRes.Error.Message != "" {
		return model.PrivilegedReport{}, fmt.Errorf("docker wait error: %s", waitRes.Error.Message)
	}

	// 5. Fetch multiplexed stdout/stderr logs
	lreq, err := http.NewRequestWithContext(pctx, http.MethodGet, "http://docker/containers/"+cid+"/logs?stdout=true&stderr=true", nil)
	if err != nil {
		return model.PrivilegedReport{}, err
	}
	lresp, err := c.httpClient.Do(lreq)
	if err != nil {
		return model.PrivilegedReport{}, fmt.Errorf("docker logs failed: %w", err)
	}
	defer lresp.Body.Close()
	rawLogs, err := io.ReadAll(io.LimitReader(lresp.Body, 4<<20))
	if err != nil {
		return model.PrivilegedReport{}, err
	}
	if lresp.StatusCode != http.StatusOK {
		return model.PrivilegedReport{}, fmt.Errorf("docker logs HTTP %d: %s", lresp.StatusCode, strings.TrimSpace(string(rawLogs)))
	}
	stdout, stderr := DemuxDockerLogs(rawLogs)
	if len(stdout) == 0 {
		return model.PrivilegedReport{}, fmt.Errorf("probe exited code=%d with no stdout (stderr: %s)", waitRes.StatusCode, strings.TrimSpace(string(stderr)))
	}
	var rep model.PrivilegedReport
	if err := json.Unmarshal(stdout, &rep); err != nil {
		return model.PrivilegedReport{}, fmt.Errorf("invalid probe JSON: %w (stderr: %s)", err, strings.TrimSpace(string(stderr)))
	}
	rep.ProbeImage = image
	return rep, nil
}

// DemuxDockerLogs parses Docker Engine multiplexed log frames (8-byte header).
func DemuxDockerLogs(raw []byte) (stdout, stderr []byte) {
	if len(raw) >= 8 && (raw[0] == 1 || raw[0] == 2) && raw[1] == 0 && raw[2] == 0 && raw[3] == 0 {
		i := 0
		for i+8 <= len(raw) {
			streamType := raw[i]
			size := int(binary.BigEndian.Uint32(raw[i+4 : i+8]))
			i += 8
			if size < 0 || i+size > len(raw) {
				break
			}
			chunk := raw[i : i+size]
			i += size
			if streamType == 1 {
				stdout = append(stdout, chunk...)
			} else if streamType == 2 {
				stderr = append(stderr, chunk...)
			}
		}
		return stdout, stderr
	}
	return raw, nil
}

func buildSingleFileTar(name string, data []byte, mode int64) ([]byte, error) {
	var buf bytes.Buffer
	tw := tar.NewWriter(&buf)
	hdr := &tar.Header{
		Name: name,
		Mode: mode,
		Size: int64(len(data)),
	}
	if err := tw.WriteHeader(hdr); err != nil {
		return nil, err
	}
	if _, err := tw.Write(data); err != nil {
		return nil, err
	}
	if err := tw.Close(); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}
