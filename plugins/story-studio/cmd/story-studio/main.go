// Command story-studio is the resident microservice for AI roleplay and novel writing.
package main

import (
	"context"
	"flag"
	"io/fs"
	"log"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"syscall"
	"time"

	storystudio "linuxwebtool.local/story-studio"
	"linuxwebtool.local/story-studio/internal/llm"
	"linuxwebtool.local/story-studio/internal/server"
	"linuxwebtool.local/story-studio/internal/service"
	"linuxwebtool.local/story-studio/internal/store"
)

func main() {
	args := os.Args[1:]
	if len(args) > 0 && args[0] == "serve" {
		args = args[1:]
	}

	defaultListen := "127.0.0.1:18125"
	if p := os.Getenv("PORT"); p != "" {
		defaultListen = "127.0.0.1:" + p
	} else if p := os.Getenv("LWT_PLUGIN_PORT"); p != "" {
		defaultListen = "127.0.0.1:" + p
	}
	defaultState := os.Getenv("LWT_STATE_DIR")
	if defaultState == "" {
		defaultState = filepath.Join(".", "state")
	}

	fsFlags := flag.NewFlagSet("serve", flag.ExitOnError)
	listen := fsFlags.String("listen", defaultListen, "HTTP listen address")
	stateDir := fsFlags.String("state-dir", defaultState, "persistent state directory")
	_ = fsFlags.Parse(args)

	sub, err := fs.Sub(storystudio.UIAssets, "ui")
	if err != nil {
		log.Fatalf("story-studio ui embed failed: %v", err)
	}
	presetsSub, _ := fs.Sub(storystudio.PresetAssets, "presets")
	st, err := store.New(*stateDir)
	if err != nil {
		log.Fatalf("story-studio store init failed: %v", err)
	}
	svc := service.New(st, llm.NewClient())
	srv := server.New(svc, server.Options{
		UI:      sub,
		Presets: presetsSub,
		Logger:  log.New(os.Stderr, "story-studio ", log.LstdFlags),
	})

	httpSrv := &http.Server{
		Addr:              *listen,
		Handler:           srv.Handler(),
		ReadHeaderTimeout: 10 * time.Second,
		ReadTimeout:       60 * time.Second,
		WriteTimeout:      0, // Disabled for long-running SSE streams.
		IdleTimeout:       120 * time.Second,
	}

	errCh := make(chan error, 1)
	go func() {
		log.Printf("story-studio listening on %s (stateDir=%s)", *listen, *stateDir)
		errCh <- httpSrv.ListenAndServe()
	}()

	sigCh := make(chan os.Signal, 1)
	signal.Notify(sigCh, syscall.SIGINT, syscall.SIGTERM)
	select {
	case err := <-errCh:
		if err != nil && err != http.ErrServerClosed {
			log.Fatalf("story-studio server error: %v", err)
		}
	case sig := <-sigCh:
		log.Printf("received signal %s, shutting down", sig)
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = httpSrv.Shutdown(ctx)
	}
}
