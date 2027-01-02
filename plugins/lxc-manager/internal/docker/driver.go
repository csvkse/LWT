package docker

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"os"
	"strconv"
	"strings"

	"lwt/lxc-manager/internal/driver"
	"lwt/lxc-manager/internal/engine"
	"lwt/lxc-manager/internal/incus"
)

const (
	LabelManaged   = "lwt.managed"
	LabelPlugin    = "lwt.plugin"
	LabelDriver    = "lwt.driver"
	LabelJob       = "lwt.job"
	LabelInstance  = "lwt.instance"
	LabelIsolation = "lwt.isolation"

	DefaultVMNetwork = "bridge"
	DefaultLinuxImg  = "qemux/qemu:latest"
	DefaultWinImg    = "dockurr/windows:latest"
)

// KVMChecker checks whether /dev/kvm is present and readable/writable.
type KVMChecker func() (available bool, reason string)

// DefaultKVMChecker probes /dev/kvm on the host/container filesystem.
func DefaultKVMChecker() (bool, string) {
	f, err := os.OpenFile("/dev/kvm", os.O_RDWR, 0)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return false, "/dev/kvm not found; host hardware virtualization (KVM) is unavailable"
		}
		if errors.Is(err, os.ErrPermission) {
			return false, "/dev/kvm permission denied; add container to kvm group or grant device access"
		}
		return false, fmt.Sprintf("/dev/kvm check failed: %v", err)
	}
	_ = f.Close()
	return true, ""
}

// DockerVMDriver implements driver.ILxcEngineDriver backed by Docker Engine + KVM/QEMU containers.
type DockerVMDriver struct {
	Client   *Client
	CheckKVM KVMChecker
	Network  string
}

// NewDockerVMDriver constructs a DockerVMDriver with safe defaults.
func NewDockerVMDriver(client *Client) *DockerVMDriver {
	return &DockerVMDriver{
		Client:   client,
		CheckKVM: DefaultKVMChecker,
		Network:  DefaultVMNetwork,
	}
}

func (d *DockerVMDriver) Name() string {
	return "Docker VM (KVM/QEMU)"
}

func (d *DockerVMDriver) Capabilities(_ context.Context) driver.EngineCapabilities {
	return driver.EngineCapabilities{
		SupportsVM:                  true,
		SupportsVNC:                 true,
		SupportsWebSocketTerminal:   false,
		SupportsExec:                true,
		SupportsHotSnapshot:         false,
		SupportsHardwareHotTune:     false,
		SupportsStorageProjectQuota: false,
		SupportsNativePortForward:   true,
		SupportsExportImport:        true,
	}
}

func (d *DockerVMDriver) Probe(ctx context.Context) incus.Capability {
	if d.Client == nil {
		return incus.Capability{Status: incus.Unknown, Reason: "docker client not configured"}
	}
	ver, err := d.Client.Version(ctx)
	if err != nil {
		return incus.Capability{Status: incus.Unknown, Reason: fmt.Sprintf("docker engine unreachable: %v", err)}
	}
	kvmOK, kvmReason := d.checkKVM()
	if !kvmOK {
		return incus.Capability{
			Status:  incus.RequiresSetup,
			Version: ver.Version,
			Reason:  kvmReason,
		}
	}
	return incus.Capability{
		Status:  incus.Ready,
		Version: ver.Version,
	}
}

func (d *DockerVMDriver) checkKVM() (bool, string) {
	if d.CheckKVM != nil {
		return d.CheckKVM()
	}
	return DefaultKVMChecker()
}

// ContainerName returns the deterministic Docker container name for a managed VM.
func ContainerName(instanceName string) string {
	return "lwt-vm-" + instanceName
}

// StorageVolumeName returns the dedicated named volume for a managed VM.
func StorageVolumeName(instanceName string) string {
	return "lwt-vm-" + instanceName + "-storage"
}

// ValidateSpec enforces Docker-VM specific security and resource rules.
func (d *DockerVMDriver) ValidateSpec(spec engine.Spec) error {
	if err := engine.ValidateName(spec.Name); err != nil {
		return err
	}
	if err := engine.ValidateISOURL(spec.ISOURL); err != nil {
		return err
	}
	if kvmOK, reason := d.checkKVM(); !kvmOK {
		return fmt.Errorf("kvm unavailable: %s", reason)
	}
	if spec.CPU < 1 || spec.CPU > 64 {
		return fmt.Errorf("cpu must be between 1 and 64, got %d", spec.CPU)
	}
	minMem := 1024
	minDisk := 10
	if strings.HasPrefix(strings.ToLower(spec.OSFlavor), "win") {
		minMem = 4096
		minDisk = 32
	}
	if spec.MemoryMiB < minMem {
		return fmt.Errorf("memoryMiB must be >= %d for %s VM, got %d", minMem, spec.OSFlavor, spec.MemoryMiB)
	}
	if spec.DiskGiB < minDisk {
		return fmt.Errorf("diskGiB must be >= %d for %s VM, got %d", minDisk, spec.OSFlavor, spec.DiskGiB)
	}
	return nil
}

func isOwnedContainer(labels map[string]string, expectedJob string) bool {
	if labels == nil {
		return false
	}
	if labels[LabelManaged] != "true" ||
		labels[LabelPlugin] != "lxc-manager" ||
		labels[LabelDriver] != string(engine.BackendDockerVM) {
		return false
	}
	if expectedJob != "" && labels[LabelJob] != expectedJob {
		return false
	}
	return true
}

func (d *DockerVMDriver) assertOwned(ctx context.Context, name string, expectedJob string) (*ContainerInspect, error) {
	inspect, _, err := d.Client.InspectContainer(ctx, ContainerName(name))
	if err != nil {
		return nil, err
	}
	if !isOwnedContainer(inspect.Config.Labels, expectedJob) {
		return nil, fmt.Errorf("%w: container %q missing required lwt ownership labels", driver.ErrOwnershipMismatch, ContainerName(name))
	}
	return inspect, nil
}

func (d *DockerVMDriver) Discover(ctx context.Context) (incus.Discovery, error) {
	containers, err := d.Client.ListManagedContainers(ctx, map[string]string{
		LabelManaged: "true",
		LabelPlugin:  "lxc-manager",
		LabelDriver:  string(engine.BackendDockerVM),
	})
	if err != nil {
		return incus.Discovery{}, err
	}
	instances := make([]incus.InstanceInfo, 0, len(containers))
	for _, c := range containers {
		if !isOwnedContainer(c.Labels, "") {
			continue
		}
		name := c.Labels[LabelInstance]
		if name == "" && len(c.Names) > 0 {
			name = strings.TrimPrefix(strings.TrimPrefix(c.Names[0], "/"), "lwt-vm-")
		}
		status := "Stopped"
		if strings.EqualFold(c.State, "running") {
			status = "Running"
		}
		instances = append(instances, incus.InstanceInfo{
			Name:   name,
			Status: status,
		})
	}
	return incus.Discovery{
		Instances: instances,
		Networks:  []incus.NetworkInfo{{Name: d.networkName(), Managed: true, Type: "bridge"}},
		Pools:     []incus.PoolInfo{{Name: "docker-volume", Driver: "local"}},
	}, nil
}

func (d *DockerVMDriver) networkName() string {
	if strings.TrimSpace(d.Network) != "" {
		return d.Network
	}
	return DefaultVMNetwork
}

func (d *DockerVMDriver) SampleResources(_ context.Context, _ string) (incus.ResourceSample, error) {
	return incus.ResourceSample{}, nil
}

// Preflight runs Docker-VM specific preflight checks (bypassing Incus hex fingerprint rules).
func (d *DockerVMDriver) Preflight(_ context.Context, s incus.InstanceSpec, disc incus.Discovery) incus.PreflightResult {
	reasons := make([]string, 0)
	spec := engine.Spec{
		Backend:   engine.BackendDockerVM,
		Isolation: engine.IsolationVM,
		Name:      s.Name,
		ImageRef:  s.ImageFingerprint,
		CPU:       s.CPU,
		MemoryMiB: s.MemoryMiB,
		DiskGiB:   s.DiskGiB,
		Network:   s.Network,
	}
	if err := d.ValidateSpec(spec); err != nil {
		reasons = append(reasons, err.Error())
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

func (d *DockerVMDriver) CreateOwned(ctx context.Context, s incus.InstanceSpec, jobID string) (string, error) {
	spec := engine.Spec{
		Backend:   engine.BackendDockerVM,
		Isolation: engine.IsolationVM,
		Name:      s.Name,
		ImageRef:  s.ImageFingerprint,
		CPU:       s.CPU,
		MemoryMiB: s.MemoryMiB,
		DiskGiB:   s.DiskGiB,
		Network:   s.Network,
	}
	if err := d.ValidateSpec(spec); err != nil {
		return "", err
	}

	image := DefaultLinuxImg
	if strings.Contains(s.ImageFingerprint, "/") || strings.Contains(s.ImageFingerprint, ":") {
		image = s.ImageFingerprint
	}
	netMode := d.networkName()
	if s.Network != "" && s.Network != "host" {
		netMode = s.Network
	}

	memLimitBytes := int64(s.MemoryMiB+512) * 1024 * 1024
	req := CreateContainerRequest{
		Image: image,
		Env: []string{
			"CPU_CORES=" + strconv.Itoa(s.CPU),
			fmt.Sprintf("RAM_SIZE=%dM", s.MemoryMiB),
			fmt.Sprintf("DISK_SIZE=%dG", s.DiskGiB),
		},
		Labels: map[string]string{
			LabelManaged:   "true",
			LabelPlugin:    "lxc-manager",
			LabelDriver:    string(engine.BackendDockerVM),
			LabelJob:       jobID,
			LabelInstance:  s.Name,
			LabelIsolation: string(engine.IsolationVM),
		},
		ExposedPorts: map[string]struct{}{
			"8006/tcp": {},
		},
		HostConfig: HostConfig{
			Privileged:  false, // Hard security redline: NEVER privileged
			NetworkMode: netMode,
			PidMode:     "", // Hard security redline: NEVER host PID
			NanoCpus:    int64(s.CPU) * 1_000_000_000,
			Memory:      memLimitBytes,
			Binds: []string{
				StorageVolumeName(s.Name) + ":/storage",
			},
			Devices: []DeviceMapping{
				{PathOnHost: "/dev/kvm", PathInContainer: "/dev/kvm", CgroupPermissions: "rwm"},
			},
			CapAdd: []string{"NET_ADMIN"},
			PortBindings: map[string][]PortBinding{
				"8006/tcp": {{HostIP: "127.0.0.1", HostPort: "0"}},
			},
			RestartPolicy: RestartPolicy{Name: "unless-stopped"},
		},
	}

	created, err := d.Client.CreateContainer(ctx, ContainerName(s.Name), req)
	if err != nil && strings.Contains(err.Error(), "(404)") {
		if pullErr := d.Client.PullImage(ctx, image); pullErr == nil {
			created, err = d.Client.CreateContainer(ctx, ContainerName(s.Name), req)
		}
	}
	if err != nil {
		return "", err
	}
	return "docker-op-" + created.ID, nil
}

func (d *DockerVMDriver) ChangeState(ctx context.Context, name, action string) (string, error) {
	if _, err := d.assertOwned(ctx, name, ""); err != nil {
		return "", err
	}
	cname := ContainerName(name)
	switch strings.ToLower(action) {
	case "start":
		if err := d.Client.StartContainer(ctx, cname); err != nil {
			return "", err
		}
	case "stop":
		if err := d.Client.StopContainer(ctx, cname, 30); err != nil {
			return "", err
		}
	case "restart":
		if err := d.Client.RestartContainer(ctx, cname, 30); err != nil {
			return "", err
		}
	default:
		return "", fmt.Errorf("unsupported action %q", action)
	}
	return "docker-op-done-" + action, nil
}

func (d *DockerVMDriver) InstanceState(ctx context.Context, name string) (string, error) {
	inspect, err := d.assertOwned(ctx, name, "")
	if err != nil {
		return "", err
	}
	if inspect.State.Running {
		return "Running", nil
	}
	return "Stopped", nil
}

func (d *DockerVMDriver) VerifyCreated(ctx context.Context, name, jobID string, _ incus.InstanceSpec) (bool, error) {
	inspect, err := d.assertOwned(ctx, name, jobID)
	if err != nil {
		if errors.Is(err, driver.ErrOwnershipMismatch) {
			return false, nil
		}
		return false, err
	}
	if inspect.HostConfig.Privileged || inspect.HostConfig.NetworkMode == "host" || inspect.HostConfig.PidMode == "host" {
		return false, nil
	}
	return true, nil
}

func (d *DockerVMDriver) IsRunning(ctx context.Context, name string) (bool, error) {
	inspect, err := d.assertOwned(ctx, name, "")
	if err != nil {
		return false, err
	}
	return inspect.State.Running, nil
}

func (d *DockerVMDriver) Operation(_ context.Context, op string) (string, error) {
	if strings.HasPrefix(op, "docker-op-") {
		return string(incus.OperationSuccess), nil
	}
	return "failure", fmt.Errorf("unknown docker operation %q", op)
}

func (d *DockerVMDriver) GetHostInterfaces(_ context.Context) ([]driver.HostNicInfo, error) {
	return []driver.HostNicInfo{}, nil
}

func (d *DockerVMDriver) UpdateHardwareLimits(_ context.Context, _ string, _ driver.HardwareLimitsSpec) error {
	return errors.New("docker-vm does not support live hardware hot-tune; recreate or restart with new spec")
}

func (d *DockerVMDriver) DeleteInstance(ctx context.Context, name string, force bool) error {
	if _, err := d.assertOwned(ctx, name, ""); err != nil {
		return err
	}
	if err := d.Client.RemoveContainer(ctx, ContainerName(name), force, true); err != nil {
		return err
	}
	_ = d.Client.RemoveVolume(ctx, StorageVolumeName(name), force)
	return nil
}

func (d *DockerVMDriver) Exec(ctx context.Context, name string, cmd []string) (string, string, int, error) {
	if _, err := d.assertOwned(ctx, name, ""); err != nil {
		return "", "", -1, err
	}
	out, code, err := d.Client.ExecRun(ctx, ContainerName(name), cmd)
	return out, "", code, err
}

func (d *DockerVMDriver) GetStoragePools(_ context.Context) ([]driver.StoragePoolInfo, error) {
	return []driver.StoragePoolInfo{
		{Name: "docker-volume", Driver: "local"},
	}, nil
}

// VNCTarget returns the loopback HTTP URL for the container's noVNC port (8006).
func (d *DockerVMDriver) VNCTarget(ctx context.Context, name string) (string, error) {
	inspect, err := d.assertOwned(ctx, name, "")
	if err != nil {
		return "", err
	}
	if !inspect.State.Running {
		return "", fmt.Errorf("vm %q is not running", name)
	}
	bindings := inspect.NetworkSettings.Ports["8006/tcp"]
	if len(bindings) > 0 && bindings[0].HostPort != "" {
		hostIP := bindings[0].HostIP
		if hostIP == "" || hostIP == "0.0.0.0" {
			hostIP = "127.0.0.1"
		}
		return fmt.Sprintf("http://%s:%s", hostIP, bindings[0].HostPort), nil
	}
	if inspect.NetworkSettings.IPAddress != "" {
		return fmt.Sprintf("http://%s:8006", inspect.NetworkSettings.IPAddress), nil
	}
	return "", fmt.Errorf("noVNC endpoint not ready for vm %q", name)
}

// Ensure DockerVMDriver implements both ILxcEngineDriver and VNCProvider.
var (
	_ driver.ILxcEngineDriver = (*DockerVMDriver)(nil)
	_ driver.VNCProvider      = (*DockerVMDriver)(nil)
	_                         = http.StatusOK
)
