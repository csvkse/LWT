package api

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

type skillTransport func(*http.Request) (*http.Response, error)

func (f skillTransport) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func TestSkillReview(t *testing.T) {
	local, out := t.TempDir(), t.TempDir()
	dir := filepath.Join(local, "notes")
	if err := os.Mkdir(dir, 0700); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, "SKILL.md")
	text := "---\nname: notes\ndescription: summarize\n---\nOnly summarize"
	if err := os.WriteFile(path, []byte(text), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(dir, filepath.Join(local, "link")); err != nil {
		t.Fatal(err)
	}
	a := &agentHub{skillConfig: agentSkillConfig{LocalDir: local, ApprovedDir: out}}
	call := func(method, path, body string, status int) string {
		t.Helper()
		w := httptest.NewRecorder()
		a.skillsAPI(w, httptest.NewRequest(method, "/api/v1/agent-skills"+path, strings.NewReader(body)))
		if w.Code != status {
			t.Fatalf("%d %s", w.Code, w.Body.String())
		}
		return w.Body.String()
	}
	list := call("GET", "?q=summarize", "", 200)
	if !strings.Contains(list, "local:notes") || strings.Contains(list, "local:link") {
		t.Fatal(list)
	}
	call("POST", "/stage", `{"id":"local:link"}`, 400)
	call("POST", "/stage", `{"id":"local:../notes"}`, 400)
	var stage struct{ Digest, Text string }
	if err := json.Unmarshal([]byte(call("POST", "/stage", `{"id":"local:notes"}`, 200)), &stage); err != nil || stage.Text != text || len(stage.Digest) != 64 {
		t.Fatal(stage, err)
	}
	call("POST", "/approve", `{"id":"local:notes","digest":"changed"}`, 409)
	if err := os.WriteFile(path, []byte("altered"), 0600); err != nil {
		t.Fatal(err)
	}
	body := `{"id":"local:notes","digest":"` + stage.Digest + `"}`
	call("POST", "/approve", body, 200)
	call("POST", "/approve", body, 409)
	b, err := os.ReadFile(filepath.Join(out, "notes@"+stage.Digest[:16], "SKILL.md"))
	if err != nil || string(b) != text {
		t.Fatal(string(b), err)
	}
	if !strings.Contains(call("GET", "", "", 200), `"approved":true`) {
		t.Fatal("missing approved")
	}
}

func TestSkillMarket(t *testing.T) {
	calls := 0
	c := &http.Client{Transport: skillTransport(func(r *http.Request) (*http.Response, error) {
		calls++
		var body string
		switch r.URL.String() {
		case "https://skills.sh/api/search?q=note&limit=20":
			body = `{"skills":[{"source":"org/repo","skillId":"note","installs":99},{"source":"../repo","skillId":"evil"}]}`
		case "https://raw.githubusercontent.com/org/repo/HEAD/skills/note/SKILL.md":
			body = "---\nname: note\n---\nAnalyze"
		default:
			t.Fatal(r.URL)
		}
		return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(body))}, nil
	})}
	a := &agentHub{skillConfig: agentSkillConfig{ApprovedDir: t.TempDir(), Marketplace: true, client: c}}
	w := httptest.NewRecorder()
	a.skillsAPI(w, httptest.NewRequest("GET", "/api/v1/agent-skills?q=note", nil))
	if !strings.Contains(w.Body.String(), "market:org/repo/note") || strings.Contains(w.Body.String(), "evil") {
		t.Fatal(w.Body)
	}
	w = httptest.NewRecorder()
	a.skillsAPI(w, httptest.NewRequest("POST", "/api/v1/agent-skills/stage", strings.NewReader(`{"id":"market:org/repo/note"}`)))
	if w.Code != 200 || calls != 2 || !strings.Contains(w.Body.String(), "Analyze") {
		t.Fatal(w.Body)
	}
	for _, bad := range []string{"\x00", "\xff", "\u202e", "", strings.Repeat("x", 65537)} {
		if validSkillText([]byte(bad)) {
			t.Fatal("accepted unsafe text")
		}
	}
}

func TestSkillAdminOnly(t *testing.T) {
	a := &agentHub{admin: "admin", secret: "test-only", client: &http.Client{}, skillConfig: agentSkillConfig{ApprovedDir: t.TempDir()}}
	for _, tc := range []struct {
		user, secret string
		status       int
	}{
		{"admin", "", 403}, {"reader", "test-only", 403}, {"admin", "test-only", 200},
	} {
		r := httptest.NewRequest("GET", "/api/v1/agent-skills", nil)
		r.Header.Set("X-LWT-Auth-User", tc.user)
		r.Header.Set("X-LWT-Internal-Secret", tc.secret)
		w := httptest.NewRecorder()
		a.handle(w, r)
		if w.Code != tc.status {
			t.Fatalf("unexpected authorization response %d", w.Code)
		}
	}
}

func TestSkillApprovalRejectsLinkedDirectory(t *testing.T) {
	out := t.TempDir()
	link := filepath.Join(t.TempDir(), "linked")
	if err := os.Symlink(out, link); err != nil {
		t.Fatal(err)
	}
	if err := publishSkill(filepath.Join(link, "skills"), "notes@0000000000000000", "test"); err == nil {
		t.Fatal("accepted linked path")
	}
	if entries, err := os.ReadDir(out); err != nil || len(entries) != 0 {
		t.Fatal("wrote to linked directory")
	}
}
