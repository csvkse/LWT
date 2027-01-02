package api

import (
	"context"
	"crypto/sha256"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"

	"linuxwebtool.local/resource-hub/internal/domain"
	"linuxwebtool.local/resource-hub/internal/security"
)

var videoPolicy = security.NetworkPolicy{AllowedHosts: []string{"www.bilibili.com", "bilibili.com", "b23.tv", "www.youtube.com", "youtube.com", "youtu.be", "www.douyin.com", "douyin.com", "v.douyin.com", "www.iesdouyin.com"}, Timeout: 8 * time.Second}
var youtubeID = regexp.MustCompile("^[A-Za-z0-9_-]{11}$")
var biliID = regexp.MustCompile("^BV[A-Za-z0-9]{10}$")
var douyinID = regexp.MustCompile("^[0-9]{8,24}$")
var shortID = regexp.MustCompile("^[A-Za-z0-9_-]{3,64}$")

// Rebuild a single-video URL. Never forward tracking fields, tokens or playlist IDs.
func canonicalVideo(u *url.URL) string {
	path := strings.Trim(u.Path, "/")
	switch u.Hostname() {
	case "www.bilibili.com", "bilibili.com":
		id, ok := strings.CutPrefix(path, "video/")
		if ok && biliID.MatchString(id) {
			part := 1
			if u.Query().Has("p") {
				part, _ = strconv.Atoi(u.Query().Get("p"))
			}
			if part > 0 && part <= 9999 {
				return fmt.Sprintf("https://www.bilibili.com/video/%s?p=%d", id, part)
			}
		}
	case "www.youtube.com", "youtube.com", "youtu.be":
		id := ""
		switch {
		case u.Hostname() == "youtu.be":
			id = path
		case path == "watch":
			id = u.Query().Get("v")
		case strings.HasPrefix(path, "shorts/"):
			id = strings.TrimPrefix(path, "shorts/")
		}
		if youtubeID.MatchString(id) {
			return "https://www.youtube.com/watch?v=" + id
		}
	case "www.douyin.com", "douyin.com", "www.iesdouyin.com":
		id, ok := strings.CutPrefix(strings.TrimPrefix(path, "share/"), "video/")
		if ok && douyinID.MatchString(id) {
			return "https://www.douyin.com/video/" + id
		}
	}
	return ""
}

func resolveVideo(ctx context.Context, raw string) string {
	u, e := security.ValidateURL(raw, videoPolicy)
	if e != nil {
		return ""
	}
	if (u.Hostname() == "b23.tv" || u.Hostname() == "v.douyin.com") && shortID.MatchString(strings.Trim(u.Path, "/")) {
		u.RawQuery = ""
		u.Fragment = ""
		client := security.NewSafeHTTPClient(videoPolicy)
		defer client.CloseIdleConnections()
		client.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
		req, e := http.NewRequestWithContext(ctx, "GET", u.String(), nil)
		if e != nil {
			return ""
		}
		res, e := client.Do(req)
		if e != nil {
			return ""
		}
		res.Body.Close()
		if res.StatusCode < 300 || res.StatusCode >= 400 {
			return ""
		}
		u, e = security.ValidateURL(res.Header.Get("Location"), videoPolicy)
		if e != nil {
			return ""
		}
	}
	return canonicalVideo(u)
}

func (a *agentHub) collect(w http.ResponseWriter, r *http.Request) {
	if a.collector == nil {
		agentErr(w, 503, "未配置独立字幕采集器")
		return
	}
	var req struct {
		URL        string `json:"url"`
		Visual     bool   `json:"allowVisual,omitempty"`
		Transcribe bool   `json:"allowTranscription"`
	}
	if decodeStrictJSON(http.MaxBytesReader(w, r.Body, 8192), &req) != nil {
		agentErr(w, 400, "视频请求无效")
		return
	}
	req.URL = resolveVideo(r.Context(), req.URL)
	if req.URL == "" {
		agentErr(w, 400, "请使用三站的单条视频 HTTPS 地址，短链失败时请复制展开后的链接")
		return
	}
	var result struct {
		Text            string `json:"text"`
		Language        string `json:"language"`
		Method          string `json:"method"`
		Title           string `json:"title"`
		Uploader        string `json:"uploader"`
		DurationSeconds int    `json:"durationSeconds"`
	}
	code, err := a.rpc("collect", req, &result, 3620*time.Second)
	if code == 422 {
		agentErr(w, 422, "无可用字幕、时长未知或超限，请提供授权转写稿")
		return
	}
	method := result.Method
	if req.Visual {
		method = strings.TrimSuffix(method, "+ocr")
	}
	accepted := method == "subtitle" || req.Transcribe && method == "whisper" || req.Visual && method == "ocr"
	if err != nil || !accepted || len(result.Language) > 64 || len(result.Text) > agentTextLimit || strings.TrimSpace(result.Text) == "" || strings.ContainsRune(result.Text, 0) {
		agentErr(w, 502, "采集失败，请检查站点权限、采集器或材料大小")
		return
	}
	data := []byte(result.Text)
	id := fmt.Sprintf("video-%x", sha256.Sum256([]byte(req.URL+"\n"+result.Method+"\n"+result.Text)))
	name := id + ".txt"
	a.mu.Lock()
	defer a.mu.Unlock()
	if _, ok := a.db.GetFile(id); !ok {
		tmp, e := os.CreateTemp(a.db.Layout().Exports, ".transcript-")
		if e != nil {
			agentErr(w, 500, "无法创建字幕")
			return
		}
		defer os.Remove(tmp.Name())
		_, e = tmp.Write(data)
		closeErr := tmp.Close()
		if e != nil || closeErr != nil || os.Rename(tmp.Name(), filepath.Join(a.db.Layout().Exports, name)) != nil {
			agentErr(w, 500, "无法保存字幕")
			return
		}
		title := strings.TrimSpace(result.Title)
		if title == "" {
			title = req.URL
		}
		edition := strings.TrimSpace(result.Uploader)
		if result.DurationSeconds > 0 {
			dur := fmt.Sprintf("%ds", result.DurationSeconds)
			if edition != "" {
				edition += " · " + dur
			} else {
				edition = dur
			}
		}
		_, e = a.db.SaveFile(domain.StoredFile{ID: id, Title: title, Edition: edition, DetailURL: req.URL, SourceID: "video", Kind: "original", Filename: name, RelativePath: "exports/" + name, MIME: "text/plain", Encoding: "utf-8", Size: int64(len(data)), SHA256: fmt.Sprintf("%x", sha256.Sum256(data))})
		if e != nil {
			agentErr(w, 500, "字幕登记失败")
			return
		}
	}
	resp := map[string]any{"fileId": id, "language": result.Language, "method": result.Method}
	if strings.TrimSpace(result.Title) != "" {
		resp["title"] = strings.TrimSpace(result.Title)
	}
	if strings.TrimSpace(result.Uploader) != "" {
		resp["uploader"] = strings.TrimSpace(result.Uploader)
	}
	if result.DurationSeconds > 0 {
		resp["durationSeconds"] = result.DurationSeconds
	}
	writeJSON(w, 200, resp)
}
