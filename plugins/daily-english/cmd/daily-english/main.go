// Command daily-english is the resident microservice of the daily-english plugin.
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

	dailyenglish "linuxwebtool.local/daily-english"
	"linuxwebtool.local/daily-english/internal/server"
	"linuxwebtool.local/daily-english/internal/service"
	"linuxwebtool.local/daily-english/internal/store"
)

func main() {
	args := os.Args[1:]
	if len(args) > 0 && args[0] == "serve" {
		args = args[1:]
	}

	defaultListen := "127.0.0.1:18121"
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

	sub, err := fs.Sub(dailyenglish.UIAssets, "ui")
	if err != nil {
		log.Fatalf("daily-english ui embed failed: %v", err)
	}
	st, err := store.New(*stateDir)
	if err != nil {
		log.Fatalf("daily-english store init failed: %v", err)
	}
	svc, err := service.New(st)
	if err != nil {
		log.Fatalf("daily-english service init failed: %v", err)
	}
	svc.StartScheduler()
	defer svc.StopScheduler()

	srv := server.New(svc, server.Options{
		UI:     sub,
		Secret: secret,
		Logger: log.New(os.Stderr, "daily-english ", log.LstdFlags),
	})

	httpSrv := &http.Server{
		Addr:              *listen,
		Handler:           srv.Handler(),
		ReadHeaderTimeout: 10 * time.Second,
		ReadTimeout:       30 * time.Second,
		WriteTimeout:      60 * time.Second,
		IdleTimeout:       120 * time.Second,
	}

	errCh := make(chan error, 1)
	go func() {
		log.Printf("daily-english listening on %s (stateDir=%s)", *listen, *stateDir)
		errCh <- httpSrv.ListenAndServe()
	}()

	sigCh := make(chan os.Signal, 1)
	signal.Notify(sigCh, syscall.SIGINT, syscall.SIGTERM)
	select {
	case err := <-errCh:
		if err != nil && err != http.ErrServerClosed {
			log.Fatalf("daily-english server error: %v", err)
		}
	case sig := <-sigCh:
		log.Printf("received signal %s, shutting down", sig)
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = httpSrv.Shutdown(ctx)
	}
	svc.StopScheduler()
}
