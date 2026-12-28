package server_test

import (
	"bytes"
	"encoding/json"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"linuxwebtool.local/story-studio/internal/model"
	"linuxwebtool.local/story-studio/internal/server"
	"linuxwebtool.local/story-studio/internal/service"
	"linuxwebtool.local/story-studio/internal/store"
)

func TestAgentConfigUsageCompactAndUploads(t *testing.T) {
	st, err := store.New(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	svc := service.New(st, nil)
	h := server.New(svc, server.Options{}).Handler()

	// AG-CFG-01: Invalid agent settings are safely clamped
	cfg := model.DefaultSettings()
	cfg.ContextWindow = 100
	cfg.AgentCompactThreshold = 1.8
	cfg.AgentCompactTargetRatio = 0.99
	cfg.AgentKeepRecentTurns = 1
	cfg.AgentMaxToolSteps = 99
	savedCfg, err := st.SaveSettings(cfg)
	if err != nil {
		t.Fatal(err)
	}
	if savedCfg.ContextWindow < 4096 {
		t.Fatalf("expected context_window clamped >= 4096, got %d", savedCfg.ContextWindow)
	}
	if savedCfg.AgentCompactThreshold != 0.95 {
		t.Fatalf("expected threshold clamped to 0.95, got %v", savedCfg.AgentCompactThreshold)
	}
	if savedCfg.AgentCompactTargetRatio >= savedCfg.AgentCompactThreshold {
		t.Fatalf("expected target_ratio < threshold, got %v >= %v", savedCfg.AgentCompactTargetRatio, savedCfg.AgentCompactThreshold)
	}
	if savedCfg.AgentKeepRecentTurns != 2 || savedCfg.AgentMaxToolSteps != 12 {
		t.Fatalf("unexpected clamped bounds: keep=%d steps=%d", savedCfg.AgentKeepRecentTurns, savedCfg.AgentMaxToolSteps)
	}

	// AG-CFG-02 & AG-CFG-03: Usage estimation & non-destructive compaction with Pinned Protection
	var msgs []store.AssistantMessage
	for i := 0; i < 10; i++ {
		role := "user"
		if i%2 == 1 {
			role = "assistant"
		}
		m := store.AssistantMessage{
			ID:      store.NewID("amsg"),
			Role:    role,
			Content: strings.Repeat("这是一段较长的历史创作讨论内容。", 20),
		}
		if i == 1 {
			m.Changes = []store.AssistantChangeItem{{ID: "chg_pin", Applied: false, Field: "title"}}
		}
		msgs = append(msgs, m)
	}
	sess, err := st.SaveAssistantSession(store.AssistantSession{
		Title:    "压缩测试",
		Messages: msgs,
	})
	if err != nil {
		t.Fatal(err)
	}

	// GET /api/assistant/sessions/{id}/usage
	w := httptest.NewRecorder()
	h.ServeHTTP(w, httptest.NewRequest("GET", "/api/assistant/sessions/"+sess.ID+"/usage", nil))
	if w.Code != http.StatusOK {
		t.Fatalf("usage expected 200, got %d: %s", w.Code, w.Body.String())
	}
	var usage store.AssistantUsage
	if err := json.Unmarshal(w.Body.Bytes(), &usage); err != nil || usage.PromptTokens <= 0 {
		t.Fatalf("unexpected usage: %s", w.Body.String())
	}

	// POST /api/assistant/sessions/{id}/compact
	w = httptest.NewRecorder()
	h.ServeHTTP(w, httptest.NewRequest("POST", "/api/assistant/sessions/"+sess.ID+"/compact", strings.NewReader(`{}`)))
	if w.Code != http.StatusOK {
		t.Fatalf("compact expected 200, got %d: %s", w.Code, w.Body.String())
	}
	var compRes struct {
		Session      store.AssistantSession `json:"session"`
		BeforeTokens int                    `json:"before_tokens"`
		AfterTokens  int                    `json:"after_tokens"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &compRes); err != nil {
		t.Fatal(err)
	}
	if len(compRes.Session.Messages) != len(msgs) {
		t.Fatalf("compaction must be non-destructive: expected %d messages, got %d", len(msgs), len(compRes.Session.Messages))
	}
	if compRes.Session.CompactAnchorID == "" || compRes.Session.CompactSummary == "" {
		t.Fatalf("expected compact_anchor_id and compact_summary to be set")
	}
	if compRes.AfterTokens >= compRes.BeforeTokens {
		t.Fatalf("expected tokens reduced after compact: before=%d after=%d", compRes.BeforeTokens, compRes.AfterTokens)
	}

	// AG-CFG-05: Multipart text file upload + GET + path traversal rejection
	var buf bytes.Buffer
	mw := multipart.NewWriter(&buf)
	fw, _ := mw.CreateFormFile("file", "notes.md")
	_, _ = fw.Write([]byte("# 设定\n灯塔位于星系边缘。"))
	_ = mw.Close()

	req := httptest.NewRequest("POST", "/api/assistant/uploads", &buf)
	req.Header.Set("Content-Type", mw.FormDataContentType())
	w = httptest.NewRecorder()
	h.ServeHTTP(w, req)
	if w.Code != http.StatusOK {
		t.Fatalf("upload expected 200, got %d: %s", w.Code, w.Body.String())
	}
	var att store.AssistantAttachment
	if err := json.Unmarshal(w.Body.Bytes(), &att); err != nil || att.ID == "" || att.Kind != "text" {
		t.Fatalf("unexpected attachment meta: %s", w.Body.String())
	}

	// GET uploaded file
	w = httptest.NewRecorder()
	h.ServeHTTP(w, httptest.NewRequest("GET", "/api/assistant/uploads/"+att.ID, nil))
	if w.Code != http.StatusOK || !strings.Contains(w.Body.String(), "灯塔位于星系边缘") {
		t.Fatalf("get upload failed: %d %s", w.Code, w.Body.String())
	}

	// Path traversal blocked
	w = httptest.NewRecorder()
	h.ServeHTTP(w, httptest.NewRequest("GET", "/api/assistant/uploads/..%2Fsettings", nil))
	if w.Code == http.StatusOK {
		t.Fatalf("expected path traversal rejected, got 200")
	}
}
