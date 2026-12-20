// Package server exposes the tool-manager HTTP control plane.
package server

import (
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"linuxwebtool.local/tool-manager/internal/catalog"
	"linuxwebtool.local/tool-manager/internal/config"
	"linuxwebtool.local/tool-manager/internal/links"
	"linuxwebtool.local/tool-manager/internal/mise"
)

// Server is the tool-manager HTTP handler.
type Server struct {
	Config       config.Config
	Mise         *mise.Manager
	Links        *links.Manager
	Secret       string
	Version      string
	Listen       string
	UI           []byte
	StartedAt    time.Time
	DiskCacheTTL time.Duration

	diskMu    sync.Mutex
	diskUsed  uint64
	diskFree  uint64
	diskTotal uint64
	diskAt    time.Time
}

const defaultDiskCacheTTL = 60 * time.Second

func (s *Server) diskCacheTTL() time.Duration {
	if s.DiskCacheTTL > 0 {
		return s.DiskCacheTTL
	}
	return defaultDiskCacheTTL
}

func (s *Server) invalidateDiskCache() {
	s.diskMu.Lock()
	s.diskAt = time.Time{}
	s.diskMu.Unlock()
}

func (s *Server) reconcileNow() ([]links.LinkStatus, error) {
	activeBins, err := s.Mise.ActiveBinNames()
	if err != nil {
		return s.Links.ReconcileWithBins(nil)
	}
	return s.Links.ReconcileWithBins(activeBins)
}

type apiError struct {
	OK    bool   `json:"ok"`
	Error string `json:"error"`
}

// ServeHTTP routes health, authenticated /api endpoints and static UI.
func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	path := r.URL.Path
	if strings.HasPrefix(path, "/_control") {
		rest := strings.TrimPrefix(path, "/_control")
		if rest == "" || strings.HasPrefix(rest, "/") {
			path = rest
			if path == "" {
				path = "/"
			}
		}
	}
	path = strings.TrimSuffix(path, "/")
	if path == "" {
		path = "/"
	}
	switch {
	case path == "/health":
		s.handleHealth(w, r)
	case path == "/api" || strings.HasPrefix(path, "/api/"):
		if !s.authorized(r) {
			writeErr(w, http.StatusUnauthorized, "unauthorized")
			return
		}
		s.handleAPI(w, r, strings.TrimPrefix(path, "/api"))
	default:
		s.handleStatic(w, r)
	}
}

func (s *Server) authorized(r *http.Request) bool {
	if s.Secret == "" {
		return false
	}
	got := r.Header.Get("X-LWT-Internal-Secret")
	if got == "" {
		return false
	}
	return subtle.ConstantTimeCompare([]byte(got), []byte(s.Secret)) == 1
}

func (s *Server) handleHealth(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeErr(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":      true,
		"version": s.Version,
		"listen":  s.Listen,
		"sfRoot":  s.Config.SFRoot,
	})
}

func (s *Server) handleStatic(w http.ResponseWriter, r *http.Request) {
	path := strings.TrimSuffix(r.URL.Path, "/")
	if path != "" && path != "/index.html" && path != "/ui" && path != "/ui/index.html" {
		writeErr(w, http.StatusNotFound, "not found")
		return
	}
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		writeErr(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(http.StatusOK)
	if r.Method == http.MethodGet {
		_, _ = w.Write(s.UI)
	}
}

func (s *Server) handleAPI(w http.ResponseWriter, r *http.Request, path string) {
	switch {
	case path == "/overview":
		s.handleOverview(w, r)
	case path == "/doctor":
		s.handleDoctor(w, r)
	case path == "/catalog":
		s.handleCatalog(w, r)
	case path == "/tools":
		s.handleTools(w, r)
	case path == "/mise/bootstrap":
		s.handleBootstrap(w, r)
	case path == "/tools/install":
		s.handleInstall(w, r)
	case path == "/tools/activate":
		s.handleActivate(w, r)
	case path == "/tools/upgrade":
		s.handleUpgrade(w, r)
	case path == "/tools/uninstall":
		s.handleUninstall(w, r)
	case path == "/links":
		s.handleLinks(w, r)
	case path == "/links/reconcile":
		s.handleReconcile(w, r)
	case strings.HasPrefix(path, "/links/"):
		s.handleLinkItem(w, r, strings.TrimPrefix(path, "/links/"))
	case path == "/tasks":
		s.handleTasks(w, r)
	case strings.HasPrefix(path, "/tasks/"):
		s.handleTaskItem(w, r, strings.TrimPrefix(path, "/tasks/"))
	case path == "/env-snippet":
		s.handleEnvSnippet(w, r)
	default:
		writeErr(w, http.StatusNotFound, "not found")
	}
}

func (s *Server) handleOverview(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeErr(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	miseInfo := s.Mise.Detect()
	installed, listErr := s.Mise.ListInstalled()
	activeCount := 0
	inactiveCount := 0
	for _, t := range installed {
		if t.Active {
			activeCount++
		} else {
			inactiveCount++
		}
	}
	used, free, total := s.diskStats()
	payload := map[string]any{
		"ok":             true,
		"version":        s.Version,
		"os":             s.Config.OS,
		"arch":           s.Config.Arch,
		"libc":           s.Config.Libc,
		"sfRoot":         s.Config.SFRoot,
		"home":           s.Config.Home,
		"envShPath":      s.Config.EnvShPath(),
		"linksFile":      s.Config.LinksFile(),
		"mise":           miseInfo,
		"installedTools": len(installed),
		"activeTools":    activeCount,
		"inactiveTools":  inactiveCount,
		"catalogCount":   len(catalog.List()),
		"links":          s.Links.Summary(),
		"disk": map[string]any{
			"usedBytes":  used,
			"freeBytes":  free,
			"totalBytes": total,
		},
	}
	if listErr != nil {
		payload["miseError"] = listErr.Error()
	}
	writeJSON(w, http.StatusOK, payload)
}

func (s *Server) handleDoctor(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeErr(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	report := s.Mise.Doctor(links.IsManagedWrapper)
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":            true,
		"healthy":       report.Healthy,
		"summary":       report.Summary,
		"issues":        report.Issues,
		"activeBins":    report.ActiveBins,
		"activeTools":   report.ActiveTools,
		"inactiveTools": report.InactiveTools,
		"miseError":     report.MiseError,
	})
}

func (s *Server) diskStats() (used, free, total uint64) {
	s.diskMu.Lock()
	if !s.diskAt.IsZero() && time.Since(s.diskAt) < s.diskCacheTTL() {
		u, f, tot := s.diskUsed, s.diskFree, s.diskTotal
		s.diskMu.Unlock()
		return u, f, tot
	}
	s.diskMu.Unlock()

	used = dirSize(s.Config.SFRoot)
	if f, t, ok := filesystemUsage(s.Config.SFRoot); ok {
		free, total = f, t
	}
	s.diskMu.Lock()
	s.diskUsed = used
	s.diskFree = free
	s.diskTotal = total
	s.diskAt = time.Now()
	s.diskMu.Unlock()
	return used, free, total
}

func dirSize(root string) uint64 {
	var total uint64
	_ = filepath.WalkDir(root, func(_ string, d os.DirEntry, err error) error {
		if err != nil {
			return nil
		}
		if d.IsDir() {
			return nil
		}
		if info, err := d.Info(); err == nil {
			total += uint64(info.Size())
		}
		return nil
	})
	return total
}

func (s *Server) handleCatalog(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeErr(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	installed, listErr := s.Mise.ListInstalled()
	type catalogItem struct {
		catalog.Tool
		Installed bool   `json:"installed"`
		Active    bool   `json:"active"`
		Version   string `json:"version,omitempty"`
		Path      string `json:"path,omitempty"`
	}
	items := make([]catalogItem, 0, len(catalog.List()))
	for _, tool := range catalog.List() {
		item := catalogItem{Tool: tool}
		var fallback *mise.InstalledTool
		for i := range installed {
			inst := &installed[i]
			if inst.Spec == tool.MiseSpec || inst.Name == tool.ID ||
				inst.Name == tool.MiseSpec || inst.Name == tool.BinaryName ||
				binaryNameForTool(*inst) == tool.BinaryName {
				if inst.Active {
					item.Installed = inst.Installed
					item.Active = true
					item.Version = inst.Version
					item.Path = inst.Path
					fallback = nil
					break
				}
				if fallback == nil {
					fallback = inst
				}
			}
		}
		if fallback != nil {
			item.Installed = fallback.Installed
			item.Active = fallback.Active
			item.Version = fallback.Version
			item.Path = fallback.Path
		}
		items = append(items, item)
	}
	payload := map[string]any{"ok": true, "tools": items}
	if listErr != nil {
		payload["miseError"] = listErr.Error()
	}
	writeJSON(w, http.StatusOK, payload)
}

func binaryNameForTool(inst mise.InstalledTool) string {
	name := inst.Name
	if name == "" {
		name = inst.Spec
	}
	if i := strings.LastIndex(name, "/"); i >= 0 && i+1 < len(name) {
		return name[i+1:]
	}
	if i := strings.LastIndex(name, ":"); i >= 0 && i+1 < len(name) {
		return name[i+1:]
	}
	return name
}

func (s *Server) handleTools(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeErr(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	installed, err := s.Mise.ListInstalled()
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "tools": installed})
}

func (s *Server) handleBootstrap(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeErr(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	task := s.Mise.StartTask("mise-bootstrap", "mise", func(ctx context.Context, log func(string)) error {
		log("starting mise bootstrap")
		if err := s.Mise.Bootstrap(); err != nil {
			return err
		}
		info := s.Mise.Detect()
		log(fmt.Sprintf("mise ready at %s (%s)", info.Path, info.Version))
		return nil
	})
	writeJSON(w, http.StatusAccepted, map[string]any{"ok": true, "task": task, "taskId": task.ID})
}

type installRequest struct {
	ID      string `json:"id"`
	Spec    string `json:"spec"`
	Version string `json:"version"`
}

func resolveTool(req installRequest) (catalog.Tool, bool) {
	tool, ok := catalog.ByID(req.ID)
	if !ok && req.ID != "" {
		tool, ok = catalog.BySpec(req.ID)
	}
	if !ok && req.Spec != "" {
		tool, ok = catalog.BySpec(req.Spec)
	}
	return tool, ok
}

func (s *Server) handleInstall(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeErr(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	var req installRequest
	if err := decodeJSON(r, &req); err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	tool, found := resolveTool(req)
	rule := tool.DefaultConfigRule
	toolID := tool.ID
	spec := strings.TrimSpace(req.Spec)
	if spec == "" {
		spec = tool.MiseSpec
	}
	if spec == "" {
		writeErr(w, http.StatusBadRequest, "spec or known catalog id is required")
		return
	}
	target := spec
	if req.Version != "" {
		target = spec + "@" + strings.TrimSpace(req.Version)
	}
	task := s.Mise.StartTask("install", target, func(ctx context.Context, log func(string)) error {
		if err := s.Mise.Install(ctx, log, spec, req.Version); err != nil {
			return err
		}
		if found && rule != nil {
			log("applying default config persistence rule for " + toolID)
			_, err := s.Links.Upsert(links.Rule{
				ID:           toolID,
				ToolID:       toolID,
				Name:         tool.Name,
				Mode:         rule.Mode,
				EnvVar:       rule.EnvVar,
				TargetPath:   rule.TargetPath,
				SourceSubdir: rule.SourceSubdir,
			})
			if err != nil {
				return fmt.Errorf("apply config rule: %w", err)
			}
			log("config rule applied")
		}
		if _, err := s.reconcileNow(); err != nil {
			return fmt.Errorf("reconcile links: %w", err)
		}
		s.invalidateDiskCache()
		log("links reconciled and active bin wrappers synced")
		return nil
	})
	writeJSON(w, http.StatusAccepted, map[string]any{"ok": true, "task": task, "taskId": task.ID})
}

func (s *Server) handleActivate(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeErr(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	var req installRequest
	if err := decodeJSON(r, &req); err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	spec := strings.TrimSpace(req.Spec)
	if spec == "" {
		if tool, ok := resolveTool(req); ok {
			spec = tool.MiseSpec
		}
	}
	if spec == "" {
		writeErr(w, http.StatusBadRequest, "spec or known catalog id is required")
		return
	}
	target := spec
	if req.Version != "" && !strings.Contains(spec, "@") {
		target = spec + "@" + strings.TrimSpace(req.Version)
	}
	task := s.Mise.StartTask("activate", target, func(ctx context.Context, log func(string)) error {
		if err := s.Mise.Install(ctx, log, spec, req.Version); err != nil {
			return err
		}
		if _, err := s.reconcileNow(); err != nil {
			return fmt.Errorf("reconcile links: %w", err)
		}
		s.invalidateDiskCache()
		log("tool activated and wrappers synced")
		return nil
	})
	writeJSON(w, http.StatusAccepted, map[string]any{"ok": true, "task": task, "taskId": task.ID})
}

type toolActionRequest struct {
	ID   string `json:"id"`
	Spec string `json:"spec"`
}

func (s *Server) resolveSpec(req toolActionRequest) string {
	if spec := strings.TrimSpace(req.Spec); spec != "" {
		return spec
	}
	if tool, ok := catalog.ByID(req.ID); ok {
		return tool.MiseSpec
	}
	if tool, ok := catalog.BySpec(req.ID); ok {
		return tool.MiseSpec
	}
	return ""
}

func (s *Server) handleUpgrade(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeErr(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	var req toolActionRequest
	if err := decodeJSON(r, &req); err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	spec := s.resolveSpec(req)
	if spec == "" {
		writeErr(w, http.StatusBadRequest, "spec or known catalog id is required")
		return
	}
	task := s.Mise.StartTask("upgrade", spec, func(ctx context.Context, log func(string)) error {
		if err := s.Mise.Upgrade(ctx, log, spec); err != nil {
			return err
		}
		if _, err := s.reconcileNow(); err != nil {
			return fmt.Errorf("reconcile links: %w", err)
		}
		s.invalidateDiskCache()
		return nil
	})
	writeJSON(w, http.StatusAccepted, map[string]any{"ok": true, "task": task, "taskId": task.ID})
}

func (s *Server) handleUninstall(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeErr(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	var req toolActionRequest
	if err := decodeJSON(r, &req); err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	spec := s.resolveSpec(req)
	if spec == "" {
		writeErr(w, http.StatusBadRequest, "spec or known catalog id is required")
		return
	}
	task := s.Mise.StartTask("uninstall", spec, func(ctx context.Context, log func(string)) error {
		if err := s.Mise.Uninstall(ctx, log, spec); err != nil {
			return err
		}
		if _, err := s.reconcileNow(); err != nil {
			return fmt.Errorf("reconcile links: %w", err)
		}
		s.invalidateDiskCache()
		return nil
	})
	writeJSON(w, http.StatusAccepted, map[string]any{"ok": true, "task": task, "taskId": task.ID})
}

func (s *Server) handleLinks(w http.ResponseWriter, r *http.Request) {
	switch r.Method {
	case http.MethodGet:
		writeJSON(w, http.StatusOK, map[string]any{
			"ok":      true,
			"links":   s.Links.List(),
			"summary": s.Links.Summary(),
		})
	case http.MethodPost:
		var rule links.Rule
		if err := decodeJSON(r, &rule); err != nil {
			writeErr(w, http.StatusBadRequest, err.Error())
			return
		}
		saved, err := s.Links.Upsert(rule)
		if err != nil {
			writeErr(w, http.StatusBadRequest, err.Error())
			return
		}
		if _, err := s.reconcileNow(); err != nil {
			writeErr(w, http.StatusInternalServerError, err.Error())
			return
		}
		var current *links.LinkStatus
		for _, ls := range s.Links.List() {
			if ls.Rule.ID == saved.ID {
				cp := ls
				current = &cp
				break
			}
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "rule": saved, "link": current})
	default:
		writeErr(w, http.StatusMethodNotAllowed, "method not allowed")
	}
}

func (s *Server) handleLinkItem(w http.ResponseWriter, r *http.Request, id string) {
	if id == "" || strings.Contains(id, "/") {
		writeErr(w, http.StatusNotFound, "not found")
		return
	}
	if r.Method != http.MethodDelete {
		writeErr(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	deleted, err := s.Links.Delete(id)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	if !deleted {
		writeErr(w, http.StatusNotFound, "link rule not found")
		return
	}
	if _, err := s.reconcileNow(); err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "id": id, "summary": s.Links.Summary()})
}

func (s *Server) handleReconcile(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeErr(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	statuses, err := s.reconcileNow()
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	s.invalidateDiskCache()
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":      true,
		"links":   statuses,
		"summary": s.Links.Summary(),
		"envSh":   s.Config.EnvShPath(),
	})
}

func (s *Server) handleTasks(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeErr(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "tasks": s.Mise.Tasks()})
}

func (s *Server) handleTaskItem(w http.ResponseWriter, r *http.Request, id string) {
	if strings.HasSuffix(id, "/cancel") {
		taskID := strings.TrimSuffix(id, "/cancel")
		if r.Method != http.MethodPost {
			writeErr(w, http.StatusMethodNotAllowed, "method not allowed")
			return
		}
		if taskID == "" || strings.Contains(taskID, "/") {
			writeErr(w, http.StatusNotFound, "task not found")
			return
		}
		if !s.Mise.CancelTask(taskID) {
			writeErr(w, http.StatusConflict, "task not found or not cancelable")
			return
		}
		task, _ := s.Mise.Task(taskID)
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "task": task})
		return
	}
	if r.Method != http.MethodGet {
		writeErr(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	task, ok := s.Mise.Task(id)
	if !ok {
		writeErr(w, http.StatusNotFound, "task not found")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "task": task})
}

func (s *Server) handleEnvSnippet(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeErr(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	path := s.Config.EnvShPath()
	content, err := os.ReadFile(path)
	exists := err == nil
	if err != nil {
		content = []byte(s.Config.RenderEnvSh(nil))
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":      true,
		"path":    path,
		"exists":  exists,
		"content": string(content),
		"usage": []string{
			"source " + path,
			"bashrc auto-loads this file in LWT terminals",
			"restart shells after reconcile to pick up new exports",
		},
	})
}

func decodeJSON(r *http.Request, dst any) error {
	defer r.Body.Close()
	limited := io.LimitReader(r.Body, 1<<20)
	dec := json.NewDecoder(limited)
	if err := dec.Decode(dst); err != nil {
		if errors.Is(err, io.EOF) {
			return errors.New("request body is empty")
		}
		return fmt.Errorf("invalid json: %w", err)
	}
	return nil
}

func writeJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(status)
	enc := json.NewEncoder(w)
	enc.SetEscapeHTML(false)
	_ = enc.Encode(payload)
}

func writeErr(w http.ResponseWriter, status int, msg string) {
	writeJSON(w, status, apiError{OK: false, Error: msg})
}
