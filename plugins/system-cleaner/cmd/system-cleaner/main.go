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

	"linuxwebtool.local/system-cleaner/internal/capabilities"
	"linuxwebtool.local/system-cleaner/internal/dockerclient"
	"linuxwebtool.local/system-cleaner/internal/monitor"
	"linuxwebtool.local/system-cleaner/internal/notify"
	"linuxwebtool.local/system-cleaner/internal/planner"
	"linuxwebtool.local/system-cleaner/internal/rules"
	"linuxwebtool.local/system-cleaner/internal/scanner"
	"linuxwebtool.local/system-cleaner/internal/server"
	"linuxwebtool.local/system-cleaner/internal/store"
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
		dc := dockerclient.NewClient("")
		nt := notify.NewClient()
		rep := capabilities.NewDetector(dc, nt.Configured).Detect(true)
		printJSON(rep)
	case "docker-audit":
		dc := dockerclient.NewClient("")
		ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
		defer cancel()
		printJSON(dc.AuditDiskUsage(ctx))
	case "scan":
		fs := flag.NewFlagSet("scan", flag.ExitOnError)
		stateDir := fs.String("state-dir", defaultStateDir(), "state directory")
		_ = fs.Parse(args)
		st, err := store.New(*stateDir)
		if err != nil {
			log.Fatalf("init store failed: %v", err)
		}
		dc := dockerclient.NewClient("")
		nt := notify.NewClient()
		det := capabilities.NewDetector(dc, nt.Configured)
		eng := scanner.NewEngine(det)
		rlist := rules.MergeOverrides(rules.DefaultRules(), st.LoadRuleOverrides())
		ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
		defer cancel()
		rep := eng.Run(ctx, rlist)
		_ = st.SaveScan(rep)
		printJSON(rep)
	case "serve":
		runServe(args)
	default:
		log.Fatalf("unknown subcommand: %s (expected serve|capabilities|scan|docker-audit)", cmd)
	}
}

func runServe(args []string) {
	defaultListen := "127.0.0.1:18109"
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
		log.Fatalf("system-cleaner store init failed: %v", err)
	}
	dc := dockerclient.NewClient("")
	nt := notify.NewClient()
	det := capabilities.NewDetector(dc, nt.Configured)
	eng := scanner.NewEngine(det)
	pl := planner.NewPlanner()
	mon := monitor.New(det, st, nt)
	mon.Start()
	defer mon.Stop()

	srv := server.New(server.Options{
		UIDir:        *uiDir,
		Secret:       os.Getenv("LWT_INTERNAL_SECRET"),
		Detector:     det,
		DockerClient: dc,
		Scanner:      eng,
		Planner:      pl,
		Store:        st,
		Notifier:     nt,
		Monitor:      mon,
	})

	httpSrv := &http.Server{
		Addr:              *listen,
		Handler:           srv.Handler(),
		ReadHeaderTimeout: 10 * time.Second,
	}

	errCh := make(chan error, 1)
	go func() {
		log.Printf("system-cleaner listening on http://%s (stateDir=%s uiDir=%s)", *listen, *stateDir, *uiDir)
		errCh <- httpSrv.ListenAndServe()
	}()

	sigCh := make(chan os.Signal, 1)
	signal.Notify(sigCh, syscall.SIGINT, syscall.SIGTERM)
	select {
	case err := <-errCh:
		if err != nil && err != http.ErrServerClosed {
			log.Fatalf("server error: %v", err)
		}
	case sig := <-sigCh:
		log.Printf("received signal %s, shutting down", sig)
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = httpSrv.Shutdown(ctx)
	}
}

func defaultStateDir() string {
	exe, err := os.Executable()
	if err == nil {
		return filepath.Join(filepath.Dir(exe), "storage")
	}
	return "storage"
}

func defaultUIDir() string {
	exe, err := os.Executable()
	if err == nil {
		p := filepath.Join(filepath.Dir(exe), "ui")
		if _, err := os.Stat(p); err == nil {
			return p
		}
	}
	return "ui"
}

func printJSON(v any) {
	enc := json.NewEncoder(os.Stdout)
	enc.SetIndent("", "  ")
	if err := enc.Encode(v); err != nil {
		fmt.Fprintf(os.Stderr, "encode JSON failed: %v\n", err)
		os.Exit(1)
	}
}
