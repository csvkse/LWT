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
	"strconv"
	"syscall"
	"time"

	"lwt/panorama-360/internal/server"
	"lwt/panorama-360/internal/share"
	"lwt/panorama-360/internal/store"
)

func main() {
	var (
		portFlag     int
		stateDirFlag string
	)

	fs := flag.NewFlagSet("panorama-360", flag.ExitOnError)
	fs.IntVar(&portFlag, "port", 0, "HTTP listen port")
	fs.StringVar(&stateDirFlag, "state-dir", "", "Persistent volume/state directory")

	args := os.Args[1:]
	if len(args) > 0 && args[0] == "serve" {
		args = args[1:]
	}
	_ = fs.Parse(args)

	port := resolvePort(portFlag)
	volumeDir := resolveVolumeDir(stateDirFlag)
	uiDir := resolveUIDir()
	maxUploadMB, _ := strconv.ParseInt(os.Getenv("PANORAMA_MAX_UPLOAD_MB"), 10, 64)

	volStore, err := store.NewVolumeStore(volumeDir)
	if err != nil {
		log.Fatalf("[Panorama360] Failed to initialize volume store at %s: %v", volumeDir, err)
	}

	shareStore, err := share.NewStore(volumeDir)
	if err != nil {
		log.Fatalf("[Panorama360] Failed to initialize share store at %s: %v", volumeDir, err)
	}

	srv := server.New(server.Options{
		Store:          volStore,
		Shares:         shareStore,
		UIDir:          uiDir,
		MaxUploadBytes: maxUploadMB << 20,
	})

	httpServer := &http.Server{
		Addr:              fmt.Sprintf("127.0.0.1:%d", port),
		Handler:           srv,
		ReadHeaderTimeout: 10 * time.Second,
	}

	go func() {
		log.Printf("[Panorama360] Listening on http://127.0.0.1:%d (VolumeDir: %s, UIDir: %s)", port, volumeDir, uiDir)
		if err := httpServer.ListenAndServe(); err != nil && err != http.ErrServerClosed {
			log.Fatalf("[Panorama360] HTTP server error: %v", err)
		}
	}()

	sigCh := make(chan os.Signal, 1)
	signal.Notify(sigCh, syscall.SIGINT, syscall.SIGTERM)
	<-sigCh

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_ = httpServer.Shutdown(ctx)
}

func resolvePort(flagVal int) int {
	if flagVal > 0 {
		return flagVal
	}
	for _, key := range []string{"PORT", "LWT_PLUGIN_PORT"} {
		if raw := os.Getenv(key); raw != "" {
			if p, err := strconv.Atoi(raw); err == nil && p > 0 {
				return p
			}
		}
	}
	return 18096
}

func resolveVolumeDir(flagVal string) string {
	for _, candidate := range []string{
		os.Getenv("LWT_VOLUME_DIR"),
		flagVal,
		os.Getenv("LWT_STATE_DIR"),
	} {
		if candidate != "" {
			return candidate
		}
	}
	return filepath.Join(os.TempDir(), "lwt-panorama-360-volume")
}

func resolveUIDir() string {
	candidates := []string{}
	if codeDir := os.Getenv("LWT_CODE_DIR"); codeDir != "" {
		candidates = append(candidates, filepath.Join(codeDir, "ui"))
	}
	if exe, err := os.Executable(); err == nil {
		candidates = append(candidates, filepath.Join(filepath.Dir(exe), "ui"))
	}
	candidates = append(candidates, "ui")

	for _, c := range candidates {
		if info, err := os.Stat(c); err == nil && info.IsDir() {
			return c
		}
	}
	return ""
}
