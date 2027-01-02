package api

import (
	"encoding/json"
	"io/fs"
	"net/http"
	"os"
	"strconv"
	"strings"
	"time"

	"lwt/shared/lwtkit"

	"lwt/plugins/signal-watch/internal/archive"
	"lwt/plugins/signal-watch/internal/mcp"
	"lwt/plugins/signal-watch/internal/model"
	"lwt/plugins/signal-watch/internal/service"
)

// NewRouter mounts all Section 5.2 REST APIs, /mcp, and embedded UI assets.
func NewRouter(svc *service.SignalService, uiFS fs.FS) http.Handler {
	return NewRouterWithInvokeClient(svc, uiFS, nil)
}

// NewRouterWithInvokeClient mounts all REST APIs with an optional custom PluginInvokeClient.
func NewRouterWithInvokeClient(svc *service.SignalService, uiFS fs.FS, invokeClient *lwtkit.PluginInvokeClient) http.Handler {
	mux := http.NewServeMux()
	mcpHandler := mcp.NewHandler(svc, "")
	NewObsidianBindingHandler(svc, invokeClient).Register(mux)

	// Health probe (<50ms pure memory)
	mux.HandleFunc("GET /health", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusOK, svc.Health())
	})

	// MCP Streamable HTTP endpoint
	mux.Handle("/mcp", mcpHandler)

	// SSE event stream
	mux.Handle("GET /api/events/stream", svc.SSEHub())

	// Sources CRUD + test + async run
	mux.HandleFunc("GET /api/sources", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{"sources": svc.ListSources()})
	})
	mux.HandleFunc("POST /api/sources", func(w http.ResponseWriter, r *http.Request) {
		var src model.SourceConfig
		if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<20)).Decode(&src); err != nil {
			writeErr(w, http.StatusBadRequest, "invalid json: "+err.Error())
			return
		}
		saved, err := svc.UpsertSource(src)
		if err != nil {
			writeErr(w, http.StatusBadRequest, err.Error())
			return
		}
		writeJSON(w, http.StatusCreated, saved)
	})
	mux.HandleFunc("PUT /api/sources/{id}", func(w http.ResponseWriter, r *http.Request) {
		id := r.PathValue("id")
		var src model.SourceConfig
		if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<20)).Decode(&src); err != nil {
			writeErr(w, http.StatusBadRequest, "invalid json: "+err.Error())
			return
		}
		src.ID = id
		saved, err := svc.UpsertSource(src)
		if err != nil {
			writeErr(w, http.StatusBadRequest, err.Error())
			return
		}
		writeJSON(w, http.StatusOK, saved)
	})
	mux.HandleFunc("DELETE /api/sources/{id}", func(w http.ResponseWriter, r *http.Request) {
		id := r.PathValue("id")
		if err := svc.DeleteSource(id); err != nil {
			if os.IsNotExist(err) {
				writeErr(w, http.StatusNotFound, "source not found")
				return
			}
			writeErr(w, http.StatusInternalServerError, err.Error())
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"deleted": id, "archiveRetained": true})
	})
	mux.HandleFunc("POST /api/sources/{id}/test", func(w http.ResponseWriter, r *http.Request) {
		id := r.PathValue("id")
		items, latMs, err := svc.TestSource(r.Context(), id)
		if err != nil {
			if os.IsNotExist(err) {
				writeErr(w, http.StatusNotFound, "source not found")
				return
			}
			writeErr(w, http.StatusBadGateway, err.Error())
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"items": items, "count": len(items), "latencyMs": latMs})
	})
	mux.HandleFunc("POST /api/sources/{id}/run", func(w http.ResponseWriter, r *http.Request) {
		id := r.PathValue("id")
		var body struct {
			RequestID string `json:"requestId"`
		}
		_ = json.NewDecoder(http.MaxBytesReader(w, r.Body, 64<<10)).Decode(&body)
		rec, err := svc.TriggerFetch(id, body.RequestID)
		if err != nil {
			if os.IsNotExist(err) {
				writeErr(w, http.StatusNotFound, "source not found")
				return
			}
			writeErr(w, http.StatusBadRequest, err.Error())
			return
		}
		writeJSON(w, http.StatusAccepted, rec)
	})

	// Runs & async global trigger
	mux.HandleFunc("POST /api/runs/trigger", func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			SourceID  string `json:"sourceId"`
			RequestID string `json:"requestId"`
		}
		_ = json.NewDecoder(http.MaxBytesReader(w, r.Body, 64<<10)).Decode(&body)
		rec, err := svc.TriggerFetch(body.SourceID, body.RequestID)
		if err != nil {
			writeErr(w, http.StatusBadRequest, err.Error())
			return
		}
		writeJSON(w, http.StatusAccepted, rec)
	})
	mux.HandleFunc("GET /api/runs", func(w http.ResponseWriter, r *http.Request) {
		limit, _ := strconv.Atoi(r.URL.Query().Get("limit"))
		if limit <= 0 {
			limit = 50
		}
		writeJSON(w, http.StatusOK, map[string]any{"runs": svc.ListRuns(limit)})
	})
	mux.HandleFunc("GET /api/runs/{runId}", func(w http.ResponseWriter, r *http.Request) {
		rec, ok := svc.GetRun(r.PathValue("runId"))
		if !ok {
			writeErr(w, http.StatusNotFound, "run not found")
			return
		}
		writeJSON(w, http.StatusOK, rec)
	})

	// Items & Archives
	mux.HandleFunc("GET /api/items", func(w http.ResponseWriter, r *http.Request) {
		q := r.URL.Query()
		limit, _ := strconv.Atoi(q.Get("limit"))
		offset, _ := strconv.Atoi(q.Get("offset"))
		items, err := svc.Store().SearchItems(r.Context(), archive.SearchFilter{
			Category:  q.Get("category"),
			FromUnix:  parseQueryTime(q.Get("from"), false),
			ToUnix:    parseQueryTime(q.Get("to"), true),
			Query:     q.Get("q"),
			DedupMode: q.Get("dedupMode"),
			Limit:     limit,
			Offset:    offset,
		})
		if err != nil {
			writeErr(w, http.StatusInternalServerError, err.Error())
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"items": items, "count": len(items)})
	})
	mux.HandleFunc("GET /api/items/{id}", func(w http.ResponseWriter, r *http.Request) {
		it, members, err := svc.Store().GetItemWithCluster(r.Context(), r.PathValue("id"))
		if err != nil {
			writeErr(w, http.StatusNotFound, "item not found")
			return
		}
		offset, _ := strconv.Atoi(r.URL.Query().Get("offset"))
		maxChars, _ := strconv.Atoi(r.URL.Query().Get("maxChars"))
		if maxChars <= 0 {
			maxChars = 16384
		}
		body, trunc, _ := svc.Archive().ReadBody(it.BodyRef, offset, maxChars)
		writeJSON(w, http.StatusOK, map[string]any{
			"item":           it,
			"body":           body,
			"bodyTruncated":  trunc,
			"clusterMembers": members,
		})
	})
	mux.HandleFunc("GET /api/archives/tree", func(w http.ResponseWriter, r *http.Request) {
		tree, err := svc.Archive().ListTree()
		if err != nil {
			writeErr(w, http.StatusInternalServerError, err.Error())
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"tree": tree})
	})
	mux.HandleFunc("GET /api/archives/daily/{category}/{date}", func(w http.ResponseWriter, r *http.Request) {
		cat := r.PathValue("category")
		date := r.PathValue("date")
		md, err := svc.Archive().ReadDailyDigest(cat, date)
		if err != nil {
			if os.IsNotExist(err) {
				writeErr(w, http.StatusNotFound, "daily digest not found")
				return
			}
			writeErr(w, http.StatusBadRequest, err.Error())
			return
		}
		if strings.Contains(r.Header.Get("Accept"), "text/markdown") {
			w.Header().Set("Content-Type", "text/markdown; charset=utf-8")
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(md))
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"category": cat, "date": date, "markdown": md})
	})

	// Trends & Topics
	mux.HandleFunc("GET /api/trends", func(w http.ResponseWriter, r *http.Request) {
		win := r.URL.Query().Get("window")
		cat := r.URL.Query().Get("category")
		writeJSON(w, http.StatusOK, map[string]any{"trends": svc.ComputeTrends(r.Context(), win, cat)})
	})
	mux.HandleFunc("GET /api/trends/{topicId}", func(w http.ResponseWriter, r *http.Request) {
		tm, err := svc.ComputeTrendByID(r.Context(), r.PathValue("topicId"), r.URL.Query().Get("window"))
		if err != nil {
			writeErr(w, http.StatusNotFound, "topic not found")
			return
		}
		writeJSON(w, http.StatusOK, tm)
	})
	mux.HandleFunc("GET /api/topics", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{"topics": svc.ListTopics()})
	})
	mux.HandleFunc("POST /api/topics", func(w http.ResponseWriter, r *http.Request) {
		var t model.TopicConfig
		if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 512<<10)).Decode(&t); err != nil {
			writeErr(w, http.StatusBadRequest, "invalid json: "+err.Error())
			return
		}
		saved, err := svc.UpsertTopic(t)
		if err != nil {
			writeErr(w, http.StatusBadRequest, err.Error())
			return
		}
		writeJSON(w, http.StatusCreated, saved)
	})
	mux.HandleFunc("PUT /api/topics/{id}", func(w http.ResponseWriter, r *http.Request) {
		var t model.TopicConfig
		if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 512<<10)).Decode(&t); err != nil {
			writeErr(w, http.StatusBadRequest, "invalid json: "+err.Error())
			return
		}
		t.ID = r.PathValue("id")
		saved, err := svc.UpsertTopic(t)
		if err != nil {
			writeErr(w, http.StatusBadRequest, err.Error())
			return
		}
		writeJSON(w, http.StatusOK, saved)
	})
	mux.HandleFunc("DELETE /api/topics/{id}", func(w http.ResponseWriter, r *http.Request) {
		if err := svc.DeleteTopic(r.PathValue("id")); err != nil {
			writeErr(w, http.StatusNotFound, "topic not found")
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"deleted": r.PathValue("id")})
	})

	// Alerts audit history
	mux.HandleFunc("GET /api/alerts", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{"alerts": svc.Notifier().ListHistory(50)})
	})

	// Maintenance & Stats
	mux.HandleFunc("POST /api/maintenance/reindex", func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			RequestID string `json:"requestId"`
		}
		_ = json.NewDecoder(http.MaxBytesReader(w, r.Body, 64<<10)).Decode(&body)
		rec, err := svc.TriggerReindex(body.RequestID)
		if err != nil {
			writeErr(w, http.StatusConflict, err.Error())
			return
		}
		writeJSON(w, http.StatusAccepted, map[string]any{
			"accepted": true,
			"jobId":    rec.RunID,
			"runId":    rec.RunID,
			"state":    rec.State,
		})
	})
	mux.HandleFunc("GET /api/stats", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusOK, svc.Stats(r.Context()))
	})

	// Embedded UI static assets (relative path safe under subpath_proxy)
	if uiFS != nil {
		fileServer := http.FileServer(http.FS(uiFS))
		mux.Handle("/", fileServer)
	}

	return mux
}

func parseQueryTime(raw string, endOfDay bool) int64 {
	if raw == "" {
		return 0
	}
	if t, err := time.Parse(time.RFC3339, raw); err == nil {
		return t.UTC().Unix()
	}
	if t, err := time.Parse("2006-01-02", raw); err == nil {
		if endOfDay {
			t = t.Add(24*time.Hour - time.Second)
		}
		return t.UTC().Unix()
	}
	return 0
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func writeErr(w http.ResponseWriter, status int, msg string) {
	writeJSON(w, status, map[string]any{"error": msg})
}
