package channels

import (
	"bufio"
	"context"
	"crypto/rand"
	"crypto/sha1"
	"crypto/tls"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"linuxwebtool.local/notify-center/internal/model"
	"linuxwebtool.local/notify-center/internal/security"
)

// InboundAdapter 管理外部 sse / ws / http-poll 入站长连接与轮询（零额外依赖），并支持 ws 双向出站发送。
type InboundAdapter struct {
	masker *security.Masker
	onMsg  func(channelID, sourceType string, payload []byte)

	mu      sync.Mutex
	runners map[string]*inboundRunner
	seenIDs map[string]time.Time
	seeded  map[string]bool
}

type inboundRunner struct {
	channelID   string
	chType      string
	sig         string
	cancel      context.CancelFunc
	connected   atomic.Bool
	lastErrText atomic.Value

	// WS 双向发送复用
	wsMu   sync.Mutex
	wsConn net.Conn
}

func NewInboundAdapter(masker *security.Masker, onMsg func(channelID, sourceType string, payload []byte)) *InboundAdapter {
	return &InboundAdapter{
		masker:  masker,
		onMsg:   onMsg,
		runners: make(map[string]*inboundRunner),
		seenIDs: make(map[string]time.Time),
		seeded:  make(map[string]bool),
	}
}

func (a *InboundAdapter) Send(ctx context.Context, ch model.ChannelConfig, n model.Notification) (int, error) {
	if ch.Type != model.ChannelWS {
		return 0, &DeliveryError{Retryable: false, Message: "仅 ws 渠道支持双向出站发送"}
	}
	rawURL := strings.TrimSpace(ch.Settings["url"])
	if rawURL == "" {
		return 0, &DeliveryError{Retryable: false, Message: "WS 渠道缺少 url"}
	}
	frameObj := map[string]any{
		"type": "notify",
		"request": map[string]any{
			"title":          n.Title,
			"summary":        n.Summary,
			"body":           n.Body,
			"severity":       n.Severity,
			"tags":           n.Tags,
			"dedupeKey":      n.DedupeKey,
			"originDeviceId": n.OriginDeviceID,
			"metadata":       n.Metadata,
			"source":         n.Source,
		},
	}
	data, err := json.Marshal(frameObj)
	if err != nil {
		return 0, &DeliveryError{Retryable: false, Message: err.Error()}
	}

	// 优先复用常驻入站连接发送，避免多建连接与额外握手开销。
	a.mu.Lock()
	r := a.runners[ch.ID]
	a.mu.Unlock()
	if r != nil && r.connected.Load() {
		r.wsMu.Lock()
		c := r.wsConn
		if c != nil {
			err = writeWSClientTextFrame(c, data)
		} else {
			err = errors.New("ws conn nil")
		}
		r.wsMu.Unlock()
		if err == nil {
			return http.StatusSwitchingProtocols, nil
		}
	}

	conn, _, err := dialWSClient(ctx, ch, a.masker)
	if err != nil {
		return 0, &DeliveryError{Retryable: true, Message: a.scrub(err.Error())}
	}
	defer conn.Close()
	if err := writeWSClientTextFrame(conn, data); err != nil {
		return 0, &DeliveryError{Retryable: true, Message: a.scrub(err.Error())}
	}
	return http.StatusSwitchingProtocols, nil
}

func (a *InboundAdapter) SyncSubscriptions(channels []model.ChannelConfig) {
	desired := make(map[string]model.ChannelConfig)
	for _, ch := range channels {
		if !ch.Enabled || !ch.CanInbound() || ch.Type == model.ChannelMQTT {
			continue
		}
		streamURL := resolveStreamURL(ch)
		inboundURL := resolveInboundPollURL(ch)
		wsURL := ""
		if ch.Type == model.ChannelWS {
			wsURL = strings.TrimSpace(ch.Settings["url"])
		}
		if streamURL == "" && inboundURL == "" && wsURL == "" {
			continue
		}
		desired[ch.ID] = ch
	}

	a.mu.Lock()
	defer a.mu.Unlock()

	for id, r := range a.runners {
		if _, ok := desired[id]; !ok {
			r.stop()
			delete(a.runners, id)
		}
	}

	for id, ch := range desired {
		sig := fmt.Sprintf("%s|%s|%s|%s|%s|%s|%s|%s|%s|%v",
			ch.Type,
			ch.Settings["url"],
			ch.Settings["streamUrl"],
			ch.Settings["inboundUrl"],
			ch.Settings["streamEvent"],
			ch.Settings["deviceId"],
			ch.Settings["authHeader"],
			ch.Settings["pollIntervalSec"],
			ResolveSecret(ch, "token", a.masker),
			ch.AllowPrivateNet,
		)
		if cur, ok := a.runners[id]; ok {
			if cur.sig == sig {
				continue
			}
			cur.stop()
			delete(a.runners, id)
		}

		ctx, cancel := context.WithCancel(context.Background())
		r := &inboundRunner{
			channelID: ch.ID,
			chType:    ch.Type,
			sig:       sig,
			cancel:    cancel,
		}
		a.runners[id] = r
		switch ch.Type {
		case model.ChannelWS:
			go a.runWS(ctx, r, ch)
		case model.ChannelHTTPPoll:
			go a.runHTTPPoll(ctx, r, ch, resolveInboundPollURL(ch))
		default: // sse | webhook (streamUrl + optional inboundUrl fallback)
			go a.runSSEWithPollFallback(ctx, r, ch, resolveStreamURL(ch), resolveInboundPollURL(ch))
		}
	}
}

func resolveStreamURL(ch model.ChannelConfig) string {
	if s := strings.TrimSpace(ch.Settings["streamUrl"]); s != "" {
		return s
	}
	if ch.Type == model.ChannelSSE {
		return strings.TrimSpace(ch.Settings["url"])
	}
	return ""
}

func resolveInboundPollURL(ch model.ChannelConfig) string {
	if s := strings.TrimSpace(ch.Settings["inboundUrl"]); s != "" {
		return s
	}
	if ch.Type == model.ChannelHTTPPoll {
		return strings.TrimSpace(ch.Settings["url"])
	}
	return ""
}

func (a *InboundAdapter) Status() map[string]string {
	a.mu.Lock()
	defer a.mu.Unlock()
	out := make(map[string]string, len(a.runners))
	for id, r := range a.runners {
		if r.connected.Load() {
			out[id] = r.chType + ":connected"
		} else if v, ok := r.lastErrText.Load().(string); ok && v != "" {
			out[id] = r.chType + ":error: " + v
		} else {
			out[id] = r.chType + ":connecting"
		}
	}
	return out
}

func (a *InboundAdapter) Close() {
	a.mu.Lock()
	defer a.mu.Unlock()
	for id, r := range a.runners {
		r.stop()
		delete(a.runners, id)
	}
}

func (r *inboundRunner) stop() {
	if r.cancel != nil {
		r.cancel()
	}
	r.wsMu.Lock()
	if r.wsConn != nil {
		_ = r.wsConn.Close()
		r.wsConn = nil
	}
	r.wsMu.Unlock()
}

func (a *InboundAdapter) runSSEWithPollFallback(ctx context.Context, r *inboundRunner, ch model.ChannelConfig, streamURL, inboundURL string) {
	backoff := 2 * time.Second
	client := &http.Client{
		Transport: &http.Transport{
			TLSClientConfig:     &tls.Config{MinVersion: tls.VersionTLS12},
			TLSHandshakeTimeout: 8 * time.Second,
		},
	}
	pollClient := &http.Client{
		Timeout: 15 * time.Second,
		Transport: &http.Transport{
			TLSClientConfig: &tls.Config{MinVersion: tls.VersionTLS12},
		},
	}
	desiredEvent := strings.TrimSpace(ch.Settings["streamEvent"])
	if desiredEvent == "" {
		desiredEvent = "notification"
	}

	for ctx.Err() == nil {
		if streamURL != "" {
			if _, err := security.ValidateOutboundURL(streamURL, ch.AllowPrivateNet); err != nil {
				r.connected.Store(false)
				r.lastErrText.Store(a.scrub(err.Error()))
				return
			}
			req, err := http.NewRequestWithContext(ctx, http.MethodGet, streamURL, nil)
			if err != nil {
				r.lastErrText.Store(a.scrub(err.Error()))
				return
			}
			req.Header.Set("Accept", "text/event-stream")
			applyChannelAuth(req.Header, ch, a.masker)
			if devID := strings.TrimSpace(ch.Settings["deviceId"]); devID != "" {
				req.Header.Set("X-Client-Device-Id", devID)
			}

			resp, err := client.Do(req)
			if err != nil {
				r.connected.Store(false)
				r.lastErrText.Store(a.scrub(err.Error()))
			} else if resp.StatusCode < 200 || resp.StatusCode >= 300 {
				r.connected.Store(false)
				r.lastErrText.Store(fmt.Sprintf("HTTP %d", resp.StatusCode))
				_ = resp.Body.Close()
			} else {
				backoff = 2 * time.Second
				r.connected.Store(true)
				r.lastErrText.Store("")

				scanner := bufio.NewScanner(resp.Body)
				scanner.Buffer(make([]byte, 0, 64*1024), 512*1024)
				var eventName string
				var dataLines []string
				flush := func() {
					if len(dataLines) == 0 {
						eventName = ""
						return
					}
					payload := strings.Join(dataLines, "\n")
					ev := strings.ToLower(strings.TrimSpace(eventName))
					dataLines = nil
					eventName = ""
					if ev == "ready" || ev == "heartbeat" || ev == "ping" || ev == "state_changed" {
						return
					}
					if desiredEvent != "*" && ev != "" && !strings.EqualFold(ev, desiredEvent) {
						return
					}
					if a.onMsg != nil && strings.TrimSpace(payload) != "" {
						a.onMsg(r.channelID, model.ChannelSSE, []byte(payload))
					}
				}
				for scanner.Scan() {
					line := scanner.Text()
					if line == "" {
						flush()
						continue
					}
					if strings.HasPrefix(line, ":") {
						continue
					}
					if strings.HasPrefix(line, "event:") {
						eventName = strings.TrimSpace(line[6:])
					} else if strings.HasPrefix(line, "data:") {
						dataLines = append(dataLines, strings.TrimSpace(line[5:]))
					}
				}
				flush()
				_ = resp.Body.Close()
				r.connected.Store(false)
			}
		}

		// 对齐 MobileTool：SSE 断线或未配置 streamUrl 时自动退避降级 HTTP 轮询兜底
		if ctx.Err() == nil && inboundURL != "" {
			if a.pollOnceURL(ctx, pollClient, r, ch, inboundURL) && streamURL == "" {
				backoff = 0
			}
		}

		delay := backoff
		if delay <= 0 {
			intervalSec, _ := strconv.Atoi(strings.TrimSpace(ch.Settings["pollIntervalSec"]))
			if intervalSec < 10 {
				intervalSec = 60
			}
			delay = time.Duration(intervalSec) * time.Second
		} else {
			if backoff < 60*time.Second {
				backoff *= 2
			}
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(delay):
		}
	}
}

func (a *InboundAdapter) runWS(ctx context.Context, r *inboundRunner, ch model.ChannelConfig) {
	backoff := 2 * time.Second
	for ctx.Err() == nil {
		conn, br, err := dialWSClient(ctx, ch, a.masker)
		if err != nil {
			r.connected.Store(false)
			r.lastErrText.Store(a.scrub(err.Error()))
			select {
			case <-ctx.Done():
				return
			case <-time.After(backoff):
				if backoff < 60*time.Second {
					backoff *= 2
				}
				continue
			}
		}

		backoff = 2 * time.Second
		r.wsMu.Lock()
		r.wsConn = conn
		r.wsMu.Unlock()
		r.connected.Store(true)
		r.lastErrText.Store("")

		// 心跳保活
		pingCtx, pingCancel := context.WithCancel(ctx)
		go func() {
			t := time.NewTicker(25 * time.Second)
			defer t.Stop()
			for {
				select {
				case <-pingCtx.Done():
					return
				case <-t.C:
					r.wsMu.Lock()
					err := writeWSClientFrame(conn, 0x9, nil)
					r.wsMu.Unlock()
					if err != nil {
						_ = conn.Close()
						return
					}
				}
			}
		}()

		var msgOp byte
		var assembled []byte
		for ctx.Err() == nil {
			op, fin, payload, readErr := readWSServerFrame(br)
			if readErr != nil {
				break
			}
			if op == 0x9 {
				r.wsMu.Lock()
				_ = writeWSClientFrame(conn, 0xA, payload)
				r.wsMu.Unlock()
				continue
			}
			if op == 0xA {
				continue
			}
			if op == 0x8 {
				break
			}
			// 支持 RFC 6455 分片消息重组
			var fullPayload []byte
			if op == 0x0 {
				if msgOp == 0 {
					break
				}
				if len(assembled)+len(payload) > 512*1024 {
					break
				}
				assembled = append(assembled, payload...)
				if !fin {
					continue
				}
				op = msgOp
				fullPayload = assembled
				msgOp = 0
				assembled = nil
			} else if !fin {
				msgOp = op
				assembled = append(assembled[:0], payload...)
				continue
			} else {
				fullPayload = payload
			}

			if op == 0x1 && len(fullPayload) > 0 && a.onMsg != nil {
				// 识别 notify-center / InfiniWeb WS 封装，忽略 ready/pong/state_changed/ack_result/notify_result
				var env struct {
					Type         string          `json:"type"`
					Notification json.RawMessage `json:"notification"`
				}
				if json.Unmarshal(fullPayload, &env) == nil && env.Type != "" {
					switch strings.ToLower(env.Type) {
					case "ready", "pong", "state_changed", "ack_result", "notify_result", "registered":
						continue
					case "notification":
						if len(env.Notification) > 0 {
							a.onMsg(r.channelID, model.ChannelWS, env.Notification)
						}
						continue
					}
				}
				a.onMsg(r.channelID, model.ChannelWS, fullPayload)
			}
		}

		pingCancel()
		r.connected.Store(false)
		r.wsMu.Lock()
		r.wsConn = nil
		r.wsMu.Unlock()
		_ = conn.Close()

		select {
		case <-ctx.Done():
			return
		case <-time.After(backoff):
			if backoff < 60*time.Second {
				backoff *= 2
			}
		}
	}
}

func (a *InboundAdapter) runHTTPPoll(ctx context.Context, r *inboundRunner, ch model.ChannelConfig, rawURL string) {
	intervalSec, _ := strconv.Atoi(strings.TrimSpace(ch.Settings["pollIntervalSec"]))
	if intervalSec < 10 {
		intervalSec = 60
	}
	client := &http.Client{
		Timeout: 15 * time.Second,
		Transport: &http.Transport{
			TLSClientConfig: &tls.Config{MinVersion: tls.VersionTLS12},
		},
	}

	a.pollOnceURL(ctx, client, r, ch, rawURL)
	ticker := time.NewTicker(time.Duration(intervalSec) * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			a.pollOnceURL(ctx, client, r, ch, rawURL)
		}
	}
}

func (a *InboundAdapter) pollOnceURL(ctx context.Context, client *http.Client, r *inboundRunner, ch model.ChannelConfig, rawURL string) bool {
	if _, err := security.ValidateOutboundURL(rawURL, ch.AllowPrivateNet); err != nil {
		r.connected.Store(false)
		r.lastErrText.Store(a.scrub(err.Error()))
		return false
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, rawURL, nil)
	if err != nil {
		r.connected.Store(false)
		r.lastErrText.Store(a.scrub(err.Error()))
		return false
	}
	applyChannelAuth(req.Header, ch, a.masker)
	if devID := strings.TrimSpace(ch.Settings["deviceId"]); devID != "" {
		req.Header.Set("X-Client-Device-Id", devID)
	}
	resp, err := client.Do(req)
	if err != nil {
		r.connected.Store(false)
		r.lastErrText.Store(a.scrub(err.Error()))
		return false
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		r.connected.Store(false)
		r.lastErrText.Store(fmt.Sprintf("HTTP %d", resp.StatusCode))
		return false
	}
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 2*1024*1024))
	r.connected.Store(true)
	r.lastErrText.Store("")

	var items []json.RawMessage
	var wrapper struct {
		Items         []json.RawMessage `json:"items"`
		Notifications []json.RawMessage `json:"notifications"`
	}
	if json.Unmarshal(body, &wrapper) == nil && (len(wrapper.Items) > 0 || len(wrapper.Notifications) > 0) {
		items = wrapper.Items
		if len(items) == 0 {
			items = wrapper.Notifications
		}
	} else {
		_ = json.Unmarshal(body, &items)
	}

	seedBaseline := strings.EqualFold(strings.TrimSpace(ch.Settings["seedBaseline"]), "true")
	a.mu.Lock()
	alreadySeeded := a.seeded[r.channelID]
	if seedBaseline && !alreadySeeded {
		a.seeded[r.channelID] = true
	}
	a.mu.Unlock()
	isInitialSeed := seedBaseline && !alreadySeeded

	for _, raw := range items {
		var meta struct {
			ID             string `json:"id"`
			InboxID        string `json:"inboxId"`
			NotificationID string `json:"notificationId"`
			DedupeKey      string `json:"dedupeKey"`
		}
		_ = json.Unmarshal(raw, &meta)
		key := meta.DedupeKey
		if key == "" {
			key = meta.NotificationID
		}
		if key == "" {
			key = meta.InboxID
		}
		if key == "" {
			key = meta.ID
		}
		if key != "" && !a.markSeen(r.channelID+":"+key) {
			continue
		}
		if isInitialSeed {
			// 对齐 MobileTool：首次轮询静默建水位线，避免把历史通知一次性轰炸入收件箱。
			continue
		}
		if a.onMsg != nil {
			a.onMsg(r.channelID, model.ChannelHTTPPoll, raw)
		}
	}
	return true
}

func (a *InboundAdapter) markSeen(key string) bool {
	now := time.Now().UTC()
	a.mu.Lock()
	defer a.mu.Unlock()
	if len(a.seenIDs) > 4096 {
		cutoff := now.Add(-24 * time.Hour)
		for k, ts := range a.seenIDs {
			if ts.Before(cutoff) {
				delete(a.seenIDs, k)
			}
		}
	}
	if _, exists := a.seenIDs[key]; exists {
		return false
	}
	a.seenIDs[key] = now
	return true
}

func (a *InboundAdapter) scrub(s string) string {
	if a.masker == nil {
		return s
	}
	return a.masker.Scrub(s)
}

func applyChannelAuth(h http.Header, ch model.ChannelConfig, masker *security.Masker) {
	if token := ResolveSecret(ch, "token", masker); token != "" {
		hdrName := strings.TrimSpace(ch.Settings["authHeader"])
		if hdrName == "" {
			h.Set("Authorization", "Bearer "+token)
		} else {
			h.Set(hdrName, token)
		}
	}
}

func dialWSClient(ctx context.Context, ch model.ChannelConfig, masker *security.Masker) (net.Conn, *bufio.Reader, error) {
	rawURL := strings.TrimSpace(ch.Settings["url"])
	u, err := url.Parse(rawURL)
	if err != nil {
		return nil, nil, err
	}
	scheme := strings.ToLower(u.Scheme)
	if scheme != "ws" && scheme != "wss" {
		return nil, nil, fmt.Errorf("WS 渠道 URL 仅支持 ws:// 或 wss://，当前为: %s", scheme)
	}
	checkScheme := "http"
	if scheme == "wss" {
		checkScheme = "https"
	}
	checkURL := checkScheme + "://" + u.Host + u.RequestURI()
	if _, err := security.ValidateOutboundURL(checkURL, ch.AllowPrivateNet); err != nil {
		return nil, nil, err
	}

	host := u.Host
	if u.Port() == "" {
		if scheme == "wss" {
			host += ":443"
		} else {
			host += ":80"
		}
	}
	var dialer net.Dialer
	dialer.Timeout = 10 * time.Second
	var conn net.Conn
	if scheme == "wss" {
		conn, err = tls.DialWithDialer(&dialer, "tcp", host, &tls.Config{
			MinVersion: tls.VersionTLS12,
			ServerName: u.Hostname(),
		})
	} else {
		conn, err = dialer.DialContext(ctx, "tcp", host)
	}
	if err != nil {
		return nil, nil, err
	}

	keyBytes := make([]byte, 16)
	_, _ = rand.Read(keyBytes)
	wsKey := base64.StdEncoding.EncodeToString(keyBytes)

	hdr := make(http.Header)
	hdr.Set("Upgrade", "websocket")
	hdr.Set("Connection", "Upgrade")
	hdr.Set("Sec-WebSocket-Key", wsKey)
	hdr.Set("Sec-WebSocket-Version", "13")
	applyChannelAuth(hdr, ch, masker)
	if devID := strings.TrimSpace(ch.Settings["deviceId"]); devID != "" {
		hdr.Set("X-Client-Device-Id", devID)
	}

	var reqBuf strings.Builder
	reqURI := u.RequestURI()
	if reqURI == "" {
		reqURI = "/"
	}
	fmt.Fprintf(&reqBuf, "GET %s HTTP/1.1\r\nHost: %s\r\n", reqURI, u.Host)
	for k, vals := range hdr {
		for _, v := range vals {
			fmt.Fprintf(&reqBuf, "%s: %s\r\n", k, v)
		}
	}
	reqBuf.WriteString("\r\n")
	if _, err := conn.Write([]byte(reqBuf.String())); err != nil {
		_ = conn.Close()
		return nil, nil, err
	}

	br := bufio.NewReader(conn)
	resp, err := http.ReadResponse(br, &http.Request{Method: http.MethodGet})
	if err != nil {
		_ = conn.Close()
		return nil, nil, err
	}
	if resp.StatusCode != http.StatusSwitchingProtocols {
		_ = conn.Close()
		return nil, nil, fmt.Errorf("WS 握手失败: HTTP %d", resp.StatusCode)
	}
	sum := sha1.Sum([]byte(wsKey + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"))
	expected := base64.StdEncoding.EncodeToString(sum[:])
	if resp.Header.Get("Sec-WebSocket-Accept") != expected {
		_ = conn.Close()
		return nil, nil, errors.New("WS Sec-WebSocket-Accept 校验失败")
	}
	return conn, br, nil
}

func writeWSClientTextFrame(conn net.Conn, payload []byte) error {
	return writeWSClientFrame(conn, 0x1, payload)
}

func writeWSClientFrame(conn net.Conn, opcode byte, payload []byte) error {
	_ = conn.SetWriteDeadline(time.Now().Add(10 * time.Second))
	var mask [4]byte
	_, _ = rand.Read(mask[:])
	n := len(payload)
	hdr := make([]byte, 0, 14)
	hdr = append(hdr, 0x80|opcode)
	switch {
	case n <= 125:
		hdr = append(hdr, 0x80|byte(n))
	case n <= 65535:
		hdr = append(hdr, 0x80|126, byte(n>>8), byte(n))
	default:
		var ext [8]byte
		binary.BigEndian.PutUint64(ext[:], uint64(n))
		hdr = append(hdr, 0x80|127)
		hdr = append(hdr, ext[:]...)
	}
	hdr = append(hdr, mask[:]...)
	masked := make([]byte, n)
	for i := range payload {
		masked[i] = payload[i] ^ mask[i&3]
	}
	if _, err := conn.Write(hdr); err != nil {
		return err
	}
	if n > 0 {
		if _, err := conn.Write(masked); err != nil {
			return err
		}
	}
	return nil
}

func readWSServerFrame(br *bufio.Reader) (byte, bool, []byte, error) {
	var hdr [2]byte
	if _, err := io.ReadFull(br, hdr[:]); err != nil {
		return 0, false, nil, err
	}
	fin := (hdr[0] & 0x80) != 0
	op := hdr[0] & 0x0F
	masked := (hdr[1] & 0x80) != 0
	length := uint64(hdr[1] & 0x7F)
	switch length {
	case 126:
		var ext [2]byte
		if _, err := io.ReadFull(br, ext[:]); err != nil {
			return 0, false, nil, err
		}
		length = uint64(binary.BigEndian.Uint16(ext[:]))
	case 127:
		var ext [8]byte
		if _, err := io.ReadFull(br, ext[:]); err != nil {
			return 0, false, nil, err
		}
		length = binary.BigEndian.Uint64(ext[:])
	}
	if length > 256*1024 {
		return 0, false, nil, errors.New("ws frame too large")
	}
	var mask [4]byte
	if masked {
		if _, err := io.ReadFull(br, mask[:]); err != nil {
			return 0, false, nil, err
		}
	}
	buf := make([]byte, length)
	if length > 0 {
		if _, err := io.ReadFull(br, buf); err != nil {
			return 0, false, nil, err
		}
		if masked {
			for i := range buf {
				buf[i] ^= mask[i&3]
			}
		}
	}
	return op, fin, buf, nil
}
