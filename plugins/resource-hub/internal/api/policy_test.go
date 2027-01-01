package api_test

import (
	"context"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	resourcehub "linuxwebtool.local/resource-hub"
	"linuxwebtool.local/resource-hub/internal/api"
	"linuxwebtool.local/resource-hub/internal/domain"
	"linuxwebtool.local/resource-hub/internal/download"
	"linuxwebtool.local/resource-hub/internal/provider"
	"linuxwebtool.local/resource-hub/internal/search"
	"linuxwebtool.local/resource-hub/internal/storage"
)

type policyTransport struct{ index, article string }

func (f policyTransport) RoundTrip(r *http.Request) (*http.Response, error) {
	if r.URL.Host != "www.gov.cn" {
		return nil, fmt.Errorf("unexpected origin")
	}
	body := f.article
	if strings.HasSuffix(r.URL.Path, ".json") {
		body = f.index
	}
	return &http.Response{Request: r, StatusCode: 200, Header: http.Header{}, Body: io.NopCloser(strings.NewReader(body))}, nil
}

func TestPolicyEndToEnd(t *testing.T) {
	f := policyTransport{index: `[{"TITLE":"国务院关于修改和废止部分行政法规的决定","URL":"https://www.gov.cn/zhengce/content/202612/content_7090197.htm","DOCRELPUBTIME":"2026-12-31"}]`, article: `<nav>ignore</nav><div id="UCAP-CONTENT"><div><p>国务院决定</p><script>ignore</script><p>第二条</p></div></div>`}
	store, err := storage.Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	rc := provider.RuntimeContext{Layout: store.Layout(), HTTPClientOverride: &http.Client{Transport: f}}
	reg := provider.NewRegistry(store, rc)
	if err := reg.LoadAll(); err != nil {
		t.Fatal(err)
	}
	cfg, _ := reg.GetConfig("gov-cn")
	cfg.Enabled = true
	if _, err := reg.UpsertConfig(context.Background(), cfg, true, false); err != nil {
		t.Fatal(err)
	}
	svc := search.NewService(reg, store, rc)
	eng := download.NewEngine(store, reg, rc)
	eng.Start()
	defer eng.Stop()
	ts := httptest.NewServer(api.NewServer(store, reg, svc, eng, resourcehub.UIAssets).Handler())
	defer ts.Close()
	base := ts.URL + "/api/v1/"
	_, data := doJSON(t, "POST", base+"search", domain.SearchQuery{Keyword: "修改和废止部分行政法规", SourceIDs: []string{"gov-cn"}})
	sess := waitSearchDone(t, ts.URL, data["id"].(string))
	items := sess.Sources["gov-cn"].Items
	if len(items) == 0 {
		t.Fatalf("no results: %+v", sess.Sources)
	}
	first := items[0]
	reference := map[string]any{"schemaVersion": 1, "sourceKey": "gov-cn", "identifier": map[string]string{"scheme": "gov-cn", "value": first.ExternalID}}
	if status, out := doJSON(t, "POST", base+"references/resolve", reference); status != 200 || out["match"] != "exact" {
		t.Fatal(status, out)
	}
	reference["identifier"] = map[string]string{"scheme": "gov-cn", "value": "https://example.org/private.htm"}
	if status, _ := doJSON(t, "POST", base+"references/resolve", reference); status != 400 {
		t.Fatal(status)
	}
	if err := store.RecordCatalog(items); err != nil {
		t.Fatal(err)
	}
	revs, err := store.Revisions(first.ID)
	if err != nil || len(revs) != 1 {
		t.Fatal(revs, err)
	}
	changed := first
	changed.Title += "（修订）"
	if err := store.RecordCatalog([]domain.Resource{changed}); err != nil {
		t.Fatal(err)
	}
	revs, err = store.Revisions(first.ID)
	if err != nil || len(revs) != 2 {
		t.Fatal(revs, err)
	}
	status, out := doJSON(t, "POST", base+"downloads", download.EnqueueRequest{ResourceID: first.ID, FormatID: "txt"})
	if status != 202 {
		t.Fatal(status, out)
	}
	task := waitTaskState(t, ts.URL, out["task"].(map[string]any)["id"].(string), domain.StateCompleted)
	if task.BytesDownloaded == 0 {
		t.Fatal("empty file")
	}
	t.Logf("policy body %d bytes", task.BytesDownloaded)
	files := store.ListFiles()
	if len(files) == 0 {
		t.Fatal("no saved files")
	}
	b, err := os.ReadFile(filepath.Join(store.Layout().Root, files[0].RelativePath))
	if err != nil || strings.Contains(string(b), "ignore") || !strings.Contains(string(b), "第二条") {
		t.Fatal("unexpected body", string(b), err)
	}
	if status, out := doJSON(t, "POST", base+"providers/gov-cn/rollback", nil); status != 200 || out["enabled"] != false {
		t.Fatal(status, out)
	}
}
