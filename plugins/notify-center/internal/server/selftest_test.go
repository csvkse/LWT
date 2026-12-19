package server

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestSelfTest_LocalClosedLoop_And_InteropSample(t *testing.T) {
	srv, err := New(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	srv.Start()
	defer srv.Stop()
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	pub, _, _, _ := generateTestP256JWK(t)
	reqBody, _ := json.Marshal(SelfTestRequest{ClientPublicKeyJWK: pub})
	resp, err := http.Post(ts.URL+"/api/v1/selftest", "application/json", strings.NewReader(string(reqBody)))
	if err != nil {
		t.Fatal(err)
	}
	var stRes SelfTestResponse
	_ = json.NewDecoder(resp.Body).Decode(&stRes)
	resp.Body.Close()

	if resp.StatusCode != http.StatusOK || !stRes.OK || stRes.Total != 5 || stRes.Passed != 5 {
		t.Fatalf("expected 5/5 local selftest checks OK, got HTTP %d %+v", resp.StatusCode, stRes)
	}
	if stRes.InteropSample == nil || !stRes.InteropSample.IsEncrypted || stRes.InteropToken == "" {
		t.Fatalf("expected encrypted interop sample, got %+v", stRes.InteropSample)
	}

	// Real inbox MUST remain completely empty (zero pollution!)
	ir, _ := http.Get(ts.URL + "/api/v1/inbox")
	var inbox struct {
		Items []any `json:"items"`
	}
	_ = json.NewDecoder(ir.Body).Decode(&inbox)
	ir.Body.Close()
	if len(inbox.Items) != 0 {
		t.Fatalf("expected real inbox untouched (0 items), got %d", len(inbox.Items))
	}
}
