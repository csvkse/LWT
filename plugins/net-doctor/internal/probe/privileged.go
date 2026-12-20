package probe

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"strings"
	"time"

	"linuxwebtool.local/net-doctor/internal/dockerprobe"
	"linuxwebtool.local/net-doctor/internal/model"
	"linuxwebtool.local/net-doctor/internal/rawsock"
)

// ErrPrivilegedUnavailable is returned when privileged probes are requested on a non-privileged environment.
var ErrPrivilegedUnavailable = errors.New("当前容器/环境不具备特权模式能力，拒绝执行特权探测")

// RunPrivileged executes A/B/C tier privileged diagnostics strictly gated by detected capabilities.
func (e *Engine) RunPrivileged(ctx context.Context, opts model.PrivilegedOptions) (model.PrivilegedReport, error) {
	caps := e.detector.Detect(true)
	if !caps.PrivilegedAvailable {
		return model.PrivilegedReport{}, ErrPrivilegedUnavailable
	}
	start := time.Now()
	timeoutSec := opts.TimeoutSec
	if timeoutSec <= 0 {
		timeoutSec = 4
	}
	if timeoutSec > 10 {
		timeoutSec = 10
	}
	opts.TimeoutSec = timeoutSec

	var rep model.PrivilegedReport
	var err error

	// Prefer Tier C (docker_ephemeral) when host L2 / host sysnet / storm sampling is requested on a bridge-only container.
	wantL2 := opts.IncludeARPSweep || opts.IncludeDHCP || opts.IncludeStorm || opts.IncludeSysNet
	if wantL2 && caps.HostNsReady {
		if caps.IsContainer {
			rep, err = runHostProbeViaNsenter(ctx, opts)
		} else {
			rep = rawsock.CollectHostL2(ctx, opts, "host_ns")
		}
		if err != nil {
			return model.PrivilegedReport{}, err
		}
	} else if wantL2 && caps.DockerHostProbeReady {
		exe, exeErr := os.Executable()
		if exeErr != nil {
			return model.PrivilegedReport{}, fmt.Errorf("locate net-doctor binary: %w", exeErr)
		}
		client := dockerprobe.NewClient(dockerprobe.DefaultSocketPath)
		// Run host probe via ephemeral minimal-privilege container (NET_RAW + NET_ADMIN, Privileged=false).
		rep, err = client.RunEphemeralHostProbe(ctx, caps.DockerProbeImage, exe, opts)
		if err != nil {
			return model.PrivilegedReport{}, err
		}
	} else if caps.RawSocketReady {
		// Tier A: container-local raw socket probes (ICMP / PMTU DF / Traceroute)
		rep = model.PrivilegedReport{
			Mode:        "raw_socket",
			CollectedAt: start,
			RawSocket:   runRawSocketOnly(ctx, opts),
		}
		if rep.RawSocket.PMTU != nil && rep.RawSocket.PMTU.PathMTU > 0 && rep.RawSocket.PMTU.PathMTU < 1492 {
			rep.Findings = append(rep.Findings, model.LanFinding{
				Severity: "warn",
				Code:     "pmtu_low",
				Title:    fmt.Sprintf("路径 MTU 偏低 (%d) -> %s", rep.RawSocket.PMTU.PathMTU, rep.RawSocket.PMTU.Target),
				Detail:   "小于常见以太网 1500 / PPPoE 1492，可能导致大包 TLS 握手分片或超时。",
			})
		}
	} else {
		return model.PrivilegedReport{}, ErrPrivilegedUnavailable
	}

	// Zero-container Docker network & container identity inventory (read-only).
	if opts.IncludeDocker && caps.DockerHostProbeReady {
		inv := dockerprobe.NewClient(dockerprobe.DefaultSocketPath).Inventory(ctx)
		rep.DockerInventory = &inv
		annotateDockerHosts(&rep)
	}

	// Apply trusted shared/bridge MAC allowlist (downgrades confirmed Wi-Fi repeaters from warn -> info).
	bl := e.store.GetBaseline()
	applyTrustedSharedMACs(&rep.Findings, bl.TrustedSharedMACs)
	if rep.HostLAN != nil {
		applyTrustedSharedMACs(&rep.HostLAN.Findings, bl.TrustedSharedMACs)
	}

	// Compare host gateway MAC against saved baseline & persist if first seen.
	if rep.HostLAN != nil && rep.HostLAN.DefaultGateway != "" && rep.HostLAN.GatewayMAC != "" {
		gwKey := "host:" + rep.HostLAN.DefaultGateway
		if prev, ok := bl.GatewayMACs[gwKey]; ok && prev != "" && !strings.EqualFold(prev, rep.HostLAN.GatewayMAC) {
			rep.Findings = append(rep.Findings, model.LanFinding{
				Severity: "critical",
				Code:     "host_gateway_mac_changed",
				Title:    fmt.Sprintf("宿主机网关 %s MAC 发生变化（疑似 ARP 欺骗）", rep.HostLAN.DefaultGateway),
				Detail:   fmt.Sprintf("基线 MAC: %s，当前 MAC: %s", prev, rep.HostLAN.GatewayMAC),
			})
		} else if !ok {
			_ = e.store.UpdateGatewayBaseline(gwKey, rep.HostLAN.GatewayMAC)
		}
	}

	rep.DurationMs = time.Since(start).Milliseconds()
	return rep, nil
}

func applyTrustedSharedMACs(findings *[]model.LanFinding, trusted map[string]string) {
	if findings == nil || len(trusted) == 0 {
		return
	}
	list := *findings
	for i := range list {
		f := &list[i]
		if f.Code != "duplicate_mac" && f.Code != "arp_sweep_duplicate_mac" {
			continue
		}
		for mac, note := range trusted {
			m := strings.ToLower(strings.TrimSpace(mac))
			if m != "" && strings.Contains(strings.ToLower(f.Title), m) {
				f.Severity = "info"
				f.Code = "trusted_shared_mac"
				label := m
				if note != "" {
					label = fmt.Sprintf("%s · %s", m, note)
				}
				f.Title = fmt.Sprintf("已信任的共享/桥接 MAC (%s)", label)
				break
			}
		}
	}
	*findings = list
}

func runRawSocketOnly(ctx context.Context, opts model.PrivilegedOptions) *model.RawSocketReport {
	raw := &model.RawSocketReport{}
	target := strings.TrimSpace(opts.PMTUTarget)
	if target == "" {
		target = "1.1.1.1"
	}
	traceTarget := strings.TrimSpace(opts.TraceTarget)
	if traceTarget == "" {
		traceTarget = target
	}
	if opts.IncludeICMP {
		r := rawsock.ICMPPing(ctx, target, 3, 1500*time.Millisecond)
		raw.ICMP = &r
	}
	if opts.IncludePMTU {
		r := rawsock.ProbePMTU(ctx, target, 1200*time.Millisecond)
		raw.PMTU = &r
	}
	if opts.IncludeTrace {
		r := rawsock.Traceroute(ctx, traceTarget, 16, 1200*time.Millisecond)
		raw.Trace = &r
	}
	return raw
}

func runHostProbeViaNsenter(ctx context.Context, opts model.PrivilegedOptions) (model.PrivilegedReport, error) {
	exe, err := os.Executable()
	if err != nil {
		return model.PrivilegedReport{}, err
	}
	optsBytes, _ := json.Marshal(opts)
	tctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	cmd := exec.CommandContext(tctx, "nsenter", "-t", "1", "-n", exe, "host-probe", "--opts", string(optsBytes))
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	out, err := cmd.Output()
	if err != nil {
		return model.PrivilegedReport{}, fmt.Errorf("nsenter host-probe failed: %w (%s)", err, strings.TrimSpace(stderr.String()))
	}
	var rep model.PrivilegedReport
	if err := json.Unmarshal(out, &rep); err != nil {
		return model.PrivilegedReport{}, fmt.Errorf("invalid host-probe JSON: %w", err)
	}
	rep.Mode = "host_ns"
	return rep, nil
}

func annotateDockerHosts(rep *model.PrivilegedReport) {
	if rep.DockerInventory == nil || len(rep.ActiveARPHosts) == 0 {
		return
	}
	dockerMACs := make(map[string]struct{})
	for _, c := range rep.DockerInventory.Containers {
		if c.MAC != "" {
			dockerMACs[strings.ToLower(c.MAC)] = struct{}{}
		}
	}
	for i := range rep.ActiveARPHosts {
		if _, ok := dockerMACs[strings.ToLower(rep.ActiveARPHosts[i].MAC)]; ok {
			rep.ActiveARPHosts[i].IsDocker = true
		}
	}
}
