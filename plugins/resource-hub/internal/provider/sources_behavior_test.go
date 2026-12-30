package provider

import (
	"context"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"

	"linuxwebtool.local/resource-hub/internal/domain"
	"linuxwebtool.local/resource-hub/internal/storage"
)

func TestGitTreeProvider_TruncatedFallbackSubtreeWalk(t *testing.T) {
	mux := http.NewServeMux()
	mux.HandleFunc("/repos/org/daizhige/git/trees/master", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if r.URL.Query().Get("recursive") == "1" {
			// Simulate GitHub returning truncated=true for large repos.
			_, _ = w.Write([]byte(`{"sha":"root-sha","truncated":true,"tree":[{"path":"README.md","type":"blob","sha":"b0","size":10}]}`))
			return
		}
		// Non-recursive root tree returns top-level subtrees.
		_, _ = w.Write([]byte(`{"sha":"root-sha","truncated":false,"tree":[
			{"path":"医家","type":"tree","sha":"sha-medical"},
			{"path":"史部","type":"tree","sha":"sha-history"}
		]}`))
	})
	mux.HandleFunc("/repos/org/daizhige/git/trees/sha-medical", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"sha":"sha-medical","truncated":false,"tree":[
			{"path":"黄帝内经素问.txt","type":"blob","sha":"b1","size":1024}
		]}`))
	})
	mux.HandleFunc("/repos/org/daizhige/git/trees/sha-history", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"sha":"sha-history","truncated":false,"tree":[
			{"path":"史记.txt","type":"blob","sha":"b2","size":2048}
		]}`))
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
		ID:            "daizhige-trunc",
		Name:          "殆知阁测试",
		Adapter:       "git-tree",
		Enabled:       true,
		ResourceTypes: []string{"ancient-book"},
		Capabilities:  []domain.Capability{domain.CapSearch, domain.CapDownload},
		RightsStatus:  domain.RightsPublicDomain,
		AllowedHosts:  []string{u.Hostname()},
		BaseURL:       ts.URL,
		Path:          "/repos/org/daizhige/git/trees/master",
		Query:         map[string]string{"recursive": "1"},
		Options: map[string]string{
			"rawBaseUrl": ts.URL + "/raw",
			"extensions": ".txt",
		},
	}

	p, err := NewGitTreeProvider(cfg, RuntimeContext{
		Layout:                layout,
		AllowHTTPForTest:      true,
		AllowPrivateIPForTest: true,
	})
	if err != nil {
		t.Fatal(err)
	}

	res, err := p.(Syncer).Sync(context.Background())
	if err != nil {
		t.Fatalf("Sync failed: %v", err)
	}
	if res.Truncated {
		t.Fatalf("expected truncated=false after subtree fallback walk, got %+v", res)
	}
	if res.ItemCount != 2 {
		t.Fatalf("expected 2 items recovered from subtrees, got %d (%+v)", res.ItemCount, res)
	}

	page, err := p.Search(context.Background(), domain.SearchQuery{Keyword: "黄帝内经"}, "")
	if err != nil || len(page.Items) != 1 || page.Items[0].ExternalID != "医家/黄帝内经素问.txt" {
		t.Fatalf("expected 医家/黄帝内经素问.txt in search results, got err=%v items=%+v", err, page.Items)
	}
}

func TestJSONDatasetProvider_MultiShardAndRealChinesePoetrySchemas(t *testing.T) {
	mux := http.NewServeMux()
	mux.HandleFunc("/全唐诗/poet.tang.0.json", func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`[{"title":"静夜思","author":"李白","paragraphs":["床前明月光，","疑是地上霜。"]}]`))
	})
	mux.HandleFunc("/宋词/ci.song.0.json", func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`[{"rhythmic":"水调歌头","author":"苏轼","paragraphs":["明月几时有？","把酒问青天。"]}]`))
	})
	mux.HandleFunc("/诗经/shijing.json", func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`[{"title":"关雎","chapter":"国风","section":"周南","content":["关关雎鸠，","在河之洲。"]}]`))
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
		ID:            "poetry-multi",
		Name:          "中华诗词多数据集",
		Adapter:       "json-dataset",
		Enabled:       true,
		ResourceTypes: []string{"poetry"},
		Capabilities:  []domain.Capability{domain.CapSearch, domain.CapPreview, domain.CapDownload},
		RightsStatus:  domain.RightsPublicDomain,
		AllowedHosts:  []string{u.Hostname()},
		BaseURL:       ts.URL,
		Path:          "/全唐诗/poet.tang.0.json",
		Options: map[string]string{
			"datasetVersion": "multi-v2",
			"paths":          "/全唐诗/poet.tang.0.json, /宋词/ci.song.0.json, /诗经/shijing.json",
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

	syncRes, err := p.(Syncer).Sync(context.Background())
	if err != nil {
		t.Fatalf("multi-shard Sync failed: %v", err)
	}
	if syncRes.ItemCount != 3 {
		t.Fatalf("expected 3 items across 3 shards, got %d", syncRes.ItemCount)
	}

	// Verify Song Ci rhythmic field and Shijing content/chapter/section fields.
	ciPage, err := p.Search(context.Background(), domain.SearchQuery{Keyword: "水调歌头"}, "")
	if err != nil || len(ciPage.Items) != 1 || ciPage.Items[0].Title != "水调歌头" {
		t.Fatalf("expected Song Ci match, got err=%v items=%+v", err, ciPage.Items)
	}
	sjPage, err := p.Search(context.Background(), domain.SearchQuery{Keyword: "关雎"}, "")
	if err != nil || len(sjPage.Items) != 1 || sjPage.Items[0].Edition != "国风·周南" {
		t.Fatalf("expected Shijing match with edition 国风·周南, got err=%v items=%+v", err, sjPage.Items)
	}
	plan, err := p.Resolve(context.Background(), sjPage.Items[0].ExternalID, "txt-utf8")
	if err != nil || !strings.Contains(plan.InlineText, "关关雎鸠，\n在河之洲。") {
		t.Fatalf("expected preserved line breaks in Shijing poem, got err=%v text=%q", err, plan.InlineText)
	}
}
