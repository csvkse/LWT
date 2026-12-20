package server

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"

	notifycenter "linuxwebtool.local/notify-center"
	"linuxwebtool.local/notify-center/internal/channels"
	"linuxwebtool.local/notify-center/internal/dispatcher"
	"linuxwebtool.local/notify-center/internal/e2ee"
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
	inbound    *channels.InboundAdapter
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
		s.handleIncomingMessage(channelID, "mqtt", topic, payload)
	})
	s.inbound = channels.NewInboundAdapter(masker, func(channelID, sourceType string, payload []byte) {
		s.handleIncomingMessage(channelID, sourceType, "", payload)
	})
	s.dispatcher = dispatcher.New(st, httpAdapter, s.mqtt, s.inbound, masker, hub)
	s.routes()
	return s, nil
}

func (s *Server) Start() {
	s.dispatcher.Start()
	chs := s.store.ListChannels()
	s.mqtt.SyncSubscriptions(chs)
	s.inbound.SyncSubscriptions(chs)
}

func (s *Server) Stop() {
	s.inbound.Close()
	s.mqtt.Close()
	s.dispatcher.Stop()
}

func (s *Server) Handler() http.Handler {
	return s.mux
}

func (s *Server) routes() {
	s.mux.HandleFunc("GET /health", s.handleHealth)
	s.mux.HandleFunc("GET /api/v1/selftest", s.handleSelfTest)
	s.mux.HandleFunc("POST /api/v1/selftest", s.handleSelfTest)
	s.mux.HandleFunc("POST /api/v1/notify", s.handleNotify)
	s.mux.HandleFunc("GET /api/v1/inbox", s.handleListInbox)
	s.mux.HandleFunc("GET /api/v1/inbox/{id}", s.handleGetInboxItem)
	s.mux.HandleFunc("DELETE /api/v1/inbox/{id}", s.handleDeleteInboxItem)
	s.mux.HandleFunc("POST /api/v1/inbox/ack", s.handleAckInbox)
	s.mux.HandleFunc("POST /api/v1/inbox/read-all", s.handleMarkAllRead)
	s.mux.HandleFunc("GET /api/v1/stream", s.handleStream)
	s.mux.HandleFunc("GET /api/v1/ws", s.handleWS)

	s.mux.HandleFunc("GET /api/v1/e2ee/schemes", s.handleListE2eeSchemes)
	s.mux.HandleFunc("GET /api/v1/e2ee/devices", s.handleListE2eeDevices)
	s.mux.HandleFunc("POST /api/v1/e2ee/devices", s.handleRegisterE2eeDevice)
	s.mux.HandleFunc("DELETE /api/v1/e2ee/devices/{id}", s.handleDeleteE2eeDevice)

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
		fileServer := http.FileServer(http.FS(uiFS))
		s.mux.Handle("GET /", http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			// 确保极简容器中 ESM 模块具备正确的 JS MIME 类型。
			ext := strings.ToLower(filepath.Ext(r.URL.Path))
			if ext == ".js" || ext == ".mjs" {
				w.Header().Set("Content-Type", "text/javascript; charset=utf-8")
			}
			fileServer.ServeHTTP(w, r)
		}))
	}
}

func (s *Server) handleIncomingMQTT(channelID, topic string, payload []byte) {
	s.handleIncomingMessage(channelID, "mqtt", topic, payload)
}

func (s *Server) handleIncomingMessage(channelID, sourceType, topic string, payload []byte) {
	var parsed struct {
		Title          string         `json:"title"`
		Summary        string         `json:"summary"`
		Body           string         `json:"body"`
		Severity       string         `json:"severity"`
		Tags           []string       `json:"tags"`
		DedupeKey      string         `json:"dedupeKey"`
		OriginDeviceID string         `json:"originDeviceId"`
		CreatedAtUTC   any            `json:"createdAtUtc"`
		CreatedAt      any            `json:"createdAt"`
		TimestampUTC   any            `json:"timestampUtc"`
		Timestamp      any            `json:"timestamp"`
		Metadata       map[string]any `json:"metadata"`
	}
	title := strings.ToUpper(sourceType) + " 入站"
	if topic != "" {
		title = strings.ToUpper(sourceType) + ": " + topic
	}
	summary := ""
	body := string(payload)
	severity := model.SeverityInfo
	dedupeKey := ""
	originDeviceID := ""
	var sourceCreatedAt *time.Time
	var tags []string
	meta := map[string]any{"channelId": channelID, "inboundType": sourceType}
	if topic != "" {
		meta["topic"] = topic
	}

	if json.Unmarshal(payload, &parsed) == nil && (parsed.Title != "" || parsed.Body != "") {
		if parsed.Title != "" {
			title = parsed.Title
		}
		summary = parsed.Summary
		if parsed.Body != "" {
			body = parsed.Body
		}
		if model.IsValidSeverity(parsed.Severity) {
			severity = parsed.Severity
		}
		tags = parsed.Tags
		dedupeKey = strings.TrimSpace(parsed.DedupeKey)
		originDeviceID = strings.TrimSpace(parsed.OriginDeviceID)
		for _, rawTs := range []any{parsed.CreatedAtUTC, parsed.CreatedAt, parsed.TimestampUTC, parsed.Timestamp} {
			if ts := parseInboundTimestamp(rawTs); ts != nil {
				sourceCreatedAt = ts
				break
			}
		}
		for k, v := range parsed.Metadata {
			meta[k] = v
		}
	}

	now := time.Now().UTC()
	// 对齐 MobileTool：若入站消息的 originDeviceId 与本渠道自身 deviceId 相同，直接跳过防自发自收。
	if originDeviceID != "" {
		if ch, ok := s.store.GetChannel(channelID); ok {
			if selfDev := strings.TrimSpace(ch.Settings["deviceId"]); selfDev != "" && strings.EqualFold(selfDev, originDeviceID) {
				return
			}
		}
	}
	// 防止出站消息经 MQTT / WS / SSE 订阅回环重复入库。
	if dedupeKey != "" {
		if _, found := s.store.FindRecentByDedupe(dedupeKey, now); found {
			return
		}
	}

	enc := e2ee.Inspect(body, meta)
	notif := model.Notification{
		ID:                 store.NewID("ntf_"),
		DedupeKey:          dedupeKey,
		Source:             sourceType + ":" + channelID,
		OriginDeviceID:     originDeviceID,
		Title:              title,
		Summary:            e2ee.ResolveSafeSummary(summary, body, meta),
		Body:               s.masker.Scrub(body),
		Severity:           severity,
		Tags:               tags,
		Metadata:           meta,
		IsEncrypted:        enc.IsEncrypted,
		E2eeScheme:         enc.Scheme,
		E2eeFormat:         enc.Format,
		E2eeKid:            enc.Kid,
		CreatedAtUTC:       now,
		SourceCreatedAtUTC: sourceCreatedAt,
	}
	_ = s.store.AddNotification(notif)
	s.sseHub.BroadcastNotificationExcept(notif, "", originDeviceID)
}

func parseInboundTimestamp(raw any) *time.Time {
	if raw == nil {
		return nil
	}
	var t time.Time
	var ok bool
	switch v := raw.(type) {
	case string:
		s := strings.TrimSpace(v)
		if s == "" || strings.HasPrefix(s, "0000-") || strings.HasPrefix(s, "0001-") {
			return nil
		}
		for _, layout := range []string{
			time.RFC3339Nano,
			time.RFC3339,
			"2006-01-02 15:04:05Z07:00",
			"2006-01-02 15:04:05",
		} {
			if parsed, err := time.Parse(layout, s); err == nil {
				t = parsed.UTC()
				ok = true
				break
			}
		}
		if !ok {
			if num, err := strconv.ParseInt(s, 10, 64); err == nil && num > 0 {
				if num >= 1e12 {
					t = time.UnixMilli(num).UTC()
				} else {
					t = time.Unix(num, 0).UTC()
				}
				ok = true
			}
		}
	case float64:
		if v <= 0 {
			return nil
		}
		iv := int64(v)
		if iv >= 1e12 {
			t = time.UnixMilli(iv).UTC()
		} else {
			t = time.Unix(iv, 0).UTC()
		}
		ok = true
	}
	if !ok || t.Year() <= 1970 {
		return nil
	}
	return &t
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
		"inboundState":   s.inbound.Status(),
		"e2eeDevices":    len(s.store.ListE2eeDevices(false)),
		"wsEnabled":      true,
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
	originDeviceID := strings.TrimSpace(r.Header.Get("X-Client-Device-Id"))
	if originDeviceID == "" {
		originDeviceID = strings.TrimSpace(req.OriginDeviceID)
	}

	wait := strings.EqualFold(r.URL.Query().Get("wait"), "true")
	resp, err := s.dispatcher.NotifyWithOrigin(req, caller, wait, "", originDeviceID)
	if err != nil {
		code := http.StatusInternalServerError
		var reqE2eeErr dispatcher.ErrRequestE2ee
		if errors.As(err, &reqE2eeErr) {
			code = http.StatusBadRequest
		}
		writeJSON(w, code, map[string]any{"ok": false, "error": s.masker.Scrub(err.Error())})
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
	s.sseHub.BroadcastStateChanged([]string{id}, "delete", "", strings.TrimSpace(r.Header.Get("X-Client-Device-Id")))
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleMarkAllRead(w http.ResponseWriter, r *http.Request) {
	updated, err := s.store.MarkAllRead()
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"ok": false, "error": err.Error()})
		return
	}
	if updated > 0 {
		s.sseHub.BroadcastStateChanged(nil, "read_all", "", strings.TrimSpace(r.Header.Get("X-Client-Device-Id")))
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
	if updated > 0 {
		s.sseHub.BroadcastStateChanged(req.IDs, action, "", strings.TrimSpace(r.Header.Get("X-Client-Device-Id")))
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

	q := r.URL.Query()
	deviceID := strings.TrimSpace(q.Get("deviceId"))
	if deviceID == "" {
		deviceID = strings.TrimSpace(r.Header.Get("X-Client-Device-Id"))
	}
	excludeSelf := !strings.EqualFold(q.Get("excludeSelf"), "false")

	sub, unsub := s.sseHub.SubscribeEvents("", deviceID, excludeSelf)
	defer unsub()

	readyPayload, _ := json.Marshal(map[string]any{"ok": true, "deviceId": deviceID, "excludeSelf": excludeSelf})
	_, _ = fmt.Fprintf(w, "event: ready\ndata: %s\n\n", readyPayload)
	flusher.Flush()

	heartbeat := time.NewTicker(25 * time.Second)
	defer heartbeat.Stop()

	for {
		select {
		case <-r.Context().Done():
			return
		case ev, ok := <-sub.Events:
			if !ok {
				return
			}
			if ev.Type == "notification" && ev.Notification != nil {
				data, _ := json.Marshal(ev.Notification)
				_, _ = fmt.Fprintf(w, "id: %s\nevent: notification\ndata: %s\n\n", ev.Notification.ID, data)
				flusher.Flush()
			} else if ev.Type == "state_changed" {
				data, _ := json.Marshal(ev)
				_, _ = fmt.Fprintf(w, "event: state_changed\ndata: %s\n\n", data)
				flusher.Flush()
			}
		case <-heartbeat.C:
			_, _ = fmt.Fprintf(w, "event: heartbeat\ndata: {}\n\n")
			flusher.Flush()
		}
	}
}

func (s *Server) handleListE2eeSchemes(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{"items": e2ee.DefaultSchemes()})
}

func (s *Server) handleListE2eeDevices(w http.ResponseWriter, r *http.Request) {
	includeRevoked := strings.EqualFold(r.URL.Query().Get("includeRevoked"), "true")
	items := s.store.ListE2eeDevices(includeRevoked)
	writeJSON(w, http.StatusOK, map[string]any{"items": items})
}

func (s *Server) handleRegisterE2eeDevice(w http.ResponseWriter, r *http.Request) {
	var req model.RegisterE2eeDeviceRequest
	if err := decodeJSON(r, &req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "code": "invalid_request", "error": err.Error()})
		return
	}
	deviceName := strings.TrimSpace(req.DeviceName)
	if deviceName == "" {
		deviceName = "未命名设备"
	}
	if len([]rune(deviceName)) > 64 {
		deviceName = string([]rune(deviceName)[:64])
	}
	canonicalJWK, kid, errCode, errMsg := e2ee.NormalizeP256PublicJWK(req.PublicKeyJwk)
	if errCode != "" {
		writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "code": errCode, "error": errMsg})
		return
	}
	alg := strings.TrimSpace(req.Algorithm)
	if alg == "" {
		alg = "ECDH-ES+A256KW"
	}
	saved, err := s.store.UpsertE2eeDevice(model.E2eeDevice{
		DeviceName:   deviceName,
		KeyID:        kid,
		Algorithm:    alg,
		PublicKeyJwk: canonicalJWK,
	})
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"ok": false, "error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "device": saved})
}

func (s *Server) handleDeleteE2eeDevice(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	removed, err := s.store.RevokeE2eeDevice(id)
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"ok": false, "error": err.Error()})
		return
	}
	if !removed {
		writeJSON(w, http.StatusNotFound, map[string]any{"ok": false, "error": "设备公钥不存在"})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleListChannels(w http.ResponseWriter, r *http.Request) {
	list := s.store.ListChannels()
	redacted := make([]model.ChannelConfig, 0, len(list))
	for _, c := range list {
		rc := c.Redacted()
		rc.Direction = model.EffectiveDirection(c)
		redacted = append(redacted, rc)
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
	rc := ch.Redacted()
	rc.Direction = model.EffectiveDirection(ch)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "channel": rc})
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
		model.ChannelGotify, model.ChannelWeCom, model.ChannelDingTalk, model.ChannelFeishu,
		model.ChannelMQTT, model.ChannelSSE, model.ChannelWS, model.ChannelHTTPPoll:
	default:
		writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": "不支持的渠道类型: " + chType})
		return
	}

	direction := strings.ToLower(strings.TrimSpace(req.Direction))
	if direction == "" {
		direction = model.DefaultDirection(chType)
	}
	if !model.IsValidDirection(direction) {
		writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": "direction 仅支持 outbound / inbound / both"})
		return
	}
	if (direction == model.DirectionOutbound || direction == model.DirectionBoth) && !model.SupportsOutbound(chType) {
		writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": chType + " 渠道仅支持入站 (inbound)"})
		return
	}
	if (direction == model.DirectionInbound || direction == model.DirectionBoth) && !model.SupportsInbound(chType) {
		writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": chType + " 渠道仅支持出站 (outbound)"})
		return
	}

	if chType != model.ChannelMQTT {
		for _, urlKey := range []string{"url", "streamUrl", "inboundUrl"} {
			rawURL := strings.TrimSpace(req.Settings[urlKey])
			if rawURL == "" {
				continue
			}
			checkURL := rawURL
			if urlKey == "url" && chType == model.ChannelWS {
				lower := strings.ToLower(rawURL)
				if strings.HasPrefix(lower, "wss://") {
					checkURL = "https://" + rawURL[6:]
				} else if strings.HasPrefix(lower, "ws://") {
					checkURL = "http://" + rawURL[5:]
				} else {
					writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": "WS 渠道 URL 仅允许 ws:// 或 wss://"})
					return
				}
			}
			if _, err := security.ValidateOutboundURL(checkURL, req.AllowPrivateNet); err != nil {
				writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": urlKey + ": " + err.Error()})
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
		Direction:       direction,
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
	chs := s.store.ListChannels()
	s.mqtt.SyncSubscriptions(chs)
	s.inbound.SyncSubscriptions(chs)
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
	chs := s.store.ListChannels()
	s.mqtt.SyncSubscriptions(chs)
	s.inbound.SyncSubscriptions(chs)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleTestChannel(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	ch, ok := s.store.GetChannel(id)
	if !ok {
		writeJSON(w, http.StatusNotFound, map[string]any{"ok": false, "error": "渠道不存在"})
		return
	}
	if !ch.CanOutbound() {
		stMap := s.inbound.Status()
		st := stMap[ch.ID]
		if ch.Type == model.ChannelMQTT {
			st = s.mqtt.Status()[ch.ID]
		}
		isConn := strings.Contains(st, "connected")
		writeJSON(w, http.StatusOK, map[string]any{
			"ok":     isConn,
			"status": st,
			"error":  func() string { if isConn { return "" }; if st == "" { return "入站渠道尚未启动或未连接" }; return st }(),
		})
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
