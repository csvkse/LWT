package api

import (
	"encoding/json"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"linuxwebtool.local/resource-hub/internal/domain"
	"linuxwebtool.local/resource-hub/internal/storage"
)

func TestAgentArchive(t *testing.T) {
	root := t.TempDir()
	db, e := storage.Open(root)
	if e != nil {
		t.Fatal(e)
	}
	defer db.Close()
	t.Setenv("LWT_INTERNAL_SECRET", "test-only")
	sock := filepath.Join(root, "worker.sock")
	l, e := net.Listen("unix", sock)
	if e != nil {
		t.Fatal(e)
	}
	var calls atomic.Int32
	worker := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/collect":
			w.Write([]byte(`{"text":"字幕文本","method":"subtitle","language":"zh"}`))
		case "/capabilities":
			w.Write([]byte(`{"profiles":["demo"],"skills":["notes@1"],"templates":["summary@1"],"revision":"v1"}`))
		case "/run":
			calls.Add(1)
			var req map[string]any
			if json.NewDecoder(r.Body).Decode(&req) != nil || req["text"] != "原稿内容" || req["revision"] != "v1" {
				t.Error("input not pinned")
			}
			w.Write([]byte(`{"summary":"检索测试唯一词","chapters":[{"title":"开头","paragraph":1,"evidence":"原稿内容"}],"runId":"fake"}`))
		default:
			t.Errorf("unexpected %s", r.URL.Path)
		}
	})}
	go worker.Serve(l)
	defer worker.Close()
	if e = os.WriteFile(filepath.Join(root, "agent.json"), []byte(`{"admin":"admin","socket":"`+sock+`","collectorSocket":"`+sock+`"}`), 0600); e != nil {
		t.Fatal(e)
	}
	if e = os.WriteFile(filepath.Join(root, "exports", "example.txt"), []byte("原稿内容"), 0600); e != nil {
		t.Fatal(e)
	}
	_, e = db.SaveFile(domain.StoredFile{ID: "demo", Title: "原稿", Filename: "example.txt", RelativePath: "exports/example.txt", MIME: "text/plain", Kind: "export"})
	if e != nil {
		t.Fatal(e)
	}
	h := NewServer(db, nil, nil, nil, nil).Handler()
	call := func(method, path, body string, status int) string {
		t.Helper()
		r := httptest.NewRequest(method, "/api/v1/"+path, strings.NewReader(body))
		r.Header.Set("X-LWT-Internal-Secret", "test-only")
		r.Header.Set("X-LWT-Auth-User", "admin")
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		if w.Code != status {
			t.Fatalf("%s %d %s", path, w.Code, w.Body.String())
		}
		return w.Body.String()
	}
	w := httptest.NewRecorder()
	h.ServeHTTP(w, httptest.NewRequest("POST", "/api/v1/agent-jobs", nil))
	if w.Code != 403 {
		t.Fatalf("untrusted request %d", w.Code)
	}
	collected := call("POST", "agent-collect", `{"url":"https://youtu.be/abcdefghijk"}`, 200)
	var transcript struct{ FileID string }
	if json.Unmarshal([]byte(collected), &transcript) != nil || transcript.FileID == "" {
		t.Fatal(collected)
	}
	if call("GET", "files/"+transcript.FileID+"/content", "", 200) != "字幕文本" {
		t.Fatal("wrong transcript")
	}
	call("POST", "agent-sources", `{"id":"notes","name":"笔记","enabled":true,"profile":"demo","skills":["notes@1"],"promptTemplate":"summary@1","promptVars":{"language":"zh-CN","maxPoints":5}}`, 200)
	body := `{"sourceId":"notes","sourceRevision":1,"input":{"kind":"library-text","fileId":"demo"},"idempotencyKey":"unique-key"}`
	scheduled := strings.Replace(strings.Replace(body, "unique-key", "later", 1), "{", `{"runAt":"`+time.Now().Add(time.Hour).Format(time.RFC3339)+`",`, 1)
	var scheduledPin struct{ Snapshot string }
	json.Unmarshal([]byte(call("POST", "agent-sources/notes/preview", scheduled, 200)), &scheduledPin)
	scheduled = strings.Replace(scheduled, "{", `{"snapshot":"`+scheduledPin.Snapshot+`",`, 1)
	var future struct{ JobID string }
	json.Unmarshal([]byte(call("POST", "agent-jobs", scheduled, 202)), &future)
	call("POST", "agent-jobs/"+future.JobID+"/cancel", "", 200)
	preview := call("POST", "agent-sources/notes/preview", body, 200)
	var stamp struct{ Snapshot string }
	if json.Unmarshal([]byte(preview), &stamp) != nil || stamp.Snapshot == "" {
		t.Fatal(preview)
	}
	call("POST", "agent-jobs", body, 409)
	body = strings.Replace(body, "{", `{"snapshot":"`+stamp.Snapshot+`",`, 1)
	if calls.Load() != 0 {
		t.Fatal("preview ran worker")
	}
	call("POST", "agent-jobs", body, 202)
	call("POST", "agent-jobs", body, 202)
	call("POST", "agent-jobs", strings.Replace(body, "demo", "other", 1), 409)
	for i := 0; i < 150; i++ {
		jobs := call("GET", "agent-jobs", "", 200)
		if strings.Contains(jobs, "succeeded") {
			if calls.Load() != 1 || !strings.Contains(call("GET", "library/search?q=检索测试唯一词", "", 200), "检索测试唯一词") {
				t.Fatal(jobs)
			}
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal(call("GET", "agent-jobs", "", 200))
}

func TestVideoURLs(t *testing.T) {
	for input, want := range map[string]string{
		"https://www.bilibili.com/video/BV1234567890/?p=2&token=abc": "https://www.bilibili.com/video/BV1234567890?p=2",
		"https://youtu.be/abcdefghijk?t=5":                           "https://www.youtube.com/watch?v=abcdefghijk",
		"https://www.youtube.com/shorts/abcdefghijk":                 "https://www.youtube.com/watch?v=abcdefghijk",
		"https://www.douyin.com/video/1234567890123456789":           "https://www.douyin.com/video/1234567890123456789",
		"https://127.0.0.1/watch?v=abcdefghijk":                      "",
		"https://www.youtube.com.evil.test/watch?v=abcdefghijk":      "",
		"https://user@www.youtube.com/watch?v=abcdefghijk":           "",
		"https://www.youtube.com/playlist?list=abc":                  "",
	} {
		if got := resolveVideo(t.Context(), input); got != want {
			t.Errorf("%s -> %s", input, got)
		}
	}
}

func TestAgentEvidence(t *testing.T) {
	var out agentResult
	if json.Unmarshal([]byte(`{"summary":"摘要","runId":"x","chapters":[{"title":"A","paragraph":2,"evidence":"证据"}]}`), &out) != nil {
		t.Fatal()
	}
	if !out.valid("第一行\n\n第二行证据") || out.valid("证据\n无") {
		t.Fatal("incorrect evidence check")
	}
}
