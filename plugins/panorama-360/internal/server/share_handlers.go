package server

import (
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"

	"lwt/panorama-360/internal/model"
	"lwt/panorama-360/internal/share"
)

type createShareRequest struct {
	ItemID         string     `json:"itemId"`
	Password       string     `json:"password"`
	ExpiresInHours *float64   `json:"expiresInHours,omitempty"`
	ExpiresAt      *time.Time `json:"expiresAt,omitempty"`
}

type patchShareRequest struct {
	Password      *string    `json:"password,omitempty"`
	ClearPassword bool       `json:"clearPassword,omitempty"`
	ExpiresAt     *time.Time `json:"expiresAt,omitempty"`
	ClearExpiry   bool       `json:"clearExpiry,omitempty"`
	Revoked       *bool      `json:"revoked,omitempty"`
}

type verifyShareRequest struct {
	Password string `json:"password"`
}

func (s *Server) handleShareList(w http.ResponseWriter, r *http.Request) {
	itemID := r.URL.Query().Get("itemId")
	writeJSON(w, http.StatusOK, map[string]any{
		"shares": s.shares.List(itemID),
	})
}

func (s *Server) handleShareCreate(w http.ResponseWriter, r *http.Request) {
	var req createShareRequest
	if err := json.NewDecoder(io.LimitReader(r.Body, 64<<10)).Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, "无效的 JSON 请求体")
		return
	}
	if _, err := s.store.Get(req.ItemID); err != nil {
		if errors.Is(err, model.ErrNotFound) {
			writeError(w, http.StatusNotFound, "关联的全景图不存在")
			return
		}
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}

	dto, err := s.shares.Create(share.CreateInput{
		ItemID:         req.ItemID,
		Password:       req.Password,
		ExpiresInHours: req.ExpiresInHours,
		ExpiresAt:      req.ExpiresAt,
	})
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	writeJSON(w, http.StatusCreated, dto)
}

func (s *Server) handleSharePatch(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	var req patchShareRequest
	if err := json.NewDecoder(io.LimitReader(r.Body, 64<<10)).Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, "无效的 JSON 请求体")
		return
	}

	dto, err := s.shares.Update(id, share.PatchInput{
		Password:      req.Password,
		ClearPassword: req.ClearPassword,
		ExpiresAt:     req.ExpiresAt,
		ClearExpiry:   req.ClearExpiry,
		Revoked:       req.Revoked,
	})
	if err != nil {
		if errors.Is(err, share.ErrShareNotFound) {
			writeError(w, http.StatusNotFound, "共享链接不存在")
			return
		}
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, dto)
}

func (s *Server) handleShareDelete(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if err := s.shares.Delete(id); err != nil {
		if errors.Is(err, share.ErrShareNotFound) {
			writeError(w, http.StatusNotFound, "共享链接不存在")
			return
		}
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"deleted": true, "id": id})
}

func (s *Server) handleSharePage(w http.ResponseWriter, r *http.Request) {
	if s.uiDir == "" {
		writeError(w, http.StatusNotFound, "UI 目录未配置")
		return
	}
	p := filepath.Join(s.uiDir, "share.html")
	if _, err := os.Stat(p); err != nil {
		writeError(w, http.StatusNotFound, "共享查看页不存在")
		return
	}
	w.Header().Set("Cache-Control", "no-cache")
	http.ServeFile(w, r, p)
}

func (s *Server) handleShareAsset(w http.ResponseWriter, r *http.Request) {
	if s.uiDir == "" {
		writeError(w, http.StatusNotFound, "UI 目录未配置")
		return
	}
	name := filepath.Base(strings.TrimPrefix(r.URL.Path, "/s/assets/"))
	var contentType string
	switch name {
	case "share.js", "renderer.js", "gestures.js":
		contentType = "application/javascript; charset=utf-8"
	case "style.css":
		contentType = "text/css; charset=utf-8"
	default:
		writeError(w, http.StatusNotFound, "资源不在共享白名单中")
		return
	}
	p := filepath.Join(s.uiDir, name)
	w.Header().Set("Content-Type", contentType)
	w.Header().Set("Cache-Control", "no-cache")
	http.ServeFile(w, r, p)
}

func (s *Server) resolveAccessibleShare(w http.ResponseWriter, token string) (share.ShareLink, model.PanoramaItem, bool) {
	sh, err := s.shares.GetByToken(token)
	if err != nil {
		writeError(w, http.StatusNotFound, "共享链接不存在或已被删除")
		return share.ShareLink{}, model.PanoramaItem{}, false
	}
	if err := share.EvaluateAccess(sh, time.Now().UTC()); err != nil {
		if errors.Is(err, share.ErrShareRevoked) {
			writeError(w, http.StatusGone, "该共享链接已被管理员撤销")
			return share.ShareLink{}, model.PanoramaItem{}, false
		}
		writeError(w, http.StatusGone, "该共享链接已过期")
		return share.ShareLink{}, model.PanoramaItem{}, false
	}
	item, err := s.store.Get(sh.ItemID)
	if err != nil {
		writeError(w, http.StatusNotFound, "共享关联的全景图已被删除")
		return share.ShareLink{}, model.PanoramaItem{}, false
	}
	return sh, item, true
}

func (s *Server) isShareUnlocked(r *http.Request, sh share.ShareLink) bool {
	if !sh.HasPassword {
		return true
	}
	now := time.Now().UTC()
	if hdr := strings.TrimSpace(r.Header.Get("X-Share-Unlock")); hdr != "" {
		if share.VerifyUnlockToken(s.shares.HMACKey(), hdr, sh.ID, sh.PasswordHash, now) {
			return true
		}
	}
	cookieName := shareCookieName(sh.ID)
	if c, err := r.Cookie(cookieName); err == nil && c.Value != "" {
		if share.VerifyUnlockToken(s.shares.HMACKey(), c.Value, sh.ID, sh.PasswordHash, now) {
			return true
		}
	}
	return false
}

func (s *Server) handleShareMeta(w http.ResponseWriter, r *http.Request) {
	token := r.PathValue("token")
	sh, item, ok := s.resolveAccessibleShare(w, token)
	if !ok {
		return
	}
	w.Header().Set("Cache-Control", "private, no-store")
	writeJSON(w, http.StatusOK, map[string]any{
		"title":       item.Title,
		"description": item.Description,
		"width":       item.Width,
		"height":      item.Height,
		"projection":  item.Projection,
		"initialView": item.InitialView,
		"hasPassword": sh.HasPassword,
		"unlocked":    s.isShareUnlocked(r, sh),
		"expiresAt":   sh.ExpiresAt,
	})
}

func (s *Server) handleShareVerify(w http.ResponseWriter, r *http.Request) {
	token := r.PathValue("token")
	sh, _, ok := s.resolveAccessibleShare(w, token)
	if !ok {
		return
	}
	if !sh.HasPassword {
		writeJSON(w, http.StatusOK, map[string]any{"unlocked": true})
		return
	}

	limitKey := token + "|" + clientIP(r)
	now := time.Now().UTC()
	if blocked, retrySec := s.limiter.IsBlocked(limitKey, now); blocked {
		w.Header().Set("Retry-After", "60")
		writeJSON(w, http.StatusTooManyRequests, map[string]any{
			"error":           "尝试次数过多，请稍后再试",
			"retryAfterSec":   retrySec,
		})
		return
	}

	var req verifyShareRequest
	if err := json.NewDecoder(io.LimitReader(r.Body, 8<<10)).Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, "无效的请求体")
		return
	}

	if !share.VerifyPassword(sh.PasswordHash, strings.TrimSpace(req.Password)) {
		rem := s.limiter.RecordFailure(limitKey, now)
		writeJSON(w, http.StatusUnauthorized, map[string]any{
			"error":             "访问密码错误",
			"remainingAttempts": rem,
		})
		return
	}

	s.limiter.Reset(limitKey)
	unlockTok := share.SignUnlockToken(s.shares.HMACKey(), sh.ID, sh.PasswordHash, 12*time.Hour)
	http.SetCookie(w, &http.Cookie{
		Name:     shareCookieName(sh.ID),
		Value:    unlockTok,
		Path:     "/",
		MaxAge:   12 * 3600,
		HttpOnly: true,
		SameSite: http.SameSiteLaxMode,
	})
	w.Header().Set("Cache-Control", "private, no-store")
	writeJSON(w, http.StatusOK, map[string]any{
		"unlocked":    true,
		"unlockToken": unlockTok,
	})
}

func (s *Server) handleShareImage(w http.ResponseWriter, r *http.Request) {
	token := r.PathValue("token")
	sh, _, ok := s.resolveAccessibleShare(w, token)
	if !ok {
		return
	}
	if !s.isShareUnlocked(r, sh) {
		writeError(w, http.StatusUnauthorized, "需要输入访问密码解锁")
		return
	}

	path, item, err := s.store.OriginalPath(sh.ItemID)
	if err != nil {
		writeError(w, http.StatusNotFound, "全景原图不存在")
		return
	}
	s.shares.RecordAccess(sh.ID)

	f, err := os.Open(path)
	if err != nil {
		writeError(w, http.StatusNotFound, "文件读取失败")
		return
	}
	defer f.Close()

	info, err := f.Stat()
	if err != nil {
		writeError(w, http.StatusNotFound, "文件状态不可用")
		return
	}

	w.Header().Set("Content-Type", item.MimeType)
	w.Header().Set("Cache-Control", "private, no-store")
	http.ServeContent(w, r, info.Name(), info.ModTime().Round(time.Second), f)
}

func shareCookieName(shareID string) string {
	return "lwt_pano_share_" + shareID
}

func clientIP(r *http.Request) string {
	if fwd := strings.TrimSpace(r.Header.Get("X-Forwarded-For")); fwd != "" {
		if idx := strings.Index(fwd, ","); idx > 0 {
			return strings.TrimSpace(fwd[:idx])
		}
		return fwd
	}
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err == nil && host != "" {
		return host
	}
	return r.RemoteAddr
}
