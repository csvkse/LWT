package server_test

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"lwt/panorama-360/internal/model"
	"lwt/panorama-360/internal/server"
	"lwt/panorama-360/internal/share"
	"lwt/panorama-360/internal/store"
)

func newTestServerWithShares(t *testing.T) (*server.Server, model.PanoramaItem) {
	t.Helper()
	volDir := t.TempDir()
	st, err := store.NewVolumeStore(volDir)
	if err != nil {
		t.Fatalf("NewVolumeStore: %v", err)
	}
	sh, err := share.NewStore(volDir)
	if err != nil {
		t.Fatalf("share.NewStore: %v", err)
	}
	srv := server.New(server.Options{Store: st, Shares: sh})

	sample := loadSampleOrSyntheticJPEG(t)
	rec := uploadMultipart(t, srv, "file", "360.jpg", sample, map[string]string{"title": "共享全景"})
	if rec.Code != http.StatusCreated {
		t.Fatalf("upload failed: %d", rec.Code)
	}
	var item model.PanoramaItem
	_ = json.Unmarshal(rec.Body.Bytes(), &item)
	return srv, item
}

func TestSharePublicNoPassword(t *testing.T) {
	srv, item := newTestServerWithShares(t)

	body, _ := json.Marshal(map[string]any{"itemId": item.ID})
	req := httptest.NewRequest(http.MethodPost, "/api/shares", bytes.NewReader(body))
	rec := httptest.NewRecorder()
	srv.ServeHTTP(rec, req)
	if rec.Code != http.StatusCreated {
		t.Fatalf("create share failed: %d %s", rec.Code, rec.Body.String())
	}

	var dto share.ShareDTO
	_ = json.Unmarshal(rec.Body.Bytes(), &dto)
	if dto.HasPassword || dto.Token == "" {
		t.Fatalf("unexpected dto: %+v", dto)
	}

	// Access via /plugins/panorama-360/s/{token}/meta (simulating stripPrefix=false Ingress)
	metaReq := httptest.NewRequest(http.MethodGet, "/plugins/panorama-360/s/"+dto.Token+"/meta", nil)
	metaRec := httptest.NewRecorder()
	srv.ServeHTTP(metaRec, metaReq)
	if metaRec.Code != http.StatusOK {
		t.Fatalf("meta expected 200, got %d", metaRec.Code)
	}

	imgReq := httptest.NewRequest(http.MethodGet, "/plugins/panorama-360/s/"+dto.Token+"/image", nil)
	imgRec := httptest.NewRecorder()
	srv.ServeHTTP(imgRec, imgReq)
	if imgRec.Code != http.StatusOK || imgRec.Body.Len() == 0 {
		t.Fatalf("image expected 200 non-empty, got %d", imgRec.Code)
	}
}

func TestSharePasswordRateLimitAndUnlock(t *testing.T) {
	srv, item := newTestServerWithShares(t)

	body, _ := json.Marshal(map[string]any{
		"itemId":         item.ID,
		"password":       "demo-pass-99",
		"expiresInHours": 24,
	})
	req := httptest.NewRequest(http.MethodPost, "/api/shares", bytes.NewReader(body))
	rec := httptest.NewRecorder()
	srv.ServeHTTP(rec, req)
	if rec.Code != http.StatusCreated {
		t.Fatalf("create share failed: %d", rec.Code)
	}
	var dto share.ShareDTO
	_ = json.Unmarshal(rec.Body.Bytes(), &dto)
	if !dto.HasPassword || dto.ExpiresAt == nil {
		t.Fatalf("expected password & expiry set, got %+v", dto)
	}

	// Unauthenticated image fetch must fail 401
	imgReq := httptest.NewRequest(http.MethodGet, "/s/"+dto.Token+"/image", nil)
	imgRec := httptest.NewRecorder()
	srv.ServeHTTP(imgRec, imgReq)
	if imgRec.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401 before unlock, got %d", imgRec.Code)
	}

	// 5 wrong attempts -> 6th blocked with 429
	for i := 0; i < 5; i++ {
		vReq := httptest.NewRequest(http.MethodPost, "/s/"+dto.Token+"/verify", bytes.NewBufferString(`{"password":"wrong"}`))
		vReq.RemoteAddr = "192.0.2.10:12345"
		vRec := httptest.NewRecorder()
		srv.ServeHTTP(vRec, vReq)
		if vRec.Code != http.StatusUnauthorized {
			t.Fatalf("attempt %d expected 401, got %d", i+1, vRec.Code)
		}
	}
	blkReq := httptest.NewRequest(http.MethodPost, "/s/"+dto.Token+"/verify", bytes.NewBufferString(`{"password":"demo-pass-99"}`))
	blkReq.RemoteAddr = "192.0.2.10:12345"
	blkRec := httptest.NewRecorder()
	srv.ServeHTTP(blkRec, blkReq)
	if blkRec.Code != http.StatusTooManyRequests {
		t.Fatalf("expected 429 rate limit, got %d", blkRec.Code)
	}

	// Different IP succeeds with correct password
	okReq := httptest.NewRequest(http.MethodPost, "/s/"+dto.Token+"/verify", bytes.NewBufferString(`{"password":"demo-pass-99"}`))
	okReq.RemoteAddr = "192.0.2.20:12345"
	okRec := httptest.NewRecorder()
	srv.ServeHTTP(okRec, okReq)
	if okRec.Code != http.StatusOK {
		t.Fatalf("expected 200 unlock, got %d", okRec.Code)
	}
	var vResp map[string]any
	_ = json.Unmarshal(okRec.Body.Bytes(), &vResp)
	unlockTok, _ := vResp["unlockToken"].(string)
	if unlockTok == "" {
		t.Fatalf("expected unlockToken in response")
	}

	// Fetch image with X-Share-Unlock header
	authImgReq := httptest.NewRequest(http.MethodGet, "/s/"+dto.Token+"/image", nil)
	authImgReq.Header.Set("X-Share-Unlock", unlockTok)
	authImgRec := httptest.NewRecorder()
	srv.ServeHTTP(authImgRec, authImgReq)
	if authImgRec.Code != http.StatusOK {
		t.Fatalf("expected 200 image after unlock, got %d", authImgRec.Code)
	}
}

func TestShareExpiryRevokeAndCascadeDelete(t *testing.T) {
	srv, item := newTestServerWithShares(t)

	// 1. Expired share -> 410
	past := time.Now().UTC().Add(-1 * time.Hour)
	expBody, _ := json.Marshal(map[string]any{"itemId": item.ID, "expiresAt": past})
	expRec := httptest.NewRecorder()
	srv.ServeHTTP(expRec, httptest.NewRequest(http.MethodPost, "/api/shares", bytes.NewReader(expBody)))
	var expDto share.ShareDTO
	_ = json.Unmarshal(expRec.Body.Bytes(), &expDto)

	metaRec := httptest.NewRecorder()
	srv.ServeHTTP(metaRec, httptest.NewRequest(http.MethodGet, "/s/"+expDto.Token+"/meta", nil))
	if metaRec.Code != http.StatusGone {
		t.Fatalf("expected 410 for expired share, got %d", metaRec.Code)
	}

	// 2. Active share -> revoke -> 410
	actBody, _ := json.Marshal(map[string]any{"itemId": item.ID})
	actRec := httptest.NewRecorder()
	srv.ServeHTTP(actRec, httptest.NewRequest(http.MethodPost, "/api/shares", bytes.NewReader(actBody)))
	var actDto share.ShareDTO
	_ = json.Unmarshal(actRec.Body.Bytes(), &actDto)

	revRec := httptest.NewRecorder()
	srv.ServeHTTP(revRec, httptest.NewRequest(http.MethodPatch, "/api/shares/"+actDto.ID, bytes.NewBufferString(`{"revoked":true}`)))
	if revRec.Code != http.StatusOK {
		t.Fatalf("revoke failed: %d", revRec.Code)
	}
	revMetaRec := httptest.NewRecorder()
	srv.ServeHTTP(revMetaRec, httptest.NewRequest(http.MethodGet, "/s/"+actDto.Token+"/meta", nil))
	if revMetaRec.Code != http.StatusGone {
		t.Fatalf("expected 410 for revoked share, got %d", revMetaRec.Code)
	}

	// 3. Delete item -> cascades to shares -> 404
	delRec := httptest.NewRecorder()
	srv.ServeHTTP(delRec, httptest.NewRequest(http.MethodDelete, "/api/items/"+item.ID, nil))
	if delRec.Code != http.StatusOK {
		t.Fatalf("delete item failed: %d", delRec.Code)
	}
	afterDelRec := httptest.NewRecorder()
	srv.ServeHTTP(afterDelRec, httptest.NewRequest(http.MethodGet, "/s/"+actDto.Token+"/meta", nil))
	if afterDelRec.Code != http.StatusNotFound {
		t.Fatalf("expected 404 after item deleted, got %d", afterDelRec.Code)
	}
}
