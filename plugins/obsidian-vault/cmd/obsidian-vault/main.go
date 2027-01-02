package main

import (
	"context"
	"flag"
	"fmt"
	"log"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"syscall"
	"time"

	"lwt/obsidian-vault/internal/auth"
	"lwt/obsidian-vault/internal/server"
	"lwt/obsidian-vault/internal/service"
	"lwt/obsidian-vault/internal/store"
)

func main() {
	if len(os.Args) > 1 && os.Args[1] == "serve" {
		runServe(os.Args[2:])
		return
	}
	runServe(os.Args[1:])
}

func runServe(args []string) {
	fs := flag.NewFlagSet("serve", flag.ExitOnError)
	listen := fs.String("listen", "", "listen address (default 127.0.0.1:$PORT or 127.0.0.1:18108)")
	portFlag := fs.String("port", "", "legacy port flag")
	stateDir := fs.String("state-dir", "", "persistent state directory")
	_ = fs.Parse(args)

	addr := *listen
	if addr == "" {
		p := *portFlag
		if p == "" {
			p = os.Getenv("PORT")
		}
		if p == "" {
			p = "18108"
		}
		addr = "127.0.0.1:" + p
	}

	dir := *stateDir
	if dir == "" {
		dir = os.Getenv("LWT_STATE_DIR")
	}
	if dir == "" {
		dir = filepath.Join(os.Getenv("LWT_VOLUME_DIR"), "state")
	}
	if dir == "" || dir == "state" {
		dir = "./storage"
	}

	st, err := store.New(dir)
	if err != nil {
		log.Fatalf("[obsidian-vault] init store failed: %v", err)
	}
	tokenStore, err := auth.NewTokenStore(dir)
	if err != nil {
		log.Fatalf("[obsidian-vault] init token store failed: %v", err)
	}
	auditLogger, err := auth.NewAuditLogger(dir)
	if err != nil {
		log.Fatalf("[obsidian-vault] init audit logger failed: %v", err)
	}
	svc := service.NewVaultService(st)
	defer svc.Close()

	srv := &http.Server{
		Addr:              addr,
		Handler:           server.NewWithAuth(svc, tokenStore, auth.NewAuthorizer(), auth.NewRateLimiter(), auditLogger),
		ReadHeaderTimeout: 10 * time.Second,
	}

	sigCh := make(chan os.Signal, 1)
	signal.Notify(sigCh, syscall.SIGINT, syscall.SIGTERM)
	go func() {
		<-sigCh
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = srv.Shutdown(ctx)
	}()

	log.Printf("[obsidian-vault] listening on http://%s (state=%s)", addr, dir)
	if err := srv.ListenAndServe(); err != nil && err != http.ErrServerClosed {
		fmt.Fprintf(os.Stderr, "[obsidian-vault] server error: %v\n", err)
		os.Exit(1)
	}
}
