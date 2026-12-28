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

	aigw "linuxwebtool.local/ai-gateway"
	"linuxwebtool.local/ai-gateway/internal/breaker"
	"linuxwebtool.local/ai-gateway/internal/hub"
	"linuxwebtool.local/ai-gateway/internal/proxy"
	"linuxwebtool.local/ai-gateway/internal/store"
)

func main() {
	if err := run(os.Args[1:]); err != nil {
		fmt.Fprintln(os.Stderr, "ai-gateway:", err)
		os.Exit(1)
	}
}

func run(args []string) error {
	fs := flag.NewFlagSet("ai-gateway", flag.ContinueOnError)
	defaultListen := "127.0.0.1:18096"
	if port := os.Getenv("PORT"); port != "" {
		defaultListen = "127.0.0.1:" + port
	}
	listen := fs.String("listen", defaultListen, "listen address (loopback)")
	stateDir := fs.String("state-dir", envOr("AI_GATEWAY_STATE_DIR", "./storage"), "persistent state directory")
	if len(args) > 0 && args[0] == "serve" {
		args = args[1:]
	}
	if err := fs.Parse(args); err != nil {
		return err
	}
	if !strings.HasPrefix(*listen, "127.0.0.1:") && !strings.HasPrefix(*listen, "[::1]:") && *listen != "localhost:0" {
		log.Printf("warning: listen address %q is not loopback; data plane must stay on loopback", *listen)
	}
	adminToken := os.Getenv("AI_GATEWAY_ADMIN_TOKEN")
	st, err := store.Load(*stateDir, adminToken)
	if err != nil {
		return fmt.Errorf("load state: %w", err)
	}
	snap := st.Snapshot()
	br := breaker.New(snap.Settings.CircuitFailureThreshold, time.Duration(snap.Settings.DefaultCooldownMs)*time.Millisecond)
	br.SetJitter(breaker.DefaultFullJitter)
	px := proxy.New(st, br)

	ln, err := net.Listen("tcp", *listen)
	if err != nil {
		return fmt.Errorf("listen %s: %w", *listen, err)
	}
	actualListen := ln.Addr().String()
	h := &hub.Hub{
		Store:          st,
		Breaker:        br,
		Version:        proxy.Version,
		Listen:         actualListen,
		InternalSecret: os.Getenv("LWT_INTERNAL_SECRET"),
		UI:             aigw.IndexHTML,
		StartedAt:      time.Now(),
	}

	mux := http.NewServeMux()
	mux.HandleFunc("/health", h.ServeHTTP)
	mux.Handle("/api", h)
	mux.Handle("/api/", h)
	mux.Handle("/_control", h)
	mux.Handle("/_control/", h)
	mux.Handle("/models", px)
	mux.Handle("/models/", px)
	mux.Handle("/v1/", px)
	mux.Handle("/v1beta/", px)
	mux.Handle("/", h)

	srv := &http.Server{
		Handler:           mux,
		ReadHeaderTimeout: 10 * time.Second,
		IdleTimeout:       120 * time.Second,
		MaxHeaderBytes:    1 << 20,
		// No global WriteTimeout: long-lived SSE streams rely on per-write deadlines.
		ErrorLog: log.New(os.Stderr, "ai-gateway-http: ", log.LstdFlags),
	}

	errCh := make(chan error, 1)
	go func() {
		if err := srv.Serve(ln); err != nil && !errors.Is(err, http.ErrServerClosed) {
			errCh <- err
		}
		close(errCh)
	}()
	log.Printf("ai-gateway %s listening on http://%s (state=%s)", proxy.Version, actualListen, *stateDir)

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
