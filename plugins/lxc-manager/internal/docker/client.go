package docker

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"time"
)

const DefaultSocketPath = "/var/run/docker.sock"

// Client is a zero-dependency Docker Engine REST API client over Unix socket (or HTTP for tests).
type Client struct {
	HTTP    *http.Client
	BaseURL string // e.g. "http://docker" for unix socket, or httptest URL
}

// NewUnixClient creates a Docker Engine client talking over a Unix domain socket.
func NewUnixClient(socketPath string, timeout time.Duration) *Client {
	if strings.TrimSpace(socketPath) == "" {
		socketPath = DefaultSocketPath
	}
	if timeout <= 0 {
		timeout = 10 * time.Second
	}
	dialer := &net.Dialer{Timeout: 3 * time.Second}
	transport := &http.Transport{
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			return dialer.DialContext(ctx, "unix", socketPath)
		},
	}
	return &Client{
		HTTP: &http.Client{
			Transport: transport,
			Timeout:   timeout,
		},
		BaseURL: "http://docker",
	}
}

type VersionInfo struct {
	Version    string `json:"Version"`
	APIVersion string `json:"ApiVersion"`
	Os         string `json:"Os"`
	Arch       string `json:"Arch"`
}

type ContainerSummary struct {
	ID      string            `json:"Id"`
	Names   []string          `json:"Names"`
	Image   string            `json:"Image"`
	State   string            `json:"State"`
	Status  string            `json:"Status"`
	Labels  map[string]string `json:"Labels"`
	Created int64             `json:"Created"`
}

type ContainerInspect struct {
	ID    string `json:"Id"`
	Name  string `json:"Name"`
	State struct {
		Status  string `json:"Status"`
		Running bool   `json:"Running"`
	} `json:"State"`
	Config struct {
		Image  string            `json:"Image"`
		Labels map[string]string `json:"Labels"`
		Env    []string          `json:"Env"`
	} `json:"Config"`
	HostConfig struct {
		Privileged  bool   `json:"Privileged"`
		NetworkMode string `json:"NetworkMode"`
		PidMode     string `json:"PidMode"`
		NanoCpus    int64  `json:"NanoCpus"`
		Memory      int64  `json:"Memory"`
	} `json:"HostConfig"`
	NetworkSettings struct {
		IPAddress string `json:"IPAddress"`
		Networks  map[string]struct {
			IPAddress string `json:"IPAddress"`
		} `json:"Networks"`
		Ports map[string][]struct {
			HostIP   string `json:"HostIp"`
			HostPort string `json:"HostPort"`
		} `json:"Ports"`
	} `json:"NetworkSettings"`
}

type CreateContainerRequest struct {
	Image        string              `json:"Image"`
	Env          []string            `json:"Env,omitempty"`
	Labels       map[string]string   `json:"Labels"`
	ExposedPorts map[string]struct{} `json:"ExposedPorts,omitempty"`
	HostConfig   HostConfig          `json:"HostConfig"`
}

type HostConfig struct {
	Privileged      bool                `json:"Privileged"`
	NetworkMode     string              `json:"NetworkMode,omitempty"`
	PidMode         string              `json:"PidMode,omitempty"`
	NanoCpus        int64               `json:"NanoCpus,omitempty"`
	Memory          int64               `json:"Memory,omitempty"`
	Binds           []string            `json:"Binds,omitempty"`
	Devices         []DeviceMapping     `json:"Devices,omitempty"`
	CapAdd          []string            `json:"CapAdd,omitempty"`
	PortBindings    map[string][]PortBinding `json:"PortBindings,omitempty"`
	RestartPolicy   RestartPolicy       `json:"RestartPolicy,omitempty"`
	SecurityOpt     []string            `json:"SecurityOpt,omitempty"`
}

type DeviceMapping struct {
	PathOnHost        string `json:"PathOnHost"`
	PathInContainer   string `json:"PathInContainer"`
	CgroupPermissions string `json:"CgroupPermissions"`
}

type PortBinding struct {
	HostIP   string `json:"HostIp"`
	HostPort string `json:"HostPort"`
}

type RestartPolicy struct {
	Name string `json:"Name"`
}

type CreateContainerResponse struct {
	ID       string   `json:"Id"`
	Warnings []string `json:"Warnings"`
}

func (c *Client) doJSON(ctx context.Context, method, path string, body any, out any) (int, error) {
	var rdr io.Reader
	if body != nil {
		b, err := json.Marshal(body)
		if err != nil {
			return 0, err
		}
		rdr = bytes.NewReader(b)
	}
	req, err := http.NewRequestWithContext(ctx, method, strings.TrimRight(c.BaseURL, "/")+path, rdr)
	if err != nil {
		return 0, err
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := c.HTTP.Do(req)
	if err != nil {
		return 0, err
	}
	defer resp.Body.Close()

	data, err := io.ReadAll(io.LimitReader(resp.Body, 4*1024*1024))
	if err != nil {
		return resp.StatusCode, err
	}
	if resp.StatusCode >= 400 {
		return resp.StatusCode, fmt.Errorf("docker api %s %s failed (%d): %s", method, path, resp.StatusCode, strings.TrimSpace(string(data)))
	}
	if out != nil && len(data) > 0 {
		if err := json.Unmarshal(data, out); err != nil {
			return resp.StatusCode, err
		}
	}
	return resp.StatusCode, nil
}

func (c *Client) Version(ctx context.Context) (VersionInfo, error) {
	var v VersionInfo
	_, err := c.doJSON(ctx, http.MethodGet, "/version", nil, &v)
	return v, err
}

func (c *Client) ListManagedContainers(ctx context.Context, labels map[string]string) ([]ContainerSummary, error) {
	filters := map[string][]string{"label": {}}
	for k, v := range labels {
		filters["label"] = append(filters["label"], fmt.Sprintf("%s=%s", k, v))
	}
	fb, _ := json.Marshal(filters)
	path := "/containers/json?all=true&filters=" + url.QueryEscape(string(fb))
	var list []ContainerSummary
	_, err := c.doJSON(ctx, http.MethodGet, path, nil, &list)
	return list, err
}

func (c *Client) InspectContainer(ctx context.Context, nameOrID string) (*ContainerInspect, int, error) {
	var out ContainerInspect
	code, err := c.doJSON(ctx, http.MethodGet, "/containers/"+url.PathEscape(nameOrID)+"/json", nil, &out)
	if err != nil {
		return nil, code, err
	}
	return &out, code, nil
}

func (c *Client) CreateContainer(ctx context.Context, name string, req CreateContainerRequest) (CreateContainerResponse, error) {
	var out CreateContainerResponse
	_, err := c.doJSON(ctx, http.MethodPost, "/containers/create?name="+url.QueryEscape(name), req, &out)
	return out, err
}

func (c *Client) PullImage(ctx context.Context, image string) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, strings.TrimRight(c.BaseURL, "/")+"/images/create?fromImage="+url.QueryEscape(image), nil)
	if err != nil {
		return err
	}
	pullClient := &http.Client{
		Transport: c.HTTP.Transport,
		Timeout:   5 * time.Minute,
	}
	resp, err := pullClient.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	_, _ = io.Copy(io.Discard, resp.Body)
	if resp.StatusCode >= 400 {
		return fmt.Errorf("docker pull %s failed (%d)", image, resp.StatusCode)
	}
	return nil
}

func (c *Client) StartContainer(ctx context.Context, nameOrID string) error {
	_, err := c.doJSON(ctx, http.MethodPost, "/containers/"+url.PathEscape(nameOrID)+"/start", nil, nil)
	return err
}

func (c *Client) StopContainer(ctx context.Context, nameOrID string, timeoutSec int) error {
	_, err := c.doJSON(ctx, http.MethodPost, fmt.Sprintf("/containers/%s/stop?t=%d", url.PathEscape(nameOrID), timeoutSec), nil, nil)
	return err
}

func (c *Client) RestartContainer(ctx context.Context, nameOrID string, timeoutSec int) error {
	_, err := c.doJSON(ctx, http.MethodPost, fmt.Sprintf("/containers/%s/restart?t=%d", url.PathEscape(nameOrID), timeoutSec), nil, nil)
	return err
}

func (c *Client) RemoveContainer(ctx context.Context, nameOrID string, force bool, removeVolumes bool) error {
	path := fmt.Sprintf("/containers/%s?force=%t&v=%t", url.PathEscape(nameOrID), force, removeVolumes)
	_, err := c.doJSON(ctx, http.MethodDelete, path, nil, nil)
	return err
}

func (c *Client) RemoveVolume(ctx context.Context, volumeName string, force bool) error {
	path := fmt.Sprintf("/volumes/%s?force=%t", url.PathEscape(volumeName), force)
	_, err := c.doJSON(ctx, http.MethodDelete, path, nil, nil)
	return err
}

func (c *Client) ExecRun(ctx context.Context, nameOrID string, cmd []string) (string, int, error) {
	createBody := map[string]any{
		"AttachStdout": true,
		"AttachStderr": true,
		"Cmd":          cmd,
	}
	var created struct {
		ID string `json:"Id"`
	}
	if _, err := c.doJSON(ctx, http.MethodPost, "/containers/"+url.PathEscape(nameOrID)+"/exec", createBody, &created); err != nil {
		return "", -1, err
	}
	startBody := map[string]any{"Detach": false, "Tty": false}
	reqBytes, _ := json.Marshal(startBody)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, strings.TrimRight(c.BaseURL, "/")+"/exec/"+url.PathEscape(created.ID)+"/start", bytes.NewReader(reqBytes))
	if err != nil {
		return "", -1, err
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := c.HTTP.Do(req)
	if err != nil {
		return "", -1, err
	}
	defer resp.Body.Close()
	outBytes, _ := io.ReadAll(io.LimitReader(resp.Body, 1024*1024))

	var inspect struct {
		ExitCode int `json:"ExitCode"`
	}
	_, _ = c.doJSON(ctx, http.MethodGet, "/exec/"+url.PathEscape(created.ID)+"/json", nil, &inspect)
	return string(outBytes), inspect.ExitCode, nil
}
