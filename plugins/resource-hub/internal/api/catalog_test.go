package api_test

import (
	"fmt"
	"linuxwebtool.local/resource-hub/internal/domain"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestTypeMappingAndRestrictedCatalog(t *testing.T) {
	env := setupOfflineEnv(t)
	base := env.server.URL + "/api/v1/"
	def := domain.ResourceType{ID: "electronics.datasheet", Name: "芯片手册", Fields: []domain.TypeField{{Key: "model", Type: "string", Label: "型号", Required: true, Filter: true}}}
	if status, out := doJSON(t, "POST", base+"types", def); status != 200 {
		t.Fatal(status, out)
	}
	if status, _ := doJSON(t, "POST", base+"types", def); status != 409 {
		t.Fatal(status)
	}
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		fmt.Fprint(w, `{"results":[{"id":"1","title":"Alpha","partNumber":"X1"},{"id":"2","title":"Beta","partNumber":"X2"}]}`)
	}))
	defer upstream.Close()
	cfg := domain.SourceConfig{SchemaVersion: 1, ID: "vendor-one", Name: "Vendor", Adapter: "rest-json", Enabled: true, BaseURL: upstream.URL, AllowedHosts: []string{"127.0.0.1"}, Capabilities: []domain.Capability{domain.CapSearch}, ResourceTypes: []string{def.ID}, Mapping: map[string]string{"metadata.model": "$.partNumber"}}
	invalid := cfg
	invalid.Mapping = nil
	if status, _ := doJSON(t, "POST", base+"providers/import", map[string]any{"config": invalid}); status != 400 {
		t.Fatal("required mapping", status)
	}
	for _, id := range []string{"vendor-one", "vendor-two"} {
		cfg.ID = id
		if status, out := doJSON(t, "POST", base+"providers/import", map[string]any{"config": cfg}); status != 200 {
			t.Fatal(status, out)
		}
	}
	_, out := doJSON(t, "POST", base+"search", domain.SearchQuery{Type: def.ID, Keyword: "chip", Filters: map[string]string{"model": "X2"}})
	sess := waitSearchDone(t, env.server.URL, out["id"].(string))
	if len(sess.Sources) != 2 {
		t.Fatal(sess)
	}
	for _, st := range sess.Sources {
		if len(st.Items) != 1 || st.Items[0].Title != "Beta" {
			t.Fatal(st)
		}
	}
	if status, out := doJSON(t, "POST", base+"downloads", map[string]string{"resourceId": "vendor-one::2", "formatId": "pdf"}); status != 403 {
		t.Fatal(status, out)
	}
}
