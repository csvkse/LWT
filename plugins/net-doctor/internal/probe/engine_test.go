package probe

import (
	"errors"
	"testing"

	"linuxwebtool.local/net-doctor/internal/model"
)

func TestClassifyTargetResult(t *testing.T) {
	route := model.RouteSpec{ID: "env-http", Type: "http", ProxyURL: "http://192.0.2.10:8080"}

	v, _, ok := classifyTargetResult(model.TargetSpec{Category: "openai"}, 403, &model.CertInfo{Verified: true}, nil, "unable to load site", route)
	if v != "region_blocked_403" || ok {
		t.Fatalf("expected region_blocked_403, got %s (ok=%v)", v, ok)
	}

	v, _, ok = classifyTargetResult(model.TargetSpec{Category: "google"}, 400, &model.CertInfo{Verified: true}, nil, "", route)
	if v != "ok" || !ok {
		t.Fatalf("expected ok for google 400 probe, got %s (ok=%v)", v, ok)
	}

	v, _, ok = classifyTargetResult(model.TargetSpec{Category: "google"}, 0, nil, errors.New(`Post "https://oauth2.googleapis.com/token": net/http: TLS handshake timeout`), "", route)
	if v != "tls_handshake_timeout" || ok {
		t.Fatalf("expected tls_handshake_timeout, got %s (ok=%v)", v, ok)
	}

	v, _, ok = classifyTargetResult(model.TargetSpec{Category: "google"}, 0, &model.CertInfo{Verified: false, VerifyError: "x509: certificate signed by unknown authority"}, errors.New("x509"), "", route)
	if v != "tls_mitm_suspect" || ok {
		t.Fatalf("expected tls_mitm_suspect, got %s (ok=%v)", v, ok)
	}

	// When at least one sample succeeded (verdictErr == nil), HTTP 200 must classify as ok even with partial loss.
	v, _, ok = classifyTargetResult(model.TargetSpec{Category: "github"}, 200, &model.CertInfo{Verified: true}, nil, "", route)
	if v != "ok" || !ok {
		t.Fatalf("expected ok for partial success 200, got %s (ok=%v)", v, ok)
	}
}

func TestApplyTrustedSharedMACs(t *testing.T) {
	findings := []model.LanFinding{
		{Severity: "warn", Code: "duplicate_mac", Title: "多个 IP 映射到同一 MAC (02:00:5e:10:00:01)", Detail: "x"},
		{Severity: "warn", Code: "duplicate_mac", Title: "多个 IP 映射到同一 MAC (00:53:00:00:00:02)", Detail: "y"},
	}
	applyTrustedSharedMACs(&findings, map[string]string{"02:00:5e:10:00:01": "无线中继/桥接节点"})
	if findings[0].Severity != "info" || findings[0].Code != "trusted_shared_mac" {
		t.Fatalf("expected trusted MAC to downgrade to info, got %+v", findings[0])
	}
	if findings[1].Severity != "warn" || findings[1].Code != "duplicate_mac" {
		t.Fatalf("expected untrusted MAC to remain warn, got %+v", findings[1])
	}
}
