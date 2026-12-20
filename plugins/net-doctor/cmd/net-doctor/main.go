package main

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"log"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"syscall"
	"time"

	"linuxwebtool.local/net-doctor/internal/capabilities"
	"linuxwebtool.local/net-doctor/internal/model"
	"linuxwebtool.local/net-doctor/internal/notify"
	"linuxwebtool.local/net-doctor/internal/probe"
	"linuxwebtool.local/net-doctor/internal/rawsock"
	"linuxwebtool.local/net-doctor/internal/scheduler"
	"linuxwebtool.local/net-doctor/internal/server"
	"linuxwebtool.local/net-doctor/internal/store"
)

func main() {
	cmd := "serve"
	args := os.Args[1:]
	if len(args) > 0 && args[0] != "" && args[0][0] != '-' {
		cmd = args[0]
		args = args[1:]
	}

	switch cmd {
	case "capabilities":
		rep := capabilities.NewDetector().Detect(true)
		printJSON(rep)
	case "host-probe":
		fs := flag.NewFlagSet("host-probe", flag.ExitOnError)
		optsRaw := fs.String("opts", "{}", "JSON-encoded PrivilegedOptions")
		_ = fs.Parse(args)
		var opts model.PrivilegedOptions
		if err := json.Unmarshal([]byte(*optsRaw), &opts); err != nil {
			log.Fatalf("invalid --opts JSON: %v", err)
		}
		ctx, cancel := context.WithTimeout(context.Background(), 28*time.Second)
		defer cancel()
		rep := rawsock.CollectHostL2(ctx, opts, "docker_ephemeral")
		printJSON(rep)
	case "diagnose":
		fs := flag.NewFlagSet("diagnose", flag.ExitOnError)
		stateDir := fs.String("state-dir", defaultStateDir(), "state directory")
		includeLAN := fs.Bool("lan", true, "include LAN inspection")
		includeDNS := fs.Bool("dns", true, "include DNS audit")
		includeMLKEM := fs.Bool("mlkem", true, "include Go 1.24 X25519MLKEM768 test")
		_ = fs.Parse(args)
		st, err := store.New(*stateDir)
		if err != nil {
			log.Fatalf("init store failed: %v", err)
		}
		eng := probe.NewEngine(capabilities.NewDetector(), st, notify.NewClient())
		ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
		defer cancel()
		rep := eng.Run(ctx, model.DiagnoseRequest{
			IncludeLAN:   *includeLAN,
			IncludeDNS:   *includeDNS,
			IncludeMLKEM: *includeMLKEM,
			Samples:      2,
			TimeoutSec:   8,
		})
		printJSON(rep)
	case "serve":
		runServe(args)
	default:
		log.Fatalf("unknown subcommand: %s (expected serve|capabilities|diagnose)", cmd)
	}
}

func runServe(args []string) {
	defaultListen := "127.0.0.1:18107"
	if p := os.Getenv("PORT"); p != "" {
		defaultListen = "127.0.0.1:" + p
	}
	fs := flag.NewFlagSet("serve", flag.ExitOnError)
	listen := fs.String("listen", defaultListen, "HTTP listen address")
	stateDir := fs.String("state-dir", defaultStateDir(), "persistent state directory")
	uiDir := fs.String("ui-dir", defaultUIDir(), "static UI directory")
	_ = fs.Parse(args)

	st, err := store.New(*stateDir)
	if err != nil {
		log.Fatalf("net-doctor store init failed: %v", err)
	}
	det := capabilities.NewDetector()
	nt := notify.NewClient()
	eng := probe.NewEngine(det, st, nt)
	mon := scheduler.New(*stateDir, eng, nt)
	mon.Start()
	defer mon.Stop()
	srv := server.New(server.Options{
		UIDir:    *uiDir,
		Secret:   os.Getenv("LWT_INTERNAL_SECRET"),
		Detector: det,
		Store:    st,
		Engine:   eng,
		Notifier: nt,
		Monitor:  mon,
	})

	httpSrv := &http.Server{
		Addr:              *listen,
		Handler:           srv.Handler(),
		ReadHeaderTimeout: 10 * time.Second,
		ReadTimeout:       30 * time.Second,
		WriteTimeout:      120 * time.Second,
		IdleTimeout:       120 * time.Second,
	}

	stop := make(chan os.Signal, 1)
	signal.Notify(stop, syscall.SIGINT, syscall.SIGTERM)

	go func() {
		log.Printf("net-doctor listening on %s (stateDir=%s, uiDir=%s)", *listen, *stateDir, *uiDir)
		if err := httpSrv.ListenAndServe(); err != nil && err != http.ErrServerClosed {
			log.Fatalf("net-doctor serve failed: %v", err)
		}
	}()

	<-stop
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_ = httpSrv.Shutdown(ctx)
}

func defaultStateDir() string {
	if s := os.Getenv("LWT_STATE_DIR"); s != "" {
		return s
	}
	return filepath.Join(".", "storage")
}

func defaultUIDir() string {
	if exe, err := os.Executable(); err == nil {
		cand := filepath.Join(filepath.Dir(exe), "ui")
		if info, err := os.Stat(cand); err == nil && info.IsDir() {
			return cand
		}
	}
	return "ui"
}

func printJSON(v any) {
	enc := json.NewEncoder(os.Stdout)
	enc.SetIndent("", "  ")
	if err := enc.Encode(v); err != nil {
		fmt.Fprintf(os.Stderr, "encode error: %v\n", err)
		os.Exit(1)
	}
}
