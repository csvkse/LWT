package server_test

import (
	"bytes"
	"encoding/json"
	"image"
	"image/color"
	"image/jpeg"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sync"
	"testing"

	"lwt/panorama-360/internal/model"
	"lwt/panorama-360/internal/server"
	"lwt/panorama-360/internal/store"
)

func loadSampleOrSyntheticJPEG(t *testing.T) []byte {
	t.Helper()
	candidates := []string{
		filepath.Join("..", "..", "..", "..", "env", "data", "360.jpg"),
	}
	for _, c := range candidates {
		if b, err := os.ReadFile(c); err == nil && len(b) > 0 {
			return b
		}
	}

	img := image.NewRGBA(image.Rect(0, 0, 512, 256))
	for y := 0; y < 256; y++ {
		for x := 0; x < 512; x++ {
			img.Set(x, y, color.RGBA{R: uint8(x % 256), G: uint8(y), B: 180, A: 255})
		}
	}
	var buf bytes.Buffer
	if err := jpeg.Encode(&buf, img, &jpeg.Options{Quality: 85}); err != nil {
		t.Fatalf("failed to encode synthetic jpeg: %v", err)
	}
	return buf.Bytes()
}

func newTestServer(t *testing.T, maxBytes int64) (*server.Server, string) {
	t.Helper()
	volDir := t.TempDir()
	st, err := store.NewVolumeStore(volDir)
	if err != nil {
		t.Fatalf("NewVolumeStore: %v", err)
	}
	return server.New(server.Options{Store: st, MaxUploadBytes: maxBytes}), volDir
}

func uploadMultipart(t *testing.T, srv http.Handler, fieldName, fileName string, content []byte, extra map[string]string) *httptest.ResponseRecorder {
	t.Helper()
	var body bytes.Buffer
	writer := multipart.NewWriter(&body)
	for k, v := range extra {
		_ = writer.WriteField(k, v)
	}
	if fieldName != "" {
		part, err := writer.CreateFormFile(fieldName, fileName)
		if err != nil {
			t.Fatalf("CreateFormFile: %v", err)
		}
		_, _ = part.Write(content)
	}
	_ = writer.Close()

	req := httptest.NewRequest(http.MethodPost, "/api/items", &body)
	req.Header.Set("Content-Type", writer.FormDataContentType())
	rec := httptest.NewRecorder()
	srv.ServeHTTP(rec, req)
	return rec
}

func TestCRUDLifecycleAndRealPanorama(t *testing.T) {
	srv, volDir := newTestServer(t, 25<<20)
	sample := loadSampleOrSyntheticJPEG(t)

	// 1. Create
	rec := uploadMultipart(t, srv, "file", "../evil/360.jpg", sample, map[string]string{
		"title":       "测试全景",
		"description": "办公区 360 环形图",
		"tags":        "office, 360, office",
	})
	if rec.Code != http.StatusCreated {
		t.Fatalf("expected 201, got %d: %s", rec.Code, rec.Body.String())
	}

	var created model.PanoramaItem
	if err := json.Unmarshal(rec.Body.Bytes(), &created); err != nil {
		t.Fatalf("unmarshal created: %v", err)
	}
	if created.Projection != model.ProjectionEquirectangular {
		t.Fatalf("expected equirectangular, got %s", created.Projection)
	}
	if created.FileName != "360.jpg" {
		t.Fatalf("expected sanitized filename 360.jpg, got %s", created.FileName)
	}
	if !created.HasThumbnail {
		t.Fatalf("expected thumbnail to be generated")
	}
	if len(created.Tags) != 2 {
		t.Fatalf("expected deduplicated tags of length 2, got %v", created.Tags)
	}

	// 2. List with query filter
	listReq := httptest.NewRequest(http.MethodGet, "/api/items?q=办公区", nil)
	listRec := httptest.NewRecorder()
	srv.ServeHTTP(listRec, listReq)
	if listRec.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d", listRec.Code)
	}
	var listResp model.ListResponse
	_ = json.Unmarshal(listRec.Body.Bytes(), &listResp)
	if listResp.Total != 1 || len(listResp.Items) != 1 {
		t.Fatalf("expected 1 matching item, got %+v", listResp)
	}

	// 3. Patch metadata & initialView
	patchBody := `{"title":"更新后的全景","initialView":{"yaw":45,"pitch":10,"fov":65}}`
	patchReq := httptest.NewRequest(http.MethodPatch, "/api/items/"+created.ID, bytes.NewBufferString(patchBody))
	patchRec := httptest.NewRecorder()
	srv.ServeHTTP(patchRec, patchReq)
	if patchRec.Code != http.StatusOK {
		t.Fatalf("expected 200 on patch, got %d: %s", patchRec.Code, patchRec.Body.String())
	}
	var updated model.PanoramaItem
	_ = json.Unmarshal(patchRec.Body.Bytes(), &updated)
	if updated.Title != "更新后的全景" || updated.InitialView.Yaw != 45 || updated.InitialView.Fov != 65 {
		t.Fatalf("unexpected updated item: %+v", updated)
	}

	// 4. Image & Thumb streaming with immutable cache headers
	imgReq := httptest.NewRequest(http.MethodGet, "/api/items/"+created.ID+"/image", nil)
	imgRec := httptest.NewRecorder()
	srv.ServeHTTP(imgRec, imgReq)
	if imgRec.Code != http.StatusOK || imgRec.Header().Get("ETag") == "" {
		t.Fatalf("expected 200 with ETag, got %d", imgRec.Code)
	}

	thumbReq := httptest.NewRequest(http.MethodGet, "/api/items/"+created.ID+"/thumb", nil)
	thumbRec := httptest.NewRecorder()
	srv.ServeHTTP(thumbRec, thumbReq)
	if thumbRec.Code != http.StatusOK || thumbRec.Header().Get("Content-Type") != "image/jpeg" {
		t.Fatalf("expected 200 image/jpeg thumb, got %d (%s)", thumbRec.Code, thumbRec.Header().Get("Content-Type"))
	}

	// 5. Delete & verify physical cleanup
	delReq := httptest.NewRequest(http.MethodDelete, "/api/items/"+created.ID, nil)
	delRec := httptest.NewRecorder()
	srv.ServeHTTP(delRec, delReq)
	if delRec.Code != http.StatusOK {
		t.Fatalf("expected 200 on delete, got %d", delRec.Code)
	}

	if _, err := os.Stat(filepath.Join(volDir, "originals", created.ID+".jpg")); !os.IsNotExist(err) {
		t.Fatalf("expected original file removed")
	}
	if _, err := os.Stat(filepath.Join(volDir, "thumbs", created.ID+".jpg")); !os.IsNotExist(err) {
		t.Fatalf("expected thumbnail file removed")
	}
}

func TestBoundaryAndInvalidInputs(t *testing.T) {
	srv, _ := newTestServer(t, 1024)

	// Empty file
	recEmpty := uploadMultipart(t, srv, "file", "empty.jpg", []byte{}, nil)
	if recEmpty.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for empty file, got %d", recEmpty.Code)
	}

	// Fake extension
	recFake := uploadMultipart(t, srv, "file", "fake.jpg", []byte("not-an-image-at-all"), nil)
	if recFake.Code != http.StatusUnsupportedMediaType {
		t.Fatalf("expected 415 for fake image, got %d", recFake.Code)
	}

	// Oversize upload
	recBig := uploadMultipart(t, srv, "file", "big.jpg", bytes.Repeat([]byte{0xFF}, 2048), nil)
	if recBig.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("expected 413 for oversize upload, got %d", recBig.Code)
	}

	// Invalid ID traversal
	getReq := httptest.NewRequest(http.MethodGet, "/api/items/..%2Fsecret", nil)
	getRec := httptest.NewRecorder()
	srv.ServeHTTP(getRec, getReq)
	if getRec.Code != http.StatusNotFound {
		t.Fatalf("expected 404 for invalid id, got %d", getRec.Code)
	}
}

func TestConcurrentUploadsAndDeletes(t *testing.T) {
	srv, _ := newTestServer(t, 25<<20)
	sample := loadSampleOrSyntheticJPEG(t)

	const workers = 8
	ids := make(chan string, workers)
	var wg sync.WaitGroup
	wg.Add(workers)
	for i := 0; i < workers; i++ {
		go func() {
			defer wg.Done()
			rec := uploadMultipart(t, srv, "file", "pano.jpg", sample, nil)
			if rec.Code != http.StatusCreated {
				t.Errorf("concurrent upload failed: %d", rec.Code)
				return
			}
			var item model.PanoramaItem
			_ = json.Unmarshal(rec.Body.Bytes(), &item)
			ids <- item.ID
		}()
	}
	wg.Wait()
	close(ids)

	var delWg sync.WaitGroup
	for id := range ids {
		delWg.Add(1)
		go func(target string) {
			defer delWg.Done()
			req := httptest.NewRequest(http.MethodDelete, "/api/items/"+target, nil)
			rec := httptest.NewRecorder()
			srv.ServeHTTP(rec, req)
			if rec.Code != http.StatusOK {
				t.Errorf("concurrent delete %s failed: %d", target, rec.Code)
			}
		}(id)
	}
	delWg.Wait()

	hReq := httptest.NewRequest(http.MethodGet, "/health", nil)
	hRec := httptest.NewRecorder()
	srv.ServeHTTP(hRec, hReq)
	if hRec.Code != http.StatusOK {
		t.Fatalf("health failed: %d", hRec.Code)
	}
	var h map[string]any
	_ = json.Unmarshal(hRec.Body.Bytes(), &h)
	if h["count"] != float64(0) {
		t.Fatalf("expected 0 remaining items, got %v", h["count"])
	}
}
