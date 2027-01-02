package server

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"linuxwebtool.local/story-studio/internal/model"
	"linuxwebtool.local/story-studio/internal/rag"
	"linuxwebtool.local/story-studio/internal/service"
	"linuxwebtool.local/story-studio/internal/store"
)

func TestMemoryQuickSetupAndSettingsEndpoints(t *testing.T) {
	st, err := store.New(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	brokerSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var env struct {
			ActionOrPath string `json:"actionOrPath"`
			Method       string `json:"method"`
			Payload      string `json:"payload"`
		}
		_ = json.NewDecoder(r.Body).Decode(&env)
		wrap := func(code int, body any) {
			b, _ := json.Marshal(body)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"success":    code >= 200 && code < 300,
				"statusCode": code,
				"output":     string(b),
			})
		}
		switch {
		case env.Method == http.MethodGet && env.ActionOrPath == "/api/knowledge-bases":
			wrap(200, []rag.KnowledgeBase{})
		case env.Method == http.MethodPost && env.ActionOrPath == "/api/knowledge-bases":
			var req struct {
				Name string `json:"name"`
			}
			_ = json.Unmarshal([]byte(env.Payload), &req)
			wrap(201, rag.KnowledgeBase{ID: "kb_ep_1", Name: req.Name, Enabled: true})
		case env.Method == http.MethodGet && strings.HasSuffix(env.ActionOrPath, "/connectors"):
			wrap(200, []rag.Connector{})
		case env.Method == http.MethodPost && strings.HasSuffix(env.ActionOrPath, "/connectors"):
			var req struct {
				Kind        string `json:"kind"`
				TargetPath  string `json:"targetPath"`
				FilePattern string `json:"filePattern"`
			}
			_ = json.Unmarshal([]byte(env.Payload), &req)
			wrap(200, rag.Connector{ID: "conn_ep_1", Kind: req.Kind, TargetPath: req.TargetPath, FilePattern: req.FilePattern, Enabled: true})
		case env.Method == http.MethodGet && strings.HasSuffix(env.ActionOrPath, "/reconciliation"):
			wrap(200, rag.ReconciliationPreview{IsComplete: true, PlanToken: "tok_ep"})
		default:
			wrap(404, map[string]string{"error": "not found"})
		}
	}))
	defer brokerSrv.Close()

	svc := service.New(st, nil)
	defer svc.StopMemoryReconciler()
	svc.RAG = rag.NewClient(brokerSrv.URL, "sec", "story-studio")
	srv := New(svc, Options{})

	proj, err := st.SaveNovel(model.NovelProject{Title: "接口测试书"})
	if err != nil {
		t.Fatal(err)
	}

	// 1. POST /api/novels/{id}/memory/quick-setup
	req := httptest.NewRequest(http.MethodPost, "/api/novels/"+proj.ID+"/memory/quick-setup", bytes.NewBufferString(`{"auto_sync_memory":true}`))
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("quick-setup HTTP %d: %s", rec.Code, rec.Body.String())
	}
	var qsRes service.QuickSetupMemoryResult
	if err := json.Unmarshal(rec.Body.Bytes(), &qsRes); err != nil {
		t.Fatal(err)
	}
	if !qsRes.OK || qsRes.KBID != "kb_ep_1" || qsRes.ConnectorID != "conn_ep_1" || !qsRes.AutoSyncMemory {
		t.Fatalf("unexpected quick-setup response: %+v", qsRes)
	}

	// 2. PATCH /api/novels/{id}/memory/settings -> disable auto_sync_memory, then re-enable
	reqOff := httptest.NewRequest(http.MethodPatch, "/api/novels/"+proj.ID+"/memory/settings", bytes.NewBufferString(`{"auto_sync_memory":false}`))
	recOff := httptest.NewRecorder()
	srv.Handler().ServeHTTP(recOff, reqOff)
	if recOff.Code != http.StatusOK {
		t.Fatalf("memory settings off HTTP %d: %s", recOff.Code, recOff.Body.String())
	}
	var setOff service.MemorySettingsResult
	if err := json.Unmarshal(recOff.Body.Bytes(), &setOff); err != nil {
		t.Fatal(err)
	}
	if setOff.AutoSyncMemory {
		t.Fatalf("expected auto_sync_memory=false")
	}

	// Create chapter while off (lands in private/), then re-enable with include_all_chapters=true
	ch, err := st.SaveChapter(model.NovelChapter{
		ProjectID: proj.ID,
		ChapterNo: 1,
		Title:     "第一章",
		ContentMD: "正文内容。",
	})
	if err != nil {
		t.Fatal(err)
	}
	reqOn := httptest.NewRequest(http.MethodPatch, "/api/novels/"+proj.ID+"/memory/settings", bytes.NewBufferString(`{"auto_sync_memory":true,"include_all_chapters":true}`))
	recOn := httptest.NewRecorder()
	srv.Handler().ServeHTTP(recOn, reqOn)
	if recOn.Code != http.StatusOK {
		t.Fatalf("memory settings on HTTP %d: %s", recOn.Code, recOn.Body.String())
	}
	var setOn service.MemorySettingsResult
	if err := json.Unmarshal(recOn.Body.Bytes(), &setOn); err != nil {
		t.Fatal(err)
	}
	if !setOn.AutoSyncMemory || setOn.IncludedChapters != 1 {
		t.Fatalf("expected auto_sync_memory=true and included=1, got %+v", setOn)
	}
	if _, err := os.Stat(filepath.Join(setOn.Memory.Path, "chapters", ch.ID+".md")); err != nil {
		t.Fatalf("expected chapter moved to memory/: %v", err)
	}

	// 3. PUT /api/novels/{id}/draft updates memory/ file directly
	detail, err := st.GetNovel(proj.ID)
	if err != nil {
		t.Fatal(err)
	}
	detail.Chapters[0].ContentMD = "草稿更新后的正文。"
	body, _ := json.Marshal(model.NovelDetail{
		Project:  detail.Project,
		Chapters: []model.NovelChapter{detail.Chapters[0]},
	})
	reqDraft := httptest.NewRequest(http.MethodPut, "/api/novels/"+proj.ID+"/draft", bytes.NewReader(body))
	recDraft := httptest.NewRecorder()
	srv.Handler().ServeHTTP(recDraft, reqDraft)
	if recDraft.Code != http.StatusOK {
		t.Fatalf("draft HTTP %d: %s", recDraft.Code, recDraft.Body.String())
	}
	raw, err := os.ReadFile(filepath.Join(setOn.Memory.Path, "chapters", ch.ID+".md"))
	if err != nil || !strings.Contains(string(raw), "草稿更新后的正文") {
		t.Fatalf("expected draft update synced to memory/, got %q err=%v", string(raw), err)
	}
}
