// ao-vis 是 agent-orchestration 可视化管理的 LWT 常驻插件。
//
// 用法：ao-vis serve --listen 127.0.0.1:18105 --state-dir <stateDir>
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

	"ao-vis/internal/server"
)

func main() {
	if len(os.Args) > 1 && os.Args[1] == "serve" {
		os.Args = append([]string{os.Args[0]}, os.Args[2:]...)
	}

	defaultListen := "127.0.0.1:18105"
	if p := os.Getenv("PORT"); p != "" {
		defaultListen = "127.0.0.1:" + p
	}
	defaultState := os.Getenv("LWT_STATE_DIR")
	if defaultState == "" {
		defaultState = filepath.Join(".", "state")
	}

	listen := flag.String("listen", defaultListen, "HTTP listen address")
	stateDir := flag.String("state-dir", defaultState, "persistent plugin state directory")
	flag.Parse()

	srv, err := server.New(*stateDir, nil)
	if err != nil {
		log.Fatalf("ao-vis init failed: %v", err)
	}

	httpSrv := &http.Server{
		Addr:              *listen,
		Handler:           srv.Handler(),
		ReadHeaderTimeout: 10 * time.Second,
		ReadTimeout:       30 * time.Second,
		WriteTimeout:      60 * time.Second,
		IdleTimeout:       120 * time.Second,
	}

	stop := make(chan os.Signal, 1)
	signal.Notify(stop, syscall.SIGINT, syscall.SIGTERM)

	go func() {
		log.Printf("ao-vis listening on %s (stateDir=%s)", *listen, *stateDir)
		if err := httpSrv.ListenAndServe(); err != nil && err != http.ErrServerClosed {
			log.Fatalf("ao-vis serve error: %v", err)
		}
	}()

	<-stop
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_ = httpSrv.Shutdown(ctx)
	fmt.Println("ao-vis stopped cleanly")
}
