package hub

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"sort"
	"strings"

	"linuxwebtool.local/agents-hub/internal/mcp"
	"linuxwebtool.local/agents-hub/internal/store"
)

const (
	aitoolServiceMCPAgentID = "aitool-service"
	aitoolMCPPluginFormat   = mcp.PluginFormatPrefix + "aitool-mcp"
)

type aitoolMCPImportItem struct {
	ID          string `json:"id"`
	Transport   string `json:"transport"`
	Destination string `json:"destination"`
	Change      string `json:"change"`
}

type aitoolMCPImportPreview struct {
	Digest  string                `json:"digest"`
	Items   []aitoolMCPImportItem `json:"items"`
	Applied bool                  `json:"applied"`
}

// buildAitoolMCPImportPayload converts AgentHub MCP servers into the strict
// non-secret payload accepted by AITool ServiceHost's POST /api/mcp/import/*.
// Headers and env secrets are intentionally omitted; AITool manages secrets
// separately in its own SecretStore.
func buildAitoolMCPImportPayload(servers map[string]mcp.Server) ([]byte, error) {
	out := make(map[string]map[string]any, len(servers))
	for id, srv := range servers {
		entry := map[string]any{}
		switch strings.ToLower(strings.TrimSpace(srv.Transport)) {
		case "http", "sse":
			entry["type"] = strings.ToLower(strings.TrimSpace(srv.Transport))
			entry["url"] = strings.TrimSpace(srv.URL)
		default:
			entry["type"] = "stdio"
			entry["command"] = strings.TrimSpace(srv.Command)
			if len(srv.Args) > 0 {
				entry["args"] = srv.Args
			}
		}
		key := strings.TrimSpace(srv.ID)
		if key == "" {
			key = id
		}
		out[key] = entry
	}
	return json.Marshal(map[string]any{"mcpServers": out})
}

func (s *Server) callAitoolMCPImport(ctx context.Context, cfg store.Settings, action string, payload []byte, ifMatch string) (aitoolMCPImportPreview, error) {
	client, endpoint, token, err := aitoolServiceClient(cfg)
	if err != nil {
		return aitoolMCPImportPreview{}, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint+"/api/mcp/import/"+action, bytes.NewReader(payload))
	if err != nil {
		return aitoolMCPImportPreview{}, err
	}
	req.Header.Set("Content-Type", "application/json")
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	if ifMatch != "" {
		req.Header.Set("If-Match", `"`+ifMatch+`"`)
	}
	resp, err := client.Do(req)
	if err != nil {
		return aitoolMCPImportPreview{}, err
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(io.LimitReader(resp.Body, 256*1024))
	if err != nil {
		return aitoolMCPImportPreview{}, err
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return aitoolMCPImportPreview{}, fmt.Errorf("aitool mcp import %s failed (%d): %s", action, resp.StatusCode, strings.TrimSpace(string(body)))
	}
	var preview aitoolMCPImportPreview
	if err := json.Unmarshal(body, &preview); err != nil {
		return aitoolMCPImportPreview{}, fmt.Errorf("decode aitool mcp import %s: %w", action, err)
	}
	return preview, nil
}

func (s *Server) previewAitoolServiceMCP(ctx context.Context, cfg store.Settings, desired map[string]mcp.Server) (string, error) {
	if len(desired) == 0 {
		return "{\n  \"mcpServers\": {},\n  \"note\": \"no servers bound to aitool-service\"\n}\n", nil
	}
	payload, err := buildAitoolMCPImportPayload(desired)
	if err != nil {
		return "", err
	}
	preview, err := s.callAitoolMCPImport(ctx, cfg, "preview", payload, "")
	if err != nil {
		return "", err
	}
	raw, err := json.MarshalIndent(preview, "", "  ")
	if err != nil {
		return "", err
	}
	return string(append(raw, '\n')), nil
}

func (s *Server) syncAitoolServiceMCP(ctx context.Context, cfg store.Settings, st *mcp.Store, target mcp.AgentTarget, installed map[string]bool, forceAll bool) mcp.SyncResult {
	res := mcp.SyncResult{Agent: target.ID, Path: target.ConfigPath}
	if !forceAll && !installed[target.ID] {
		res.Status = "skipped"
		res.Error = "agent is not installed"
		return res
	}
	cat, err := st.Load()
	if err != nil {
		res.Status = "error"
		res.Error = err.Error()
		return res
	}
	desired := mcp.DesiredForAgent(cat, target.ID)
	if len(desired) == 0 {
		res.Status = "unchanged"
		return res
	}
	payload, err := buildAitoolMCPImportPayload(desired)
	if err != nil {
		res.Status = "error"
		res.Error = err.Error()
		return res
	}
	preview, err := s.callAitoolMCPImport(ctx, cfg, "preview", payload, "")
	if err != nil {
		res.Status = "error"
		res.Error = err.Error()
		return res
	}
	hasAdd := false
	for _, item := range preview.Items {
		if item.Change == "conflict" {
			res.Status = "error"
			res.Error = "mcp_import_conflict: " + item.ID
			return res
		}
		if item.Change == "add" {
			hasAdd = true
		}
	}
	if !hasAdd {
		res.Status = "unchanged"
		return res
	}
	if _, err := s.callAitoolMCPImport(ctx, cfg, "apply", payload, preview.Digest); err != nil {
		res.Status = "error"
		res.Error = err.Error()
		return res
	}
	ids := make([]string, 0, len(desired))
	for _, srv := range desired {
		ids = append(ids, srv.ID)
	}
	sort.Strings(ids)
	if err := st.RecordManaged(target.ID, ids); err != nil {
		res.Status = "error"
		res.Error = err.Error()
		return res
	}
	res.Status = "updated"
	res.Written = ids
	return res
}
