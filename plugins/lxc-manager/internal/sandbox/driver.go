package sandbox

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os/exec"
	"strings"

	"lwt/lxc-manager/internal/driver"
	"lwt/lxc-manager/internal/engine"
	"lwt/lxc-manager/internal/incus"
)

// CommandRunner abstracts sbx CLI invocation for testability.
type CommandRunner func(ctx context.Context, binary string, args ...string) (stdout string, stderr string, exitCode int, err error)

func defaultRunner(ctx context.Context, binary string, args ...string) (string, string, int, error) {
	cmd := exec.CommandContext(ctx, binary, args...)
	var outBuf, errBuf bytes.Buffer
	cmd.Stdout = &outBuf
	cmd.Stderr = &errBuf
	err := cmd.Run()
	code := 0
	if err != nil {
		var exitErr *exec.ExitError
		if errors.As(err, &exitErr) {
			code = exitErr.ExitCode()
		} else {
			code = -1
		}
	}
	return outBuf.String(), errBuf.String(), code, err
}

// DockerSbxDriver implements driver.ILxcEngineDriver backed by Docker Sandboxes (sbx microVM CLI).
type DockerSbxDriver struct {
	Binary string
	Runner CommandRunner
	Lookup func(file string) (string, error)
}

// NewDockerSbxDriver creates a DockerSbxDriver with safe defaults.
func NewDockerSbxDriver() *DockerSbxDriver {
	return &DockerSbxDriver{
		Binary: "sbx",
		Runner: defaultRunner,
		Lookup: exec.LookPath,
	}
}

func (d *DockerSbxDriver) Name() string {
	return "Docker Sandboxes (microVM)"
}

func (d *DockerSbxDriver) Capabilities(_ context.Context) driver.EngineCapabilities {
	return driver.EngineCapabilities{
		SupportsVM:                  true,
		SupportsVNC:                 false,
		SupportsWebSocketTerminal:   false,
		SupportsExec:                true,
		SupportsHotSnapshot:         false,
		SupportsHardwareHotTune:     false,
		SupportsStorageProjectQuota: false,
		SupportsNativePortForward:   false,
		SupportsExportImport:        false,
	}
}

func (d *DockerSbxDriver) run(ctx context.Context, args ...string) (string, string, int, error) {
	bin := d.Binary
	if bin == "" {
		bin = "sbx"
	}
	runner := d.Runner
	if runner == nil {
		runner = defaultRunner
	}
	return runner(ctx, bin, args...)
}

func (d *DockerSbxDriver) Probe(ctx context.Context) incus.Capability {
	lookup := d.Lookup
	if lookup == nil {
		lookup = exec.LookPath
	}
	bin := d.Binary
	if bin == "" {
		bin = "sbx"
	}
	if _, err := lookup(bin); err != nil {
		return incus.Capability{
			Status: incus.RequiresSetup,
			Reason: "sbx CLI not installed on host; install Docker Sandboxes to enable microVM backend",
		}
	}
	out, _, code, err := d.run(ctx, "version")
	if err != nil || code != 0 {
		return incus.Capability{
			Status: incus.RequiresSetup,
			Reason: "sbx CLI found but daemon/runtime not ready",
		}
	}
	return incus.Capability{
		Status:  incus.Ready,
		Version: strings.TrimSpace(out),
	}
}

func (d *DockerSbxDriver) Discover(ctx context.Context) (incus.Discovery, error) {
	out, _, code, err := d.run(ctx, "ls", "--json")
	if err != nil || code != 0 {
		return incus.Discovery{}, fmt.Errorf("sbx ls failed: %w", err)
	}
	var raw []struct {
		Name   string `json:"name"`
		Status string `json:"status"`
	}
	if strings.TrimSpace(out) != "" {
		_ = json.Unmarshal([]byte(out), &raw)
	}
	instances := make([]incus.InstanceInfo, 0, len(raw))
	for _, item := range raw {
		if !strings.HasPrefix(item.Name, "lwt-sbx-") {
			continue
		}
		st := "Stopped"
		if strings.EqualFold(item.Status, "running") {
			st = "Running"
		}
		instances = append(instances, incus.InstanceInfo{
			Name:   strings.TrimPrefix(item.Name, "lwt-sbx-"),
			Status: st,
		})
	}
	return incus.Discovery{
		Instances: instances,
	}, nil
}

func (d *DockerSbxDriver) SampleResources(_ context.Context, _ string) (incus.ResourceSample, error) {
	return incus.ResourceSample{}, nil
}

// Preflight validates Docker Sandboxes (sbx) availability and instance uniqueness.
func (d *DockerSbxDriver) Preflight(ctx context.Context, s incus.InstanceSpec, disc incus.Discovery) incus.PreflightResult {
	reasons := make([]string, 0)
	if err := engine.ValidateName(s.Name); err != nil {
		reasons = append(reasons, err.Error())
	}
	if cap := d.Probe(ctx); cap.Status != incus.Ready {
		reasons = append(reasons, cap.Reason)
	}
	for _, inst := range disc.Instances {
		if inst.Name == s.Name {
			reasons = append(reasons, "instance name already exists")
			break
		}
	}
	return incus.PreflightResult{
		Allowed: len(reasons) == 0,
		Reasons: reasons,
	}
}

func (d *DockerSbxDriver) CreateOwned(ctx context.Context, s incus.InstanceSpec, _ string) (string, error) {
	if err := engine.ValidateName(s.Name); err != nil {
		return "", err
	}
	agent := "shell"
	if strings.HasPrefix(s.ImageFingerprint, "sbx:") {
		if a := strings.TrimPrefix(s.ImageFingerprint, "sbx:"); a != "" {
			agent = a
		}
	}
	args := []string{"create", "--name", "lwt-sbx-" + s.Name}
	if s.CPU > 0 {
		args = append(args, "--cpus", fmt.Sprintf("%d", s.CPU))
	}
	if s.MemoryMiB >= 512 {
		args = append(args, "--memory", fmt.Sprintf("%dm", s.MemoryMiB))
	}
	args = append(args, agent)
	_, stderr, code, err := d.run(ctx, args...)
	if err != nil || code != 0 {
		return "", fmt.Errorf("sbx create failed (%d): %s", code, strings.TrimSpace(stderr))
	}
	return "sbx-op-created-" + s.Name, nil
}

func (d *DockerSbxDriver) ChangeState(ctx context.Context, name, action string) (string, error) {
	if err := engine.ValidateName(name); err != nil {
		return "", err
	}
	var subcmd string
	switch strings.ToLower(action) {
	case "start":
		subcmd = "start"
	case "stop":
		subcmd = "stop"
	case "restart":
		subcmd = "restart"
	default:
		return "", fmt.Errorf("unsupported sbx action %q", action)
	}
	_, stderr, code, err := d.run(ctx, subcmd, "lwt-sbx-"+name)
	if err != nil || code != 0 {
		return "", fmt.Errorf("sbx %s failed (%d): %s", subcmd, code, strings.TrimSpace(stderr))
	}
	return "sbx-op-done-" + subcmd, nil
}

func (d *DockerSbxDriver) InstanceState(ctx context.Context, name string) (string, error) {
	disc, err := d.Discover(ctx)
	if err != nil {
		return "", err
	}
	for _, inst := range disc.Instances {
		if inst.Name == name {
			return inst.Status, nil
		}
	}
	return "", fmt.Errorf("sandbox %q not found", name)
}

func (d *DockerSbxDriver) VerifyCreated(ctx context.Context, name, _ string, _ incus.InstanceSpec) (bool, error) {
	_, err := d.InstanceState(ctx, name)
	return err == nil, nil
}

func (d *DockerSbxDriver) IsRunning(ctx context.Context, name string) (bool, error) {
	st, err := d.InstanceState(ctx, name)
	if err != nil {
		return false, err
	}
	return st == "Running", nil
}

func (d *DockerSbxDriver) Operation(_ context.Context, op string) (string, error) {
	if strings.HasPrefix(op, "sbx-op-") {
		return string(incus.OperationSuccess), nil
	}
	return "failure", fmt.Errorf("unknown sbx operation %q", op)
}

func (d *DockerSbxDriver) GetHostInterfaces(_ context.Context) ([]driver.HostNicInfo, error) {
	return []driver.HostNicInfo{}, nil
}

func (d *DockerSbxDriver) UpdateHardwareLimits(_ context.Context, _ string, _ driver.HardwareLimitsSpec) error {
	return errors.New("docker-sbx does not support live hardware hot-tune")
}

func (d *DockerSbxDriver) DeleteInstance(ctx context.Context, name string, _ bool) error {
	if err := engine.ValidateName(name); err != nil {
		return err
	}
	_, stderr, code, err := d.run(ctx, "rm", "--force", "lwt-sbx-"+name)
	if err != nil || code != 0 {
		return fmt.Errorf("sbx rm failed (%d): %s", code, strings.TrimSpace(stderr))
	}
	return nil
}

func (d *DockerSbxDriver) Exec(ctx context.Context, name string, cmd []string) (string, string, int, error) {
	if err := engine.ValidateName(name); err != nil {
		return "", "", -1, err
	}
	args := append([]string{"exec", "lwt-sbx-" + name, "--"}, cmd...)
	return d.run(ctx, args...)
}

func (d *DockerSbxDriver) ExportInstance(_ context.Context, _ string, _ io.Writer, _ driver.ExportOptions) error {
	return errors.New("docker-sbx does not support archive export")
}

func (d *DockerSbxDriver) ImportInstance(_ context.Context, _ driver.ImportRequest, _ io.Reader) (*incus.InstanceInfo, error) {
	return nil, errors.New("docker-sbx does not support archive import")
}

func (d *DockerSbxDriver) GetStoragePools(_ context.Context) ([]driver.StoragePoolInfo, error) {
	return []driver.StoragePoolInfo{}, nil
}

var _ driver.ILxcEngineDriver = (*DockerSbxDriver)(nil)
