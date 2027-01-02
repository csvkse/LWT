package sandbox

import (
	"context"
	"errors"
	"testing"

	"lwt/lxc-manager/internal/incus"
)

func TestDockerSbxDriver_ProbeMissingCLI(t *testing.T) {
	drv := NewDockerSbxDriver()
	drv.Lookup = func(string) (string, error) { return "", errors.New("not found") }

	cap := drv.Probe(context.Background())
	if cap.Status != incus.RequiresSetup {
		t.Fatalf("expected RequiresSetup when sbx missing, got %v", cap.Status)
	}
}

func TestDockerSbxDriver_ProbeAndDiscover(t *testing.T) {
	drv := NewDockerSbxDriver()
	drv.Lookup = func(string) (string, error) { return "/usr/local/bin/sbx", nil }
	drv.Runner = func(_ context.Context, _ string, args ...string) (string, string, int, error) {
		if len(args) > 0 && args[0] == "version" {
			return "sbx 0.4.0\n", "", 0, nil
		}
		if len(args) > 0 && args[0] == "ls" {
			return `[{"name":"lwt-sbx-agent1","status":"running"},{"name":"foreign-box","status":"running"}]`, "", 0, nil
		}
		return "", "", 0, nil
	}

	cap := drv.Probe(context.Background())
	if cap.Status != incus.Ready || cap.Version != "sbx 0.4.0" {
		t.Fatalf("unexpected probe: %+v", cap)
	}
	disc, err := drv.Discover(context.Background())
	if err != nil {
		t.Fatalf("Discover failed: %v", err)
	}
	if len(disc.Instances) != 1 || disc.Instances[0].Name != "agent1" {
		t.Fatalf("expected only lwt-sbx- prefixed instance, got %+v", disc.Instances)
	}
}
