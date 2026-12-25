package ssrf

import (
	"context"
	"net/http"
	"net/http/httptest"
	"net/url"
	"testing"
	"time"
)

func TestValidateModelRedirectAllowlist(t *testing.T) {
	github := "https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0/kokoro-v1.0.int8.onnx"
	hf := "https://huggingface.co/rhasspy/piper-voices/resolve/main/en/en_US/lessac/medium/en_US-lessac-medium.onnx"
	allowed := []struct{ src, dst string }{
		{github, "https://release-assets.githubusercontent.com/github-production-release-asset/911666237/abc?sp=r&sig=x"},
		{hf, "https://us.aws.cdn.hf.co/xet-bridge-us/64949e47/blob?x=1"},
		{hf, "https://huggingface.co/api/resolve-cache/models/rhasspy/piper-voices/6f75de4/file.json?etag=%22x%22"},
		{hf, "https://cdn-lfs.hf.co/rhasspy/piper-voices/abc123?x=1"},
	}
	for _, tc := range allowed {
		u, _ := url.Parse(tc.dst)
		if err := ValidateModelRedirect(tc.src, u); err != nil {
			t.Fatalf("allowed redirect rejected: %s -> %s: %v", tc.src, tc.dst, err)
		}
	}
	blocked := []struct{ src, dst string }{
		// Non-official source may never redirect.
		{"https://example.com/model.onnx", "https://release-assets.githubusercontent.com/github-production-release-asset/1/x"},
		// Wrong scheme / host / path / credentials.
		{github, "http://release-assets.githubusercontent.com/github-production-release-asset/1/x"},
		{github, "https://evil.example.com/github-production-release-asset/1/x"},
		{github, "https://release-assets.githubusercontent.com/other/path"},
		{github, "https://user:pass@release-assets.githubusercontent.com/github-production-release-asset/1/x"},
		{hf, "https://us.aws.cdn.hf.co/other-bucket/blob"},
		{hf, "https://evil.cdn.hf.co/xet-bridge-us/blob"},
		{hf, "https://huggingface.co/api/resolve-cache/models/other/repo/file"},
		{hf, "http://huggingface.co/api/resolve-cache/models/rhasspy/piper-voices/x"},
		// SSRF-style targets.
		{github, "https://127.0.0.1/github-production-release-asset/1/x"},
		{hf, "https://169.254.169.254/latest/meta-data"},
	}
	for _, tc := range blocked {
		u, _ := url.Parse(tc.dst)
		if err := ValidateModelRedirect(tc.src, u); err == nil {
			t.Fatalf("blocked redirect accepted: %s -> %s", tc.src, tc.dst)
		}
	}
	if err := ValidateModelRedirect(github, nil); err == nil {
		t.Fatalf("nil target accepted")
	}
}

func TestModelDownloadClientRedirectGate(t *testing.T) {
	github := "https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0/kokoro-v1.0.int8.onnx"
	admin := "https://example.com/model.onnx"

	// Trusted built-in source: allowlisted official CDN hop is accepted, any
	// other hop is refused.
	trusted := NewHTTPClientForModelDownload(Policy{}, time.Second, github, true)
	goodReq, _ := http.NewRequest(http.MethodGet, "https://release-assets.githubusercontent.com/github-production-release-asset/1/x", nil)
	if err := trusted.CheckRedirect(goodReq, []*http.Request{goodReq}); err != nil {
		t.Fatalf("trusted source allowlisted redirect refused: %v", err)
	}
	badReq, _ := http.NewRequest(http.MethodGet, "https://evil.example.com/x", nil)
	if err := trusted.CheckRedirect(badReq, []*http.Request{badReq}); err == nil {
		t.Fatalf("trusted source non-official redirect accepted")
	}
	// Too many hops refused.
	if err := trusted.CheckRedirect(goodReq, []*http.Request{goodReq, goodReq, goodReq, goodReq}); err == nil {
		t.Fatalf("excessive redirect hops accepted")
	}

	// Admin / non-built-in source: redirects stay refused entirely.
	strict := NewHTTPClientForModelDownload(Policy{}, time.Second, admin, false)
	if err := strict.CheckRedirect(goodReq, []*http.Request{goodReq}); err == nil {
		t.Fatalf("non-builtin source allowed a redirect")
	}

	// End-to-end: a non-builtin source redirect is refused by the client.
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, "https://release-assets.githubusercontent.com/github-production-release-asset/1/x", http.StatusFound)
	}))
	defer srv.Close()
	client := NewHTTPClientForModelDownload(Policy{LoopbackOnly: true}, 3*time.Second, srv.URL+"/model.onnx", false)
	req, _ := http.NewRequestWithContext(context.Background(), http.MethodGet, srv.URL+"/model.onnx", nil)
	if _, err := client.Do(req); err == nil {
		t.Fatalf("admin source redirect was followed")
	}
}
