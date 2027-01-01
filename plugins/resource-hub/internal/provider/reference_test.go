package provider

import (
	"context"
	"fmt"
	"linuxwebtool.local/resource-hub/internal/domain"
	"linuxwebtool.local/resource-hub/internal/storage"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestReferenceSources(t *testing.T) {
	s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/rfc/rfc9110.txt":
			fmt.Fprint(w, "Request for Comments: 9110\nHTTP Semantics")
		case "/api/query":
			fmt.Fprint(w, `<feed><entry><id>http://arxiv.org/abs/1706.03762v1</id><title>Attention</title><author><name>A</name></author></entry></feed>`)
		default:
			http.NotFound(w, r)
		}
	}))
	defer s.Close()
	layout, err := storage.EnsureLayout(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	reg := NewRegistry(nil, RuntimeContext{Layout: layout, AllowHTTPForTest: true, AllowPrivateIPForTest: true})
	if err := reg.LoadAll(); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct{ src, q, id, format string }{{"rfc-editor", "RFC 9110", "9110", "txt"}, {"arxiv", "1706.03762v1", "1706.03762v1", "pdf"}} {
		cfg, ok := reg.GetConfig(tc.src)
		if !ok || cfg.Enabled {
			t.Fatalf("missing or enabled: %s", tc.src)
		}
		cfg.BaseURL = s.URL
		cfg.AllowedHosts = []string{"127.0.0.1"}
		cfg.Enabled = true
		ctx := context.Background()
		if _, err := reg.UpsertConfig(ctx, cfg, true, false); err != nil {
			t.Fatal(err)
		}
		p, _ := reg.Get(tc.src)
		page, err := p.Search(ctx, domain.SearchQuery{Keyword: tc.q}, "")
		if err != nil || len(page.Items) != 1 || page.Items[0].ExternalID != tc.id {
			t.Fatalf("%+v %v", page, err)
		}
		if _, err := p.Resolve(ctx, tc.id, tc.format); err != nil {
			t.Fatal(err)
		}
		if _, err := p.Resolve(ctx, "../bad", tc.format); err == nil {
			t.Fatal("invalid identifier")
		}
		if tc.src == "arxiv" {
			page, err = p.Search(ctx, domain.SearchQuery{Keyword: "1706.03762v2"}, "")
			if err != nil || len(page.Items) > 0 {
				t.Fatal("silently substituted revision")
			}
		}
	}
}

func TestOfficialArticleRejectsNavigationAndLogin(t *testing.T) {
	for _, html := range []string{"<html>login</html>", "<div id='UCAP-CONTENT'><script>bad()</script></div>", "<div id='UCAP-CONTENT'>truncated"} {
		if _, err := articleText([]byte(html)); err == nil {
			t.Fatal("accepted unverified page", html)
		}
	}
}

func TestFederalPDFRequiresTrustedOrigin(t *testing.T) {
	cfg := domain.SourceConfig{ID: "federal-register", Capabilities: []domain.Capability{domain.CapDownload}, RightsStatus: domain.RightsOpenAccess, Mapping: map[string]string{"pdfUrl": "$.pdf_url"}, AllowedHosts: []string{"www.govinfo.gov"}}
	p := &RestJSONProvider{cfg: cfg}
	row := map[string]any{"id": "2026-1", "title": "public notice", "pdf_url": "https://example.org/a.pdf"}
	item, _, valid := p.mapItem(row, "policy")
	if !valid || len(item.Formats) != 0 {
		t.Fatal(item)
	}
	row["pdf_url"] = "https://www.govinfo.gov/content/pkg/FR-2026-12-31/pdf/2026-1.pdf"
	item, _, valid = p.mapItem(row, "policy")
	if !valid || len(item.Formats) != 1 || item.Formats[0].FormatID != "pdf" {
		t.Fatal(item)
	}
}
