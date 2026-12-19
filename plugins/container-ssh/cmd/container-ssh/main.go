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

	"linuxwebtool.local/container-ssh/internal/server"
)

func main() {
	if len(os.Args) > 1 && os.Args[1] == "serve" {
		os.Args = append([]string{os.Args[0]}, os.Args[2:]...)
	}

	defaultListen := "127.0.0.1:18103"
	if p := os.Getenv("PORT"); p != "" {
		defaultListen = "127.0.0.1:" + p
	}
	defaultState := os.Getenv("LWT_STATE_DIR")
	if defaultState == "" {
		defaultState = filepath.Join(".", "state")
	}

	listen := flag.String("listen", defaultListen, "HTTP listen address")
	stateDir := flag.String("state-dir", defaultState, "persistent state directory")
	flag.Parse()

	srv, err := server.New(*stateDir)
	if err != nil {
		log.Fatalf("container-ssh init failed: %v", err)
	}
	srv.Start()

	httpSrv := &http.Server{
		Addr:              *listen,
		Handler:           srv.Handler(),
		ReadHeaderTimeout: 10 * time.Second,
	}

	stop := make(chan os.Signal, 1)
	signal.Notify(stop, syscall.SIGINT, syscall.SIGTERM)

	go func() {
		log.Printf("container-ssh listening on %s (stateDir=%s)", *listen, *stateDir)
		if err := httpSrv.ListenAndServe(); err != nil && err != http.ErrServerClosed {
			log.Fatalf("container-ssh serve error: %v", err)
		}
	}()

	<-stop
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_ = httpSrv.Shutdown(ctx)
	srv.Stop()
	fmt.Println("container-ssh stopped cleanly")
}
