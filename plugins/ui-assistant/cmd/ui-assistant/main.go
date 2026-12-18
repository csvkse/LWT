package main

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"flag"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"syscall"
	"time"

	"linuxwebtool.local/ui-assistant/internal/agent"
	"linuxwebtool.local/ui-assistant/internal/audit"
	"linuxwebtool.local/ui-assistant/internal/hitl"
	"linuxwebtool.local/ui-assistant/internal/mcpclient"
	"linuxwebtool.local/ui-assistant/internal/mcpconfig"
	"linuxwebtool.local/ui-assistant/internal/policy"
	"linuxwebtool.local/ui-assistant/internal/server"
	"linuxwebtool.local/ui-assistant/internal/session"
	"linuxwebtool.local/ui-assistant/internal/store"
)

const version = "0.1.0"

func main() {
	if err := run(os.Args[1:]); err != nil {
		log.Fatalf("ui-assistant: %v", err)
	}
}

func run(args []string) error {
	fs := flag.NewFlagSet("ui-assistant", flag.ContinueOnError)
	listen := fs.String("listen", "127.0.0.1:18097", "listen address")
	stateDir := fs.String("state-dir", "./state", "persistent state directory")
	controlToken := fs.String("control-token", "", "local control token (always generated/persisted when unset)")
	if len(args) > 0 && args[0] == "serve" {
		args = args[1:]
	}
	if err := fs.Parse(args); err != nil {
		return err
	}
	if *listen == "" {
		return errors.New("--listen is required")
	}
	if *stateDir == "" {
		return errors.New("--state-dir is required")
	}

	internalSecret := os.Getenv("LWT_INTERNAL_SECRET")
	token := *controlToken
	if token == "" {
		token = os.Getenv("UI_ASSISTANT_CONTROL_TOKEN")
	}
	if token == "" {
		var err error
		token, err = loadOrCreateControlToken(*stateDir)
		if err != nil {
			return err
		}
	}

	st, err := store.Open(*stateDir)
	if err != nil {
		return err
	}
	auditLog, err := audit.Open(filepath.Join(*stateDir, "audit", "audit.jsonl"))
	if err != nil {
		return err
	}
	sessions := session.NewManager()
	approvals := hitl.NewManager()
	mcpManager := mcpclient.NewManager(mcpclient.ManagerOptions{
		AllowLoopback: func() bool { return st.Config().AllowLoopbackUpstream },
		ToolTimeout:   func() time.Duration { return time.Duration(st.Config().ToolTimeoutSec) * time.Second },
	})
	if specs, serr := mcpconfig.New(st).Specs(); serr != nil {
		log.Printf("ui-assistant: load persisted MCP servers failed: %v", serr)
	} else if len(specs) > 0 {
		mcpManager.Apply(context.Background(), specs)
	}
	engine := agent.NewEngine(agent.Options{
		Sessions:  sessions,
		Store:     st,
		Audit:     auditLog,
		Approvals: approvals,
		Catalog:   policy.NewCatalog(),
		LocalMCP:  mcpManager,
	})
	srv, err := server.NewServer(server.Options{
		Store:          st,
		Sessions:       sessions,
		Audit:          auditLog,
		Approvals:      approvals,
		Engine:         engine,
		InternalSecret: internalSecret,
		ControlToken:   token,
		Version:        version,
		MCPHook:        mcpManager,
		LocalMCP:       mcpManager,
	})
	if err != nil {
		return err
	}

	ln, err := net.Listen("tcp", *listen)
	if err != nil {
		return fmt.Errorf("listen %s: %w", *listen, err)
	}
	httpSrv := &http.Server{
		Handler:           srv,
		ReadHeaderTimeout: 10 * time.Second,
		IdleTimeout:       120 * time.Second,
	}
	errCh := make(chan error, 1)
	go func() {
		errCh <- httpSrv.Serve(ln)
	}()
	log.Printf("ui-assistant %s listening on %s", version, ln.Addr().String())

	sigCh := make(chan os.Signal, 1)
	signal.Notify(sigCh, syscall.SIGINT, syscall.SIGTERM)
	select {
	case sig := <-sigCh:
		log.Printf("shutting down on %s", sig)
	case err := <-errCh:
		if err != nil && !errors.Is(err, http.ErrServerClosed) {
			return err
		}
		return nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_ = mcpManager.Close()
	if err := httpSrv.Shutdown(ctx); err != nil {
		_ = httpSrv.Close()
		return err
	}
	return nil
}

func loadOrCreateControlToken(stateDir string) (string, error) {
	if err := os.MkdirAll(stateDir, 0o700); err != nil {
		return "", fmt.Errorf("create state dir: %w", err)
	}
	path := filepath.Join(stateDir, "control.token")
	if data, err := os.ReadFile(path); err == nil {
		if tok := string(data); len(tok) >= 16 {
			return tok, nil
		}
	}
	b := make([]byte, 32)
	if _, err := rand.Read(b); err != nil {
		return "", fmt.Errorf("generate control token: %w", err)
	}
	tok := hex.EncodeToString(b)
	if err := os.WriteFile(path, []byte(tok), 0o600); err != nil {
		return "", fmt.Errorf("write control token: %w", err)
	}
	_ = os.Chmod(path, 0o600)
	return tok, nil
}
