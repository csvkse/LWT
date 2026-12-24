package hub

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"path/filepath"
	"strings"

	"linuxwebtool.local/agents-hub/internal/store"
)

func (s *Server) aitoolInitialized() bool {
	s.aitoolMu.Lock()
	defer s.aitoolMu.Unlock()
	return s.aitool != nil
}

// resolveAitoolVolume returns the plugin volume root for AITool runtime data.
func (s *Server) resolveAitoolVolume() string {
	rt := s.aitoolRuntime()
	vol := filepath.Dir(filepath.Dir(rt.root))
	if strings.TrimSpace(vol) != "" && vol != "." {
		return vol
	}
	return filepath.Join(filepath.Dir(s.cfg.VolumeDir), "aitoolcli")
}

func (s *Server) probeAitoolCliStatus(status AgentStatus, aitoolVol string) AgentStatus {
	status.Source = ""
	rt := s.aitoolRuntime()
	if aitoolVol != "" && aitoolVol != filepath.Dir(filepath.Dir(rt.root)) {
		rt = newAitoolRuntime(aitoolVol, s.Settings().AitoolWorkspaceRoot)
	}
	dir, cli, version, manifest, err := rt.installedStatus()
	if manifest != nil {
		status.Installed = true
		status.Path = cli
		status.Version = version
		status.Source = "runtime"
		if version == "" {
			status.Version = manifest.Version
		}
		status.PackageName = "aitoolcli-" + manifest.RID + ".tar.gz"
		status.StatusError = ""
		return status
	}
	if dir == "" && err != nil {
		status.StatusError = err.Error()
	}
	status.Version = ""
	status.Path = ""
	status.Source = ""
	return status
}

type aitoolInstallRequestKey struct{}

func (s *Server) runAitoolCliArchiveAction(ctx context.Context, def AgentDefinition, action string, report func(int, string)) (any, error) {
	rt := s.aitoolRuntime()
	cfg := s.Settings()
	req := aitoolInstallRequest{Confirm: true}
	if given, ok := ctx.Value(aitoolInstallRequestKey{}).(*aitoolInstallRequest); ok && given != nil {
		req = *given
		req.Confirm = true
	}
	var result map[string]any
	var err error
	switch action {
	case "install", "update":
		version := strings.TrimSpace(req.Version)
		if version == "" {
			if action == "update" {
				version = rt.currentVersionOrLatest(cfg)
			}
			if version == "" {
				if isOfficialAitoolReleaseSource() {
					token, tokErr := loadAitoolGitHubToken(rt.stateDir)
					if tokErr != nil {
						return nil, tokErr
					}
					version, err = resolveLatestAitoolVersionOfficial(ctx, token)
				} else {
					version, err = resolveLatestAitoolVersion(ctx)
				}
				if err != nil {
					return nil, err
				}
			}
		}
		normalized, normErr := normalizeAitoolVersion(version)
		if normErr != nil {
			return nil, normErr
		}
		req.Version = normalized
		result, err = rt.installPackage(ctx, cfg, req, report)
	case "uninstall":
		result, err = rt.uninstallAitool(ctx, cfg, req, report)
	default:
		return nil, fmt.Errorf("unsupported action: %s", action)
	}
	if err != nil {
		s.audit("agent-"+action, def.ID, err.Error(), false)
		return nil, err
	}
	switch action {
	case "install", "update":
		s.publishAitoolShim()
	case "uninstall":
		removeAitoolShim(agentHomeDir())
	}
	s.audit("agent-"+action, def.ID, fmt.Sprintf("version=%v", result["version"]), true)
	return map[string]any{
		"id":     def.ID,
		"action": action,
		"result": result,
		"agent":  s.probeAgentStatusWithRuntime(def, agentHomeDir(), s.resolveCloudcliVolume(cfg), s.resolveAitoolVolume()),
	}, nil
}

// resolveLatestAitoolVersion queries GitHub Releases for the newest tag. It is
// only used when the caller did not pin a version. The official private
// repository is resolved through the GitHub REST API; public mirrors keep the
// legacy release URL behavior.
func resolveLatestAitoolVersion(ctx context.Context) (string, error) {
	if isOfficialAitoolReleaseSource() {
		token, err := loadAitoolGitHubToken("")
		if err != nil {
			return "", err
		}
		return resolveLatestAitoolVersionOfficial(ctx, token)
	}
	url := strings.TrimRight(aitoolReleaseBase, "/")
	url = strings.TrimSuffix(url, "/releases/download") + "/releases/latest"
	if !strings.HasSuffix(url, "/releases/latest") {
		url = strings.TrimRight(url, "/") + "/releases/latest"
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return "", err
	}
	resp, err := aitoolHTTPClient.Do(req)
	if err != nil {
		return "", fmt.Errorf("resolve latest aitoolcli version: %w", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return "", fmt.Errorf("resolve latest aitoolcli version: HTTP %d", resp.StatusCode)
	}
	var release struct {
		TagName string `json:"tag_name"`
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, 1<<20)).Decode(&release); err != nil {
		return "", err
	}
	return normalizeAitoolVersion(release.TagName)
}

// currentVersionOrLatest picks the highest installed version so update can
// target the runtime volume without network access; an explicit version
// travels through the install/update request body.
func (a *aitoolRuntime) currentVersionOrLatest(_ store.Settings) string {
	if _, manifest, err := a.resolveCurrent(); err == nil && manifest != nil {
		return manifest.Version
	}
	versions := a.installedVersions()
	if len(versions) > 0 {
		return versions[len(versions)-1]
	}
	return ""
}

// handleGetAgentDefaults fallback paths etc handled in agent_defaults.go.

func (s *Server) handleAitoolRuntimeStatus(w http.ResponseWriter, r *http.Request) {
	rt := s.aitoolRuntime()
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":      true,
		"runtime": rt.runtimeStatus(r.Context(), s.Settings()),
	})
}

func (s *Server) handleAitoolRuntimeEnsure(w http.ResponseWriter, r *http.Request) {
	if !s.requireWrites(w) {
		return
	}
	var req struct {
		Confirm bool `json:"confirm"`
	}
	if err := decodeBody(r, &req); err != nil {
		writeErr(w, http.StatusBadRequest, "BAD_JSON", err.Error())
		return
	}
	if !req.Confirm {
		writeErr(w, http.StatusBadRequest, "CONFIRM_REQUIRED", "set confirm=true to ensure the shared AITool ServiceHost")
		return
	}
	state, err := s.aitoolRuntime().ensureRunning(r.Context(), s.Settings())
	if err != nil {
		s.audit("aitool-host-ensure", state.Endpoint, err.Error(), false)
		code := http.StatusConflict
		if strings.Contains(err.Error(), "external") || err.Error() == errAitoolNotInstalled.Error() {
			code = http.StatusPreconditionFailed
		}
		writeJSON(w, code, map[string]any{"ok": false, "code": "AITOOL_HOST_UNAVAILABLE", "error": err.Error(), "service": state})
		return
	}
	s.audit("aitool-host-ensure", state.Endpoint, fmt.Sprintf("version=%s managed=%t shared=%t", state.Version, state.Managed, state.Shared), true)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "service": state})
}

func (s *Server) handleAitoolRestoreBackup(w http.ResponseWriter, r *http.Request) {
	if !s.requireWrites(w) {
		return
	}
	var req struct {
		BackupDir string `json:"backupDir"`
		Confirm   bool   `json:"confirm"`
	}
	if err := decodeBody(r, &req); err != nil {
		writeErr(w, http.StatusBadRequest, "BAD_JSON", err.Error())
		return
	}
	if !req.Confirm {
		writeErr(w, http.StatusBadRequest, "CONFIRM_REQUIRED", "set confirm=true to restore the AITool database backup")
		return
	}
	if err := s.aitoolRuntime().restoreAitoolDataFromBackup(s.Settings(), req.BackupDir); err != nil {
		s.audit("aitool-restore-backup", req.BackupDir, err.Error(), false)
		writeErr(w, http.StatusBadRequest, "RESTORE_FAILED", err.Error())
		return
	}
	s.audit("aitool-restore-backup", req.BackupDir, "restored", true)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "restoredFrom": req.BackupDir})
}

func (s *Server) handleAitoolRun(w http.ResponseWriter, r *http.Request) {
	if !s.requireWrites(w) {
		return
	}
	var req aitoolRunRequest
	if err := decodeBody(r, &req); err != nil {
		writeErr(w, http.StatusBadRequest, "BAD_JSON", err.Error())
		return
	}
	// Validate inputs synchronously so malformed requests fail with 400.
	ws, err := validateAitoolWorkspace(req.Workspace, s.Settings().AitoolWorkspaceRoot)
	if err != nil {
		writeErr(w, http.StatusBadRequest, "WORKSPACE_NOT_ALLOWED", err.Error())
		return
	}
	if err := validateManagedWorkspaceConfig(ws); err != nil {
		writeErr(w, http.StatusBadRequest, "WORKSPACE_CONFIG_REJECTED", err.Error())
		return
	}
	if _, err := s.aitoolRuntime().buildManagedArgs(req, ws, s.aitoolRuntime().contextConfigPath()); err != nil {
		writeErr(w, http.StatusBadRequest, "INVALID_RUN_REQUEST", err.Error())
		return
	}
	job := s.jobs.start("aitoolcli-run", func(ctx context.Context, report func(int, string)) (any, error) {
		res, err := s.aitoolRuntime().runManaged(ctx, s.Settings(), req, report)
		if err != nil {
			s.audit("aitoolcli-run", ws, err.Error(), false)
			if res != nil {
				return &PartialJobError{Result: res, Err: err}, nil
			}
			return nil, err
		}
		s.audit("aitoolcli-run", ws, fmt.Sprintf("exit=%d runId=%s", res.ExitCode, res.RunID), true)
		return res, nil
	})
	writeJSON(w, http.StatusAccepted, map[string]any{"ok": true, "jobId": job})
}

// resolveTargets integration: aitool config lives in LWT_VOLUME_AITOOLCLI/home.
func initAitoolTargets(cfg store.Settings) string {
	return ""
}
