package dockerprobe

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"

	"linuxwebtool.local/net-doctor/internal/model"
)

func TestDemuxDockerLogs(t *testing.T) {
	makeFrame := func(kind byte, s string) []byte {
		var buf bytes.Buffer
		hdr := make([]byte, 8)
		hdr[0] = kind
		binary.BigEndian.PutUint32(hdr[4:8], uint32(len(s)))
		buf.Write(hdr)
		buf.WriteString(s)
		return buf.Bytes()
	}
	raw := append(makeFrame(1, `{"mode":"docker_ephemeral"}`), makeFrame(2, "warn")...)
	out, errOut := DemuxDockerLogs(raw)
	if string(out) != `{"mode":"docker_ephemeral"}` || string(errOut) != "warn" {
		t.Fatalf("unexpected demux: out=%q err=%q", string(out), string(errOut))
	}
}

func TestLeastPrivilegeContainerCreatePayload(t *testing.T) {
	sock := filepath.Join(t.TempDir(), "docker.sock")
	ln, err := net.Listen("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()

	var waitCompleted atomic.Bool
	var capturedCreate map[string]any
	mux := http.NewServeMux()
	mux.HandleFunc("POST /containers/create", func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewDecoder(r.Body).Decode(&capturedCreate)
		w.WriteHeader(http.StatusCreated)
		_, _ = w.Write([]byte(`{"Id":"abc123"}`))
	})
	mux.HandleFunc("PUT /containers/abc123/archive", func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
	})
	mux.HandleFunc("POST /containers/abc123/start", func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusNoContent)
	})
	mux.HandleFunc("POST /containers/abc123/wait", func(w http.ResponseWriter, _ *http.Request) {
		// Simulate Docker API sending 200 headers immediately before the container exits.
		w.WriteHeader(http.StatusOK)
		if fl, ok := w.(http.Flusher); ok {
			fl.Flush()
		}
		time.Sleep(40 * time.Millisecond)
		waitCompleted.Store(true)
		_, _ = w.Write([]byte(`{"StatusCode":0}`))
	})
	mux.HandleFunc("GET /containers/abc123/logs", func(w http.ResponseWriter, _ *http.Request) {
		if !waitCompleted.Load() {
			t.Errorf("logs fetched before wait body completed")
			return
		}
		payload := `{"mode":"docker_ephemeral","scanInterface":"eth0"}`
		hdr := make([]byte, 8)
		hdr[0] = 1
		binary.BigEndian.PutUint32(hdr[4:8], uint32(len(payload)))
		_, _ = w.Write(hdr)
		_, _ = w.Write([]byte(payload))
	})
	mux.HandleFunc("DELETE /containers/abc123", func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusNoContent)
	})
	srv := &http.Server{Handler: mux}
	go func() { _ = srv.Serve(ln) }()
	defer srv.Close()

	fakeBin := filepath.Join(t.TempDir(), "net-doctor")
	if err := os.WriteFile(fakeBin, []byte("ELF"), 0o755); err != nil {
		t.Fatal(err)
	}

	c := NewClient(sock)
	rep, err := c.RunEphemeralHostProbe(context.Background(), "debian:bookworm-slim", fakeBin, model.PrivilegedOptions{})
	if err != nil {
		t.Fatalf("RunEphemeralHostProbe failed: %v", err)
	}
	if rep.Mode != "docker_ephemeral" || rep.ProbeImage != "debian:bookworm-slim" {
		t.Fatalf("unexpected report: %+v", rep)
	}
	hc := capturedCreate["HostConfig"].(map[string]any)
	if hc["Privileged"] != false {
		t.Fatalf("expected Privileged=false, got %v", hc["Privileged"])
	}
	if hc["NetworkMode"] != "host" {
		t.Fatalf("expected NetworkMode=host, got %v", hc["NetworkMode"])
	}
	if _, hasBinds := hc["Binds"]; hasBinds {
		t.Fatalf("expected no host Binds")
	}
}
