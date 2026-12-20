//go:build !linux

package rawsock

import (
	"context"
	"time"

	"linuxwebtool.local/net-doctor/internal/model"
)

func ICMPPing(_ context.Context, target string, _ int, _ time.Duration) model.ICMPResult {
	return model.ICMPResult{Target: target, LossPercent: 100, Error: "raw socket probes require Linux"}
}

func ProbePMTU(_ context.Context, target string, _ time.Duration) model.PMTUResult {
	return model.PMTUResult{Target: target, Error: "PMTU probe requires Linux"}
}

func Traceroute(_ context.Context, target string, _ int, _ time.Duration) model.TraceResult {
	return model.TraceResult{Target: target, Error: "traceroute requires Linux"}
}

func CollectHostL2(_ context.Context, _ model.PrivilegedOptions, mode string) model.PrivilegedReport {
	return model.PrivilegedReport{Mode: mode, CollectedAt: time.Now()}
}
