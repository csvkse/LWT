package server

import (
	"bufio"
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
	"net/http/httptest"
	"net/url"
	"strings"
	"sync"
	"testing"
	"time"

	"linuxwebtool.local/notify-center/internal/e2ee"
	"linuxwebtool.local/notify-center/internal/model"
)

func generateTestP256JWK(t *testing.T) (pubJSON, privJSON string, xB64, yB64 string) {
	t.Helper()
	priv, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	xb := make([]byte, 32)
	yb := make([]byte, 32)
	db := make([]byte, 32)
	priv.PublicKey.X.FillBytes(xb)
	priv.PublicKey.Y.FillBytes(yb)
	priv.D.FillBytes(db)
	xB64 = base64.RawURLEncoding.EncodeToString(xb)
	yB64 = base64.RawURLEncoding.EncodeToString(yb)
	dB64 := base64.RawURLEncoding.EncodeToString(db)

	pubBytes, _ := json.Marshal(map[string]string{"kty": "EC", "crv": "P-256", "x": xB64, "y": yB64})
	privBytes, _ := json.Marshal(map[string]string{"kty": "EC", "crv": "P-256", "x": xB64, "y": yB64, "d": dB64})
	return string(pubBytes), string(privBytes), xB64, yB64
}

func TestE2ee_Schemes_DeviceDirectory_And_PrivateKeyRejection(t *testing.T) {
	srv, err := New(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	// 1. Schemes catalog
	resp, err := http.Get(ts.URL + "/api/v1/e2ee/schemes")
	if err != nil {
		t.Fatal(err)
	}
	var schemesRes struct {
		Items []model.E2eeScheme `json:"items"`
	}
	_ = json.NewDecoder(resp.Body).Decode(&schemesRes)
	resp.Body.Close()
	if len(schemesRes.Items) != 3 {
		t.Fatalf("expected 3 pure RFC 7516 JWE schemes, got %d: %+v", len(schemesRes.Items), schemesRes.Items)
	}
	for _, s := range schemesRes.Items {
		if s.ID == "jwe-pbes2" && !strings.Contains(s.DisplayName, "100,000") {
			t.Fatalf("expected jwe-pbes2 display name to mention 100,000 iterations, got %q", s.DisplayName)
		}
	}

	pubJWK, privJWK, _, _ := generateTestP256JWK(t)

	// 2. Uploading private JWK must be rejected with 400 private_key_forbidden
	badBody, _ := json.Marshal(map[string]string{"deviceName": "bad-dev", "publicKeyJwk": privJWK})
	resp, err = http.Post(ts.URL+"/api/v1/e2ee/devices", "application/json", strings.NewReader(string(badBody)))
	if err != nil {
		t.Fatal(err)
	}
	var badRes struct {
		OK   bool   `json:"ok"`
		Code string `json:"code"`
	}
	_ = json.NewDecoder(resp.Body).Decode(&badRes)
	resp.Body.Close()
	if resp.StatusCode != http.StatusBadRequest || badRes.Code != "private_key_forbidden" {
		t.Fatalf("expected 400 private_key_forbidden, got %d %+v", resp.StatusCode, badRes)
	}

	// 3. Uploading public JWK succeeds and computes RFC 7638 kid
	goodBody, _ := json.Marshal(map[string]string{"deviceName": "pixel-9", "publicKeyJwk": pubJWK})
	resp, err = http.Post(ts.URL+"/api/v1/e2ee/devices", "application/json", strings.NewReader(string(goodBody)))
	if err != nil {
		t.Fatal(err)
	}
	var goodRes struct {
		OK     bool             `json:"ok"`
		Device model.E2eeDevice `json:"device"`
	}
	_ = json.NewDecoder(resp.Body).Decode(&goodRes)
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK || !goodRes.OK || len(goodRes.Device.KeyID) != 16 {
		t.Fatalf("unexpected register response: %d %+v", resp.StatusCode, goodRes)
	}

	// 4. List returns active device; revoke hides it
	resp, _ = http.Get(ts.URL + "/api/v1/e2ee/devices")
	var listRes struct {
		Items []model.E2eeDevice `json:"items"`
	}
	_ = json.NewDecoder(resp.Body).Decode(&listRes)
	resp.Body.Close()
	if len(listRes.Items) != 1 || listRes.Items[0].KeyID != goodRes.Device.KeyID {
		t.Fatalf("unexpected devices list: %+v", listRes)
	}

	delReq, _ := http.NewRequest(http.MethodDelete, ts.URL+"/api/v1/e2ee/devices/"+goodRes.Device.ID, nil)
	delResp, _ := http.DefaultClient.Do(delReq)
	delResp.Body.Close()
	if delResp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 on revoke, got %d", delResp.StatusCode)
	}
	resp, _ = http.Get(ts.URL + "/api/v1/e2ee/devices")
	_ = json.NewDecoder(resp.Body).Decode(&listRes)
	resp.Body.Close()
	if len(listRes.Items) != 0 {
		t.Fatalf("expected 0 active devices after revoke, got %d", len(listRes.Items))
	}
}

func TestE2ee_SummaryProtection_SearchSkip_And_WeComNoTruncation(t *testing.T) {
	var wecomPayload string
	mockWeCom := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		wecomPayload = string(b)
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"errcode":0,"errmsg":"ok"}`))
	}))
	defer mockWeCom.Close()

	srv, err := New(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	srv.Start()
	defer srv.Stop()
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	// Add WeCom channel pointing to mock server
	chReq, _ := http.NewRequest(http.MethodPut, ts.URL+"/api/v1/channels/wc-test", strings.NewReader(`{
		"type":"wecom","name":"WC","allowPrivateNet":true,"settings":{"url":"`+mockWeCom.URL+`"}
	}`))
	chReq.Header.Set("Content-Type", "application/json")
	chResp, _ := http.DefaultClient.Do(chReq)
	chResp.Body.Close()

	// Construct fake JWE Compact > 2500 bytes
	hdr := base64.RawURLEncoding.EncodeToString([]byte(`{"alg":"ECDH-ES+A256KW","enc":"A256GCM","kid":"testkid123456789"}`))
	cipher := hdr + ".ek." + strings.Repeat("Z", 2600) + ".iv.tag"

	bodyJSON, _ := json.Marshal(map[string]any{
		"title":    e2ee.DefaultEncryptedTitle,
		"summary":  cipher[:120] + "...", // 模拟旧客户端误截断密文到 summary
		"body":     cipher,
		"channels": []string{"wc-test"},
	})
	resp, err := http.Post(ts.URL+"/api/v1/notify?wait=true", "application/json", strings.NewReader(string(bodyJSON)))
	if err != nil {
		t.Fatal(err)
	}
	var notifyRes model.NotifyResponse
	_ = json.NewDecoder(resp.Body).Decode(&notifyRes)
	resp.Body.Close()
	if !notifyRes.OK {
		t.Fatalf("notify failed: %+v", notifyRes)
	}

	// Verify inbox summary sanitized & encryption metadata computed
	itemResp, _ := http.Get(ts.URL + "/api/v1/inbox/" + notifyRes.NotificationID)
	var itemRes struct {
		Notification model.Notification `json:"notification"`
	}
	_ = json.NewDecoder(itemResp.Body).Decode(&itemRes)
	itemResp.Body.Close()
	n := itemRes.Notification
	if !n.IsEncrypted || n.E2eeScheme != "ECDH-ES+A256KW" || n.E2eeFormat != "jwe-compact" || n.E2eeKid != "testkid123456789" {
		t.Fatalf("unexpected encryption metadata: %+v", n)
	}
	if n.Summary != e2ee.DefaultEncryptedSummary {
		t.Fatalf("expected sanitized summary, got %q", n.Summary)
	}

	// Search must NOT match ciphertext fragment
	searchResp, _ := http.Get(ts.URL + "/api/v1/inbox?q=ZZZZZZZZ")
	var searchRes model.InboxResponse
	_ = json.NewDecoder(searchResp.Body).Decode(&searchRes)
	searchResp.Body.Close()
	if len(searchRes.Items) != 0 {
		t.Fatalf("expected ciphertext search to return 0 items, got %d", len(searchRes.Items))
	}

	// WeCom must NOT contain truncated ciphertext, should contain safe placeholder + notification ID
	if strings.Contains(wecomPayload, "ZZZZZZZZZZ") {
		t.Fatalf("WeCom payload leaked truncated ciphertext: %s", wecomPayload)
	}
	if !strings.Contains(wecomPayload, notifyRes.NotificationID) || !strings.Contains(wecomPayload, "加密通知") {
		t.Fatalf("expected safe WeCom reminder containing notification ID, got: %s", wecomPayload)
	}

	// Unknown future scheme via metadata / age prefix must be accepted without error
	fut := e2ee.Inspect("opaque-future-cipher", map[string]any{"e2ee": map[string]any{"scheme": "future-quantum-alg"}})
	if !fut.IsEncrypted || fut.Scheme != "future-quantum-alg" {
		t.Fatalf("expected future metadata scheme detection, got %+v", fut)
	}
	ageInfo := e2ee.Inspect("age-encryption.org/v1\n-> X25519 abc", nil)
	if !ageInfo.IsEncrypted || ageInfo.Scheme != "age" {
		t.Fatalf("expected age prefix detection, got %+v", ageInfo)
	}
	// Legacy MTE2E v1 prefix must no longer be recognized as encrypted
	if leg := e2ee.Inspect("MTE2E:v1:aes256gcm:salt:nonce:tag:ct", nil); leg.IsEncrypted {
		t.Fatalf("expected legacy MTE2E prefix not to be recognized after JWE-only migration, got %+v", leg)
	}
}

func TestMQTT_Incoming_Dedupe_And_Metadata(t *testing.T) {
	srv, err := New(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	// Send notification via HTTP with dedupeKey
	resp, _ := http.Post(ts.URL+"/api/v1/notify", "application/json", strings.NewReader(`{"title":"Orig","body":"hello","dedupeKey":"mqtt-loop-1"}`))
	resp.Body.Close()

	// Same dedupeKey echoed back from MQTT should be ignored
	srv.handleIncomingMQTT("mq1", "lwt/in", []byte(`{"title":"Orig","body":"hello","dedupeKey":"mqtt-loop-1","originDeviceId":"dev-x"}`))

	// New dedupeKey with metadata.e2ee should be stored and recognized
	srv.handleIncomingMQTT("mq1", "lwt/in", []byte(`{"title":"Enc","body":"opaque-custom-envelope","dedupeKey":"mqtt-in-2","originDeviceId":"phone-1","metadata":{"e2ee":{"scheme":"custom-future-v3"}}}`))

	inboxResp, _ := http.Get(ts.URL + "/api/v1/inbox")
	var inbox model.InboxResponse
	_ = json.NewDecoder(inboxResp.Body).Decode(&inbox)
	inboxResp.Body.Close()
	if len(inbox.Items) != 2 {
		t.Fatalf("expected exactly 2 items (loopback suppressed), got %d", len(inbox.Items))
	}
	if !inbox.Items[0].IsEncrypted || inbox.Items[0].E2eeScheme != "custom-future-v3" || inbox.Items[0].OriginDeviceID != "phone-1" {
		t.Fatalf("unexpected incoming MQTT item: %+v", inbox.Items[0])
	}
}

type testWSClient struct {
	conn net.Conn
	br   *bufio.Reader
	mu   sync.Mutex
}

func dialTestWS(t *testing.T, serverURL, path, origin string) (*testWSClient, *http.Response, error) {
	t.Helper()
	u, _ := url.Parse(serverURL)
	conn, err := net.Dial("tcp", u.Host)
	if err != nil {
		return nil, nil, err
	}
	key := base64.StdEncoding.EncodeToString([]byte("0123456789abcdef"))
	req := fmt.Sprintf("GET %s HTTP/1.1\r\nHost: %s\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: %s\r\nSec-WebSocket-Version: 13\r\n", path, u.Host, key)
	if origin != "" {
		req += "Origin: " + origin + "\r\n"
	}
	req += "\r\n"
	if _, err := conn.Write([]byte(req)); err != nil {
		conn.Close()
		return nil, nil, err
	}
	br := bufio.NewReader(conn)
	resp, err := http.ReadResponse(br, nil)
	if err != nil {
		conn.Close()
		return nil, nil, err
	}
	if resp.StatusCode != http.StatusSwitchingProtocols {
		conn.Close()
		return nil, resp, fmt.Errorf("status %d", resp.StatusCode)
	}
	return &testWSClient{conn: conn, br: br}, resp, nil
}

func (c *testWSClient) sendText(payload string) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	data := []byte(payload)
	var mask [4]byte
	_, _ = rand.Read(mask[:])
	hdr := []byte{0x81}
	n := len(data)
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
	for i := range data {
		masked[i] = data[i] ^ mask[i&3]
	}
	if _, err := c.conn.Write(hdr); err != nil {
		return err
	}
	_, err := c.conn.Write(masked)
	return err
}

func (c *testWSClient) readJSON(timeout time.Duration) (map[string]any, error) {
	_ = c.conn.SetReadDeadline(time.Now().Add(timeout))
	for {
		var hdr [2]byte
		if _, err := io.ReadFull(c.br, hdr[:]); err != nil {
			return nil, err
		}
		op := hdr[0] & 0x0F
		length := uint64(hdr[1] & 0x7F)
		if length == 126 {
			var ext [2]byte
			if _, err := io.ReadFull(c.br, ext[:]); err != nil {
				return nil, err
			}
			length = uint64(binary.BigEndian.Uint16(ext[:]))
		} else if length == 127 {
			var ext [8]byte
			if _, err := io.ReadFull(c.br, ext[:]); err != nil {
				return nil, err
			}
			length = binary.BigEndian.Uint64(ext[:])
		}
		buf := make([]byte, length)
		if _, err := io.ReadFull(c.br, buf); err != nil {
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

func TestWebSocket_Bidirectional_And_SelfSuppression(t *testing.T) {
	srv, err := New(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	srv.Start()
	defer srv.Stop()
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	// Cross-origin must be rejected with 403
	_, badResp, err := dialTestWS(t, ts.URL, "/api/v1/ws?deviceId=evil", "http://evil.example")
	if err == nil || badResp == nil || badResp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for cross-origin WS, got resp=%v err=%v", badResp, err)
	}

	// Same-origin connections A (sender) and B (receiver)
	wsA, _, err := dialTestWS(t, ts.URL, "/api/v1/ws?deviceId=devA&excludeSelf=true", ts.URL)
	if err != nil {
		t.Fatalf("dial wsA failed: %v", err)
	}
	defer wsA.conn.Close()
	wsB, _, err := dialTestWS(t, ts.URL, "/api/v1/ws?deviceId=devB&excludeSelf=true", ts.URL)
	if err != nil {
		t.Fatalf("dial wsB failed: %v", err)
	}
	defer wsB.conn.Close()

	readyA, err := wsA.readJSON(2 * time.Second)
	if err != nil || readyA["type"] != "ready" {
		t.Fatalf("expected ready on wsA, got %v %v", readyA, err)
	}
	readyB, err := wsB.readJSON(2 * time.Second)
	if err != nil || readyB["type"] != "ready" {
		t.Fatalf("expected ready on wsB, got %v %v", readyB, err)
	}

	// A sends RFC 7516 JWE encrypted notification over WS
	wsJweHdr := base64.RawURLEncoding.EncodeToString([]byte(`{"alg":"PBES2-HS512+A256KW","enc":"A256GCM","p2c":100000,"p2s":"c2FsdDEyMzQ1Njc4OTBhYg"}`))
	wsJweBody := wsJweHdr + ".ek.iv.ct.tag"
	if err := wsA.sendText(fmt.Sprintf(`{"type":"notify","reqId":"n1","request":{"title":"WS Ping","body":"%s","severity":"warn"}}`, wsJweBody)); err != nil {
		t.Fatal(err)
	}
	resA, err := wsA.readJSON(2 * time.Second)
	if err != nil || resA["type"] != "notify_result" || resA["ok"] != true {
		t.Fatalf("expected notify_result ok on wsA, got %v %v", resA, err)
	}
	resultMap := resA["result"].(map[string]any)
	notifID := resultMap["notificationId"].(string)

	// B MUST receive notification
	evB, err := wsB.readJSON(2 * time.Second)
	if err != nil || evB["type"] != "notification" {
		t.Fatalf("expected notification event on wsB, got %v %v", evB, err)
	}
	notifObj := evB["notification"].(map[string]any)
	if notifObj["id"] != notifID || notifObj["isEncrypted"] != true || notifObj["originDeviceId"] != "devA" {
		t.Fatalf("unexpected notification on wsB: %+v", notifObj)
	}

	// A sends ping and should receive pong (NOT its own notification echo)
	if err := wsA.sendText(`{"type":"ping","reqId":"p1"}`); err != nil {
		t.Fatal(err)
	}
	pongA, err := wsA.readJSON(2 * time.Second)
	if err != nil || pongA["type"] != "pong" {
		t.Fatalf("expected pong (no self-echo notification) on wsA, got %v %v", pongA, err)
	}

	// B acks notification as read -> A receives state_changed
	if err := wsB.sendText(fmt.Sprintf(`{"type":"ack","reqId":"a1","ids":["%s"],"action":"read"}`, notifID)); err != nil {
		t.Fatal(err)
	}
	ackB, err := wsB.readJSON(2 * time.Second)
	if err != nil || ackB["type"] != "ack_result" || ackB["updated"] != float64(1) {
		t.Fatalf("expected ack_result on wsB, got %v %v", ackB, err)
	}
	stateA, err := wsA.readJSON(2 * time.Second)
	if err != nil || stateA["type"] != "state_changed" || stateA["action"] != "read" {
		t.Fatalf("expected state_changed on wsA, got %v %v", stateA, err)
	}
}
