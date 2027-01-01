package api

import (
	"net/http"
	"regexp"
	"slices"

	"linuxwebtool.local/resource-hub/internal/domain"
	"linuxwebtool.local/resource-hub/internal/provider"
)

var referencePatterns = map[string]*regexp.Regexp{
	"arxiv":            regexp.MustCompile(`^[0-9]{4}\.[0-9]{4,5}v[1-9][0-9]*$`),
	"rfc-editor":       regexp.MustCompile(`^[1-9][0-9]{0,5}$`),
	"gov-cn":           regexp.MustCompile(`^https://www\.gov\.cn/zhengce/[a-zA-Z0-9_/-]+\.htm$`),
	"federal-register": regexp.MustCompile(`^[0-9]{4}-[0-9]+$`),
}

func (s *Server) handleReference(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeMethodNotAllowed(w)
		return
	}
	var req struct {
		SchemaVersion int    `json:"schemaVersion"`
		SignalItemID  string `json:"signalItemId"`
		Source        string `json:"sourceKey"`
		Identifier    struct {
			Scheme string `json:"scheme"`
			Value  string `json:"value"`
		} `json:"identifier"`
		Revision string `json:"revision"`
	}
	if err := decodeStrictJSON(http.MaxBytesReader(w, r.Body, 8192), &req); err != nil {
		writeError(w, err)
		return
	}
	id := req.Identifier.Value + req.Revision
	re := referencePatterns[req.Source]
	if req.SchemaVersion != 1 || re == nil || req.Identifier.Scheme != req.Source || !re.MatchString(id) || (req.Source != "arxiv" && req.Revision != "") {
		writeError(w, domain.ErrBadRequest("INVALID_REFERENCE", "来源、标识或版本无效"))
		return
	}
	cfg, ok := s.registry.GetConfig(req.Source)
	if !ok || !cfg.Builtin || !cfg.Enabled {
		writeError(w, domain.ErrForbidden("DISABLED", "请在来源管理启用对应官方来源"))
		return
	}
	item, err := s.search.Detail(r.Context(), provider.MakeResourceID(req.Source, id))
	if err != nil {
		if domain.AsAppError(err).HTTPStatus == http.StatusNotFound {
			writeJSON(w, 200, map[string]any{"match": "missing", "candidates": []any{}})
			return
		}
		writeError(w, err)
		return
	}
	actions := []string{"open"}
	if slices.Contains(cfg.Capabilities, domain.CapDownload) && slices.ContainsFunc(item.Formats, func(f domain.Format) bool { return f.Downloadable }) {
		actions = append(actions, "download")
	}
	writeJSON(w, 200, map[string]any{"match": "exact", "candidates": []any{map[string]any{
		"resourceId": item.ID, "version": item.Edition, "officialUrl": item.DetailURL, "actions": actions, "formats": item.Formats, "resource": item,
	}}})
}
