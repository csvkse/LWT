package api_test

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	resourcehub "linuxwebtool.local/resource-hub"
	"linuxwebtool.local/resource-hub/internal/api"
	"linuxwebtool.local/resource-hub/internal/domain"
	"linuxwebtool.local/resource-hub/internal/download"
	"linuxwebtool.local/resource-hub/internal/provider"
	"linuxwebtool.local/resource-hub/internal/search"
	"linuxwebtool.local/resource-hub/internal/storage"
)

type testEnv struct {
	stateDir string
	store    *storage.Store
	registry *provider.Registry
	search   *search.Service
	engine   *download.Engine
	server   *httptest.Server
	upstream *httptest.Server
}

func setupOfflineEnv(t *testing.T) *testEnv {
	t.Helper()
	testdataDir := filepath.Join("..", "..", "testdata")

	readFixture := func(name string) []byte {
		b, err := os.ReadFile(filepath.Join(testdataDir, name))
		if err != nil {
			t.Fatalf("read fixture %s: %v", name, err)
		}
		return b
	}

	var upstreamURL string
	resumePayload := []byte("0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz\n黄帝内经断点续传校验内容\n")
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.URL.Path == "/git/tree":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write(readFixture("daizhige_tree.json"))
		case strings.HasPrefix(r.URL.Path, "/git/raw/"):
			w.Header().Set("Content-Type", "text/plain; charset=utf-8")
			_, _ = w.Write(readFixture("daizhige_huangdi.txt"))
		case r.URL.Path == "/gutendex/books/":
			w.Header().Set("Content-Type", "application/json")
			raw := strings.ReplaceAll(string(readFixture("gutendex_books.json")), "BASE_URL", upstreamURL)
			_, _ = w.Write([]byte(raw))
		case r.URL.Path == "/files/23839-0.txt" || r.URL.Path == "/files/1342-0.txt":
			w.Header().Set("Content-Type", "text/plain; charset=utf-8")
			w.Header().Set("ETag", `"etag-resume-v1"`)
			if rng := r.Header.Get("Range"); strings.HasPrefix(rng, "bytes=") {
				var start int
				_, _ = fmt.Sscanf(rng, "bytes=%d-", &start)
				if start >= 0 && start < len(resumePayload) {
					w.Header().Set("Content-Range", fmt.Sprintf("bytes %d-%d/%d", start, len(resumePayload)-1, len(resumePayload)))
					w.WriteHeader(http.StatusPartialContent)
					_, _ = w.Write(resumePayload[start:])
					return
				}
			}
			_, _ = w.Write(resumePayload)
		case r.URL.Path == "/poetry/tang.json":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write(readFixture("chinese_poetry_tang.json"))
		case r.URL.Path == "/broken":
			w.WriteHeader(http.StatusInternalServerError)
			_, _ = w.Write([]byte("upstream exploded"))
		case r.URL.Path == "/html/catalog":
			w.Header().Set("Content-Type", "text/html; charset=utf-8")
			_, _ = w.Write(readFixture("html_catalog.html"))
		case r.URL.Path == "/books/lunyu.txt":
			w.Header().Set("Content-Type", "text/plain; charset=utf-8")
			_, _ = w.Write([]byte("学而时习之，不亦说乎。\n"))
		case r.URL.Path == "/wiki/api.php":
			w.Header().Set("Content-Type", "application/json")
			if r.URL.Query().Get("prop") == "extracts" {
				_, _ = w.Write([]byte(`{"query":{"pages":{"1001":{"title":"黄帝内经","extract":"黄帝内经分为素问与灵枢。"}}}}`))
				return
			}
			_, _ = w.Write(readFixture("mediawiki_search.json"))
		case r.URL.Path == "/opds/feed.xml":
			w.Header().Set("Content-Type", "application/atom+xml")
			_, _ = w.Write(readFixture("opds_feed.xml"))
		case r.URL.Path == "/download/sunzi.txt":
			w.Header().Set("Content-Type", "text/plain; charset=utf-8")
			_, _ = w.Write([]byte("兵者，国之大事，死生之地，存亡之道，不可不察也。\n"))
		default:
			http.NotFound(w, r)
		}
	}))
	upstreamURL = upstream.URL
	t.Cleanup(upstream.Close)

	stateDir := t.TempDir()
	store, err := storage.Open(stateDir)
	if err != nil {
		t.Fatal(err)
	}
	rc := provider.RuntimeContext{
		Layout:                store.Layout(),
		AllowHTTPForTest:      true,
		AllowPrivateIPForTest: true,
	}
	reg := provider.NewRegistry(store, rc)
	if err := reg.LoadAll(); err != nil {
		t.Fatal(err)
	}

	// Point built-in providers to offline mock upstream server.
	ctx := context.Background()
	upsert := func(cfg domain.SourceConfig) {
		t.Helper()
		if _, err := reg.UpsertConfig(ctx, cfg, true, false); err != nil {
			t.Fatalf("upsert %s: %v", cfg.ID, err)
		}
	}

	upsert(domain.SourceConfig{
		SchemaVersion: 1, ID: "daizhige", Name: "殆知阁(离线)", Adapter: "git-tree", Enabled: true, Builtin: true,
		ResourceTypes: []string{"ancient-book"}, Capabilities: []domain.Capability{domain.CapSearch, domain.CapPreview, domain.CapDownload, domain.CapConvert},
		RightsStatus: domain.RightsPublicDomain, License: "Public Domain",
		AllowedHosts: []string{"127.0.0.1"}, BaseURL: upstreamURL, Path: "/git/tree",
		Options: map[string]string{"rawBaseUrl": upstreamURL + "/git/raw", "extensions": ".txt"},
	})
	upsert(domain.SourceConfig{
		SchemaVersion: 1, ID: "gutendex", Name: "Gutendex(离线)", Adapter: "rest-json", Enabled: true, Builtin: true,
		ResourceTypes: []string{"ebook", "ancient-book"}, Capabilities: []domain.Capability{domain.CapSearch, domain.CapPreview, domain.CapDownload, domain.CapConvert},
		RightsStatus: domain.RightsPublicDomain, License: "Project Gutenberg",
		AllowedHosts: []string{"127.0.0.1"}, BaseURL: upstreamURL, Path: "/gutendex/books/",
		Query: map[string]string{"search": "{{keyword}}", "page": "{{page}}"}, ItemsPath: "$.results[*]",
		Mapping: map[string]string{"externalId": "$.id", "title": "$.title", "author": "$.authors[0].name", "language": "$.languages[0]", "formats": "$.formats"},
	})
	upsert(domain.SourceConfig{
		SchemaVersion: 1, ID: "chinese-poetry", Name: "中华诗词(离线)", Adapter: "json-dataset", Enabled: true, Builtin: true,
		ResourceTypes: []string{"poetry"}, Capabilities: []domain.Capability{domain.CapSearch, domain.CapPreview, domain.CapDownload, domain.CapConvert},
		RightsStatus: domain.RightsPublicDomain, License: "MIT Dataset",
		AllowedHosts: []string{"127.0.0.1"}, BaseURL: upstreamURL, Path: "/poetry/tang.json",
		Options: map[string]string{"datasetVersion": "tang-v1"},
	})

	// Seed authorized local file.
	localDir := filepath.Join(store.Layout().Sources, "local")
	if err := os.WriteFile(filepath.Join(localDir, "本地黄帝内经注.txt"), []byte("本地授权注本：上古天真论。\n"), 0o640); err != nil {
		t.Fatal(err)
	}

	searchSvc := search.NewService(reg, store, rc)
	engine := download.NewEngine(store, reg, rc)
	engine.Start()
	t.Cleanup(engine.Stop)

	apiSrv := api.NewServer(store, reg, searchSvc, engine, resourcehub.UIAssets)
	ts := httptest.NewServer(apiSrv.Handler())
	t.Cleanup(ts.Close)

	return &testEnv{
		stateDir: stateDir,
		store:    store,
		registry: reg,
		search:   searchSvc,
		engine:   engine,
		server:   ts,
		upstream: upstream,
	}
}

func doJSON(t *testing.T, method, url string, body any) (int, map[string]any) {
	t.Helper()
	var r io.Reader
	if body != nil {
		b, err := json.Marshal(body)
		if err != nil {
			t.Fatal(err)
		}
		r = bytes.NewReader(b)
	}
	req, err := http.NewRequest(method, url, r)
	if err != nil {
		t.Fatal(err)
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(resp.Body)
	var out map[string]any
	_ = json.Unmarshal(raw, &out)
	return resp.StatusCode, out
}

func waitSearchDone(t *testing.T, baseURL, searchID string) domain.SearchSession {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		resp, err := http.Get(baseURL + "/api/v1/search/" + searchID)
		if err != nil {
			t.Fatal(err)
		}
		var sess domain.SearchSession
		_ = json.NewDecoder(resp.Body).Decode(&sess)
		_ = resp.Body.Close()
		if sess.Status != "running" {
			return sess
		}
		time.Sleep(30 * time.Millisecond)
	}
	t.Fatalf("search %s did not finish in time", searchID)
	return domain.SearchSession{}
}

func waitTaskState(t *testing.T, baseURL, taskID string, want domain.DownloadState) domain.DownloadTask {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		resp, err := http.Get(baseURL + "/api/v1/downloads/" + taskID)
		if err != nil {
			t.Fatal(err)
		}
		var task domain.DownloadTask
		_ = json.NewDecoder(resp.Body).Decode(&task)
		_ = resp.Body.Close()
		if task.State == want {
			return task
		}
		time.Sleep(30 * time.Millisecond)
	}
	t.Fatalf("task %s did not reach %s", taskID, want)
	return domain.DownloadTask{}
}

func TestP0_EndToEnd_HuangdiPoetryPartialFailureIdempotencyAndFiles(t *testing.T) {
	env := setupOfflineEnv(t)

	// 1. Add a broken provider to test multi-source partial failure isolation.
	code, _ := doJSON(t, http.MethodPost, env.server.URL+"/api/v1/providers", domain.SourceConfig{
		SchemaVersion: 1, ID: "broken-site", Name: "故障站点", Adapter: "rest-json", Enabled: true,
		ResourceTypes: []string{"ancient-book", "ebook"}, Capabilities: []domain.Capability{domain.CapSearch},
		AllowedHosts: []string{"127.0.0.1"}, BaseURL: env.upstream.URL, Path: "/broken",
	})
	if code != http.StatusCreated {
		t.Fatalf("expected 201 creating broken-site, got %d", code)
	}

	// 2. Federated search for "黄帝内经" across ancient-book sources (daizhige, gutendex, local-library, broken-site).
	code, created := doJSON(t, http.MethodPost, env.server.URL+"/api/v1/search", map[string]any{
		"keyword": "黄帝内经",
		"type":    "ancient-book",
	})
	if code != http.StatusAccepted {
		t.Fatalf("expected 202 search create, got %d: %v", code, created)
	}
	sess := waitSearchDone(t, env.server.URL, created["id"].(string))

	if sess.Sources["broken-site"].Status != "error" {
		t.Fatalf("expected broken-site error, got %+v", sess.Sources["broken-site"])
	}
	if sess.Sources["daizhige"].Status != "ok" || len(sess.Sources["daizhige"].Items) < 2 {
		t.Fatalf("expected daizhige to return 黄帝内经 books, got %+v", sess.Sources["daizhige"])
	}
	if sess.Sources["gutendex"].Status != "ok" || len(sess.Sources["gutendex"].Items) == 0 {
		t.Fatalf("expected gutendex to return items, got %+v", sess.Sources["gutendex"])
	}
	if sess.Sources["local-library"].Status != "ok" || len(sess.Sources["local-library"].Items) != 1 {
		t.Fatalf("expected local-library to return 1 item, got %+v", sess.Sources["local-library"])
	}

	// Verify Gutendex sorts UTF-8 TXT first.
	gItem := sess.Sources["gutendex"].Items[0]
	if len(gItem.Formats) == 0 || gItem.Formats[0].FormatID != "txt-utf8" {
		t.Fatalf("expected gutendex to prefer txt-utf8 first, got %+v", gItem.Formats)
	}

	// 3. Preview & download a poem from chinese-poetry and verify exact line breaks are preserved.
	code, pSearch := doJSON(t, http.MethodPost, env.server.URL+"/api/v1/search", map[string]any{
		"keyword": "静夜思",
		"type":    "poetry",
	})
	if code != http.StatusAccepted {
		t.Fatalf("poetry search failed: %d", code)
	}
	pSess := waitSearchDone(t, env.server.URL, pSearch["id"].(string))
	if len(pSess.Sources["chinese-poetry"].Items) != 1 {
		t.Fatalf("expected 1 poem match, got %+v", pSess.Sources["chinese-poetry"])
	}
	poemID := pSess.Sources["chinese-poetry"].Items[0].ID

	// Enqueue with idempotency key twice -> second must return same task ID.
	dlBody := map[string]any{
		"resourceId":     poemID,
		"formatId":       "txt-utf8",
		"options":        map[string]any{"exportUtf8": true, "keepOriginal": true},
		"idempotencyKey": "idem-poem-001",
	}
	c1, r1 := doJSON(t, http.MethodPost, env.server.URL+"/api/v1/downloads", dlBody)
	c2, r2 := doJSON(t, http.MethodPost, env.server.URL+"/api/v1/downloads", dlBody)
	if c1 != http.StatusAccepted || c2 != http.StatusOK {
		t.Fatalf("expected idempotent 202 then 200, got %d and %d", c1, c2)
	}
	t1 := r1["task"].(map[string]any)["id"].(string)
	t2 := r2["task"].(map[string]any)["id"].(string)
	if t1 != t2 {
		t.Fatalf("idempotency violated: %s != %s", t1, t2)
	}

	doneTask := waitTaskState(t, env.server.URL, t1, domain.StateCompleted)
	if doneTask.OriginalFileID == "" || doneTask.ExportFileID == "" {
		t.Fatalf("expected both original and export file IDs, got %+v", doneTask)
	}

	// Verify illegal transition (Completed -> Pause) returns 409 Conflict.
	cPause, _ := doJSON(t, http.MethodPost, env.server.URL+"/api/v1/downloads/"+t1+"/pause", nil)
	if cPause != http.StatusConflict {
		t.Fatalf("expected 409 on pausing completed task, got %d", cPause)
	}

	// Delete task record -> registered final file must still be downloadable!
	cDel, _ := doJSON(t, http.MethodDelete, env.server.URL+"/api/v1/downloads/"+t1, nil)
	if cDel != http.StatusOK {
		t.Fatalf("expected 200 deleting completed task, got %d", cDel)
	}
	fResp, err := http.Get(env.server.URL + "/api/v1/files/" + doneTask.ExportFileID + "/content")
	if err != nil {
		t.Fatal(err)
	}
	for _, ch := range fResp.Header.Get("Content-Disposition") {
		if ch > 127 {
			t.Fatal("attachment header must be ASCII for ingress")
		}
	}
	contentBytes, _ := io.ReadAll(fResp.Body)
	_ = fResp.Body.Close()
	if fResp.StatusCode != http.StatusOK {
		t.Fatalf("expected file content 200 after task deletion, got %d", fResp.StatusCode)
	}
	if !strings.Contains(string(contentBytes), "床前明月光，\n疑是地上霜。\n举头望明月，\n低头思故乡。") {
		t.Fatalf("poem newlines not preserved: %q", string(contentBytes))
	}

	// 4. Reject arbitrary URL field on POST /api/v1/downloads.
	cArb, _ := doJSON(t, http.MethodPost, env.server.URL+"/api/v1/downloads", map[string]any{
		"resourceId": poemID,
		"url":        "http://169.254.169.254/latest/meta-data/",
	})
	if cArb != http.StatusBadRequest {
		t.Fatalf("expected 400 rejecting unknown url field, got %d", cArb)
	}

	// 5. Reject path traversal on local-library resource detail.
	cTrav, _ := doJSON(t, http.MethodGet, env.server.URL+"/api/v1/resources/local-library::..%2F..%2Fetc%2Fpasswd", nil)
	if cTrav != http.StatusForbidden {
		t.Fatalf("expected 403 on local path traversal, got %d", cTrav)
	}
}

func TestP0_RestartRecoveryPreservesPausedTasks(t *testing.T) {
	stateDir := t.TempDir()
	store, err := storage.Open(stateDir)
	if err != nil {
		t.Fatal(err)
	}
	rc := provider.RuntimeContext{Layout: store.Layout(), AllowHTTPForTest: true, AllowPrivateIPForTest: true}
	reg := provider.NewRegistry(store, rc)
	_ = reg.LoadAll()

	// Seed one interrupted Downloading task and one manually Paused task.
	tRun, _, err := store.CreateOrGetTask(&domain.DownloadTask{
		ID: "dl-interrupted", ResourceID: "chinese-poetry::tang-001", SourceID: "chinese-poetry", ExternalID: "tang-001", State: domain.StateDownloading,
	})
	if err != nil {
		t.Fatal(err)
	}
	tPause, _, err := store.CreateOrGetTask(&domain.DownloadTask{
		ID: "dl-paused", ResourceID: "chinese-poetry::tang-002", SourceID: "chinese-poetry", ExternalID: "tang-002", State: domain.StatePaused,
	})
	if err != nil {
		t.Fatal(err)
	}

	// Simulate restart: reopen store from disk and run RecoverOnStartup.
	store2, err := storage.Open(stateDir)
	if err != nil {
		t.Fatal(err)
	}
	engine2 := download.NewEngine(store2, reg, rc)
	recovered, err := engine2.RecoverOnStartup()
	if err != nil {
		t.Fatal(err)
	}
	if recovered != 1 {
		t.Fatalf("expected 1 recovered task, got %d", recovered)
	}
	gotRun, _ := store2.GetTask(tRun.ID)
	gotPause, _ := store2.GetTask(tPause.ID)
	if gotRun.State != domain.StateQueued {
		t.Fatalf("expected interrupted task to be re-queued, got %s", gotRun.State)
	}
	if gotPause.State != domain.StatePaused {
		t.Fatalf("expected paused task to remain Paused after restart, got %s", gotPause.State)
	}
}

func TestP1_ResumeConfigImportAndNewAdapters(t *testing.T) {
	env := setupOfflineEnv(t)

	// 1. Pre-populate partial file + ETag to test HTTP 206 resume byte consistency.
	// First search gutendex so item 23839 is cached.
	cS, sObj := doJSON(t, http.MethodPost, env.server.URL+"/api/v1/search", map[string]any{
		"keyword": "黄帝内经", "sourceIds": []string{"gutendex"},
	})
	if cS != http.StatusAccepted {
		t.Fatal(cS)
	}
	waitSearchDone(t, env.server.URL, sObj["id"].(string))

	fullPayload := []byte("0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz\n黄帝内经断点续传校验内容\n")
	taskID := "dl-resume-test"
	partPath := filepath.Join(env.store.Layout().Partial, taskID+".part")
	if err := os.WriteFile(partPath, fullPayload[:20], 0o640); err != nil {
		t.Fatal(err)
	}
	_, _, err := env.store.CreateOrGetTask(&domain.DownloadTask{
		ID:         taskID,
		ResourceID: "gutendex::23839",
		SourceID:   "gutendex",
		ExternalID: "23839",
		FormatID:   "txt-utf8",
		Title:      "黄帝内经续传测试",
		ETag:       `"etag-resume-v1"`,
		State:      domain.StatePaused,
		Options:    domain.DownloadOptions{ExportUTF8: true, KeepOriginal: true},
	})
	if err != nil {
		t.Fatal(err)
	}
	// Resume via API -> should send Range: bytes=20- and produce byte-identical file.
	cRes, _ := doJSON(t, http.MethodPost, env.server.URL+"/api/v1/downloads/"+taskID+"/resume", nil)
	if cRes != http.StatusOK {
		t.Fatalf("expected 200 resume, got %d", cRes)
	}
	done := waitTaskState(t, env.server.URL, taskID, domain.StateCompleted)
	origResp, err := http.Get(env.server.URL + "/api/v1/files/" + done.OriginalFileID + "/content")
	if err != nil {
		t.Fatal(err)
	}
	gotBytes, _ := io.ReadAll(origResp.Body)
	_ = origResp.Body.Close()
	if !bytes.Equal(gotBytes, fullPayload) {
		t.Fatalf("resumed file bytes mismatch: got %q, want %q", string(gotBytes), string(fullPayload))
	}

	// 2. Import HTML, MediaWiki, and OPDS configs dynamically without recompilation.
	configs := []domain.SourceConfig{
		{
			SchemaVersion: 1, ID: "demo-html", Name: "HTML目录", Adapter: "html-css", Enabled: true,
			ResourceTypes: []string{"ancient-book"}, Capabilities: []domain.Capability{domain.CapSearch, domain.CapDownload},
			RightsStatus: domain.RightsPublicDomain, AllowedHosts: []string{"127.0.0.1"},
			BaseURL: env.upstream.URL, Path: "/html/catalog",
			Options: map[string]string{"itemTag": "li", "itemClass": "book-item", "linkClass": "book-link", "authorClass": "book-author"},
		},
		{
			SchemaVersion: 1, ID: "demo-wiki", Name: "Wiki百科", Adapter: "mediawiki", Enabled: true,
			ResourceTypes: []string{"document"}, Capabilities: []domain.Capability{domain.CapSearch, domain.CapDownload},
			RightsStatus: domain.RightsOpenAccess, AllowedHosts: []string{"127.0.0.1"},
			BaseURL: env.upstream.URL, Path: "/wiki/api.php",
		},
		{
			SchemaVersion: 1, ID: "demo-opds", Name: "OPDS书库", Adapter: "opds", Enabled: true,
			ResourceTypes: []string{"ebook"}, Capabilities: []domain.Capability{domain.CapSearch, domain.CapDownload},
			RightsStatus: domain.RightsPublicDomain, AllowedHosts: []string{"127.0.0.1"},
			BaseURL: env.upstream.URL, Path: "/opds/feed.xml",
		},
	}
	for _, cfg := range configs {
		cImp, body := doJSON(t, http.MethodPost, env.server.URL+"/api/v1/providers/import", map[string]any{
			"config": cfg, "overwrite": false, "testFirst": true,
		})
		if cImp != http.StatusOK {
			t.Fatalf("import %s failed (%d): %v", cfg.ID, cImp, body)
		}
	}

	// 3. Invalid config must NOT overwrite valid existing config.
	cBad, _ := doJSON(t, http.MethodPost, env.server.URL+"/api/v1/providers/import", map[string]any{
		"config": map[string]any{
			"schemaVersion": 1, "id": "demo-opds", "name": "Bad", "adapter": "opds", "enabled": true,
			"resourceTypes": []string{"ebook"}, "allowedHosts": []string{"127.0.0.1"},
			"baseUrl": env.upstream.URL + "/{{keyword}}", // illegal template in baseUrl
		},
		"overwrite": true, "testFirst": false,
	})
	if cBad != http.StatusBadRequest {
		t.Fatalf("expected 400 on invalid config overwrite, got %d", cBad)
	}
	if stillValid, ok := env.registry.GetConfig("demo-opds"); !ok || stillValid.Name != "OPDS书库" {
		t.Fatalf("valid config was corrupted by failed import: %+v", stillValid)
	}

	// 4. P2 independent: chapter merge + local library full-text search.
	// Download a second file (local-library) so we have >=2 files to merge.
	cDl2, rDl2 := doJSON(t, http.MethodPost, env.server.URL+"/api/v1/downloads", map[string]any{
		"resourceId": "local-library::本地黄帝内经注.txt",
		"formatId":   "txt",
		"options":    map[string]any{"exportUtf8": true, "keepOriginal": true},
	})
	if cDl2 != http.StatusAccepted {
		t.Fatalf("expected 202 local download, got %d", cDl2)
	}
	done2 := waitTaskState(t, env.server.URL, rDl2["task"].(map[string]any)["id"].(string), domain.StateCompleted)

	cMerge, merged := doJSON(t, http.MethodPost, env.server.URL+"/api/v1/files/merge", map[string]any{
		"fileIds": []string{done.ExportFileID, done2.ExportFileID},
		"title":   "黄帝内经合集",
	})
	if cMerge != http.StatusCreated || merged["kind"] != "merged" {
		t.Fatalf("expected 201 merged file, got %d: %v", cMerge, merged)
	}

	cLib, libRes := doJSON(t, http.MethodGet, env.server.URL+"/api/v1/library/search?q=%E4%B8%8A%E5%8F%A4%E5%A4%A9%E7%9C%9F", nil)
	if cLib != http.StatusOK {
		t.Fatalf("expected 200 library search, got %d", cLib)
	}
	hits, _ := libRes["hits"].([]any)
	if len(hits) == 0 {
		t.Fatalf("expected full-text hit in local library, got %v", libRes)
	}
}
