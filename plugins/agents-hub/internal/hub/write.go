package hub

import (
	"context"
	"fmt"
	"net/http"
	"strings"
)

// handlePreview builds a write plan from the master prompt and caches it. The
// response carries every target, its current hash and whether it would change,
// so the operator can review before anything is touched.
func (s *Server) handlePreview(w http.ResponseWriter, _ *http.Request) {
	plan, contents, err := s.buildPlan()
	if err != nil {
		writeErr(w, http.StatusConflict, "PLAN_FAILED", err.Error())
		return
	}
	s.plans.put(plan, contents)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "plan": plan})
}

// ApplyRequest selects the plan produced by /preview.
type ApplyRequest struct {
	PlanID  string `json:"planId"`
	Confirm bool   `json:"confirm"`
}

// handleApply writes the plan. Existing files are backed up first and the write
// is atomic per file.
func (s *Server) handleApply(w http.ResponseWriter, r *http.Request) {
	if !s.requireWrites(w) {
		return
	}
	var req ApplyRequest
	if err := decodeBody(r, &req); err != nil {
		writeErr(w, http.StatusBadRequest, "BAD_JSON", err.Error())
		return
	}
	if !req.Confirm {
		writeErr(w, http.StatusBadRequest, "CONFIRM_REQUIRED", "set confirm=true to apply the plan")
		return
	}
	entry, ok := s.plans.take(req.PlanID)
	if !ok {
		writeErr(w, http.StatusGone, "PLAN_EXPIRED", "plan not found or expired; run preview again")
		return
	}

	applied := make([]string, 0, len(entry.plan.Writes))
	backups := make([]string, 0, len(entry.plan.Writes))
	failures := make([]string, 0)

	cfg := s.Settings()
	for _, write := range entry.plan.Writes {
		target := write.Target

		// Re-check the destination on apply: settings or the filesystem may have
		// changed between preview and apply.
		if !s.underAllowedRoot(target, cfg) {
			failures = append(failures, target+": outside allowed roots")
			continue
		}
		if _, denied := denyName(target); denied {
			failures = append(failures, target+": denylisted file name")
			continue
		}
		content, exists := entry.contents[target]
		if !exists {
			failures = append(failures, target+": plan content missing")
			continue
		}

		mode := writeMode(target)
		if write.Action != "create" {
			if backup, err := s.backupFile(target); err == nil {
				backups = append(backups, backup)
			} else {
				failures = append(failures, target+": backup failed: "+err.Error())
				continue
			}
		}
		if err := writeFileAtomic(target, content, mode); err != nil {
			failures = append(failures, target+": "+err.Error())
			continue
		}
		applied = append(applied, target)
	}

	success := len(failures) == 0
	s.audit("apply-prompts", cfg.Root, strings.Join(applied, ","), success)
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":       success,
		"applied":  applied,
		"backups":  backups,
		"failures": failures,
	})
}

// handleSyncCloudcli aligns the CloudCLI data volume with the source skills.
func (s *Server) handleSyncCloudcli(w http.ResponseWriter, r *http.Request) {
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
		writeErr(w, http.StatusBadRequest, "CONFIRM_REQUIRED", "set confirm=true to sync into the CloudCLI volume")
		return
	}

	job := s.jobs.start("sync-cloudcli", func(ctx context.Context, report func(percent int, message string)) (any, error) {
		report(10, "scanning skills")
		return s.syncCloudcliMirrors(ctx, report)
	})
	writeJSON(w, http.StatusAccepted, map[string]any{"ok": true, "jobId": job})
}

// handleSyncSkills materialises the shared skills directory into every
// configured target, including gemini/agy and isolated plugin homes.
func (s *Server) handleSyncSkills(w http.ResponseWriter, r *http.Request) {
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
		writeErr(w, http.StatusBadRequest, "CONFIRM_REQUIRED", "set confirm=true to materialize skills targets")
		return
	}

	job := s.jobs.start("sync-skills", func(ctx context.Context, report func(percent int, message string)) (any, error) {
		report(5, "scanning skills")
		result, err := s.syncSkills(ctx, report)
		if err != nil {
			s.audit("sync-skills", s.Settings().Root, fmt.Sprintf("failed: %v", err), false)
			return nil, err
		}
		return result, nil
	})
	writeJSON(w, http.StatusAccepted, map[string]any{"ok": true, "jobId": job})
}
