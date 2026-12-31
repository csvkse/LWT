package main

import (
	"context"
	"flag"
	"fmt"
	"log"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"lwt/plugins/signal-watch/internal/api"
	"lwt/plugins/signal-watch/internal/service"
	"lwt/plugins/signal-watch/ui"
)

func main() {
	if len(os.Args) > 1 && os.Args[1] == "serve" {
		os.Args = append(os.Args[:1], os.Args[2:]...)
	}

	defaultPort := os.Getenv("PORT")
	if defaultPort == "" {
		defaultPort = "18134"
	}
	defaultListen := "127.0.0.1:" + defaultPort
	defaultState := os.Getenv("LWT_PLUGIN_STATE_DIR")
	if defaultState == "" {
		defaultState = "./storage"
	}

	listen := flag.String("listen", defaultListen, "HTTP listen address")
	stateDir := flag.String("state-dir", defaultState, "Persistent state directory")
	flag.Parse()

	svc, err := service.New(*stateDir)
	if err != nil {
		log.Fatalf("signal-watch init failed: %v", err)
	}
	svc.StartBackground()

	router := api.NewRouter(svc, ui.FS)
	srv := &http.Server{
		Addr:              *listen,
		Handler:           router,
		ReadHeaderTimeout: 10 * time.Second,
		IdleTimeout:       90 * time.Second,
	}

	errCh := make(chan error, 1)
	go func() {
		log.Printf("signal-watch listening on http://%s (state-dir=%s)", *listen, *stateDir)
		if err := srv.ListenAndServe(); err != nil && err != http.ErrServerClosed {
			errCh <- err
		}
	}()

	sigCh := make(chan os.Signal, 1)
	signal.Notify(sigCh, syscall.SIGINT, syscall.SIGTERM)

	select {
	case sig := <-sigCh:
		log.Printf("signal-watch shutting down on signal %v", sig)
	case err := <-errCh:
		log.Printf("signal-watch server error: %v", err)
	}

	shutCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	_ = srv.Shutdown(shutCtx)
	if err := svc.Close(); err != nil {
		fmt.Fprintf(os.Stderr, "signal-watch close error: %v\n", err)
	}
}
