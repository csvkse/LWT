package server

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"time"

	notifycenter "linuxwebtool.local/notify-center"
	"linuxwebtool.local/notify-center/internal/channels"
	"linuxwebtool.local/notify-center/internal/dispatcher"
	"linuxwebtool.local/notify-center/internal/model"
	"linuxwebtool.local/notify-center/internal/security"
	"linuxwebtool.local/notify-center/internal/store"
)

const maxRequestBodyBytes = 256 * 1024

var channelIDPattern = regexp.MustCompile(`^[A-Za-z0-9_-]{1,64}$`)

type Server struct {
	store      *store.Store
	dispatcher *dispatcher.Dispatcher
	mqtt       *channels.MQTTAdapter
	sseHub     *dispatcher.SSEHub
	masker     *security.Masker
	mux        *http.ServeMux
}

func New(stateDir string) (*Server, error) {
	st, err := store.New(stateDir)
	if err != nil {
		return nil, err
	}
	masker := security.NewMasker()
	hub := dispatcher.NewSSEHub()
	httpAdapter := channels.NewHTTPAdapter(masker)

	s := &Server{
		store:  st,
		sseHub: hub,
		masker: masker,
		mux:    http.NewServeMux(),
	}

	s.mqtt = channels.NewMQTTAdapter(masker, func(channelID, topic string, payload []byte) {
		s.handleIncomingMQTT(channelID, topic, payload)
	})
	s.dispatcher = dispatcher.New(st, httpAdapter, s.mqtt, masker, hub)
	s.routes()
	return s, nil
}

func (s *Server) Start() {
	s.dispatcher.Start()
	s.mqtt.SyncSubscriptions(s.store.ListChannels())
}

func (s *Server) Stop() {
	s.mqtt.Close()
	s.dispatcher.Stop()
}

func (s *Server) Handler() http.Handler {
	return s.mux
}

func (s *Server) routes() {
	s.mux.HandleFunc("GET /health", s.handleHealth)
	s.mux.HandleFunc("POST /api/v1/notify", s.handleNotify)
	s.mux.HandleFunc("GET /api/v1/inbox", s.handleListInbox)
	s.mux.HandleFunc("GET /api/v1/inbox/{id}", s.handleGetInboxItem)
	s.mux.HandleFunc("DELETE /api/v1/inbox/{id}", s.handleDeleteInboxItem)
	s.mux.HandleFunc("POST /api/v1/inbox/ack", s.handleAckInbox)
	s.mux.HandleFunc("POST /api/v1/inbox/read-all", s.handleMarkAllRead)
	s.mux.HandleFunc("GET /api/v1/stream", s.handleStream)

	s.mux.HandleFunc("GET /api/v1/channels", s.handleListChannels)
	s.mux.HandleFunc("GET /api/v1/channels/{id}", s.handleGetChannel)
	s.mux.HandleFunc("POST /api/v1/channels", s.handleCreateChannel)
	s.mux.HandleFunc("PUT /api/v1/channels/{id}", s.handleUpsertChannel)
	s.mux.HandleFunc("DELETE /api/v1/channels/{id}", s.handleDeleteChannel)
	s.mux.HandleFunc("POST /api/v1/channels/{id}/test", s.handleTestChannel)

	s.mux.HandleFunc("GET /api/v1/deliveries", s.handleListDeliveries)
	s.mux.HandleFunc("GET /api/v1/deliveries/{id}", s.handleGetDelivery)
	s.mux.HandleFunc("DELETE /api/v1/deliveries/{id}", s.handleDeleteDelivery)
	s.mux.HandleFunc("POST /api/v1/deliveries/{id}/replay", s.handleReplayDelivery)

	if uiFS, err := fs.Sub(notifycenter.UIAssets, "ui"); err == nil {
		s.mux.Handle("GET /", http.FileServer(http.FS(uiFS)))
	}
}

func (s *Server) handleIncomingMQTT(channelID, topic string, payload []byte) {
	var parsed struct {
		Title    string   `json:"title"`
		Body     string   `json:"body"`
		Severity string   `json:"severity"`
		Tags     []string `json:"tags"`
	}
	title := "MQTT: " + topic
	body := string(payload)
	severity := model.SeverityInfo
	var tags []string
	if json.Unmarshal(payload, &parsed) == nil && (parsed.Title != "" || parsed.Body != "") {
		if parsed.Title != "" {
			title = parsed.Title
		}
		if parsed.Body != "" {
			body = parsed.Body
		}
		if model.IsValidSeverity(parsed.Severity) {
			severity = parsed.Severity
		}
		tags = parsed.Tags
	}
	notif := model.Notification{
		ID:           store.NewID("ntf_"),
		Source:       "mqtt:" + channelID,
		Title:        title,
		Body:         s.masker.Scrub(body),
		Severity:     severity,
		Tags:         tags,
		Metadata:     map[string]any{"topic": topic, "channelId": channelID},
		CreatedAtUTC: time.Now().UTC(),
	}
	_ = s.store.AddNotification(notif)
	s.sseHub.Broadcast(notif)
}

func (s *Server) handleHealth(w http.ResponseWriter, r *http.Request) {
	pending, retrying, deadLetter := s.store.QueueCounts()
	channelsList := s.store.ListChannels()
	active := 0
	for _, c := range channelsList {
		if c.Enabled {
			active++
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"status":         "ok",
		"activeChannels": active,
		"totalChannels":  len(channelsList),
		"queuePending":   pending,
		"queueRetrying":  retrying,
		"deadLetter":     deadLetter,
		"mqttState":      s.mqtt.Status(),
	})
}

func (s *Server) handleNotify(w http.ResponseWriter, r *http.Request) {
	var req model.NotifyRequest
	if err := decodeJSON(r, &req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": err.Error()})
		return
	}
	if strings.TrimSpace(req.Title) == "" && strings.TrimSpace(req.Body) == "" {
		writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": "title 或 body 至少填一项"})
		return
	}
	if len(req.Body) > 64*1024 {
		writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": "body 超过 64KB 上限"})
		return
	}
	if req.DedupeKey == "" {
		req.DedupeKey = strings.TrimSpace(r.Header.Get("Idempotency-Key"))
	}
	caller := strings.TrimSpace(r.Header.Get("X-LWT-Caller-Plugin"))
	if caller == "" {
		caller = req.Source
	}

	wait := strings.EqualFold(r.URL.Query().Get("wait"), "true")
	resp, err := s.dispatcher.Notify(req, caller, wait)
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"ok": false, "error": s.masker.Scrub(err.Error())})
		return
	}
	status := http.StatusAccepted
	if wait || resp.Deduplicated || resp.QueuedDeliveries == 0 {
		status = http.StatusOK
	}
	writeJSON(w, status, resp)
}

func (s *Server) handleListInbox(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	limit, _ := strconv.Atoi(q.Get("limit"))
	unreadOnly := strings.EqualFold(q.Get("unreadOnly"), "true")
	includeArchived := strings.EqualFold(q.Get("includeArchived"), "true")
	archivedOnly := strings.EqualFold(q.Get("archivedOnly"), "true")
	res := s.store.ListInboxFiltered(q.Get("cursor"), limit, unreadOnly, includeArchived, archivedOnly, q.Get("severity"), q.Get("tag"), q.Get("q"))
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) handleGetInboxItem(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	n, ok := s.store.GetNotification(id)
	if !ok {
		writeJSON(w, http.StatusNotFound, map[string]any{"ok": false, "error": "通知不存在"})
		return
	}
	deliveries := s.store.ListDeliveries("", id, "", 100)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "notification": n, "deliveries": deliveries})
}

func (s *Server) handleDeleteInboxItem(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	removed, err := s.store.DeleteNotification(id)
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"ok": false, "error": err.Error()})
		return
	}
	if !removed {
		writeJSON(w, http.StatusNotFound, map[string]any{"ok": false, "error": "通知不存在"})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleMarkAllRead(w http.ResponseWriter, r *http.Request) {
	updated, err := s.store.MarkAllRead()
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"ok": false, "error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "updated": updated})
}

func (s *Server) handleAckInbox(w http.ResponseWriter, r *http.Request) {
	var req model.InboxAckRequest
	if err := decodeJSON(r, &req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": err.Error()})
		return
	}
	action := strings.ToLower(strings.TrimSpace(req.Action))
	if action == "" {
		action = "read"
	}
	updated, err := s.store.AckNotifications(req.IDs, action)
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "updated": updated})
}

func (s *Server) handleStream(w http.ResponseWriter, r *http.Request) {
	flusher, ok := w.(http.Flusher)
	if !ok {
		http.Error(w, "streaming unsupported", http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("Connection", "keep-alive")
	w.Header().Set("X-Accel-Buffering", "no")

	sub, unsub := s.sseHub.Subscribe()
	defer unsub()

	_, _ = fmt.Fprintf(w, "event: ready\ndata: {\"ok\":true}\n\n")
	flusher.Flush()

	heartbeat := time.NewTicker(25 * time.Second)
	defer heartbeat.Stop()

	for {
		select {
		case <-r.Context().Done():
			return
		case n := <-sub:
			data, _ := json.Marshal(n)
			_, _ = fmt.Fprintf(w, "id: %s\nevent: notification\ndata: %s\n\n", n.ID, data)
			flusher.Flush()
		case <-heartbeat.C:
			_, _ = fmt.Fprintf(w, "event: heartbeat\ndata: {}\n\n")
			flusher.Flush()
		}
	}
}

func (s *Server) handleListChannels(w http.ResponseWriter, r *http.Request) {
	list := s.store.ListChannels()
	redacted := make([]model.ChannelConfig, 0, len(list))
	for _, c := range list {
		redacted = append(redacted, c.Redacted())
	}
	writeJSON(w, http.StatusOK, map[string]any{"items": redacted})
}

func (s *Server) handleGetChannel(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	ch, ok := s.store.GetChannel(id)
	if !ok {
		writeJSON(w, http.StatusNotFound, map[string]any{"ok": false, "error": "渠道不存在"})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "channel": ch.Redacted()})
}

func (s *Server) handleCreateChannel(w http.ResponseWriter, r *http.Request) {
	var req model.ChannelUpsertRequest
	if err := decodeJSON(r, &req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": err.Error()})
		return
	}
	s.saveChannel(w, req.ID, req)
}

func (s *Server) handleUpsertChannel(w http.ResponseWriter, r *http.Request) {
	var req model.ChannelUpsertRequest
	if err := decodeJSON(r, &req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": err.Error()})
		return
	}
	s.saveChannel(w, r.PathValue("id"), req)
}

func (s *Server) saveChannel(w http.ResponseWriter, id string, req model.ChannelUpsertRequest) {
	id = strings.TrimSpace(id)
	if !channelIDPattern.MatchString(id) {
		writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": "渠道 ID 仅允许字母、数字、短横线与下划线（1~64 位）"})
		return
	}
	chType := strings.ToLower(strings.TrimSpace(req.Type))
	switch chType {
	case model.ChannelWebhook, model.ChannelPushPlus, model.ChannelBark, model.ChannelNtfy,
		model.ChannelGotify, model.ChannelWeCom, model.ChannelDingTalk, model.ChannelFeishu, model.ChannelMQTT:
	default:
		writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": "不支持的渠道类型: " + chType})
		return
	}

	if chType != model.ChannelMQTT {
		if rawURL := strings.TrimSpace(req.Settings["url"]); rawURL != "" {
			if _, err := security.ValidateOutboundURL(rawURL, req.AllowPrivateNet); err != nil {
				writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": err.Error()})
				return
			}
		}
	}

	existing, hasExisting := s.store.GetChannel(id)
	enabled := true
	if req.Enabled != nil {
		enabled = *req.Enabled
	} else if hasExisting {
		enabled = existing.Enabled
	}

	inline := make(map[string]string)
	if req.KeepInlineSecret && hasExisting && len(existing.InlineSecrets) > 0 {
		for k, v := range existing.InlineSecrets {
			inline[k] = v
		}
	}
	for k, v := range req.InlineSecrets {
		if strings.TrimSpace(v) == "" {
			delete(inline, k)
		} else {
			inline[k] = v
			s.masker.Register(v)
		}
	}

	name := strings.TrimSpace(req.Name)
	if name == "" {
		name = id
	}

	cfg := model.ChannelConfig{
		ID:              id,
		Type:            chType,
		Name:            name,
		Enabled:         enabled,
		Tags:            req.Tags,
		MinSeverity:     strings.ToLower(strings.TrimSpace(req.MinSeverity)),
		AllowPrivateNet: req.AllowPrivateNet,
		Settings:        req.Settings,
		EnvSecretKeys:   req.EnvSecretKeys,
		InlineSecrets:   inline,
		RateLimitPerMin: req.RateLimitPerMin,
		MaxAttempts:     req.MaxAttempts,
	}

	if err := s.store.UpsertChannel(cfg); err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"ok": false, "error": err.Error()})
		return
	}
	s.mqtt.SyncSubscriptions(s.store.ListChannels())
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "channel": cfg.Redacted()})
}

func (s *Server) handleDeleteChannel(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	removed, err := s.store.DeleteChannel(id)
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"ok": false, "error": err.Error()})
		return
	}
	if !removed {
		writeJSON(w, http.StatusNotFound, map[string]any{"ok": false, "error": "渠道不存在"})
		return
	}
	s.mqtt.SyncSubscriptions(s.store.ListChannels())
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleTestChannel(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	ch, ok := s.store.GetChannel(id)
	if !ok {
		writeJSON(w, http.StatusNotFound, map[string]any{"ok": false, "error": "渠道不存在"})
		return
	}
	start := time.Now()
	ctx, cancel := context.WithTimeout(r.Context(), 15*time.Second)
	defer cancel()
	status, err := s.dispatcher.TestChannel(ctx, ch)
	durationMs := time.Since(start).Milliseconds()
	if err != nil {
		writeJSON(w, http.StatusOK, map[string]any{
			"ok":         false,
			"httpStatus": status,
			"durationMs": durationMs,
			"error":      s.masker.Scrub(err.Error()),
		})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":         true,
		"httpStatus": status,
		"durationMs": durationMs,
	})
}

func (s *Server) handleListDeliveries(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	limit, _ := strconv.Atoi(q.Get("limit"))
	items := s.store.ListDeliveries(q.Get("status"), q.Get("notificationId"), q.Get("channelId"), limit)
	type enrichedDelivery struct {
		model.Delivery
		NotificationTitle    string `json:"notificationTitle,omitempty"`
		NotificationSeverity string `json:"notificationSeverity,omitempty"`
		NotificationSource   string `json:"notificationSource,omitempty"`
	}
	out := make([]enrichedDelivery, 0, len(items))
	for _, d := range items {
		ed := enrichedDelivery{Delivery: d}
		if n, ok := s.store.GetNotification(d.NotificationID); ok {
			ed.NotificationTitle = n.Title
			ed.NotificationSeverity = n.Severity
			ed.NotificationSource = n.Source
		}
		out = append(out, ed)
	}
	writeJSON(w, http.StatusOK, map[string]any{"items": out})
}

func (s *Server) handleGetDelivery(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	dlv, ok := s.store.GetDelivery(id)
	if !ok {
		writeJSON(w, http.StatusNotFound, map[string]any{"ok": false, "error": "投递记录不存在"})
		return
	}
	var notif *model.Notification
	if n, found := s.store.GetNotification(dlv.NotificationID); found {
		cp := n
		notif = &cp
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "delivery": dlv, "notification": notif})
}

func (s *Server) handleDeleteDelivery(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	removed, err := s.store.DeleteDelivery(id)
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"ok": false, "error": err.Error()})
		return
	}
	if !removed {
		writeJSON(w, http.StatusNotFound, map[string]any{"ok": false, "error": "投递记录不存在"})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleReplayDelivery(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	dlv, ok := s.dispatcher.ReplayDelivery(id)
	if !ok {
		writeJSON(w, http.StatusNotFound, map[string]any{"ok": false, "error": "投递记录不存在"})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": dlv.Status == model.DeliveryDelivered, "delivery": dlv})
}

func decodeJSON(r *http.Request, target any) error {
	body, err := io.ReadAll(io.LimitReader(r.Body, maxRequestBodyBytes))
	if err != nil {
		return err
	}
	if len(strings.TrimSpace(string(body))) == 0 {
		return fmt.Errorf("请求体不能为空")
	}
	return json.Unmarshal(body, target)
}

func writeJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}
