package service

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"linuxwebtool.local/story-studio/internal/model"
	"linuxwebtool.local/story-studio/internal/rag"
	"linuxwebtool.local/story-studio/internal/store"
)

type mockRRBroker struct {
	mu               sync.Mutex
	kbs              []rag.KnowledgeBase
	connectorsByKB   map[string][]rag.Connector
	createKBCalls    int
	createConnCalls  int
	reconcileCalls   atomic.Int32
	triggerJobCalls  atomic.Int32
	lastConfirmFlag  bool
	pendingDiskOnly  []string
	pendingIndexOnly []string
}

func newMockRRBroker() *mockRRBroker {
	return &mockRRBroker{
		connectorsByKB: make(map[string][]rag.Connector),
	}
}

func (m *mockRRBroker) server(t *testing.T) *httptest.Server {
	t.Helper()
	return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("X-LWT-Internal-Secret") != "test-secret" {
			w.WriteHeader(http.StatusForbidden)
			return
		}
		var env struct {
			PluginId     string `json:"pluginId"`
			ActionOrPath string `json:"actionOrPath"`
			Method       string `json:"method"`
			Payload      string `json:"payload"`
		}
		if err := json.NewDecoder(r.Body).Decode(&env); err != nil {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		wrap := func(code int, body any) {
			b, _ := json.Marshal(body)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"success":    code >= 200 && code < 300,
				"statusCode": code,
				"output":     string(b),
			})
		}

		m.mu.Lock()
		defer m.mu.Unlock()

		path := env.ActionOrPath
		switch {
		case env.Method == http.MethodGet && path == "/api/knowledge-bases":
			wrap(200, m.kbs)
			return

		case env.Method == http.MethodPost && path == "/api/knowledge-bases":
			var req struct {
				Name        string `json:"name"`
				Description string `json:"description"`
			}
			_ = json.Unmarshal([]byte(env.Payload), &req)
			m.createKBCalls++
			kb := rag.KnowledgeBase{
				ID:          "kb_mem_1",
				Name:        req.Name,
				Description: req.Description,
				Enabled:     true,
			}
			m.kbs = append(m.kbs, kb)
			wrap(201, kb)
			return

		case env.Method == http.MethodGet && strings.HasPrefix(path, "/api/knowledge-bases/") && strings.HasSuffix(path, "/connectors"):
			kbID := strings.TrimSuffix(strings.TrimPrefix(path, "/api/knowledge-bases/"), "/connectors")
			list := m.connectorsByKB[kbID]
			if list == nil {
				list = []rag.Connector{}
			}
			wrap(200, list)
			return

		case env.Method == http.MethodPost && strings.HasPrefix(path, "/api/knowledge-bases/") && strings.HasSuffix(path, "/connectors"):
			kbID := strings.TrimSuffix(strings.TrimPrefix(path, "/api/knowledge-bases/"), "/connectors")
			var req struct {
				Kind        string `json:"kind"`
				TargetPath  string `json:"targetPath"`
				FilePattern string `json:"filePattern"`
			}
			_ = json.Unmarshal([]byte(env.Payload), &req)
			m.createConnCalls++
			conn := rag.Connector{
				ID:          "conn_folder_1",
				Kind:        req.Kind,
				TargetPath:  req.TargetPath,
				FilePattern: req.FilePattern,
				Enabled:     true,
			}
			m.connectorsByKB[kbID] = append(m.connectorsByKB[kbID], conn)
			wrap(200, conn)
			return

		case env.Method == http.MethodGet && strings.Contains(path, "/connectors/") && strings.HasSuffix(path, "/reconciliation"):
			m.reconcileCalls.Add(1)
			preview := rag.ReconciliationPreview{
				IsComplete:           true,
				DiskCount:            len(m.pendingDiskOnly),
				DiskOnly:             append([]string(nil), m.pendingDiskOnly...),
				IndexOnly:            append([]string(nil), m.pendingIndexOnly...),
				RequiresConfirmation: len(m.pendingIndexOnly) > 0,
				PlanToken:            "plan_tok_1",
			}
			wrap(200, preview)
			return

		case env.Method == http.MethodPost && strings.HasPrefix(path, "/api/knowledge-bases/") && strings.HasSuffix(path, "/jobs"):
			m.triggerJobCalls.Add(1)
			var req struct {
				ConnectorID           string `json:"connectorId"`
				ReconciliationToken   string `json:"reconciliationToken"`
				ConfirmReconciliation bool   `json:"confirmReconciliation"`
			}
			_ = json.Unmarshal([]byte(env.Payload), &req)
			m.lastConfirmFlag = req.ConfirmReconciliation
			m.pendingDiskOnly = nil
			m.pendingIndexOnly = nil
			wrap(202, map[string]any{
				"id":     "job_sync_1",
				"status": 4, // Succeeded
			})
			return
		}

		wrap(404, map[string]string{"error": "not found: " + env.Method + " " + path})
	}))
}

func TestQuickSetupMemoryCreateAndReuse(t *testing.T) {
	st, err := store.New(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	broker := newMockRRBroker()
	broker.pendingDiskOnly = []string{"chapters/ch_1.md"}
	srv := broker.server(t)
	defer srv.Close()

	svc := New(st, nil)
	defer svc.StopMemoryReconciler()
	svc.RAG = rag.NewClient(srv.URL, "test-secret", "story-studio")

	proj, err := st.SaveNovel(model.NovelProject{Title: "山海奇谭"})
	if err != nil {
		t.Fatal(err)
	}
	ch1, err := st.SaveChapter(model.NovelChapter{
		ProjectID: proj.ID,
		ChapterNo: 1,
		Title:     "序章",
		ContentMD: "北海有鱼，其名为鲲。",
	})
	if err != nil {
		t.Fatal(err)
	}
	if ch1.InMemory {
		t.Fatalf("expected ch1 initially private")
	}

	autoSync := true
	res, err := svc.QuickSetupMemory(context.Background(), proj.ID, QuickSetupMemoryRequest{
		AutoSyncMemory:     &autoSync,
		IncludeAllChapters: true,
	})
	if err != nil {
		t.Fatalf("QuickSetupMemory failed: %v", err)
	}
	if !res.OK || !res.KBCreated || !res.ConnectorCreated {
		t.Fatalf("expected KB & connector created, got %+v", res)
	}
	if res.KBName != "山海奇谭-作品记忆" {
		t.Fatalf("unexpected default KB name: %q", res.KBName)
	}
	if !res.AutoSyncMemory || res.IncludedChapters != 1 {
		t.Fatalf("expected auto_sync_memory=true and included=1, got %+v", res)
	}
	if res.ReconcileStatus != "synced" || !res.Memory.Indexed {
		t.Fatalf("expected initial reconcile synced & indexed, got status=%s indexed=%v", res.ReconcileStatus, res.Memory.Indexed)
	}
	if _, err := os.Stat(filepath.Join(res.MemoryPath, "chapters", ch1.ID+".md")); err != nil {
		t.Fatalf("expected ch1 moved into memory/: %v", err)
	}
	foundBinding := false
	for _, b := range res.Project.RAGBindings {
		if b.Role == "story_memory" && b.KBID == res.KBID {
			foundBinding = true
		}
	}
	if !foundBinding {
		t.Fatalf("expected story_memory binding in project: %+v", res.Project.RAGBindings)
	}

	// Second call should reuse existing KB and connector without duplicating.
	res2, err := svc.QuickSetupMemory(context.Background(), proj.ID, QuickSetupMemoryRequest{
		AutoSyncMemory: &autoSync,
	})
	if err != nil {
		t.Fatalf("second QuickSetupMemory failed: %v", err)
	}
	if res2.KBCreated || res2.ConnectorCreated {
		t.Fatalf("expected reuse on second quick-setup, got %+v", res2)
	}
	if broker.createKBCalls != 1 || broker.createConnCalls != 1 {
		t.Fatalf("expected 1 KB create and 1 connector create, got kb=%d conn=%d", broker.createKBCalls, broker.createConnCalls)
	}
}

func TestDebouncedCoalescedMemoryReconcile(t *testing.T) {
	st, err := store.New(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	broker := newMockRRBroker()
	srv := broker.server(t)
	defer srv.Close()

	svc := New(st, nil)
	defer svc.StopMemoryReconciler()
	svc.RAG = rag.NewClient(srv.URL, "test-secret", "story-studio")
	svc.SetMemoryReconcileDebounce(60 * time.Millisecond)

	proj, err := st.SaveNovel(model.NovelProject{Title: "防抖测试作品"})
	if err != nil {
		t.Fatal(err)
	}
	autoSync := true
	if _, err := svc.QuickSetupMemory(context.Background(), proj.ID, QuickSetupMemoryRequest{
		AutoSyncMemory: &autoSync,
	}); err != nil {
		t.Fatalf("QuickSetupMemory failed: %v", err)
	}

	// Reset counters after initial quick-setup reconcile.
	broker.reconcileCalls.Store(0)
	broker.triggerJobCalls.Store(0)

	doneCh := make(chan ReconcileResult, 4)
	svc.SetMemoryReconcileHook(func(novelID string, res ReconcileResult, err error) {
		if err != nil {
			t.Errorf("debounced reconcile error: %v", err)
			return
		}
		doneCh <- res
	})

	// Simulate rapid chapter add -> modify -> add -> delete within 20ms.
	broker.mu.Lock()
	broker.pendingDiskOnly = []string{"chapters/ch_a.md"}
	broker.pendingIndexOnly = []string{"chapters/ch_b.md"}
	broker.mu.Unlock()

	chA, err := st.SaveChapter(model.NovelChapter{
		ProjectID: proj.ID,
		ChapterNo: 1,
		Title:     "第一章",
		ContentMD: "初稿内容。",
	})
	if err != nil {
		t.Fatal(err)
	}
	chA.ContentMD = "修改后的内容。"
	if _, err := st.SaveChapter(chA); err != nil {
		t.Fatal(err)
	}
	chB, err := st.SaveChapter(model.NovelChapter{
		ProjectID: proj.ID,
		ChapterNo: 2,
		Title:     "第二章",
		ContentMD: "即将删除的章节。",
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := st.DeleteChapter(proj.ID, chB.ID); err != nil {
		t.Fatal(err)
	}

	// Wait for the coalesced debounce reconcile to finish.
	select {
	case res := <-doneCh:
		if res.Status != "synced" {
			t.Fatalf("expected synced status, got %+v", res)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for debounced reconcile")
	}

	// Wait a bit longer to make sure no second duplicate reconcile fires.
	time.Sleep(120 * time.Millisecond)

	if got := broker.reconcileCalls.Load(); got != 1 {
		t.Fatalf("expected 4 rapid mutations coalesced into 1 reconcile call, got %d", got)
	}
	if got := broker.triggerJobCalls.Load(); got != 1 {
		t.Fatalf("expected 1 trigger job call, got %d", got)
	}
	broker.mu.Lock()
	confirmed := broker.lastConfirmFlag
	broker.mu.Unlock()
	if !confirmed {
		t.Fatalf("expected confirmReconciliation=true when deletions (indexOnly) are present")
	}

	snap, err := st.Memory(proj.ID, "")
	if err != nil {
		t.Fatal(err)
	}
	if !snap.Indexed {
		t.Fatalf("expected memory snapshot acknowledged as indexed after debounced reconcile")
	}
}
