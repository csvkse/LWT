package driver

import (
	"context"
	"errors"
	"testing"

	"lwt/lxc-manager/internal/engine"
	"lwt/lxc-manager/internal/incus"
)

func TestBackendRouter_LockedNoMockFallback(t *testing.T) {
	router := NewBackendRouter(RouterConfig{
		LockedBackend: engine.BackendDockerVM,
		AllowMock:     true,
	})
	router.Register(engine.BackendMock, NewMockDriver(), 99)
	router.ProbeAll(context.Background())

	if router.ActiveBackend() != engine.BackendDockerVM {
		t.Fatalf("expected locked backend %q, got %q", engine.BackendDockerVM, router.ActiveBackend())
	}
	if err := router.SelectBackend(engine.BackendMock); !errors.Is(err, ErrBackendLocked) {
		t.Fatalf("expected ErrBackendLocked, got %v", err)
	}
	if _, err := router.Discover(context.Background()); !errors.Is(err, ErrBackendUnavailable) {
		t.Fatalf("expected ErrBackendUnavailable for unregistered locked backend, got %v", err)
	}
}

func TestBackendRouter_NoSilentMockFallbackByDefault(t *testing.T) {
	router := NewBackendRouter(RouterConfig{
		AllowMock: false,
	})
	router.Register(engine.BackendMock, NewMockDriver(), 99)
	router.ProbeAll(context.Background())

	if router.ActiveBackend() == engine.BackendMock {
		t.Fatalf("mock backend must not be auto-selected when AllowMock is false")
	}
}

func TestBackendRouter_InstanceOwnerRouting(t *testing.T) {
	mockA := NewMockDriver()
	mockB := NewMockDriver()
	ctx := context.Background()

	_, err := mockA.CreateOwned(ctx, incus.InstanceSpec{Name: "incus-box", CPU: 1, MemoryMiB: 256, DiskGiB: 2}, "job-a")
	if err != nil {
		t.Fatalf("create on mockA failed: %v", err)
	}

	router := NewBackendRouter(RouterConfig{AllowMock: true})
	router.Register(engine.BackendIncus, mockA, 10)
	router.Register(engine.BackendDockerVM, mockB, 20)
	router.ProbeAll(ctx)

	// Discover on Incus populates ownership map
	if _, err := router.Discover(ctx); err != nil {
		t.Fatalf("discover failed: %v", err)
	}

	// Switch active view to Docker-VM
	if err := router.SelectBackend(engine.BackendDockerVM); err != nil {
		t.Fatalf("select docker-vm failed: %v", err)
	}

	// Operations on "incus-box" must still route to mockA (Incus), not mockB!
	st, err := router.InstanceState(ctx, "incus-box")
	if err != nil {
		t.Fatalf("expected owner-routed InstanceState to succeed, got %v", err)
	}
	if st == "" {
		t.Fatalf("expected non-empty state from owner driver")
	}
}
