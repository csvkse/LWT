package main

import (
	"context"
	"log"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"time"

	"lwt/lxc-manager/internal/docker"
	"lwt/lxc-manager/internal/driver"
	"lwt/lxc-manager/internal/engine"
	"lwt/lxc-manager/internal/evidence"
	"lwt/lxc-manager/internal/incus"
	"lwt/lxc-manager/internal/jobs"
	"lwt/lxc-manager/internal/network"
	"lwt/lxc-manager/internal/sandbox"
	"lwt/lxc-manager/internal/server"
	"lwt/lxc-manager/internal/terminal"
	"lwt/lxc-manager/internal/workflow"
)

func main() {
	secret := os.Getenv("LWT_INTERNAL_SECRET")
	if secret == "" {
		log.Fatal("platform internal secret required")
	}
	port, err := strconv.Atoi(os.Getenv("PORT"))
	if err != nil || port < 1 || port > 65535 {
		log.Fatal("valid allocated PORT required")
	}

	stateDir := os.Getenv("LWT_STATE_DIR")
	if stateDir == "" {
		stateDir = filepath.Join(os.TempDir(), "lwt-lxc-manager-state")
	}
	_ = os.MkdirAll(stateDir, 0755)

	// 1. Evidence Provider & Network Store & Terminal Manager
	evidenceProvider := evidence.DefaultHostEvidenceProvider()
	terminalManager := terminal.NewSessionManager()
	netStore, err := network.OpenStore(filepath.Join(stateDir, "network"))
	if err != nil {
		log.Printf("network store warning: %v", err)
	}

	// 2. Initialize Multi-Backend Router (Incus + Docker-VM + optional Mock)
	lockedBackend := engine.BackendID(os.Getenv("LXC_BACKEND"))
	if lockedBackend == "auto" {
		lockedBackend = ""
	}
	allowMock := os.Getenv("LXC_ALLOW_MOCK_FALLBACK") != "0"
	router := driver.NewBackendRouter(driver.RouterConfig{
		LockedBackend: lockedBackend,
		Order:         driver.ParseBackendOrder(os.Getenv("LXC_BACKEND_ORDER")),
		AllowMock:     allowMock,
	})

	connectionConfig := incus.ConnectionConfig{
		Endpoint:                os.Getenv("INCUS_ENDPOINT"),
		UnixSocket:              os.Getenv("INCUS_SOCKET"),
		Project:                 os.Getenv("INCUS_PROJECT"),
		ServerCAFile:            os.Getenv("INCUS_TLS_SERVER_CA_FILE"),
		ServerCertificateSHA256: os.Getenv("INCUS_TLS_SERVER_CERT_SHA256"),
		ClientCertificateFile:   os.Getenv("INCUS_TLS_CLIENT_CERT_FILE"),
		ClientKeyFile:           os.Getenv("INCUS_TLS_CLIENT_KEY_FILE"),
		RequestTimeout:          3 * time.Second,
	}
	if adapter, err := incus.NewConnection(connectionConfig); err == nil {
		router.Register(engine.BackendIncus, driver.NewIncusDriver(adapter), 10)
	} else {
		log.Printf("[LXC] Incus connection adapter skipped (%v)", err)
	}

	dockerClient := docker.NewUnixClient(os.Getenv("DOCKER_SOCKET"), 10*time.Second)
	router.Register(engine.BackendDockerSbx, sandbox.NewDockerSbxDriver(), 15)
	router.Register(engine.BackendDockerVM, docker.NewDockerVMDriver(dockerClient), 20)
	if allowMock {
		router.Register(engine.BackendMock, driver.NewMockDriver(), 99)
	}

	probeCtx, probeCancel := context.WithTimeout(context.Background(), 5*time.Second)
	router.ProbeAll(probeCtx)
	probeCancel()
	router.StartObserver(10 * time.Second)
	log.Printf("[LXC] BackendRouter initialized: active=%q locked=%t", router.ActiveBackend(), lockedBackend != "")

	var activeDriver driver.ILxcEngineDriver = router

	terminalManager.SetExecutor(activeDriver)

	probeFunc := func(ctx context.Context) incus.Capability {
		return activeDriver.Probe(ctx)
	}

	// 3. Setup Jobs Store and Workflow
	var flows []server.CreateFlow
	var manager server.ManagementFlow

	store, err := jobs.Open(filepath.Join(stateDir, "jobs"))
	if err != nil {
		log.Printf("[LXC] Task storage unavailable: %v", err)
	} else {
		creator := workflow.Creator{
			Store:   store,
			Create:  activeDriver.CreateOwned,
			Observe: func(ctx context.Context, op string) (incus.OperationStatus, error) {
				st, oerr := activeDriver.Operation(ctx, op)
				return incus.OperationStatus(st), oerr
			},
			Verify:  func(ctx context.Context, spec incus.InstanceSpec, jobID string) (bool, error) {
				return activeDriver.VerifyCreated(ctx, spec.Name, jobID, spec)
			},
			Running: activeDriver.IsRunning,
			Start: func(ctx context.Context, name string) (string, error) {
				return activeDriver.ChangeState(ctx, name, "start")
			},
			Check: func(ctx context.Context, spec incus.InstanceSpec) (incus.PreflightResult, error) {
				resources, derr := activeDriver.Discover(ctx)
				if derr != nil {
					return incus.PreflightResult{}, derr
				}
				if router.ActiveBackend() == engine.BackendDockerSbx {
					if drv, ok := router.DriverFor(engine.BackendDockerSbx); ok {
						if sbxDrv, ok := drv.(*sandbox.DockerSbxDriver); ok {
							return sbxDrv.Preflight(ctx, spec, resources), nil
						}
					}
				}
				if router.ActiveBackend() == engine.BackendDockerVM {
					if drv, ok := router.DriverFor(engine.BackendDockerVM); ok {
						if dvm, ok := drv.(*docker.DockerVMDriver); ok {
							return dvm.Preflight(ctx, spec, resources), nil
						}
					}
				}
				ev := evidenceProvider.CollectEvidence(ctx, spec.StoragePool, resources)
				return incus.Preflight(spec, resources, ev), nil
			},
		}
		flows = append(flows, creator)

		manager = workflow.Lifecycle{
			Store: store,
			Verify: func(ctx context.Context, spec incus.InstanceSpec, jobID string) (bool, error) {
				return activeDriver.VerifyCreated(ctx, spec.Name, jobID, spec)
			},
			Change: activeDriver.ChangeState,
			Observe: func(ctx context.Context, op string) (incus.OperationStatus, error) {
				st, oerr := activeDriver.Operation(ctx, op)
				return incus.OperationStatus(st), oerr
			},
			State: activeDriver.InstanceState,
		}
	}

	// 4. Build Server
	handler := server.NewServer(server.ServerOptions{
		Secret:     secret,
		Probe:      probeFunc,
		Discover:   activeDriver.Discover,
		Sample:     activeDriver.SampleResources,
		Evidence:   evidenceProvider,
		Terminal:   terminalManager,
		Network:    netStore,
		Management: manager,
		Control:    activeDriver.ChangeState,
		Flows:      flows,
		Driver:     activeDriver,
		Router:     router,
	})

	srv := &http.Server{
		Addr:              net.JoinHostPort("127.0.0.1", strconv.Itoa(port)),
		Handler:           handler,
		ReadHeaderTimeout: 5 * time.Second,
		IdleTimeout:       30 * time.Second,
	}

	log.Printf("[LXC] Manager daemon listening on 127.0.0.1:%d", port)
	log.Fatal(srv.ListenAndServe())
}
