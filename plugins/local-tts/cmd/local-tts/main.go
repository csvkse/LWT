// Command local-tts is the resident microservice of the local-tts plugin.
package main

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"io/fs"
	"log"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"syscall"
	"time"

	localtts "linuxwebtool.local/local-tts"
	"linuxwebtool.local/local-tts/internal/server"
	"linuxwebtool.local/local-tts/internal/service"
	"linuxwebtool.local/local-tts/internal/store"
)

func main() {
	args := os.Args[1:]
	if len(args) > 0 && args[0] == "catalog" {
		runCatalog(args[1:])
		return
	}
	if len(args) > 0 && args[0] == "serve" {
		args = args[1:]
	}

	defaultListen := "127.0.0.1:18123"
	if p := os.Getenv("PORT"); p != "" {
		defaultListen = "127.0.0.1:" + p
	} else if p := os.Getenv("LWT_PLUGIN_PORT"); p != "" {
		defaultListen = "127.0.0.1:" + p
	}
	defaultState := os.Getenv("LWT_STATE_DIR")
	if defaultState == "" {
		defaultState = filepath.Join(".", "state")
	}

	listen := flag.String("listen", defaultListen, "HTTP listen address")
	stateDir := flag.String("state-dir", defaultState, "persistent state directory")
	flag.Parse()

	// Never log the platform secret.
	secret := os.Getenv("LWT_INTERNAL_SECRET")

	sub, err := fs.Sub(localtts.UIAssets, "ui")
	if err != nil {
		log.Fatalf("local-tts ui embed failed: %v", err)
	}
	st, err := store.New(*stateDir)
	if err != nil {
		log.Fatalf("local-tts store init failed: %v", err)
	}
	svc, err := service.New(st)
	if err != nil {
		log.Fatalf("local-tts service init failed: %v", err)
	}
	svc.EnsureTempClean()

	srv := server.New(svc, server.Options{
		UI:     sub,
		Secret: secret,
		Logger: log.New(os.Stderr, "local-tts ", log.LstdFlags),
	})

	httpSrv := &http.Server{
		Addr:              *listen,
		Handler:           srv.Handler(),
		ReadHeaderTimeout: 10 * time.Second,
		ReadTimeout:       30 * time.Second,
		WriteTimeout:      90 * time.Second,
		IdleTimeout:       120 * time.Second,
	}

	errCh := make(chan error, 1)
	go func() {
		log.Printf("local-tts listening on %s (stateDir=%s)", *listen, *stateDir)
		errCh <- httpSrv.ListenAndServe()
	}()

	sigCh := make(chan os.Signal, 1)
	signal.Notify(sigCh, syscall.SIGINT, syscall.SIGTERM)
	select {
	case err := <-errCh:
		if err != nil && err != http.ErrServerClosed {
			log.Fatalf("local-tts server error: %v", err)
		}
	case sig := <-sigCh:
		log.Printf("received signal %s, shutting down", sig)
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = httpSrv.Shutdown(ctx)
	}
}

// runCatalog is the admin helper that builds a trusted catalog entry from
// locally provided model files (SHA256 and size computed from disk).
func runCatalog(args []string) {
	fs := flag.NewFlagSet("catalog", flag.ExitOnError)
	stateDir := fs.String("state-dir", os.Getenv("LWT_STATE_DIR"), "plugin state directory")
	engine := fs.String("engine", "", "piper | kokoro")
	id := fs.String("id", "", "model entry id")
	version := fs.String("version", "", "model version (e.g. v1.0)")
	source := fs.String("source", "", "trusted source description/URL")
	license := fs.String("license", "", "license note")
	dir := fs.String("dir", "", "local directory containing the model files")
	files := fs.String("files", "", "comma-separated file names inside --dir")
	urlPrefix := fs.String("url", "https://example.com/", "URL prefix recorded in catalog (replace with real mirror)")
	_ = fs.Parse(args)
	if *stateDir == "" || *engine == "" || *id == "" || *version == "" || *source == "" || *dir == "" || *files == "" {
		fmt.Fprintln(os.Stderr, "usage: local-tts catalog --state-dir DIR --engine piper|kokoro --id ID --version V --source SRC --dir DIR --files a,b [--license L] [--url PREFIX]")
		os.Exit(2)
	}
	var names []string
	start := 0
	for i := 0; i <= len(*files); i++ {
		if i == len(*files) || (*files)[i] == ',' {
			if i > start {
				names = append(names, (*files)[start:i])
			}
			start = i + 1
		}
	}
	path, err := service.GenerateCatalog(*stateDir, *engine, *id, *version, *source, *license, *dir, names, *urlPrefix)
	if err != nil {
		fmt.Fprintf(os.Stderr, "catalog generation failed: %v\n", err)
		os.Exit(1)
	}
	out, _ := json.MarshalIndent(map[string]any{"catalog": path, "engine": *engine, "id": *id}, "", "  ")
	fmt.Println(string(out))
}
