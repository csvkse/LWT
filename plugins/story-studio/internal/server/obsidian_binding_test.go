package server

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"lwt/shared/lwtkit"
	"lwt/shared/lwtkit/obsidianbind"

	"linuxwebtool.local/story-studio/internal/model"
	"linuxwebtool.local/story-studio/internal/service"
	"linuxwebtool.local/story-studio/internal/store"
)

func TestObsidianBindingRoutes(t *testing.T) {
	st, err := store.New(t.TempDir())
	if err != nil {
		t.Fatalf("store.New: %v", err)
	}
	proj, err := st.SaveNovel(model.NovelProject{
		Title:     "深空彼岸",
		OutlineMD: "大纲正文",
	})
	if err != nil {
		t.Fatalf("SaveNovel: %v", err)
	}
	ch, err := st.SaveChapter(model.NovelChapter{
		ProjectID: proj.ID,
		ChapterNo: 1,
		Title:     "第一章",
		ContentMD: "初始正文。",
		Status:    "draft",
	})
	if err != nil {
		t.Fatalf("SaveChapter: %v", err)
	}

	svc := service.New(st, nil)
	srv := New(svc, Options{})

	var mu sync.Mutex
	var calls []string
	mockVault := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var env lwtkit.PluginInvokeRequest
		if err := json.NewDecoder(r.Body).Decode(&env); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		mu.Lock()
		calls = append(calls, env.Method+" "+env.PluginID+" "+env.ActionOrPath)
		mu.Unlock()

		var outPayload any
		switch {
		case env.Method == http.MethodGet && strings.HasPrefix(env.ActionOrPath, "/api/v1/bindings"):
			outPayload = map[string]any{
				"bindings": []obsidianbind.BindingRecord{
					{
						ID:             "bind_ss_1",
						SourcePluginID: "story-studio",
						SlotID:         "novel:" + proj.ID,
						VaultID:        "vault_main",
						TargetSubdir:   "StoryStudio/深空彼岸",
						Strategy:       obsidianbind.StrategyBidirIncremental,
						State:          obsidianbind.StateBound,
					},
				},
			}
		case env.Method == http.MethodPost && env.ActionOrPath == "/api/v1/bindings":
			var req obsidianbind.BindRequest
			_ = json.Unmarshal([]byte(env.Payload), &req)
			outPayload = obsidianbind.BindResponse{
				OK: true,
				Binding: obsidianbind.BindingRecord{
					ID:             "bind_ss_1",
					SourcePluginID: req.SourcePluginID,
					SlotID:         req.SlotID,
					VaultID:        req.VaultID,
					TargetSubdir:   req.TargetSubdir,
					Strategy:       req.Strategy,
					State:          obsidianbind.StateBound,
				},
			}
		case env.Method == http.MethodPost && env.ActionOrPath == "/api/v1/bindings/bind_ss_1/sync":
			outPayload = obsidianbind.SyncResult{
				BindingID: "bind_ss_1",
				State:     obsidianbind.StateBound,
				Added:     2,
			}
		case env.Method == http.MethodDelete && strings.HasPrefix(env.ActionOrPath, "/api/v1/bindings/bind_ss_1"):
			outPayload = map[string]any{"ok": true}
		default:
			http.Error(w, "unexpected path: "+env.ActionOrPath, http.StatusNotFound)
			return
		}
		b, _ := json.Marshal(outPayload)
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(lwtkit.PluginInvokeResponse{
			Success:    true,
			StatusCode: http.StatusOK,
			Output:     string(b),
		})
	}))
	defer mockVault.Close()

	srv.SetObsidianInvokeClient(lwtkit.NewPluginInvokeClient(mockVault.URL, "test-secret", "story-studio", 5*time.Second))
	handler := srv.Handler()

	// 1. GET /api/v1/obsidian-binding/spec
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/obsidian-binding/spec", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("spec status = %d: %s", rec.Code, rec.Body.String())
	}
	var spec obsidianbind.PluginExportSpec
	if err := json.Unmarshal(rec.Body.Bytes(), &spec); err != nil {
		t.Fatalf("decode spec: %v", err)
	}
	if err := spec.Validate(); err != nil {
		t.Fatalf("spec invalid: %v", err)
	}

	// 2. POST /api/v1/obsidian-binding/bind (default bidir_incremental)
	bindReq := map[string]any{
		"vaultId":      "vault_main",
		"slotId":       "novel:" + proj.ID,
		"targetSubdir": "StoryStudio/深空彼岸",
	}
	bBytes, _ := json.Marshal(bindReq)
	rec = httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/v1/obsidian-binding/bind", bytes.NewReader(bBytes)))
	if rec.Code != http.StatusOK {
		t.Fatalf("bind status = %d: %s", rec.Code, rec.Body.String())
	}
	var bindResp obsidianbind.BindResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &bindResp); err != nil || !bindResp.OK || bindResp.Binding.Strategy != obsidianbind.StrategyBidirIncremental {
		t.Fatalf("unexpected bind response: %s", rec.Body.String())
	}

	// 3. GET /api/v1/obsidian-binding/status
	rec = httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/obsidian-binding/status", nil))
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), "bind_ss_1") {
		t.Fatalf("unexpected status response (%d): %s", rec.Code, rec.Body.String())
	}

	// 4. POST /api/v1/obsidian-binding/sync
	rec = httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/v1/obsidian-binding/sync", bytes.NewBufferString(`{"bindingId":"bind_ss_1"}`)))
	if rec.Code != http.StatusOK {
		t.Fatalf("sync status = %d: %s", rec.Code, rec.Body.String())
	}

	// 5. POST /api/v1/obsidian-binding/pull-diff + POST /api/v1/obsidian-binding/apply-back
	pullReq, _ := json.Marshal(obsidianbind.PullDiffRequest{SlotID: "novel:" + proj.ID})
	rec = httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/v1/obsidian-binding/pull-diff", bytes.NewReader(pullReq)))
	if rec.Code != http.StatusOK {
		t.Fatalf("pull-diff status = %d: %s", rec.Code, rec.Body.String())
	}
	var pullResp obsidianbind.PullDiffResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &pullResp); err != nil || len(pullResp.Entries) < 2 {
		t.Fatalf("expected >= 2 entries, got: %s", rec.Body.String())
	}

	var chEntry obsidianbind.SourceEntry
	for _, e := range pullResp.Entries {
		if strings.HasPrefix(e.LogicalPath, "章节/") {
			chEntry = e
			break
		}
	}
	applyReq, _ := json.Marshal(obsidianbind.ApplyBackRequest{
		SlotID:           "novel:" + proj.ID,
		LogicalPath:      chEntry.LogicalPath,
		Content:          strings.Replace(chEntry.Content, "初始正文。", "通过 HTTP apply-back 更新的正文。", 1),
		ExpectedBaseHash: chEntry.ContentHash,
	})
	rec = httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/v1/obsidian-binding/apply-back", bytes.NewReader(applyReq)))
	if rec.Code != http.StatusOK {
		t.Fatalf("apply-back status = %d: %s", rec.Code, rec.Body.String())
	}
	updatedCh, err := st.GetChapter(proj.ID, ch.ID)
	if err != nil || !strings.Contains(updatedCh.ContentMD, "通过 HTTP apply-back 更新的正文。") {
		t.Fatalf("chapter not updated after apply-back: err=%v content=%q", err, updatedCh.ContentMD)
	}

	// 6. DELETE /api/v1/obsidian-binding/{id}
	rec = httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequest(http.MethodDelete, "/api/v1/obsidian-binding/bind_ss_1", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("unbind status = %d: %s", rec.Code, rec.Body.String())
	}

	mu.Lock()
	defer mu.Unlock()
	if len(calls) != 4 {
		t.Fatalf("expected 4 invoke calls, got %d: %v", len(calls), calls)
	}
}
