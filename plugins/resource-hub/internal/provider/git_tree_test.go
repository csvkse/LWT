package provider

import (
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"

	"linuxwebtool.local/resource-hub/internal/domain"
)

func TestGitTreeRateLimit403ClassifiedAsRetryable(t *testing.T) {
	var gotAuth string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotAuth = r.Header.Get("Authorization")
		w.Header().Set("X-RateLimit-Remaining", "0")
		w.WriteHeader(http.StatusForbidden)
	}))
	defer srv.Close()

	t.Setenv("GITHUB_TOKEN", "ghp_should_not_leak_to_non_github")
	cfg := domain.SourceConfig{
		ID:      "test-tree",
		Adapter: "git-tree",
		BaseURL: srv.URL,
		Path:    "/tree",
	}
	p := &GitTreeProvider{cfg: cfg, client: srv.Client()}
	_, err := p.fetchTree(context.Background(), srv.URL+"/tree")
	if err == nil {
		t.Fatal("expected error for 403 rate limit")
	}
	appErr := domain.AsAppError(err)
	if appErr.Code != "GIT_TREE_RATE_LIMITED" || !appErr.Retryable {
		t.Fatalf("unexpected error: code=%s retryable=%v msg=%s", appErr.Code, appErr.Retryable, appErr.Message)
	}
	if gotAuth != "" {
		t.Fatalf("GITHUB_TOKEN leaked to non-github host: %q", gotAuth)
	}
}

func TestOpenAPISpecDescriptionClean(t *testing.T) {
	raw, err := os.ReadFile("sources/openapi-spec.json")
	if err != nil {
		t.Fatalf("read openapi-spec.json: %v", err)
	}
	if strings.Contains(string(raw), "古籍") {
		t.Fatalf("openapi-spec.json still contains leftover ancient-book description")
	}
}
