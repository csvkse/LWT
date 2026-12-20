package probe

import (
	"errors"
	"testing"

	"linuxwebtool.local/net-doctor/internal/model"
)

func TestClassifyTargetResult(t *testing.T) {
	route := model.RouteSpec{ID: "env-http", Type: "http", ProxyURL: "http://10.126.1.60:10809"}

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
