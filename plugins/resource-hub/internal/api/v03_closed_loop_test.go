package api

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"linuxwebtool.local/resource-hub/internal/domain"
	"linuxwebtool.local/resource-hub/internal/download"
	"linuxwebtool.local/resource-hub/internal/provider"
	"linuxwebtool.local/resource-hub/internal/search"
	"linuxwebtool.local/resource-hub/internal/storage"
)

func TestV03_ClosedLoop_WebDAV_S3_Aria2_AndFileEndpoints(t *testing.T) {
	stateDir := t.TempDir()
	store, err := storage.Open(stateDir)
	if err != nil {
		t.Fatalf("open sqlite store: %v", err)
	}
	defer store.Close()

	// Isolated HTTP fixture server for aria2 download closed loop.
	fixtureText := "黄帝内经素问\n上古天真论第一\n昔在黄帝，生而神灵。\n"
	fixtureSum := sha256.Sum256([]byte(fixtureText))
	fixtureSHA := hex.EncodeToString(fixtureSum[:])

	fixtureSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/books/":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"results":[{"id":101,"title":"黄帝内经测试本","authors":[{"name":"佚名"}],"languages":["zh"],"formats":{"text/plain; charset=utf-8":"` + "http://" + r.Host + `/files/huangdi.txt"}}]}`))
		case "/files/huangdi.txt":
			w.Header().Set("Content-Type", "text/plain; charset=utf-8")
			_, _ = w.Write([]byte(fixtureText))
		default:
			http.NotFound(w, r)
		}
	}))
	defer fixtureSrv.Close()
	fixtureURL, _ := url.Parse(fixtureSrv.URL)

	rc := provider.RuntimeContext{
		Layout:                store.Layout(),
		AllowHTTPForTest:      true,
		AllowPrivateIPForTest: true,
	}
	reg := provider.NewRegistry(store, rc)
	if err := reg.LoadAll(); err != nil {
		t.Fatal(err)
	}

	// Register a test REST source pointing at the isolated fixture server.
	_, err = reg.UpsertConfig(context.Background(), domain.SourceConfig{
		SchemaVersion: 1,
		ID:            "test-http-source",
		Name:          "隔离 HTTP 测试源",
		Adapter:       "rest-json",
		Enabled:       true,
		ResourceTypes: []string{"ancient-book"},
		Capabilities:  []domain.Capability{domain.CapSearch, domain.CapPreview, domain.CapDownload},
		RightsStatus:  domain.RightsPublicDomain,
		AllowedHosts:  []string{fixtureURL.Hostname()},
		BaseURL:       fixtureSrv.URL,
		Path:          "/books/",
		Query:         map[string]string{"search": "{{keyword}}"},
		ItemsPath:     "$.results[*]",
		Mapping: map[string]string{
			"externalId": "$.id",
			"title":      "$.title",
			"author":     "$.authors[0].name",
			"formats":    "$.formats",
		},
	}, true, false)
	if err != nil {
		t.Fatal(err)
	}

	searchSvc := search.NewService(reg, store, rc)
	engine := download.NewEngine(store, reg, rc)
	engine.Start()
	defer engine.Stop()

	srv := NewServer(store, reg, searchSvc, engine, nil)
	srv.SetTestNetworkOverrides(true, true)
	apiTS := httptest.NewServer(srv.Handler())
	defer apiTS.Close()

	// --- Isolated mock aria2 JSON-RPC 2.0 server ---
	t.Setenv("TEST_ARIA2_RPC_SECRET", "s3cr3t-aria2")
	var (
		aria2Mu       sync.Mutex
		aria2AddCalls int
		aria2Polls    int
		aria2TokenOK  bool
		aria2Target   string
	)
	aria2Srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			ID     string `json:"id"`
			Method string `json:"method"`
			Params []any  `json:"params"`
		}
		_ = json.NewDecoder(r.Body).Decode(&req)
		aria2Mu.Lock()
		defer aria2Mu.Unlock()

		if len(req.Params) > 0 && req.Params[0] == "token:s3cr3t-aria2" {
			aria2TokenOK = true
		}

		switch req.Method {
		case "aria2.getVersion":
			_ = json.NewEncoder(w).Encode(map[string]any{"id": req.ID, "result": map[string]any{"version": "1.37.0"}})
		case "aria2.addUri":
			aria2AddCalls++
			uris, _ := req.Params[1].([]any)
			opts, _ := req.Params[2].(map[string]any)
			dlURL, _ := uris[0].(string)
			dir, _ := opts["dir"].(string)
			outName, _ := opts["out"].(string)
			// Fetch from isolated fixture server and write into aria2 dir/out.
			fResp, ferr := http.Get(dlURL)
			if ferr != nil {
				_ = json.NewEncoder(w).Encode(map[string]any{"id": req.ID, "error": map[string]any{"code": 1, "message": ferr.Error()}})
				return
			}
			body, _ := io.ReadAll(fResp.Body)
			_ = fResp.Body.Close()
			aria2Target = filepath.Join(dir, outName)
			_ = os.WriteFile(aria2Target, body, 0o640)
			_ = json.NewEncoder(w).Encode(map[string]any{"id": req.ID, "result": "gid-test-001"})
		case "aria2.tellStatus":
			aria2Polls++
			status := "active"
			completed := "10"
			if aria2Polls >= 2 {
				status = "complete"
				completed = "60"
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"id": req.ID,
				"result": map[string]any{
					"gid":             "gid-test-001",
					"status":          status,
					"totalLength":     "60",
					"completedLength": completed,
				},
			})
		default:
			_ = json.NewEncoder(w).Encode(map[string]any{"id": req.ID, "result": "ok"})
		}
	}))
	defer aria2Srv.Close()

	// --- Isolated WebDAV server ---
	t.Setenv("TEST_WEBDAV_USER", "davuser")
	t.Setenv("TEST_WEBDAV_PASS", "davpass")
	var (
		davMu     sync.Mutex
		davPath   string
		davBody   []byte
		davAuthOK bool
	)
	davSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodPut {
			u, p, ok := r.BasicAuth()
			b, _ := io.ReadAll(r.Body)
			davMu.Lock()
			davAuthOK = ok && u == "davuser" && p == "davpass"
			davPath = r.URL.Path
			davBody = b
			davMu.Unlock()
			w.WriteHeader(http.StatusCreated)
			return
		}
		w.WriteHeader(http.StatusMethodNotAllowed)
	}))
	defer davSrv.Close()
	davURL, _ := url.Parse(davSrv.URL)

	// --- Isolated S3 server ---
	t.Setenv("TEST_S3_AK", "AKIAEXAMPLE123")
	t.Setenv("TEST_S3_SK", "SECRETEXAMPLE456")
	var (
		s3Mu      sync.Mutex
		s3Path    string
		s3Auth    string
		s3Payload string
		s3Body    []byte
	)
	s3Srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodPut {
			b, _ := io.ReadAll(r.Body)
			s3Mu.Lock()
			s3Path = r.URL.Path
			s3Auth = r.Header.Get("Authorization")
			s3Payload = r.Header.Get("X-Amz-Content-Sha256")
			s3Body = b
			s3Mu.Unlock()
			w.WriteHeader(http.StatusOK)
			return
		}
		w.WriteHeader(http.StatusMethodNotAllowed)
	}))
	defer s3Srv.Close()
	s3URL, _ := url.Parse(s3Srv.URL)

	// Enable aria2 + WebDAV + S3 in settings.
	cfg := store.GetSettings()
	cfg.Aria2 = domain.Aria2Settings{
		Enabled:       true,
		RPCEndpoint:   aria2Srv.URL,
		SecretRef:     "TEST_ARIA2_RPC_SECRET",
		AllowLoopback: true,
	}
	cfg.RemoteExport = domain.RemoteExportSettings{
		Enabled: true,
		WebDAV: domain.WebDAVSettings{
			Endpoint:     davSrv.URL + "/dav",
			BasePath:     "lwt-exports",
			AllowedHosts: []string{davURL.Hostname()},
			UsernameRef:  "TEST_WEBDAV_USER",
			PasswordRef:  "TEST_WEBDAV_PASS",
		},
		S3: domain.S3Settings{
			Endpoint:     s3Srv.URL,
			Region:       "us-east-1",
			Bucket:       "lwt-bucket",
			Prefix:       "books",
			AllowedHosts: []string{s3URL.Hostname()},
			AccessKeyRef: "TEST_S3_AK",
			SecretKeyRef: "TEST_S3_SK",
			PathStyle:    true,
		},
	}
	cfgBytes, _ := json.Marshal(cfg)
	putReq, _ := http.NewRequest(http.MethodPut, apiTS.URL+"/api/v1/settings", bytes.NewReader(cfgBytes))
	putReq.Header.Set("Content-Type", "application/json")
	putResp, err := http.DefaultClient.Do(putReq)
	if err != nil || putResp.StatusCode != http.StatusOK {
		t.Fatalf("PUT settings failed: err=%v status=%v", err, putResp)
	}
	_ = putResp.Body.Close()

	// 1. Test aria2 connectivity.
	a2TestResp, err := http.Post(apiTS.URL+"/api/v1/aria2/test", "application/json", nil)
	if err != nil || a2TestResp.StatusCode != http.StatusOK {
		t.Fatalf("aria2 test failed: err=%v status=%v", err, a2TestResp)
	}
	_ = a2TestResp.Body.Close()

	// 2. Search fixture source so it populates Detail cache, then enqueue HTTP download through aria2!
	sess, err := searchSvc.StartSearch(context.Background(), domain.SearchQuery{
		Keyword:   "黄帝内经",
		SourceIDs: []string{"test-http-source"},
	})
	if err != nil {
		t.Fatal(err)
	}
	var foundRes domain.Resource
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		snap, serr := searchSvc.GetSession(sess.ID)
		if serr == nil && snap.Status != "running" {
			if st, ok := snap.Sources["test-http-source"]; ok && len(st.Items) > 0 {
				foundRes = st.Items[0]
				break
			}
		}
		time.Sleep(20 * time.Millisecond)
	}
	if foundRes.ID == "" {
		t.Fatalf("expected fixture search to find resource")
	}

	enqBody, _ := json.Marshal(map[string]any{
		"resourceId":     foundRes.ID,
		"formatId":       foundRes.Formats[0].FormatID,
		"options":        map[string]any{"exportUtf8": true, "keepOriginal": true},
		"idempotencyKey": "aria2-loop-1",
	})
	enqResp, err := http.Post(apiTS.URL+"/api/v1/downloads", "application/json", bytes.NewReader(enqBody))
	if err != nil || (enqResp.StatusCode != http.StatusAccepted && enqResp.StatusCode != http.StatusOK) {
		t.Fatalf("enqueue download failed: err=%v status=%v", err, enqResp)
	}
	var enqOut struct {
		Task domain.DownloadTask `json:"task"`
	}
	_ = json.NewDecoder(enqResp.Body).Decode(&enqOut)
	_ = enqResp.Body.Close()

	// Wait for aria2-delegated download task to complete!
	var finalTask *domain.DownloadTask
	dlDeadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(dlDeadline) {
		if tk, ok := store.GetTask(enqOut.Task.ID); ok && tk.State == domain.StateCompleted {
			finalTask = tk
			break
		}
		time.Sleep(25 * time.Millisecond)
	}
	if finalTask == nil || finalTask.OriginalFileID == "" {
		tk, _ := store.GetTask(enqOut.Task.ID)
		t.Fatalf("expected aria2-delegated task to complete, got %+v", tk)
	}

	aria2Mu.Lock()
	if aria2AddCalls != 1 || aria2Polls < 2 || !aria2TokenOK {
		t.Fatalf("expected aria2 closed loop (add=1, polls>=2, tokenOK=true), got add=%d polls=%d tokenOK=%v",
			aria2AddCalls, aria2Polls, aria2TokenOK)
	}
	aria2Mu.Unlock()

	origFile, ok := store.GetFile(finalTask.OriginalFileID)
	if !ok || origFile.SHA256 != fixtureSHA {
		t.Fatalf("expected published original file with sha256=%s, got %+v", fixtureSHA, origFile)
	}

	// 3. Push the completed file to isolated WebDAV server and verify auth, path & bytes.
	davResp, err := http.Post(apiTS.URL+"/api/v1/files/"+origFile.ID+"/remote-export", "application/json",
		strings.NewReader(`{"target":"webdav","remoteName":"huangdi-dav.txt"}`))
	if err != nil || davResp.StatusCode != http.StatusOK {
		t.Fatalf("WebDAV export failed: err=%v status=%v", err, davResp)
	}
	_ = davResp.Body.Close()
	davMu.Lock()
	if !davAuthOK || davPath != "/dav/lwt-exports/huangdi-dav.txt" || string(davBody) != fixtureText {
		t.Fatalf("WebDAV verification failed: authOK=%v path=%q bodyLen=%d", davAuthOK, davPath, len(davBody))
	}
	davMu.Unlock()

	// 4. Push the completed file to isolated S3 server and verify SigV4, path, SHA-256 & bytes.
	s3Resp, err := http.Post(apiTS.URL+"/api/v1/files/"+origFile.ID+"/remote-export", "application/json",
		strings.NewReader(`{"target":"s3","remoteName":"huangdi-s3.txt"}`))
	if err != nil || s3Resp.StatusCode != http.StatusOK {
		t.Fatalf("S3 export failed: err=%v status=%v", err, s3Resp)
	}
	_ = s3Resp.Body.Close()
	s3Mu.Lock()
	if s3Path != "/lwt-bucket/books/huangdi-s3.txt" ||
		!strings.HasPrefix(s3Auth, "AWS4-HMAC-SHA256 Credential=AKIAEXAMPLE123/") ||
		s3Payload != fixtureSHA ||
		string(s3Body) != fixtureText {
		t.Fatalf("S3 verification failed: path=%q auth=%q sha=%q bodyLen=%d", s3Path, s3Auth, s3Payload, len(s3Body))
	}
	s3Mu.Unlock()

	// 5. Verify new v0.3 file location & excerpt endpoints (for disk-explorer & local-tts).
	locResp, err := http.Get(apiTS.URL + "/api/v1/files/" + origFile.ID + "/location")
	if err != nil || locResp.StatusCode != http.StatusOK {
		t.Fatalf("GET /location failed: err=%v status=%v", err, locResp)
	}
	var locOut map[string]any
	_ = json.NewDecoder(locResp.Body).Decode(&locOut)
	_ = locResp.Body.Close()
	if locOut["target"] != "container" || !strings.HasSuffix(locOut["directoryPath"].(string), "/downloads") {
		t.Fatalf("unexpected /location payload: %+v", locOut)
	}

	excResp, err := http.Get(apiTS.URL + "/api/v1/files/" + origFile.ID + "/excerpt?maxChars=10")
	if err != nil || excResp.StatusCode != http.StatusOK {
		t.Fatalf("GET /excerpt failed: err=%v status=%v", err, excResp)
	}
	var excOut map[string]any
	_ = json.NewDecoder(excResp.Body).Decode(&excOut)
	_ = excResp.Body.Close()
	if excOut["text"] == "" || excOut["fileId"] != origFile.ID {
		t.Fatalf("unexpected /excerpt payload: %+v", excOut)
	}

	// 6. Verify /api/v1/integrations/capabilities lists all 4 same-origin sibling plugins.
	capResp, err := http.Get(apiTS.URL + "/api/v1/integrations/capabilities")
	if err != nil || capResp.StatusCode != http.StatusOK {
		t.Fatalf("GET /integrations/capabilities failed: err=%v", err)
	}
	var capOut struct {
		Capabilities []map[string]any `json:"capabilities"`
	}
	_ = json.NewDecoder(capResp.Body).Decode(&capOut)
	_ = capResp.Body.Close()
	seen := map[string]bool{}
	for _, c := range capOut.Capabilities {
		if id, ok := c["id"].(string); ok {
			seen[id] = true
		}
	}
	for _, reqID := range []string{"mcp-tools", "reference-rag", "local-tts", "disk-explorer", "notify-center", "out-of-process-adapter"} {
		if !seen[reqID] {
			t.Fatalf("expected capability %q in /integrations/capabilities, got %+v", reqID, capOut.Capabilities)
		}
	}
}
