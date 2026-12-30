package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"log"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	resourcehub "linuxwebtool.local/resource-hub"
	"linuxwebtool.local/resource-hub/internal/api"
	"linuxwebtool.local/resource-hub/internal/download"
	"linuxwebtool.local/resource-hub/internal/provider"
	"linuxwebtool.local/resource-hub/internal/search"
	"linuxwebtool.local/resource-hub/internal/storage"
)

func main() {
	if len(os.Args) < 2 || os.Args[1] != "serve" {
		fmt.Fprintf(os.Stderr, "Usage: %s serve --listen 127.0.0.1:18128 --state-dir ./state\n", os.Args[0])
		os.Exit(2)
	}

	fs := flag.NewFlagSet("serve", flag.ExitOnError)
	defaultAddr := "127.0.0.1:18128"
	if p := os.Getenv("PORT"); p != "" {
		defaultAddr = "127.0.0.1:" + p
	}
	listenAddr := fs.String("listen", defaultAddr, "HTTP listen address")
	stateDir := fs.String("state-dir", "./state", "Plugin persistent state directory")
	_ = fs.Parse(os.Args[2:])

	store, err := storage.Open(*stateDir)
	if err != nil {
		log.Fatalf("open state store: %v", err)
	}
	defer store.Close()

	rc := provider.RuntimeContext{
		Layout: store.Layout(),
	}
	registry := provider.NewRegistry(store, rc)
	if err := registry.LoadAll(); err != nil {
		log.Fatalf("load providers: %v", err)
	}

	searchSvc := search.NewService(registry, store, rc)
	engine := download.NewEngine(store, registry, rc)
	if recovered, err := engine.RecoverOnStartup(); err != nil {
		log.Printf("startup task recovery warning: %v", err)
	} else if recovered > 0 {
		log.Printf("recovered %d interrupted download task(s)", recovered)
	}
	engine.Start()

	srv := api.NewServer(store, registry, searchSvc, engine, resourcehub.UIAssets)
	httpServer := &http.Server{
		Addr:              *listenAddr,
		Handler:           srv.Handler(),
		ReadHeaderTimeout: 10 * time.Second,
	}

	errCh := make(chan error, 1)
	go func() {
		log.Printf("resource-hub listening on %s (stateDir=%s)", *listenAddr, store.Layout().Root)
		if err := httpServer.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
			errCh <- err
		}
	}()

	sigCh := make(chan os.Signal, 1)
	signal.Notify(sigCh, syscall.SIGINT, syscall.SIGTERM)

	select {
	case sig := <-sigCh:
		log.Printf("received signal %s, shutting down...", sig)
	case err := <-errCh:
		log.Fatalf("http server error: %v", err)
	}

	shutdownCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	_ = httpServer.Shutdown(shutdownCtx)
	engine.Stop()
}
