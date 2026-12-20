package capabilities

import (
	"bufio"
	"context"
	"os"
	"os/exec"
	"runtime"
	"strings"
	"sync"
	"syscall"
	"time"

	"linuxwebtool.local/system-cleaner/internal/dockerclient"
	"linuxwebtool.local/system-cleaner/internal/model"
)

// Detector inspects filesystem topology, container PID isolation, Docker socket, and writable reference mounts.
type Detector struct {
	mu           sync.RWMutex
	cached       *model.CapabilityReport
	lastDetected time.Time
	ttl          time.Duration
	dockerClient *dockerclient.Client
	notifyReady  func() bool
}

// NewDetector creates a Detector with a short cache TTL.
func NewDetector(dc *dockerclient.Client, notifyReady func() bool) *Detector {
	return &Detector{
		ttl:          10 * time.Second,
		dockerClient: dc,
		notifyReady:  notifyReady,
	}
}

// Detect returns a cached or freshly probed CapabilityReport.
func (d *Detector) Detect(force bool) model.CapabilityReport {
	if !force {
		d.mu.RLock()
		if d.cached != nil && time.Since(d.lastDetected) < d.ttl {
			rep := *d.cached
			d.mu.RUnlock()
			return rep
		}
		d.mu.RUnlock()
	}
	d.mu.Lock()
	defer d.mu.Unlock()
	if !force && d.cached != nil && time.Since(d.lastDetected) < d.ttl {
		return *d.cached
	}
	rep := d.performDetection()
	d.cached = &rep
	d.lastDetected = time.Now()
	return rep
}

func (d *Detector) performDetection() model.CapabilityReport {
	rep := model.CapabilityReport{
		OS:        runtime.GOOS,
		Arch:      runtime.GOARCH,
		GoVersion: runtime.Version(),
		HostInspectCommands: []string{
			"docker system df -v",
			"du -h --max-depth=1 -x / /var /var/lib/docker 2>/dev/null | sort -hr",
			"journalctl --disk-usage",
		},
		DetectedAt: time.Now(),
	}
	if d.notifyReady != nil {
		rep.NotifyConfigured = d.notifyReady()
	}
	if runtime.GOOS == "linux" {
		rep.IsContainer = detectContainer()
		_, err := exec.LookPath("nsenter")
		rep.HasNsenter = err == nil
		rep.SharesHostPID = detectSharesHostPID(rep.IsContainer)
		if !rep.IsContainer || rep.SharesHostPID {
			rep.ViewScope = "host"
			rep.ViewScopeNote = "当前具备宿主视图，可直接看到根盘主要占用。"
		} else {
			rep.ViewScope = "container_isolated"
			rep.ViewScopeNote = "当前为独立 PID 命名空间容器视图：只能扫描容器内已挂载目录；未挂载的宿主机数据（如 /var/lib/docker）需结合 Docker API 或在宿主机排查。"
		}
		mounts := readMounts()
		for _, m := range mounts {
			switch m.Kind {
			case "local":
				rep.LocalMounts = append(rep.LocalMounts, m)
				if m.MountPoint == "/" {
					copyM := m
					rep.RootMount = &copyM
				}
			case "network":
				if !m.ReadOnly && m.AvailBytes > 0 {
					rep.GuideTargetMounts = append(rep.GuideTargetMounts, m)
				}
			}
		}
	}

	if d.dockerClient != nil {
		rep.DockerSocketPath = d.dockerClient.SocketPath()
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		ver, ok, err := d.dockerClient.PingVersion(ctx)
		rep.DockerReachable = ok
		rep.DockerVersion = ver
		if err != nil {
			rep.DockerError = err.Error()
		}
	}
	return rep
}

func detectContainer() bool {
	if _, err := os.Stat("/.dockerenv"); err == nil {
		return true
	}
	if _, err := os.Stat("/run/.containerenv"); err == nil {
		return true
	}
	data, err := os.ReadFile("/proc/1/cgroup")
	if err != nil {
		return false
	}
	s := string(data)
	return strings.Contains(s, "docker") || strings.Contains(s, "containerd") || strings.Contains(s, "kubepods") || strings.Contains(s, "lxc")
}

// detectSharesHostPID avoids the false positive of checking only os.Stat("/proc/1/ns/mnt").
func detectSharesHostPID(inContainer bool) bool {
	if !inContainer {
		return true
	}
	// Check PID 1 comm: in a host PID namespace, PID 1 is typically systemd/init/supervisord-like host init,
	// not a container app entrypoint or tini/docker-init.
	commBytes, err := os.ReadFile("/proc/1/comm")
	if err != nil {
		return false
	}
	comm := strings.TrimSpace(string(commBytes))
	if comm != "systemd" && comm != "init" {
		return false
	}
	// Additional heuristic: check /proc/self/status NSpid depth; if nested inside a container PID ns,
	// lines usually have multiple PIDs or PID 1 won't expose host init environment.
	if st, err := os.Stat("/proc/1/ns/mnt"); err == nil {
		if selfSt, err2 := os.Stat("/proc/self/ns/mnt"); err2 == nil {
			var p1, ps syscall.Stat_t
			if sys1, ok1 := st.Sys().(*syscall.Stat_t); ok1 {
				p1 = *sys1
			}
			if sys2, ok2 := selfSt.Sys().(*syscall.Stat_t); ok2 {
				ps = *sys2
			}
			// If PID 1 mount ns differs from self mount ns AND PID 1 is systemd/init, likely host PID ns.
			if p1.Ino != 0 && ps.Ino != 0 && p1.Ino != ps.Ino {
				return true
			}
		}
	}
	return false
}

func readMounts() []model.MountInfo {
	f, err := os.Open("/proc/self/mountinfo")
	if err != nil {
		return nil
	}
	defer f.Close()

	seen := make(map[string]bool)
	var out []model.MountInfo
	sc := bufio.NewScanner(f)
	for sc.Scan() {
		line := sc.Text()
		parts := strings.Split(line, " - ")
		if len(parts) != 2 {
			continue
		}
		left := strings.Fields(parts[0])
		right := strings.Fields(parts[1])
		if len(left) < 6 || len(right) < 2 {
			continue
		}
		mountPoint := unescapeMountPath(left[4])
		opts := left[5]
		fsType := right[0]
		source := right[1]
		if seen[mountPoint] {
			continue
		}
		seen[mountPoint] = true

		kind := classifyMount(fsType, mountPoint)
		if kind == "pseudo" {
			continue
		}
		var st syscall.Statfs_t
		if err := syscall.Statfs(mountPoint, &st); err != nil || st.Blocks == 0 {
			continue
		}
		total := st.Blocks * uint64(st.Bsize)
		free := st.Bfree * uint64(st.Bsize)
		avail := st.Bavail * uint64(st.Bsize)
		used := uint64(0)
		if total > free {
			used = total - free
		}
		usePct := 0
		if used+avail > 0 {
			usePct = int((used*100 + (used+avail)/2) / (used + avail))
		}
		inodePct := 0
		if st.Files > 0 && st.Files >= st.Ffree {
			inodePct = int(((st.Files - st.Ffree) * 100) / st.Files)
		}
		ro := false
		for _, o := range strings.Split(opts, ",") {
			if o == "ro" {
				ro = true
				break
			}
		}
		out = append(out, model.MountInfo{
			MountPoint: mountPoint,
			Source:     source,
			FSType:     fsType,
			Options:    opts,
			Kind:       kind,
			ReadOnly:   ro,
			TotalBytes: total,
			UsedBytes:  used,
			AvailBytes: avail,
			UsePercent: usePct,
			InodePct:   inodePct,
		})
	}
	return out
}

func classifyMount(fsType, mountPoint string) string {
	switch fsType {
	case "cifs", "smb", "smb3", "nfs", "nfs4", "fuse.sshfs", "fuse.rclone", "davfs", "glusterfs", "ceph":
		return "network"
	case "proc", "sysfs", "tmpfs", "devtmpfs", "devpts", "mqueue", "cgroup", "cgroup2", "shm", "securityfs", "pstore", "debugfs", "tracefs", "autofs", "hugetlbfs", "configfs", "fusectl":
		return "pseudo"
	}
	if strings.HasPrefix(mountPoint, "/etc/") && (mountPoint == "/etc/hosts" || mountPoint == "/etc/hostname" || mountPoint == "/etc/resolv.conf") {
		return "pseudo"
	}
	if mountPoint == "/run/docker.sock" {
		return "pseudo"
	}
	return "local"
}

func unescapeMountPath(s string) string {
	r := strings.NewReplacer(`\040`, " ", `\011`, "\t", `\012`, "\n", `\134`, `\`)
	return r.Replace(s)
}
