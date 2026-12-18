package server

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"io"
	"mime/multipart"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"linuxwebtool.local/ui-assistant/internal/attachments"
	"linuxwebtool.local/ui-assistant/internal/policy"
)

var testPNGBytes = []byte{0x89, 'P', 'N', 'G', 0x0D, 0x0A, 0x1A, 0x0A, 0, 0, 0, 13, 'I', 'H', 'D', 'R',
	0, 0, 0, 32, 0, 0, 0, 16, 0, 0, 0, 0, 0, 0, 0, 0}

func testPNGDataURL() string {
	return "data:image/png;base64," + base64.StdEncoding.EncodeToString(testPNGBytes)
}

func decodeMeta(t *testing.T, data []byte) attachments.Meta {
	t.Helper()
	var meta attachments.Meta
	if err := json.Unmarshal(data, &meta); err != nil {
		t.Fatalf("decode meta: %v body=%s", err, data)
	}
	return meta
}

func TestAttachmentUploadGetDeleteAndSecurity(t *testing.T) {
	env := newTestEnv(t, envOptions{})
	sid := env.createSession("tab-1", policy.ModeReadOnly, "att")

	// Upload valid PNG as JSON base64.
	resp, data := env.do(http.MethodPost, "/api/sessions/"+sid+"/attachments", map[string]any{
		"clientId": "tab-1",
		"name":     "shot.png",
		"mime":     "image/png",
		"data":     base64.StdEncoding.EncodeToString(testPNGBytes),
	})
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("upload status=%d body=%s", resp.StatusCode, data)
	}
	meta := decodeMeta(t, data)
	if !attachments.ValidateAttID(meta.ID) || meta.Kind != "image" || meta.Mime != "image/png" || meta.PreviewURL == "" {
		t.Fatalf("meta = %+v", meta)
	}

	// GET returns image bytes with strict headers.
	resp, body := env.do(http.MethodGet, "/api/sessions/"+sid+"/attachments/"+meta.ID+"?clientId=tab-1", nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("get status=%d body=%s", resp.StatusCode, body)
	}
	if !bytes.Equal(body, testPNGBytes) {
		t.Fatalf("image bytes mismatch")
	}
	if ct := resp.Header.Get("Content-Type"); ct != "image/png" {
		t.Fatalf("Content-Type = %q", ct)
	}
	if resp.Header.Get("X-Content-Type-Options") != "nosniff" {
		t.Fatalf("missing nosniff")
	}
	if !strings.Contains(resp.Header.Get("Content-Security-Policy"), "sandbox") {
		t.Fatalf("missing CSP sandbox: %q", resp.Header.Get("Content-Security-Policy"))
	}

	// SVG upload is rejected.
	svg := base64.StdEncoding.EncodeToString([]byte(`<svg xmlns="http://www.w3.org/2000/svg"></svg>`))
	resp, data = env.do(http.MethodPost, "/api/sessions/"+sid+"/attachments", map[string]any{
		"clientId": "tab-1", "name": "x.svg", "mime": "image/svg+xml", "data": svg,
	})
	if resp.StatusCode != http.StatusBadRequest || !strings.Contains(string(data), attachments.CodeForbidden) {
		t.Fatalf("svg upload status=%d body=%s", resp.StatusCode, data)
	}
	// PNG magic declared as JPEG is rejected.
	resp, data = env.do(http.MethodPost, "/api/sessions/"+sid+"/attachments", map[string]any{
		"clientId": "tab-1", "name": "x.jpg", "mime": "image/jpeg", "data": base64.StdEncoding.EncodeToString(testPNGBytes),
	})
	if resp.StatusCode != http.StatusBadRequest || !strings.Contains(string(data), attachments.CodeMagicMismatch) {
		t.Fatalf("magic mismatch status=%d body=%s", resp.StatusCode, data)
	}
	// Cross-session access returns 404.
	other := env.createSession("tab-2", policy.ModeReadOnly, "other")
	resp, _ = env.do(http.MethodGet, "/api/sessions/"+other+"/attachments/"+meta.ID+"?clientId=tab-2", nil)
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("cross-session get status=%d, want 404", resp.StatusCode)
	}
	// DELETE removes the attachment; subsequent GET is 404.
	resp, _ = env.do(http.MethodDelete, "/api/sessions/"+sid+"/attachments/"+meta.ID+"?clientId=tab-1", nil)
	if resp.StatusCode != http.StatusNoContent {
		t.Fatalf("delete status=%d", resp.StatusCode)
	}
	resp, _ = env.do(http.MethodGet, "/api/sessions/"+sid+"/attachments/"+meta.ID+"?clientId=tab-1", nil)
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("get after delete status=%d", resp.StatusCode)
	}
}

func TestAttachmentUploadMultipart(t *testing.T) {
	env := newTestEnv(t, envOptions{})
	sid := env.createSession("tab-1", policy.ModeReadOnly, "mp")

	var buf bytes.Buffer
	mw := multipart.NewWriter(&buf)
	_ = mw.WriteField("clientId", "tab-1")
	fw, err := mw.CreateFormFile("file", "error.log")
	if err != nil {
		t.Fatal(err)
	}
	_, _ = fw.Write([]byte("ERROR Bearer abcdefghijklmnop password=hunter2\n"))
	_ = mw.Close()

	req, err := http.NewRequest(http.MethodPost, env.ts.URL+"/api/sessions/"+sid+"/attachments", &buf)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Content-Type", mw.FormDataContentType())
	req.Header.Set("X-LWT-Internal-Secret", env.internalSecret)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	data, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("multipart upload status=%d body=%s", resp.StatusCode, data)
	}
	meta := decodeMeta(t, data)
	if meta.Kind != "text" || meta.Name != "error.log" {
		t.Fatalf("meta = %+v", meta)
	}
	// Stored text is redacted.
	resp, body := env.do(http.MethodGet, "/api/sessions/"+sid+"/attachments/"+meta.ID+"?clientId=tab-1", nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("get text status=%d", resp.StatusCode)
	}
	if strings.Contains(string(body), "abcdefghijklmnop") || strings.Contains(string(body), "hunter2") {
		t.Fatalf("text attachment leaked secret: %q", body)
	}
}

func TestMessagesAttachmentsMultimodalAndHistory(t *testing.T) {
	prov := &mockProvider{}
	env := newTestEnv(t, envOptions{setKey: true, provider: prov})
	sid := env.createSession("tab-1", policy.ModeReadOnly, "multi")

	// Upload a text log with secrets and an image.
	resp, data := env.do(http.MethodPost, "/api/sessions/"+sid+"/attachments", map[string]any{
		"clientId": "tab-1", "name": "error.log", "mime": "text/plain",
		"data": base64.StdEncoding.EncodeToString([]byte("ERROR Authorization: Bearer abcdefghijklmnop\npassword=hunter2\n")),
	})
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("text upload status=%d body=%s", resp.StatusCode, data)
	}
	textMeta := decodeMeta(t, data)
	resp, data = env.do(http.MethodPost, "/api/sessions/"+sid+"/attachments", map[string]any{
		"clientId": "tab-1", "name": "shot.png", "mime": "image/png",
		"data": base64.StdEncoding.EncodeToString(testPNGBytes),
	})
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("image upload status=%d body=%s", resp.StatusCode, data)
	}
	imgMeta := decodeMeta(t, data)

	// Send a turn referencing both stored attachments by ID.
	resp, data = env.do(http.MethodPost, "/api/sessions/"+sid+"/messages", map[string]any{
		"clientId":      "tab-1",
		"text":          "分析附件",
		"attachmentIds": []string{textMeta.ID, imgMeta.ID},
	})
	if resp.StatusCode != http.StatusAccepted {
		t.Fatalf("message status=%d body=%s", resp.StatusCode, data)
	}
	waitFor(t, 3*time.Second, "provider call", func() bool { return prov.CallCount() >= 1 })
	waitFor(t, 3*time.Second, "turn completed", func() bool {
		_, snap := env.sessionSnapshot(sid, "tab-1")
		st, _ := snap["state"].(string)
		return st == "COMPLETED" || st == "IDLE"
	})

	reqs := prov.Requests()
	if len(reqs) == 0 {
		t.Fatal("no provider request captured")
	}
	var userMsg *providerMessageView
	for i := range reqs[0].Messages {
		m := reqs[0].Messages[i]
		if m.Role == "user" {
			userMsg = &providerMessageView{Content: m.Content, Parts: len(m.Parts), Attachments: len(m.Attachments)}
			if !strings.Contains(m.Content, "[attached file #") || !strings.Contains(m.Content, "error.log") {
				t.Fatalf("user content missing attachment block: %q", m.Content)
			}
			if strings.Contains(m.Content, "abcdefghijklmnop") || strings.Contains(m.Content, "hunter2") {
				t.Fatalf("secret leaked into model request: %q", m.Content)
			}
			imgPart := false
			for _, p := range m.Parts {
				if p.Type == "image_url" && p.ImageURL != nil {
					if !strings.HasPrefix(p.ImageURL.URL, "data:image/png;base64,") {
						t.Fatalf("image part url = %q", p.ImageURL.URL)
					}
					imgPart = true
				}
			}
			if !imgPart {
				t.Fatalf("user message missing image part: %+v", m.Parts)
			}
		}
	}
	if userMsg == nil {
		t.Fatal("no user message in provider request")
	}

	// History stores metadata only, no base64 payload.
	resp, data = env.do(http.MethodGet, "/api/sessions/"+sid+"/history?clientId=tab-1", nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("history status=%d body=%s", resp.StatusCode, data)
	}
	if strings.Contains(string(data), "iVBORw0KGgo") || strings.Contains(string(data), "data:image/png") {
		t.Fatalf("history leaked image base64: %s", data)
	}
	if !strings.Contains(string(data), textMeta.ID) || !strings.Contains(string(data), imgMeta.ID) || !strings.Contains(string(data), imgMeta.PreviewURL) {
		t.Fatalf("history missing attachment metadata: %s", data)
	}

	// Transcript JSONL must not contain image base64.
	raw, err := os.ReadFile(filepath.Join(env.dir, "transcript.jsonl"))
	if err == nil {
		if strings.Contains(string(raw), "iVBORw0KGgo") || strings.Contains(string(raw), "data:image/png") {
			t.Fatalf("transcript leaked image base64")
		}
	}

	// Inline text attachment also works and is stored/redacted.
	resp, data = env.do(http.MethodPost, "/api/sessions/"+sid+"/messages", map[string]any{
		"clientId": "tab-1",
		"text":     "inline check",
		"attachments": []map[string]any{{
			"kind": "text", "name": "note.txt", "mime": "text/plain",
			"text": "token=inline-secret-value",
		}},
	})
	if resp.StatusCode != http.StatusAccepted {
		t.Fatalf("inline message status=%d body=%s", resp.StatusCode, data)
	}
	waitFor(t, 3*time.Second, "second provider call", func() bool { return prov.CallCount() >= 2 })
	last := prov.Requests()[len(prov.Requests())-1]
	found := false
	for _, m := range last.Messages {
		if m.Role == "user" && strings.Contains(m.Content, "note.txt") {
			found = true
			if strings.Contains(m.Content, "inline-secret-value") {
				t.Fatalf("inline secret leaked: %q", m.Content)
			}
		}
	}
	if !found {
		t.Fatal("inline text attachment block missing from provider request")
	}
}

type providerMessageView struct {
	Content     string
	Parts       int
	Attachments int
}

func TestAttachmentLimitsAndUnauthorized(t *testing.T) {
	env := newTestEnv(t, envOptions{setKey: true, provider: &mockProvider{}})
	sid := env.createSession("tab-1", policy.ModeReadOnly, "limits")

	// Unauthenticated upload is 401.
	raw, _ := json.Marshal(map[string]any{"clientId": "tab-1", "name": "a.log", "data": base64.StdEncoding.EncodeToString([]byte("x"))})
	req, _ := http.NewRequest(http.MethodPost, env.ts.URL+"/api/sessions/"+sid+"/attachments", bytes.NewReader(raw))
	req.Header.Set("Content-Type", "application/json")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("unauth upload status=%d", resp.StatusCode)
	}

	// Remote image URL in inline attachment is rejected (SSRF guard).
	resp2, data := env.do(http.MethodPost, "/api/sessions/"+sid+"/messages", map[string]any{
		"clientId": "tab-1", "text": "x",
		"attachments": []map[string]any{{"kind": "image", "name": "a.png", "mime": "image/png", "dataUrl": "https://example.com/a.png"}},
	})
	if resp2.StatusCode != http.StatusBadRequest || !strings.Contains(string(data), attachments.CodeForbidden) {
		t.Fatalf("remote url status=%d body=%s", resp2.StatusCode, data)
	}

	// More than four attachments is rejected.
	atts := make([]map[string]any, 5)
	for i := range atts {
		atts[i] = map[string]any{"kind": "text", "name": "a.log", "mime": "text/plain", "text": "x"}
	}
	resp2, data = env.do(http.MethodPost, "/api/sessions/"+sid+"/messages", map[string]any{"clientId": "tab-1", "text": "x", "attachments": atts})
	if resp2.StatusCode != http.StatusTooManyRequests || !strings.Contains(string(data), attachments.CodeLimit) {
		t.Fatalf("attachment limit status=%d body=%s", resp2.StatusCode, data)
	}

	// Empty text and no attachments is rejected.
	resp2, _ = env.do(http.MethodPost, "/api/sessions/"+sid+"/messages", map[string]any{"clientId": "tab-1", "text": "   "})
	if resp2.StatusCode != http.StatusBadRequest {
		t.Fatalf("empty message status=%d", resp2.StatusCode)
	}

	// Oversized message body is rejected with 413.
	huge := `{"clientId":"tab-1","text":"` + strings.Repeat("a", maxMessageBodyBytes+1024) + `"}`
	req, _ = http.NewRequest(http.MethodPost, env.ts.URL+"/api/sessions/"+sid+"/messages", strings.NewReader(huge))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-LWT-Internal-Secret", env.internalSecret)
	resp, err = http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusRequestEntityTooLarge {
		t.Fatalf("oversized message status=%d, want 413", resp.StatusCode)
	}
}

func TestSessionPurgeRemovesAttachments(t *testing.T) {
	env := newTestEnv(t, envOptions{})
	sid := env.createSession("tab-1", policy.ModeReadOnly, "purge")
	resp, data := env.do(http.MethodPost, "/api/sessions/"+sid+"/attachments", map[string]any{
		"clientId": "tab-1", "name": "a.log", "mime": "text/plain",
		"data": base64.StdEncoding.EncodeToString([]byte("hello")),
	})
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("upload status=%d body=%s", resp.StatusCode, data)
	}
	meta := decodeMeta(t, data)
	resp, _ = env.do(http.MethodDelete, "/api/sessions/"+sid+"?clientId=tab-1&purge=1", nil)
	if resp.StatusCode != http.StatusNoContent {
		t.Fatalf("purge status=%d", resp.StatusCode)
	}
	resp, _ = env.do(http.MethodGet, "/api/sessions/"+sid+"/attachments/"+meta.ID, nil)
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("get after purge status=%d", resp.StatusCode)
	}
}
