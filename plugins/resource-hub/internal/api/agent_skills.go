package api

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"
	"unicode"
	"unicode/utf8"

	"linuxwebtool.local/resource-hub/internal/security"
)

const skillLimit = 64 << 10

var skillSlug = regexp.MustCompile(`^[a-zA-Z0-9_-]{1,64}$`)
var marketID = regexp.MustCompile(`^market:([a-zA-Z0-9_-]{1,39}/[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,99})/([a-zA-Z0-9_-]{1,64})$`)

type agentSkillConfig struct {
	LocalDir    string       `json:"localDir"`
	ApprovedDir string       `json:"approvedDir"`
	Marketplace bool         `json:"marketplace"`
	client      *http.Client // controlled test transport
}

type skillItem struct {
	ID          string `json:"id"`
	Name        string `json:"name"`
	Origin      string `json:"origin"`
	Description string `json:"description"`
	URL         string `json:"url"`
	Approved    bool   `json:"approved"`
}

type agentSkillReview struct {
	mu     sync.Mutex
	market map[string]time.Time
	staged map[string]skillSnapshot
}

type skillSnapshot struct {
	name, text string
	expires    time.Time
}

func validSkillText(b []byte) bool {
	if len(b) > skillLimit || !utf8.Valid(b) || strings.TrimSpace(string(b)) == "" {
		return false
	}
	for _, r := range string(b) {
		if unicode.Is(unicode.Cf, r) || (unicode.IsControl(r) && r != '\n' && r != '\t' && r != '\r') {
			return false
		}
	}
	return true
}

func skillDigest(text string) string { return fmt.Sprintf("%x", sha256.Sum256([]byte(text))) }

func controlledDir(dir string) bool {
	if !filepath.IsAbs(dir) || filepath.Clean(dir) != dir || dir == filepath.Dir(dir) {
		return false
	}
	resolved, err := filepath.EvalSymlinks(dir)
	return err == nil && resolved == dir
}

// Only direct, regular manifests are visible. A skill is never traversed recursively.
func localManifest(dir, name string) string {
	if !controlledDir(dir) {
		return ""
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		return ""
	}
	defer root.Close()
	info, err := root.Lstat(name)
	if err != nil || !info.IsDir() {
		return ""
	}
	path := filepath.Join(name, "SKILL.md")
	info, err = root.Lstat(path)
	if err != nil || !info.Mode().IsRegular() || info.Size() > skillLimit {
		return ""
	}
	f, err := root.Open(path)
	if err != nil {
		return ""
	}
	defer f.Close()
	b, err := io.ReadAll(io.LimitReader(f, skillLimit+1))
	if err != nil || !validSkillText(b) {
		return ""
	}
	return string(b)
}

func (cfg agentSkillConfig) fetch(ctx context.Context, address string, limit int64) ([]byte, int) {
	client := cfg.client
	if client == nil {
		client = security.NewSafeHTTPClient(security.NetworkPolicy{AllowedHosts: []string{"skills.sh", "raw.githubusercontent.com"}, Timeout: 7 * time.Second})
		client.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
		defer client.CloseIdleConnections()
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, address, nil)
	if err != nil {
		return nil, 0
	}
	resp, err := client.Do(req)
	if err != nil {
		return nil, 0
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		return nil, resp.StatusCode
	}
	b, err := io.ReadAll(io.LimitReader(resp.Body, limit+1))
	if err != nil || int64(len(b)) > limit {
		return nil, 0
	}
	return b, 200
}

func (a *agentHub) marketSearch(ctx context.Context, q string) ([]skillItem, error) {
	b, status := a.skillConfig.fetch(ctx, "https://skills.sh/api/search?q="+url.QueryEscape(q)+"&limit=20", 256<<10)
	var page struct {
		Skills []struct {
			Source, SkillID string
			Installs        int
		}
	}
	if status != 200 || json.Unmarshal(b, &page) != nil || page.Skills == nil {
		return nil, errors.New("技能市场不可用")
	}
	review := &a.skillReview
	review.mu.Lock()
	defer review.mu.Unlock()
	if review.market == nil || len(review.market) > 200 {
		review.market = map[string]time.Time{}
	}
	var items []skillItem
	for _, row := range page.Skills {
		id := "market:" + row.Source + "/" + row.SkillID
		if !marketID.MatchString(id) {
			continue
		}
		review.market[id] = time.Now().Add(15 * time.Minute)
		items = append(items, skillItem{ID: id, Name: row.SkillID, Origin: "skills.sh", Description: fmt.Sprintf("%s · 市场安装量 %d", row.Source, row.Installs), URL: "https://skills.sh/" + row.Source + "/" + row.SkillID})
		if len(items) >= 20 {
			break
		}
	}
	return items, nil
}

func (a *agentHub) skillStage(ctx context.Context, id string) (string, string) {
	cfg := a.skillConfig
	if name, ok := strings.CutPrefix(id, "local:"); ok && skillSlug.MatchString(name) {
		return name, localManifest(cfg.LocalDir, name)
	}
	match := marketID.FindStringSubmatch(id)
	if !cfg.Marketplace || match == nil {
		return "", ""
	}
	review := &a.skillReview
	review.mu.Lock()
	expires := review.market[id]
	review.mu.Unlock()
	if time.Now().After(expires) {
		return "", ""
	}
	name := match[2]
	paths := []string{"skills/" + name + "/", name + "/", ".agents/skills/" + name + "/"}
	if strings.HasSuffix(match[1], "/"+name) {
		paths = append(paths, "")
	}
	for _, part := range paths {
		b, status := cfg.fetch(ctx, "https://raw.githubusercontent.com/"+match[1]+"/HEAD/"+part+"SKILL.md", skillLimit)
		if status == 404 {
			continue
		}
		if status == 200 && validSkillText(b) {
			return name, string(b)
		}
		break
	}
	return "", ""
}

func listSkillDir(dir, q string, approved bool) []skillItem {
	if !controlledDir(dir) {
		return nil
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		return nil
	}
	var items []skillItem
	for _, entry := range entries {
		name := entry.Name()
		base, version, hasVersion := strings.Cut(name, "@")
		if !entry.IsDir() || !skillSlug.MatchString(base) || hasVersion != approved {
			continue
		}
		text := localManifest(dir, name)
		if text == "" || approved && version != skillDigest(text)[:16] {
			continue
		}
		id, origin := "local:"+name, "agents-hub"
		if approved {
			id, origin = name, "approved"
		}
		description := ""
		for _, line := range strings.Split(text, "\n") {
			if desc, ok := strings.CutPrefix(line, "description:"); ok {
				description = fmt.Sprintf("%.300s", strings.TrimSpace(desc))
				break
			}
		}
		if !strings.Contains(strings.ToLower(name+" "+description), strings.ToLower(q)) {
			continue
		}
		items = append(items, skillItem{ID: id, Name: base, Origin: origin, Description: description, Approved: approved})
		if len(items) >= 100 {
			break
		}
	}
	return items
}

// Publish only the bytes the admin reviewed, never scripts, symlinks or a fresh fetch.
func publishSkill(dir, version, text string) error {
	if !filepath.IsAbs(dir) || filepath.Clean(dir) != dir {
		return errors.New("invalid approval directory")
	}
	parent := dir
	for {
		_, err := os.Lstat(parent)
		if !os.IsNotExist(err) {
			break
		}
		parent = filepath.Dir(parent)
	}
	if !controlledDir(parent) {
		return errors.New("unsafe approval directory")
	}
	if err := os.MkdirAll(dir, 0750); err != nil {
		return err
	}
	if !controlledDir(dir) {
		return errors.New("unsafe approval directory")
	}
	target := filepath.Join(dir, version)
	if _, err := os.Lstat(target); !os.IsNotExist(err) {
		if localManifest(dir, version) == text {
			return nil
		}
		return errors.New("skill version conflict")
	}
	tmp, err := os.MkdirTemp(dir, ".review-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(tmp)
	if err = os.WriteFile(filepath.Join(tmp, "SKILL.md"), []byte(text), 0440); err != nil {
		return err
	}
	if err = os.Chmod(tmp, 0750); err != nil {
		return err
	}
	return os.Rename(tmp, target)
}

func (a *agentHub) skillsAPI(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	dir := a.skillConfig.ApprovedDir
	if dir == "" {
		dir = filepath.Join(a.db.Layout().Root, "agent", "skills")
	}
	path := strings.TrimPrefix(r.URL.Path, "/api/v1/agent-skills")
	if path == "" && r.Method == http.MethodGet {
		q := strings.TrimSpace(r.URL.Query().Get("q"))
		if len(q) > 128 {
			agentErr(w, 400, "搜索词超长")
			return
		}
		items := append([]skillItem{}, listSkillDir(dir, q, true)...)
		items = append(items, listSkillDir(a.skillConfig.LocalDir, q, false)...)
		if q != "" && a.skillConfig.Marketplace {
			remote, err := a.marketSearch(r.Context(), q)
			if err != nil && len(items) == 0 {
				agentErr(w, 502, err.Error())
				return
			}
			items = append(items, remote...)
		}
		writeJSON(w, 200, map[string]any{"skills": items})
		return
	}
	if r.Method != http.MethodPost || (path != "/stage" && path != "/approve") {
		writeMethodNotAllowed(w)
		return
	}
	var req struct{ ID, Digest string }
	if decodeStrictJSON(http.MaxBytesReader(w, r.Body, 1024), &req) != nil || len(req.ID) > 220 {
		agentErr(w, 400, "技能请求无效")
		return
	}
	review := &a.skillReview
	if path == "/stage" {
		ctx, cancel := context.WithTimeout(r.Context(), 12*time.Second)
		defer cancel()
		name, text := a.skillStage(ctx, req.ID)
		if text == "" {
			agentErr(w, 400, "无法获取受支持的纯文本 SKILL.md，请检查来源或重新搜索")
			return
		}
		digest := skillDigest(text)
		review.mu.Lock()
		if review.staged == nil {
			review.staged = map[string]skillSnapshot{}
		}
		for key, s := range review.staged {
			if time.Now().After(s.expires) {
				delete(review.staged, key)
			}
		}
		if len(review.staged) >= 32 {
			review.mu.Unlock()
			agentErr(w, 429, "待审核技能已满，请稍后重试")
			return
		}
		review.staged[req.ID] = skillSnapshot{name, text, time.Now().Add(10 * time.Minute)}
		review.mu.Unlock()
		writeJSON(w, 200, map[string]string{"digest": digest, "text": text})
		return
	}
	review.mu.Lock()
	defer review.mu.Unlock()
	stage, ok := review.staged[req.ID]
	if !ok || time.Now().After(stage.expires) || req.Digest != skillDigest(stage.text) {
		agentErr(w, 409, "审核内容已变化或过期，请重新获取")
		return
	}
	version := stage.name + "@" + req.Digest[:16]
	if err := publishSkill(dir, version, stage.text); err != nil {
		agentErr(w, 409, "无法安全写入批准目录或版本已冲突")
		return
	}
	delete(review.staged, req.ID)
	writeJSON(w, 200, map[string]any{"id": version, "digest": req.Digest, "approved": true})
}
