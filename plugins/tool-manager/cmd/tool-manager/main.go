package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	tm "linuxwebtool.local/tool-manager"
	"linuxwebtool.local/tool-manager/internal/config"
	"linuxwebtool.local/tool-manager/internal/links"
	"linuxwebtool.local/tool-manager/internal/mise"
	"linuxwebtool.local/tool-manager/internal/server"
)

const version = "1.0.0"

func main() {
	if err := run(os.Args[1:]); err != nil {
		fmt.Fprintln(os.Stderr, "tool-manager:", err)
		os.Exit(1)
	}
}

func run(args []string) error {
	fs := flag.NewFlagSet("tool-manager", flag.ContinueOnError)
	defaultListen := "127.0.0.1:18098"
	if port := os.Getenv("PORT"); port != "" {
		defaultListen = "127.0.0.1:" + port
	}
	listen := fs.String("listen", defaultListen, "listen address (loopback)")
	stateDir := fs.String("state-dir", envOr("TOOL_MANAGER_STATE_DIR", "./storage"), "persistent state directory")
	sfRootFlag := fs.String("sf-root", "", "SF data root (overrides LWT_SF_DATA_ROOT, default "+config.DefaultSFRoot+")")
	if len(args) > 0 && args[0] == "serve" {
		args = args[1:]
	}
	if err := fs.Parse(args); err != nil {
		return err
	}
	if !strings.HasPrefix(*listen, "127.0.0.1:") && !strings.HasPrefix(*listen, "[::1]:") && *listen != "localhost:0" {
		log.Printf("warning: listen address %q is not loopback", *listen)
	}

	cfg := config.Resolve(*sfRootFlag)
	if err := cfg.Init(); err != nil {
		return fmt.Errorf("init sf root %s: %w", cfg.SFRoot, err)
	}
	linkMgr, err := links.New(cfg)
	if err != nil {
		return fmt.Errorf("load links: %w", err)
	}
	miseMgr := mise.New(cfg)
	activeBins, binErr := miseMgr.ActiveBinNames()
	if binErr != nil {
		log.Printf("warning: mise bin-paths check failed: %v", binErr)
		activeBins = nil
	}
	if _, err := linkMgr.ReconcileWithBins(activeBins); err != nil {
		log.Printf("warning: initial reconcile failed: %v", err)
	}

	ln, err := net.Listen("tcp", *listen)
	if err != nil {
		return fmt.Errorf("listen %s: %w", *listen, err)
	}
	actualListen := ln.Addr().String()

	h := &server.Server{
		Config:    cfg,
		Mise:      miseMgr,
		Links:     linkMgr,
		Secret:    os.Getenv("LWT_INTERNAL_SECRET"),
		Version:   version,
		Listen:    actualListen,
		UI:        tm.IndexHTML,
		StartedAt: time.Now(),
	}
	srv := &http.Server{
		Handler:           h,
		ReadHeaderTimeout: 10 * time.Second,
		IdleTimeout:       120 * time.Second,
		MaxHeaderBytes:    1 << 20,
		ErrorLog:          log.New(os.Stderr, "tool-manager-http: ", log.LstdFlags),
	}

	errCh := make(chan error, 1)
	go func() {
		if err := srv.Serve(ln); err != nil && !errors.Is(err, http.ErrServerClosed) {
			errCh <- err
		}
		close(errCh)
	}()
	log.Printf("tool-manager %s listening on http://%s (sf-root=%s state=%s)", version, actualListen, cfg.SFRoot, *stateDir)

	sigCh := make(chan os.Signal, 1)
	signal.Notify(sigCh, os.Interrupt, syscall.SIGTERM)
	select {
	case sig := <-sigCh:
		log.Printf("shutting down on signal %s", sig)
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		_ = srv.Shutdown(ctx)
	case err := <-errCh:
		if err != nil {
			return err
		}
	}
	return nil
}

func envOr(key, def string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return def
}
