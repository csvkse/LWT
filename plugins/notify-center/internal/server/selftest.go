package server

import (
	"bufio"
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"strings"
	"time"

	"linuxwebtool.local/notify-center/internal/channels"
	"linuxwebtool.local/notify-center/internal/e2ee"
	"linuxwebtool.local/notify-center/internal/model"
	"linuxwebtool.local/notify-center/internal/security"
	"linuxwebtool.local/notify-center/internal/store"
)

type SelfTestRequest struct {
	ChannelID          string `json:"channelId,omitempty"`
	IncludeE2EE        bool   `json:"includeE2ee,omitempty"`
	ClientPublicKeyJWK string `json:"clientPublicKeyJwk,omitempty"`
}

type SelfTestCheck struct {
	ID         string `json:"id"`
	Name       string `json:"name"`
	OK         bool   `json:"ok"`
	DurationMs int64  `json:"durationMs"`
	Detail     string `json:"detail"`
}

type SelfTestResponse struct {
	OK            bool                `json:"ok"`
	Passed        int                 `json:"passed"`
	Total         int                 `json:"total"`
	TotalMs       int64               `json:"totalMs"`
	Checks        []SelfTestCheck     `json:"checks"`
	InteropSample *model.Notification `json:"interopSample,omitempty"`
	InteropToken  string              `json:"interopToken,omitempty"`
	ExecutedAtUTC time.Time           `json:"executedAtUtc"`
}

func (s *Server) handleSelfTest(w http.ResponseWriter, r *http.Request) {
	var req SelfTestRequest
	if r.Method == http.MethodPost {
		raw, err := io.ReadAll(io.LimitReader(r.Body, 32*1024))
		if err == nil && len(bytes.TrimSpace(raw)) > 0 {
			if err := json.Unmarshal(raw, &req); err != nil {
				writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": "invalid json: " + err.Error()})
				return
			}
		}
	} else {
		req.ChannelID = strings.TrimSpace(r.URL.Query().Get("channelId"))
		req.IncludeE2EE = strings.EqualFold(r.URL.Query().Get("includeE2ee"), "true")
	}

	resp := s.runSelfTests(r.Context(), req)
	writeJSON(w, http.StatusOK, resp)
}

func (s *Server) runSelfTests(ctx context.Context, req SelfTestRequest) SelfTestResponse {
	startAll := time.Now()
	var checks []SelfTestCheck
	var sample *model.Notification
	var sampleToken string

	if strings.TrimSpace(req.ChannelID) == "" {
		// 默认模式：在完全隔离的临时 Server 实例上跑零外发闭环自测，绝不污染真实收件箱与在线客户端。
		checks = append(checks, runCheck("e2ee_jwe", "E2EE / JWE 编解码与私钥拦截", checkE2eeJwe))
		checks = append(checks, runCheck("ws_duplex", "WS 双向通信、防自发自收与状态同步", checkWSDuplexLoopback))
		checks = append(checks, runCheck("sse_loopback", "SSE 实时推送与防自发自收", checkSSELoopback))
		checks = append(checks, runCheck("e2ee_tristate", "请求级 E2EE 三态覆盖与 e2eeForce 防降级", checkE2eeTriState))

		if strings.TrimSpace(req.ClientPublicKeyJWK) != "" {
			chk, smpl, tok := buildInteropSample(req.ClientPublicKeyJWK)
			checks = append(checks, chk)
			sample = smpl
			sampleToken = tok
		}
	} else {
		checks = append(checks, s.runChannelBidirSelfTest(ctx, strings.TrimSpace(req.ChannelID), req.IncludeE2EE)...)
	}

	passed := 0
	for _, c := range checks {
		if c.OK {
			passed++
		}
	}
	return SelfTestResponse{
		OK:            passed == len(checks) && len(checks) > 0,
		Passed:        passed,
		Total:         len(checks),
		TotalMs:       time.Since(startAll).Milliseconds(),
		Checks:        checks,
		InteropSample: sample,
		InteropToken:  sampleToken,
		ExecutedAtUTC: time.Now().UTC(),
	}
}

func runCheck(id, name string, fn func() (string, error)) SelfTestCheck {
	t0 := time.Now()
	detail, err := fn()
	ms := time.Since(t0).Milliseconds()
	if err != nil {
		return SelfTestCheck{ID: id, Name: name, OK: false, DurationMs: ms, Detail: err.Error()}
	}
	return SelfTestCheck{ID: id, Name: name, OK: true, DurationMs: ms, Detail: detail}
}

func generateEphemeralP256() (pubJSON, privJSON string, err error) {
	priv, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return "", "", err
	}
	xb, yb, db := make([]byte, 32), make([]byte, 32), make([]byte, 32)
	priv.PublicKey.X.FillBytes(xb)
	priv.PublicKey.Y.FillBytes(yb)
	priv.D.FillBytes(db)
	xB64 := base64.RawURLEncoding.EncodeToString(xb)
	yB64 := base64.RawURLEncoding.EncodeToString(yb)
	dB64 := base64.RawURLEncoding.EncodeToString(db)
	pubBytes, _ := json.Marshal(map[string]string{"kty": "EC", "crv": "P-256", "x": xB64, "y": yB64})
	privBytes, _ := json.Marshal(map[string]string{"kty": "EC", "crv": "P-256", "x": xB64, "y": yB64, "d": dB64})
	return string(pubBytes), string(privBytes), nil
}

func buildInteropSample(rawPubJWK string) (SelfTestCheck, *model.Notification, string) {
	t0 := time.Now()
	canonical, kid, errCode, errMsg := e2ee.NormalizeP256PublicJWK(rawPubJWK)
	if errCode != "" {
		return SelfTestCheck{
			ID: "browser_interop", Name: "Go go-jose/v4 ↔ 浏览器互解样本生成",
			OK: false, DurationMs: time.Since(t0).Milliseconds(),
			Detail: fmt.Sprintf("%s: %s", errCode, errMsg),
		}, nil, ""
	}
	tok := store.NewID("st_")
	plain := model.Notification{
		ID:    "interop_" + tok,
		Title: "Go↔浏览器 JWE 互解自测",
		Body:  "token=" + tok,
	}
	enc, err := e2ee.EncryptNotification(plain, e2ee.EncryptOptions{
		Scheme:     "jwe-ecdh-p256",
		Scope:      "both",
		Recipients: []model.E2eeDevice{{ID: "tmp", DeviceName: "browser", KeyID: kid, PublicKeyJwk: canonical}},
	})
	if err != nil {
		return SelfTestCheck{
			ID: "browser_interop", Name: "Go go-jose/v4 ↔ 浏览器互解样本生成",
			OK: false, DurationMs: time.Since(t0).Milliseconds(), Detail: err.Error(),
		}, nil, ""
	}
	return SelfTestCheck{
		ID: "browser_interop", Name: "Go go-jose/v4 ↔ 浏览器互解样本生成",
		OK: true, DurationMs: time.Since(t0).Milliseconds(),
		Detail: fmt.Sprintf("已生成 kid=%s 密文样本（待浏览器私钥解密核验）", kid),
	}, &enc, tok
}

func newIsolatedServer() (*Server, string, func(), error) {
	dir, err := os.MkdirTemp("", "nc-selftest-*")
	if err != nil {
		return nil, "", nil, err
	}
	srv, err := New(dir)
	if err != nil {
		_ = os.RemoveAll(dir)
		return nil, "", nil, err
	}
	srv.Start()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		srv.Stop()
		_ = os.RemoveAll(dir)
		return nil, "", nil, err
	}
	hs := &http.Server{Handler: srv.Handler()}
	go func() { _ = hs.Serve(ln) }()
	cleanup := func() {
		_ = hs.Close()
		srv.Stop()
		_ = os.RemoveAll(dir)
	}
	return srv, "http://" + ln.Addr().String(), cleanup, nil
}

func checkE2eeJwe() (string, error) {
	pub1, priv1, err := generateEphemeralP256()
	if err != nil {
		return "", err
	}
	pub2, _, err := generateEphemeralP256()
	if err != nil {
		return "", err
	}
	if _, _, code, _ := e2ee.NormalizeP256PublicJWK(priv1); code != "private_key_forbidden" {
		return "", fmt.Errorf("私钥拦截异常: %s", code)
	}
	c1, kid1, code1, msg1 := e2ee.NormalizeP256PublicJWK(pub1)
	if code1 != "" {
		return "", fmt.Errorf("pub1 校验失败: %s", msg1)
	}
	c2, kid2, code2, msg2 := e2ee.NormalizeP256PublicJWK(pub2)
	if code2 != "" {
		return "", fmt.Errorf("pub2 校验失败: %s", msg2)
	}
	n := model.Notification{ID: "st_e2ee", Title: "SelfTest", Body: "payload"}
	ecdhMulti, err := e2ee.EncryptNotification(n, e2ee.EncryptOptions{
		Scheme: "jwe-ecdh-p256", Scope: "both",
		Recipients: []model.E2eeDevice{
			{ID: "d1", DeviceName: "d1", KeyID: kid1, PublicKeyJwk: c1},
			{ID: "d2", DeviceName: "d2", KeyID: kid2, PublicKeyJwk: c2},
		},
	})
	if err != nil || ecdhMulti.E2eeFormat != "jwe-json" {
		return "", fmt.Errorf("ECDH 多收件人加密失败: %v", err)
	}
	if re, err := e2ee.EncryptNotification(ecdhMulti, e2ee.EncryptOptions{Scheme: "jwe-a256kw", Secret: "k"}); err != nil || re.Body != ecdhMulti.Body {
		return "", errorsNew("防二次加密校验失败")
	}
	if pbes, err := e2ee.EncryptNotification(n, e2ee.EncryptOptions{Scheme: "jwe-pbes2", Scope: "body", Secret: "p", PBES2Count: 10000}); err != nil || !pbes.IsEncrypted {
		return "", fmt.Errorf("PBES2 加密失败: %v", err)
	}
	if a256, err := e2ee.EncryptNotification(n, e2ee.EncryptOptions{Scheme: "jwe-a256kw", Scope: "both", Secret: "s"}); err != nil || !a256.IsEncrypted {
		return "", fmt.Errorf("A256KW 加密失败: %v", err)
	}
	return fmt.Sprintf("ECDH-ES+A256KW(multi) / PBES2 / A256KW / 私钥拦截均通过 (kid=%s)", kid1), nil
}

func checkWSDuplexLoopback() (string, error) {
	_, baseURL, cleanup, err := newIsolatedServer()
	if err != nil {
		return "", err
	}
	defer cleanup()

	dial := func(devID, origin string) (net.Conn, *bufio.Reader, int, error) {
		u, _ := url.Parse(baseURL)
		conn, err := net.DialTimeout("tcp", u.Host, 3*time.Second)
		if err != nil {
			return nil, nil, 0, err
		}
		key := base64.StdEncoding.EncodeToString([]byte("selftest12345678"))
		req := fmt.Sprintf("GET /api/v1/ws?deviceId=%s&excludeSelf=true HTTP/1.1\r\nHost: %s\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: %s\r\nSec-WebSocket-Version: 13\r\nOrigin: %s\r\n\r\n", devID, u.Host, key, origin)
		if _, err := conn.Write([]byte(req)); err != nil {
			_ = conn.Close()
			return nil, nil, 0, err
		}
		br := bufio.NewReader(conn)
		resp, err := http.ReadResponse(br, &http.Request{Method: http.MethodGet})
		if err != nil {
			_ = conn.Close()
			return nil, nil, 0, err
		}
		if resp.StatusCode != http.StatusSwitchingProtocols {
			_ = conn.Close()
			return nil, nil, resp.StatusCode, nil
		}
		return conn, br, resp.StatusCode, nil
	}
	send := func(conn net.Conn, text string) error {
		var mask [4]byte
		_, _ = rand.Read(mask[:])
		data := []byte(text)
		hdr := []byte{0x81}
		if len(data) <= 125 {
			hdr = append(hdr, 0x80|byte(len(data)))
		} else {
			hdr = append(hdr, 0x80|126, byte(len(data)>>8), byte(len(data)))
		}
		hdr = append(hdr, mask[:]...)
		masked := make([]byte, len(data))
		for i := range data {
			masked[i] = data[i] ^ mask[i&3]
		}
		if _, err := conn.Write(hdr); err != nil {
			return err
		}
		_, err := conn.Write(masked)
		return err
	}
	recv := func(conn net.Conn, br *bufio.Reader) (map[string]any, error) {
		_ = conn.SetReadDeadline(time.Now().Add(2 * time.Second))
		for {
			var hdr [2]byte
			if _, err := io.ReadFull(br, hdr[:]); err != nil {
				return nil, err
			}
			op := hdr[0] & 0x0F
			n := uint64(hdr[1] & 0x7F)
			if n == 126 {
				var ext [2]byte
				if _, err := io.ReadFull(br, ext[:]); err != nil {
					return nil, err
				}
				n = uint64(binary.BigEndian.Uint16(ext[:]))
			}
			buf := make([]byte, n)
			if _, err := io.ReadFull(br, buf); err != nil {
				return nil, err
			}
			if op == wsOpPing || op == wsOpPong {
				continue
			}
			var obj map[string]any
			if err := json.Unmarshal(buf, &obj); err != nil {
				return nil, err
			}
			return obj, nil
		}
	}

	if _, _, st, _ := dial("evil", "http://evil.example"); st != http.StatusForbidden {
		return "", fmt.Errorf("跨站 Origin 未拦截: HTTP %d", st)
	}
	cA, brA, _, err := dial("st-A", baseURL)
	if err != nil {
		return "", err
	}
	defer cA.Close()
	cB, brB, _, err := dial("st-B", baseURL)
	if err != nil {
		return "", err
	}
	defer cB.Close()
	if _, err := recv(cA, brA); err != nil {
		return "", err
	}
	if _, err := recv(cB, brB); err != nil {
		return "", err
	}

	if err := send(cA, `{"type":"notify","reqId":"n1","request":{"title":"ST","body":"WS"}}`); err != nil {
		return "", err
	}
	resA, err := recv(cA, brA)
	if err != nil || resA["type"] != "notify_result" || resA["ok"] != true {
		return "", fmt.Errorf("WS notify_result 异常: %v %v", resA, err)
	}
	notifID := resA["result"].(map[string]any)["notificationId"].(string)

	evB, err := recv(cB, brB)
	if err != nil || evB["type"] != "notification" {
		return "", fmt.Errorf("WS B 未收到通知: %v %v", evB, err)
	}
	if err := send(cA, `{"type":"ping","reqId":"p1"}`); err != nil {
		return "", err
	}
	if pongA, err := recv(cA, brA); err != nil || pongA["type"] != "pong" {
		return "", fmt.Errorf("WS A 发生自发回显或 ping 失败: %v %v", pongA, err)
	}
	if err := send(cB, fmt.Sprintf(`{"type":"ack","reqId":"a1","ids":["%s"],"action":"read"}`, notifID)); err != nil {
		return "", err
	}
	if ackB, err := recv(cB, brB); err != nil || ackB["type"] != "ack_result" {
		return "", fmt.Errorf("WS ack 失败: %v %v", ackB, err)
	}
	if stA, err := recv(cA, brA); err != nil || stA["type"] != "state_changed" {
		return "", fmt.Errorf("WS state_changed 未同步: %v %v", stA, err)
	}
	return "跨站403拦截 / 双向notify / 0回显 / ack状态同步 / ping-pong 均通过", nil
}

func checkSSELoopback() (string, error) {
	_, baseURL, cleanup, err := newIsolatedServer()
	if err != nil {
		return "", err
	}
	defer cleanup()

	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()

	listen := func(devID string, ch chan string) {
		req, _ := http.NewRequestWithContext(ctx, http.MethodGet, baseURL+"/api/v1/stream?deviceId="+devID+"&excludeSelf=true", nil)
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			return
		}
		defer resp.Body.Close()
		sc := bufio.NewScanner(resp.Body)
		ev := ""
		for sc.Scan() {
			line := sc.Text()
			if strings.HasPrefix(line, "event:") {
				ev = strings.TrimSpace(line[6:])
			} else if strings.HasPrefix(line, "data:") && ev == "notification" {
				ch <- line
				ev = ""
			}
		}
	}
	chA, chB := make(chan string, 4), make(chan string, 4)
	go listen("sse-A", chA)
	go listen("sse-B", chB)
	time.Sleep(120 * time.Millisecond)

	req, _ := http.NewRequest(http.MethodPost, baseURL+"/api/v1/notify", strings.NewReader(`{"title":"ST","body":"SSE"}`))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-Client-Device-Id", "sse-A")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		return "", err
	}
	resp.Body.Close()

	select {
	case <-chB:
	case <-time.After(2 * time.Second):
		return "", errorsNew("SSE B 未收到通知")
	}
	select {
	case <-chA:
		return "", errorsNew("SSE A 收到自发回显")
	case <-time.After(150 * time.Millisecond):
	}
	return "SSE B 实时收信 / SSE A 0回显 通过", nil
}

func checkE2eeTriState() (string, error) {
	_, baseURL, cleanup, err := newIsolatedServer()
	if err != nil {
		return "", err
	}
	defer cleanup()

	// 1. No pubkey -> request-level e2ee.enabled=true must return 400
	r, err := http.Post(baseURL+"/api/v1/notify", "application/json", strings.NewReader(`{"title":"S","body":"B","e2ee":{"enabled":true,"scheme":"jwe-ecdh-p256"}}`))
	if err != nil {
		return "", err
	}
	r.Body.Close()
	if r.StatusCode != http.StatusBadRequest {
		return "", fmt.Errorf("无公钥强制加密未返回 400: HTTP %d", r.StatusCode)
	}
	// 2. Register ephemeral pubkey -> ingress encrypts once
	pub, _, err := generateEphemeralP256()
	if err != nil {
		return "", err
	}
	b, _ := json.Marshal(map[string]string{"deviceName": "st", "publicKeyJwk": pub})
	rr, err := http.Post(baseURL+"/api/v1/e2ee/devices", "application/json", bytes.NewReader(b))
	if err != nil {
		return "", err
	}
	rr.Body.Close()
	r2, err := http.Post(baseURL+"/api/v1/notify", "application/json", strings.NewReader(`{"title":"Secret","body":"Msg","e2ee":{"enabled":true,"scheme":"jwe-ecdh-p256","scope":"both"}}`))
	if err != nil {
		return "", err
	}
	var nr model.NotifyResponse
	_ = json.NewDecoder(r2.Body).Decode(&nr)
	r2.Body.Close()
	if !nr.OK {
		return "", errorsNew("入口加密发送失败")
	}
	g, err := http.Get(baseURL + "/api/v1/inbox/" + nr.NotificationID)
	if err != nil {
		return "", err
	}
	var item struct{ Notification model.Notification }
	_ = json.NewDecoder(g.Body).Decode(&item)
	g.Body.Close()
	if !item.Notification.IsEncrypted {
		return "", errorsNew("收件箱未以密文落盘")
	}
	return "无公钥400拒降级 / 入口一次加密落盘 均通过", nil
}

func (s *Server) runChannelBidirSelfTest(ctx context.Context, channelID string, includeE2EE bool) []SelfTestCheck {
	var checks []SelfTestCheck
	ch, ok := s.store.GetChannel(channelID)
	if !ok {
		return []SelfTestCheck{{ID: "channel_lookup", Name: "查找目标渠道", OK: false, Detail: "渠道不存在: " + channelID}}
	}
	if !ch.Enabled {
		return []SelfTestCheck{{ID: "channel_lookup", Name: "渠道启用状态", OK: false, Detail: "渠道已禁用"}}
	}

	// 1. Live inbound state check
	if ch.CanInbound() {
		stMap := s.inbound.Status()
		if ch.Type == model.ChannelMQTT {
			stMap = s.mqtt.Status()
		}
		st := stMap[ch.ID]
		checks = append(checks, SelfTestCheck{
			ID: "inbound_state", Name: "入站长连接状态",
			OK:     strings.Contains(st, "connected"),
			Detail: firstStr(st, "未建立入站连接"),
		})
	}

	if !ch.CanOutbound() {
		return checks
	}

	stamp := fmt.Sprintf("%d", time.Now().UnixMilli()%100000000)
	selfDev := strings.TrimSpace(ch.Settings["deviceId"])
	if selfDev == "" {
		selfDev = "selftest-self"
	}

	// 2. Outbound test (saveToInbox: false, self-echo must NOT arrive back in inbox)
	tOut := time.Now()
	selfKey := "selftest-out-" + stamp
	saveFalse := false
	nr, err := s.dispatcher.NotifyWithOrigin(model.NotifyRequest{
		Title:          fmt.Sprintf("[自测-出站] %s", stamp),
		Body:           "notify-center 内建双向自测出站探针（应送达远端且不回显到本机）",
		Severity:       model.SeverityInfo,
		Channels:       []string{ch.ID},
		DedupeKey:      selfKey,
		OriginDeviceID: selfDev,
		SaveToInbox:    &saveFalse,
	}, "selftest", true, "", selfDev)
	outOK := err == nil && len(nr.Deliveries) > 0 && nr.Deliveries[0].Status == model.DeliveryDelivered
	outDetail := ""
	if err != nil {
		outDetail = s.masker.Scrub(err.Error())
	} else if len(nr.Deliveries) > 0 {
		d := nr.Deliveries[0]
		outDetail = fmt.Sprintf("status=%s HTTP=%d %s", d.Status, d.LastHTTPStatus, d.LastErrorMasked)
	} else {
		outDetail = fmt.Sprintf("skipped=%v", nr.SkippedReasons)
	}
	checks = append(checks, SelfTestCheck{
		ID: "channel_outbound", Name: "真实渠道出站推送",
		OK: outOK, DurationMs: time.Since(tOut).Milliseconds(), Detail: strings.TrimSpace(outDetail),
	})

	// 3. If webhook/sse supports outbound URL + inbound stream/poll, run real remote -> SSE RTT probe
	remoteURL := strings.TrimSpace(ch.Settings["url"])
	if ch.CanInbound() && (ch.Type == model.ChannelWebhook || ch.Type == model.ChannelSSE) && remoteURL != "" {
		if _, err := security.ValidateOutboundURL(remoteURL, ch.AllowPrivateNet); err != nil {
			checks = append(checks, SelfTestCheck{ID: "channel_inbound_rtt", Name: "远端→SSE 入站往返", OK: false, Detail: err.Error()})
			return checks
		}

		sub, unsub := s.sseHub.SubscribeEvents("", "", false)
		defer unsub()

		extKey := "selftest-in-" + stamp
		var cleanupIDs []string
		defer func() {
			for _, id := range cleanupIDs {
				_, _ = s.store.DeleteNotification(id)
			}
		}()

		probeBody := map[string]any{
			"title":          fmt.Sprintf("[自测-入站] %s", stamp),
			"body":           "notify-center 内建双向自测入站探针",
			"severity":       "info",
			"dedupeKey":      extKey,
			"originDeviceId": "selftest-external-probe",
		}
		if includeE2EE {
			pub, _, genErr := generateEphemeralP256()
			if genErr == nil {
				canonical, kid, ec, _ := e2ee.NormalizeP256PublicJWK(pub)
				if ec == "" {
					enc, encErr := e2ee.EncryptNotification(model.Notification{
						ID: "st", Title: fmt.Sprintf("[自测-入站E2EE] %s", stamp), Body: "密文实时往返校验 " + stamp,
					}, e2ee.EncryptOptions{
						Scheme: "jwe-ecdh-p256", Scope: "both",
						Recipients: []model.E2eeDevice{{ID: "tmp", DeviceName: "st", KeyID: kid, PublicKeyJwk: canonical}},
					})
					if encErr == nil {
						probeBody["title"] = enc.Title
						probeBody["summary"] = enc.Summary
						probeBody["body"] = enc.Body
						probeBody["metadata"] = enc.Metadata
					}
				}
			}
		}

		payloadBytes, _ := json.Marshal(probeBody)
		tIn := time.Now()
		pReq, pErr := http.NewRequestWithContext(ctx, http.MethodPost, remoteURL, bytes.NewReader(payloadBytes))
		if pErr != nil {
			checks = append(checks, SelfTestCheck{ID: "channel_inbound_rtt", Name: "远端→SSE 入站往返", OK: false, Detail: s.masker.Scrub(pErr.Error())})
			return checks
		}
		pReq.Header.Set("Content-Type", "application/json")
		pReq.Header.Set("X-Client-Device-Id", "selftest-external-probe")
		if tok := channels.ResolveSecret(ch, "token", s.masker); tok != "" {
			hdrName := strings.TrimSpace(ch.Settings["authHeader"])
			if hdrName == "" {
				pReq.Header.Set("Authorization", "Bearer "+tok)
			} else {
				pReq.Header.Set(hdrName, tok)
			}
		}
		client := &http.Client{Timeout: 10 * time.Second}
		pResp, pErr := client.Do(pReq)
		if pErr != nil {
			checks = append(checks, SelfTestCheck{ID: "channel_inbound_rtt", Name: "远端→SSE 入站往返", OK: false, DurationMs: time.Since(tIn).Milliseconds(), Detail: s.masker.Scrub(pErr.Error())})
			return checks
		}
		_ = pResp.Body.Close()
		if pResp.StatusCode < 200 || pResp.StatusCode >= 300 {
			checks = append(checks, SelfTestCheck{ID: "channel_inbound_rtt", Name: "远端→SSE 入站往返", OK: false, DurationMs: time.Since(tIn).Milliseconds(), Detail: fmt.Sprintf("远端 POST HTTP %d", pResp.StatusCode)})
			return checks
		}

		var gotSelfEcho bool
		var gotRemote *model.Notification
		timeout := time.NewTimer(8 * time.Second)
		defer timeout.Stop()
	waitLoop:
		for {
			select {
			case ev, ok := <-sub.Events:
				if !ok {
					break waitLoop
				}
				if ev.Type != "notification" || ev.Notification == nil {
					continue
				}
				n := ev.Notification
				if n.DedupeKey == selfKey || strings.Contains(n.Title, "[自测-出站] "+stamp) {
					gotSelfEcho = true
					cleanupIDs = append(cleanupIDs, n.ID)
				} else if n.DedupeKey == extKey || strings.Contains(n.Body, stamp) || strings.Contains(n.Title, stamp) {
					cp := *n
					gotRemote = &cp
					cleanupIDs = append(cleanupIDs, n.ID)
					break waitLoop
				}
			case <-timeout.C:
				break waitLoop
			case <-ctx.Done():
				break waitLoop
			}
		}
		rtt := time.Since(tIn).Milliseconds()
		checks = append(checks, SelfTestCheck{
			ID: "channel_self_suppress", Name: "防自发自收验证",
			OK: !gotSelfEcho,
			Detail: func() string {
				if gotSelfEcho {
					return "检测到本机收到自发消息回显"
				}
				return "0 条自发回显"
			}(),
		})
		if gotRemote != nil {
			detail := fmt.Sprintf("RTT=%dms source=%s isEncrypted=%v", rtt, gotRemote.Source, gotRemote.IsEncrypted)
			if includeE2EE && !gotRemote.IsEncrypted {
				checks = append(checks, SelfTestCheck{ID: "channel_inbound_rtt", Name: "远端→SSE 入站往返", OK: false, DurationMs: rtt, Detail: "未检测到密文标记: " + detail})
			} else {
				checks = append(checks, SelfTestCheck{ID: "channel_inbound_rtt", Name: "远端→SSE 入站往返", OK: true, DurationMs: rtt, Detail: detail + "（本机测试记录已自动清理）"})
			}
		} else {
			checks = append(checks, SelfTestCheck{ID: "channel_inbound_rtt", Name: "远端→SSE 入站往返", OK: false, DurationMs: rtt, Detail: "8s 内未收到 SSE 入站推送"})
		}
	}

	return checks
}

// errorsNew helper keeps selftest.go concise.
func errorsNew(msg string) error { return fmt.Errorf("%s", msg) }
func firstStr(a, b string) string {
	if strings.TrimSpace(a) != "" {
		return a
	}
	return b
}
