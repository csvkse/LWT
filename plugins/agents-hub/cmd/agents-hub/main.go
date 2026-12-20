package main

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"flag"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	"linuxwebtool.local/agents-hub/internal/hub"
)

const version = "1.0.0"

func main() {
	if len(os.Args) > 1 && os.Args[1] == "version" {
		fmt.Printf("agents-hub v%s\n", version)
		return
	}

	fs := flag.NewFlagSet("serve", flag.ExitOnError)
	listen := fs.String("listen", "", "listen address (default 127.0.0.1:$PORT)")
	root := fs.String("root", "", "path to the .agents checkout")
	volume := fs.String("volume", "", "private state directory")
	tokenFile := fs.String("control-token-file", "", "file holding the bridge token")
	args := os.Args[1:]
	if len(args) > 0 && args[0] == "serve" {
		args = args[1:]
	}
	_ = fs.Parse(args)

	defer func() {
		if r := recover(); r != nil {
			log.Printf("[agents-hub] panic: %v", r)
			os.Exit(1)
		}
	}()

	volumeDir := resolve(*volume, "LWT_VOLUME_DIR", "./volume")
	cfg := hub.Config{
		Root:           resolve(*root, "LWT_ROOT", defaultRoot()),
		VolumeDir:      volumeDir,
		BridgeTok:      resolveToken(*tokenFile, volumeDir),
		InternalSecret: strings.TrimSpace(os.Getenv("LWT_INTERNAL_SECRET")),
		ListenAddr:     resolve(*listen, "AGENTS_HUB_LISTEN", defaultListen()),
		Version:        version,
	}

	srv, err := hub.New(cfg)
	if err != nil {
		log.Fatalf("[agents-hub] init failed: %v", err)
	}
	defer srv.Close()
	// Reconcile missing or stale active account and provider mirror files
	// (e.g. Paseo/CloudCLI/Orca homes after a container restart or external hook
	// rewrite) before accepting /health, so sibling plugins that wait on
	// agents-hub readiness observe aligned credentials and endpoints.
	srv.ReconcileActiveAccountMirrors()
	srv.ReconcileActiveProviderMirrors()
	srv.StartMirrorReconciler(2 * time.Minute)
	// Warm the agent probe cache in the background so the first UI visit hits
	// a warm cache instead of blocking on subprocess probes.
	go srv.WarmCaches()

	httpServer := &http.Server{
		Handler:           srv.Handler(),
		ReadHeaderTimeout: 10 * time.Second,
		ReadTimeout:       30 * time.Second,
		// Long writes are possible (inventory of a large tree), but nothing
		// streams for minutes.
		WriteTimeout: 120 * time.Second,
		IdleTimeout:  120 * time.Second,
	}

	listener, err := net.Listen("tcp", cfg.ListenAddr)
	if err != nil {
		log.Fatalf("[agents-hub] listen %s: %v", cfg.ListenAddr, err)
	}
	log.Printf("[agents-hub] v%s listening on %s (root=%s)", version, listener.Addr(), cfg.Root)
	if cfg.Root != "" {
		if _, statErr := os.Stat(cfg.Root); statErr != nil {
			log.Printf("[agents-hub] warning: root %s is not readable: %v", cfg.Root, statErr)
		}
	}

	go func() {
		if err := httpServer.Serve(listener); err != nil && !errors.Is(err, http.ErrServerClosed) {
			log.Printf("[agents-hub] serve error: %v", err)
		}
	}()

	stop := make(chan os.Signal, 1)
	signal.Notify(stop, syscall.SIGTERM, syscall.SIGINT)
	<-stop

	log.Printf("[agents-hub] shutting down")
	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancel()
	_ = httpServer.Shutdown(ctx)
}

// resolve applies flag > environment > default precedence.
func resolve(flagValue, envKey, fallback string) string {
	if flagValue != "" {
		return flagValue
	}
	if value := os.Getenv(envKey); value != "" {
		return value
	}
	return fallback
}

// resolveToken returns the bridge token from (in order) the given file, the
// environment, or a generated value persisted in the volume directory.
// Generating and persisting keeps the credential stable across restarts so
// workflows are not silently broken by a rotating token.
func resolveToken(path, volume string) string {
	if path != "" {
		raw, err := os.ReadFile(path)
		if err != nil {
			log.Fatalf("[agents-hub] read control token %s: %v", path, err)
		}
		return string(bytesTrimSpace(raw))
	}
	if value := os.Getenv("AGENTS_HUB_TOKEN"); value != "" {
		log.Printf("[agents-hub] using control token from AGENTS_HUB_TOKEN")
		return value
	}

	// The volume directory is created here rather than lazily so a missing
	// directory cannot silently swallow the persisted token.
	if err := os.MkdirAll(volume, 0o755); err != nil {
		log.Printf("[agents-hub] cannot create volume %s: %v", volume, err)
		return randomToken()
	}

	tokenPath := filepath.Join(volume, "control.token")
	if raw, err := os.ReadFile(tokenPath); err == nil {
		if value := string(bytesTrimSpace(raw)); value != "" {
			log.Printf("[agents-hub] loaded control token from %s", tokenPath)
			return value
		}
	}

	value := randomToken()
	if err := os.WriteFile(tokenPath, []byte(value+"\n"), 0o600); err != nil {
		log.Printf("[agents-hub] cannot persist control token to %s: %v", tokenPath, err)
	} else {
		log.Printf("[agents-hub] control token written to %s", tokenPath)
	}
	return value
}

// randomToken is 32 bytes of crypto/rand encoded as hex.
func randomToken() string {
	buf := make([]byte, 32)
	if _, err := rand.Read(buf); err != nil {
		// Falling back to time keeps the process usable; the token is still
		// unguessable enough for a loopback-only listener.
		return fmt.Sprintf("fallback-%d", time.Now().UnixNano())
	}
	return hex.EncodeToString(buf)
}

func bytesTrimSpace(raw []byte) []byte {
	start := 0
	for start < len(raw) && (raw[start] == ' ' || raw[start] == '\n' || raw[start] == '\r' || raw[start] == '\t') {
		start++
	}
	end := len(raw)
	for end > start && (raw[end-1] == ' ' || raw[end-1] == '\n' || raw[end-1] == '\r' || raw[end-1] == '\t') {
		end--
	}
	return raw[start:end]
}

func defaultListen() string {
	port := os.Getenv("PORT")
	if port == "" {
		port = "18084"
	}
	return "127.0.0.1:" + port
}

// defaultRoot picks the .agents checkout the hub operates on.
//
// A real bind mount is required, not merely visibility: git refuses to run in a
// directory reached through /proc/1/root because that path resolves across a
// mount namespace and has no stable working directory. So a mounted path wins,
// and /proc/1/root is only a read-only fallback for browsing.
func defaultRoot() string {
	candidates := []string{
		os.Getenv("AGENTS_ROOT"),
		os.Getenv("LWT_AGENTS_ROOT"),
		"/data/lwt/.agents",
		"/lwt/agents",
		"/host-root/root/.agents",
		"/root/.agents",
		"/proc/1/root/root/.agents",
	}
	for _, candidate := range candidates {
		if candidate == "" {
			continue
		}
		if info, err := os.Stat(candidate); err == nil && info.IsDir() {
			return candidate
		}
	}
	return "/data/lwt/.agents"
}
