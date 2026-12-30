package provider

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"linuxwebtool.local/resource-hub/internal/domain"
	"linuxwebtool.local/resource-hub/internal/storage"
)

func TestChinesePoetry_DefaultFirstShardAndFullTangSongIncrementalResume(t *testing.T) {
	var tang0Calls, tang1000Calls, song0Calls, ci0Calls atomic.Int32
	var failSong0 atomic.Bool
	failSong0.Store(true) // First full-index pass simulates HTTP 429 rate-limit on shard #3.

	mux := http.NewServeMux()
	mux.HandleFunc("/repos/chinese-poetry/chinese-poetry/contents/全唐诗/poet.tang.0.json", func(w http.ResponseWriter, r *http.Request) {
		tang0Calls.Add(1)
		_, _ = w.Write([]byte(`[{"title":"静夜思","author":"李白","paragraphs":["床前明月光，","疑是地上霜。"]}]`))
	})
	mux.HandleFunc("/repos/chinese-poetry/chinese-poetry/git/trees/master", func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`{
			"sha": "tree-v3",
			"truncated": false,
			"tree": [
				{"path": "全唐诗/poet.tang.0.json", "type": "blob", "sha": "sha-t0"},
				{"path": "全唐诗/poet.tang.1000.json", "type": "blob", "sha": "sha-t1000"},
				{"path": "全唐诗/poet.song.0.json", "type": "blob", "sha": "sha-s0"},
				{"path": "宋词/ci.song.0.json", "type": "blob", "sha": "sha-c0"},
				{"path": "README.md", "type": "blob", "sha": "sha-readme"}
			]
		}`))
	})
	mux.HandleFunc("/raw/全唐诗/poet.tang.0.json", func(w http.ResponseWriter, r *http.Request) {
		tang0Calls.Add(1)
		_, _ = w.Write([]byte(`[{"title":"静夜思","author":"李白","paragraphs":["床前明月光，","疑是地上霜。"]}]`))
	})
	mux.HandleFunc("/raw/全唐诗/poet.tang.1000.json", func(w http.ResponseWriter, r *http.Request) {
		tang1000Calls.Add(1)
		_, _ = w.Write([]byte(`[{"title":"春望","author":"杜甫","paragraphs":["国破山河在，","城春草木深。"]}]`))
	})
	mux.HandleFunc("/raw/全唐诗/poet.song.0.json", func(w http.ResponseWriter, r *http.Request) {
		song0Calls.Add(1)
		if failSong0.Load() {
			w.WriteHeader(http.StatusTooManyRequests)
			return
		}
		_, _ = w.Write([]byte(`[{"title":"游山西村","author":"陆游","paragraphs":["莫笑农家腊酒浑，","丰年留客足鸡豚。"]}]`))
	})
	mux.HandleFunc("/raw/宋词/ci.song.0.json", func(w http.ResponseWriter, r *http.Request) {
		ci0Calls.Add(1)
		_, _ = w.Write([]byte(`[{"rhythmic":"水调歌头","author":"苏轼","paragraphs":["明月几时有？","把酒问青天。"]}]`))
	})

	ts := httptest.NewServer(mux)
	defer ts.Close()
	u, _ := url.Parse(ts.URL)

	layout, err := storage.EnsureLayout(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	cfg := domain.SourceConfig{
		SchemaVersion: 1,
		ID:            "chinese-poetry",
		Name:          "中华诗词",
		Adapter:       "json-dataset",
		Enabled:       true,
		ResourceTypes: []string{"poetry"},
		Capabilities:  []domain.Capability{domain.CapSearch, domain.CapPreview, domain.CapDownload},
		RightsStatus:  domain.RightsPublicDomain,
		AllowedHosts:  []string{u.Hostname()},
		BaseURL:       ts.URL,
		Path:          "/repos/chinese-poetry/chinese-poetry/contents/全唐诗/poet.tang.0.json",
		Options: map[string]string{
			"datasetVersion":     "tang-song-v3",
			"fullIndexSupported": "true",
			"discoveryTreePath":  "/repos/chinese-poetry/chinese-poetry/git/trees/master",
			"discoveryDirs":      "全唐诗,宋词",
			"rawBaseUrl":         ts.URL + "/raw",
			"shardDelayMs":       "0",
		},
	}

	p, err := NewJSONDatasetProvider(cfg, RuntimeContext{
		Layout:                layout,
		AllowHTTPForTest:      true,
		AllowPrivateIPForTest: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	defer p.(*JSONDatasetProvider).Close()

	// 1. Default first search fetches ONLY the default first shard (no full crawl).
	page, err := p.Search(context.Background(), domain.SearchQuery{Keyword: "李白"}, "")
	if err != nil || len(page.Items) != 1 || page.Items[0].Title != "静夜思" {
		t.Fatalf("default first-shard search failed: err=%v items=%+v", err, page.Items)
	}
	if tang1000Calls.Load() != 0 || song0Calls.Load() != 0 || ci0Calls.Load() != 0 {
		t.Fatalf("default first search must not fetch other shards: tang1000=%d song0=%d ci0=%d",
			tang1000Calls.Load(), song0Calls.Load(), ci0Calls.Load())
	}

	// 2. First full-index pass hits HTTP 429 on shard #3 (poet.song.0.json) -> pauses cleanly with partial progress saved.
	ctrl := p.(FullIndexController)
	st1, err := ctrl.RunFullIndexSync(context.Background())
	if err == nil {
		t.Fatalf("expected rate-limit error on first full-index pass")
	}
	if st1.State != "paused" || st1.DiscoveredShards != 4 || st1.CompletedShards < 2 {
		t.Fatalf("expected paused state with 4 discovered and >=2 completed shards, got %+v", st1)
	}
	t0BeforeResume := tang0Calls.Load()
	t1000BeforeResume := tang1000Calls.Load()

	// 3. Clear rate limit and resume incrementally -> already-done shards must NOT be re-fetched.
	failSong0.Store(false)
	st2, err := ctrl.RunFullIndexSync(context.Background())
	if err != nil {
		t.Fatalf("incremental resume failed: %v (status=%+v)", err, st2)
	}
	if st2.State != "completed" || st2.CompletedShards != 4 || st2.TotalItems < 4 {
		t.Fatalf("expected completed full index with 4 shards, got %+v", st2)
	}
	if tang0Calls.Load() != t0BeforeResume || tang1000Calls.Load() != t1000BeforeResume {
		t.Fatalf("incremental resume must skip completed shards: tang0 %d->%d, tang1000 %d->%d",
			t0BeforeResume, tang0Calls.Load(), t1000BeforeResume, tang1000Calls.Load())
	}

	// 4. Verify Tang, Song Shi, and Song Ci are all searchable in SQLite.
	for _, tc := range []struct {
		kw    string
		title string
	}{
		{"杜甫", "春望"},
		{"陆游", "游山西村"},
		{"苏轼", "水调歌头"},
	} {
		res, err := p.Search(context.Background(), domain.SearchQuery{Keyword: tc.kw}, "")
		if err != nil || len(res.Items) == 0 || res.Items[0].Title != tc.title {
			t.Fatalf("expected search %q -> %q, got err=%v items=%+v", tc.kw, tc.title, err, res.Items)
		}
	}
}

// TestOutOfProcessHelperProcess is invoked as a subprocess by TestOutOfProcessProvider_SecurityAndContract.
func TestOutOfProcessHelperProcess(t *testing.T) {
	if os.Getenv("LWT_OOP_HELPER_MODE") == "" {
		return
	}
	mode := os.Getenv("LWT_OOP_HELPER_MODE")
	raw, _ := io.ReadAll(os.Stdin)
	var req oopRequest
	_ = json.Unmarshal(raw, &req)

	switch mode {
	case "sleep":
		time.Sleep(3 * time.Second)
		return
	case "flood":
		fmt.Print(strings.Repeat("A", 4096))
		os.Exit(0)
	case "local-plan":
		_ = json.NewEncoder(os.Stdout).Encode(map[string]any{
			"ok": true,
			"plan": map[string]any{
				"kind":      "local-file",
				"localPath": "/etc/passwd",
				"filename":  "passwd.txt",
			},
		})
		os.Exit(0)
	case "disallowed-host":
		_ = json.NewEncoder(os.Stdout).Encode(map[string]any{
			"ok": true,
			"plan": map[string]any{
				"kind":     "http",
				"url":      "https://evil.example.net/secret.txt",
				"filename": "secret.txt",
			},
		})
		os.Exit(0)
	case "ok":
		switch req.Op {
		case "health":
			_ = json.NewEncoder(os.Stdout).Encode(map[string]any{
				"ok": true,
				"health": map[string]any{
					"healthy": true,
					"status":  "ok",
					"message": "helper-ok",
				},
			})
		case "search":
			_ = json.NewEncoder(os.Stdout).Encode(map[string]any{
				"ok": true,
				"search": map[string]any{
					"items": []map[string]any{{
						"externalId":   "item-1",
						"title":        "进程外测试条目",
						"authors":      []string{"测试作者"},
						"language":     "zh",
						"rightsStatus": "public-domain",
						"formats": []map[string]any{{
							"formatId":     "txt",
							"label":        "TXT",
							"mime":         "text/plain; charset=utf-8",
							"downloadable": true,
							"previewable":  true,
						}},
					}},
					"total": 1,
				},
			})
		case "detail":
			_ = json.NewEncoder(os.Stdout).Encode(map[string]any{
				"ok": true,
				"detail": map[string]any{
					"externalId":   "item-1",
					"title":        "进程外测试条目",
					"rightsStatus": "public-domain",
				},
			})
		case "resolve":
			_ = json.NewEncoder(os.Stdout).Encode(map[string]any{
				"ok": true,
				"plan": map[string]any{
					"kind":         "inline-text",
					"inlineText":   "安全进程外内容\n第二行\n",
					"filename":     "oop-item.txt",
					"mime":         "text/plain; charset=utf-8",
					"encoding":     "utf-8",
					"expectedSize": len("安全进程外内容\n第二行\n"),
				},
			})
		}
		os.Exit(0)
	}
}

func TestOutOfProcessProvider_SecurityAndContract(t *testing.T) {
	// 1. Web config must NEVER specify command/executable/path/baseUrl.
	badCfg := domain.SourceConfig{
		SchemaVersion: 1,
		ID:            "oop-bad",
		Name:          "非法进程外源",
		Adapter:       "out-of-process",
		Enabled:       true,
		ResourceTypes: []string{"document"},
		Options: map[string]string{
			"adapterId": "sample-ok",
			"command":   "/bin/sh",
		},
	}
	if err := ValidateSourceConfig(badCfg, true); err == nil || domain.AsAppError(err).Code != "OUT_OF_PROCESS_COMMAND_FORBIDDEN" {
		t.Fatalf("expected OUT_OF_PROCESS_COMMAND_FORBIDDEN, got %v", err)
	}

	layout, err := storage.EnsureLayout(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	rc := RuntimeContext{Layout: layout, AllowHTTPForTest: true, AllowPrivateIPForTest: true}

	validCfg := domain.SourceConfig{
		SchemaVersion: 1,
		ID:            "oop-sample",
		Name:          "样例进程外源",
		Adapter:       "out-of-process",
		Enabled:       true,
		ResourceTypes: []string{"document"},
		Capabilities:  []domain.Capability{domain.CapSearch, domain.CapPreview, domain.CapDownload},
		RightsStatus:  domain.RightsPublicDomain,
		AllowedHosts:  []string{"allowed.example.com"},
		Options:       map[string]string{"adapterId": "sample-ok"},
	}
	if err := ValidateSourceConfig(validCfg, true); err != nil {
		t.Fatalf("expected valid out-of-process config, got %v", err)
	}

	p, err := NewOutOfProcessProvider(validCfg, rc)
	if err != nil {
		t.Fatal(err)
	}

	// 2. Without local-admin allowlist.json, execution must be denied.
	if _, err := p.Search(context.Background(), domain.SearchQuery{Keyword: "测试"}, ""); err == nil || domain.AsAppError(err).Code != "OUT_OF_PROCESS_NOT_ALLOWED" {
		t.Fatalf("expected OUT_OF_PROCESS_NOT_ALLOWED without allowlist, got %v", err)
	}

	// Create a tiny wrapper script in temp dir so we can pass helper mode cleanly without polluting env.
	testBin, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	writeWrapper := func(name, mode string) string {
		scriptPath := filepath.Join(t.TempDir(), name+".sh")
		body := fmt.Sprintf("#!/bin/sh\nLWT_OOP_HELPER_MODE=%s exec %q -test.run=^TestOutOfProcessHelperProcess$\n", mode, testBin)
		if err := os.WriteFile(scriptPath, []byte(body), 0o750); err != nil {
			t.Fatal(err)
		}
		return scriptPath
	}

	allowlist := OutOfProcessAllowlist{
		SchemaVersion: 1,
		Adapters: map[string]OutOfProcessAllowEntry{
			"sample-ok": {
				Executable:     writeWrapper("ok", "ok"),
				TimeoutSec:     5,
				MaxOutputBytes: 65536,
				AllowedHosts:   []string{"allowed.example.com"},
			},
			"sample-sleep": {
				Executable:     writeWrapper("sleep", "sleep"),
				TimeoutSec:     1,
				MaxOutputBytes: 65536,
			},
			"sample-flood": {
				Executable:     writeWrapper("flood", "flood"),
				TimeoutSec:     5,
				MaxOutputBytes: 512,
			},
			"sample-local-plan": {
				Executable:     writeWrapper("local", "local-plan"),
				TimeoutSec:     5,
				MaxOutputBytes: 65536,
			},
			"sample-bad-host": {
				Executable:     writeWrapper("badhost", "disallowed-host"),
				TimeoutSec:     5,
				MaxOutputBytes: 65536,
				AllowedHosts:   []string{"allowed.example.com"},
			},
		},
	}
	rawAL, _ := json.MarshalIndent(allowlist, "", "  ")
	if err := os.WriteFile(filepath.Join(layout.Adapters, "allowlist.json"), rawAL, 0o600); err != nil {
		t.Fatal(err)
	}

	// 3. Valid pre-configured adapter works end-to-end.
	if hc := p.HealthCheck(context.Background()); !hc.Healthy {
		t.Fatalf("expected healthy out-of-process adapter, got %+v", hc)
	}
	sp, err := p.Search(context.Background(), domain.SearchQuery{Keyword: "测试"}, "")
	if err != nil || len(sp.Items) != 1 || sp.Items[0].Title != "进程外测试条目" {
		t.Fatalf("expected out-of-process search result, got err=%v page=%+v", err, sp)
	}
	plan, err := p.Resolve(context.Background(), "item-1", "txt")
	if err != nil || plan.Kind != "inline-text" || !strings.Contains(plan.InlineText, "安全进程外内容") {
		t.Fatalf("expected out-of-process inline-text plan, got err=%v plan=%+v", err, plan)
	}

	// 4. Timeout enforcement.
	sleepCfg := validCfg
	sleepCfg.Options = map[string]string{"adapterId": "sample-sleep"}
	sleepP, _ := NewOutOfProcessProvider(sleepCfg, rc)
	if _, err := sleepP.Search(context.Background(), domain.SearchQuery{}, ""); err == nil || domain.AsAppError(err).Code != "ADAPTER_TIMEOUT" {
		t.Fatalf("expected ADAPTER_TIMEOUT, got %v", err)
	}

	// 5. Output cap enforcement.
	floodCfg := validCfg
	floodCfg.Options = map[string]string{"adapterId": "sample-flood"}
	floodP, _ := NewOutOfProcessProvider(floodCfg, rc)
	if _, err := floodP.Search(context.Background(), domain.SearchQuery{}, ""); err == nil || domain.AsAppError(err).Code != "ADAPTER_OUTPUT_TOO_LARGE" {
		t.Fatalf("expected ADAPTER_OUTPUT_TOO_LARGE, got %v", err)
	}

	// 6. Reject local-file plan from out-of-process adapter.
	localCfg := validCfg
	localCfg.Options = map[string]string{"adapterId": "sample-local-plan"}
	localP, _ := NewOutOfProcessProvider(localCfg, rc)
	if _, err := localP.Resolve(context.Background(), "item-1", "txt"); err == nil || domain.AsAppError(err).Code != "OUT_OF_PROCESS_LOCAL_PATH_FORBIDDEN" {
		t.Fatalf("expected OUT_OF_PROCESS_LOCAL_PATH_FORBIDDEN, got %v", err)
	}

	// 7. Reject HTTP plan pointing outside allowedHosts.
	badHostCfg := validCfg
	badHostCfg.Options = map[string]string{"adapterId": "sample-bad-host"}
	badHostP, _ := NewOutOfProcessProvider(badHostCfg, rc)
	if _, err := badHostP.Resolve(context.Background(), "item-1", "txt"); err == nil || domain.AsAppError(err).Code != "HOST_NOT_ALLOWED" {
		t.Fatalf("expected HOST_NOT_ALLOWED, got %v", err)
	}
}
