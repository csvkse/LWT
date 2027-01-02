package docker

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"lwt/lxc-manager/internal/driver"
	"lwt/lxc-manager/internal/engine"
	"lwt/lxc-manager/internal/incus"
)

func TestDockerVMDriver_SecurityRedline_OwnershipMismatchBlocksMutation(t *testing.T) {
	mutated := false
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/json") {
			// Return a foreign container WITHOUT lwt.managed=true
			_ = json.NewEncoder(w).Encode(map[string]any{
				"Id":   "foreign-123",
				"Name": "/lwt-vm-prod-db",
				"Config": map[string]any{
					"Labels": map[string]string{"app": "postgres"},
				},
			})
			return
		}
		mutated = true
		w.WriteHeader(http.StatusOK)
	}))
	defer srv.Close()

	drv := NewDockerVMDriver(&Client{HTTP: srv.Client(), BaseURL: srv.URL})
	drv.CheckKVM = func() (bool, string) { return true, "" }

	if err := drv.DeleteInstance(context.Background(), "prod-db", true); !errors.Is(err, driver.ErrOwnershipMismatch) {
		t.Fatalf("expected ErrOwnershipMismatch on DeleteInstance, got %v", err)
	}
	if _, err := drv.ChangeState(context.Background(), "prod-db", "stop"); !errors.Is(err, driver.ErrOwnershipMismatch) {
		t.Fatalf("expected ErrOwnershipMismatch on ChangeState, got %v", err)
	}
	if _, _, _, err := drv.Exec(context.Background(), "prod-db", []string{"id"}); !errors.Is(err, driver.ErrOwnershipMismatch) {
		t.Fatalf("expected ErrOwnershipMismatch on Exec, got %v", err)
	}
	if mutated {
		t.Fatalf("SECURITY REDLINE VIOLATION: mutating Docker API call was issued for unmanaged container")
	}
}

func TestDockerVMDriver_CreateOwned_EnforcesNonPrivilegedAndLabels(t *testing.T) {
	var captured CreateContainerRequest
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodPost && strings.HasPrefix(r.URL.Path, "/containers/create") {
			if err := json.NewDecoder(r.Body).Decode(&captured); err != nil {
				t.Errorf("decode create body: %v", err)
			}
			_ = json.NewEncoder(w).Encode(CreateContainerResponse{ID: "cid-abc"})
			return
		}
		w.WriteHeader(http.StatusNotFound)
	}))
	defer srv.Close()

	drv := NewDockerVMDriver(&Client{HTTP: srv.Client(), BaseURL: srv.URL})
	drv.CheckKVM = func() (bool, string) { return true, "" }

	op, err := drv.CreateOwned(context.Background(), incus.InstanceSpec{
		Name:      "dev-vm",
		CPU:       2,
		MemoryMiB: 2048,
		DiskGiB:   20,
		Network:   "host", // attempt to inject host network must be neutralized
	}, "job-999")
	if err != nil {
		t.Fatalf("CreateOwned failed: %v", err)
	}
	if !strings.HasPrefix(op, "docker-op-") {
		t.Fatalf("unexpected op %q", op)
	}
	if captured.HostConfig.Privileged {
		t.Fatalf("Privileged must be false")
	}
	if captured.HostConfig.NetworkMode == "host" {
		t.Fatalf("NetworkMode must not be host")
	}
	if captured.HostConfig.PidMode == "host" {
		t.Fatalf("PidMode must not be host")
	}
	if captured.HostConfig.NanoCpus != 2_000_000_000 {
		t.Fatalf("expected NanoCpus=2e9, got %d", captured.HostConfig.NanoCpus)
	}
	if captured.HostConfig.Memory != int64(2048+512)*1024*1024 {
		t.Fatalf("expected Memory=2560MiB, got %d", captured.HostConfig.Memory)
	}
	for _, k := range []string{LabelManaged, LabelPlugin, LabelDriver, LabelJob, LabelInstance, LabelIsolation} {
		if captured.Labels[k] == "" {
			t.Fatalf("missing required ownership label %q", k)
		}
	}
}

func TestDockerVMDriver_ValidateSpec_RejectsSSRFAndBadISO(t *testing.T) {
	drv := NewDockerVMDriver(nil)
	drv.CheckKVM = func() (bool, string) { return true, "" }

	badSpecs := []engine.Spec{
		{Name: "vm1", CPU: 2, MemoryMiB: 2048, DiskGiB: 20, ISOURL: "http://127.0.0.1/a.iso"},
		{Name: "vm1", CPU: 2, MemoryMiB: 2048, DiskGiB: 20, ISOURL: "file:///etc/passwd"},
		{Name: "vm1", CPU: 2, MemoryMiB: 2048, DiskGiB: 20, ISOURL: "https://169.254.169.254/latest/meta-data"},
		{Name: "vm1", CPU: 2, MemoryMiB: 512, DiskGiB: 20},
		{Name: "vm1", CPU: 2, MemoryMiB: 2048, DiskGiB: 20, OSFlavor: "win11"},
	}
	for i, sp := range badSpecs {
		if err := drv.ValidateSpec(sp); err == nil {
			t.Fatalf("case %d: expected ValidateSpec to reject %+v", i, sp)
		}
	}
}

func TestDockerVMDriver_KVMUnavailableDegradesToRequiresSetup(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.URL.Path == "/version":
			_ = json.NewEncoder(w).Encode(VersionInfo{Version: "27.5.1"})
		case strings.HasPrefix(r.URL.Path, "/containers/json"):
			_ = json.NewEncoder(w).Encode([]ContainerSummary{})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	drv := NewDockerVMDriver(&Client{HTTP: srv.Client(), BaseURL: srv.URL})
	drv.CheckKVM = func() (bool, string) { return false, "/dev/kvm not found" }

	cap := drv.Probe(context.Background())
	if cap.Status != incus.RequiresSetup {
		t.Fatalf("expected RequiresSetup when KVM missing, got %v", cap.Status)
	}
	if _, err := drv.Discover(context.Background()); err != nil {
		t.Fatalf("Discover should still work when KVM missing, got %v", err)
	}
}

func TestValidateTarPath_RejectsTraversal(t *testing.T) {
	bad := []string{"../etc/passwd", "/etc/shadow", "a/../../secret", ".."}
	for _, p := range bad {
		if err := ValidateTarPath(p); err == nil {
			t.Fatalf("expected ValidateTarPath to reject %q", p)
		}
	}
	good := []string{"manifest.json", "storage/disk.img"}
	for _, p := range good {
		if err := ValidateTarPath(p); err != nil {
			t.Fatalf("expected ValidateTarPath to accept %q, got %v", p, err)
		}
	}
}

func TestDockerVMDriver_ListOrphans(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasPrefix(r.URL.Path, "/containers/json") {
			_ = json.NewEncoder(w).Encode([]ContainerSummary{
				{
					ID: "c1", Names: []string{"/lwt-vm-active"}, State: "running",
					Labels: map[string]string{
						LabelManaged: "true", LabelPlugin: "lxc-manager", LabelDriver: "docker-vm",
						LabelJob: "job-known", LabelInstance: "active",
					},
				},
				{
					ID: "c2", Names: []string{"/lwt-vm-lost"}, State: "exited",
					Labels: map[string]string{
						LabelManaged: "true", LabelPlugin: "lxc-manager", LabelDriver: "docker-vm",
						LabelJob: "job-orphan", LabelInstance: "lost",
					},
				},
			})
			return
		}
		w.WriteHeader(http.StatusNotFound)
	}))
	defer srv.Close()

	drv := NewDockerVMDriver(&Client{HTTP: srv.Client(), BaseURL: srv.URL})
	orphans, err := drv.ListOrphans(context.Background(), map[string]bool{"job-known": true})
	if err != nil {
		t.Fatalf("ListOrphans failed: %v", err)
	}
	if len(orphans) != 1 || orphans[0].Name != "lost" {
		t.Fatalf("expected 1 orphan 'lost', got %+v", orphans)
	}
}
