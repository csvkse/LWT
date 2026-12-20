package server

import (
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"linuxwebtool.local/notify-center/internal/e2ee"
	"linuxwebtool.local/notify-center/internal/model"
)

func TestChannel_Direction_Validation_And_SkipInboundOnly(t *testing.T) {
	srv, err := New(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	srv.Start()
	defer srv.Stop()
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	// http-poll cannot be outbound
	req, _ := http.NewRequest(http.MethodPut, ts.URL+"/api/v1/channels/bad-poll", strings.NewReader(`{"type":"http-poll","direction":"outbound","allowPrivateNet":true,"settings":{"url":"http://127.0.0.1:9999/s"}}`))
	req.Header.Set("Content-Type", "application/json")
	resp, _ := http.DefaultClient.Do(req)
	resp.Body.Close()
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("expected 400 for http-poll outbound, got %d", resp.StatusCode)
	}

	// pushplus cannot be inbound
	req2, _ := http.NewRequest(http.MethodPut, ts.URL+"/api/v1/channels/bad-pp", strings.NewReader(`{"type":"pushplus","direction":"inbound","allowPrivateNet":true,"settings":{"url":"http://127.0.0.1:9999/w"}}`))
	req2.Header.Set("Content-Type", "application/json")
	resp2, _ := http.DefaultClient.Do(req2)
	resp2.Body.Close()
	if resp2.StatusCode != http.StatusBadRequest {
		t.Fatalf("expected 400 for pushplus inbound, got %d", resp2.StatusCode)
	}

	// valid sse inbound channel (empty url so no dial error)
	req3, _ := http.NewRequest(http.MethodPut, ts.URL+"/api/v1/channels/in-sse", strings.NewReader(`{"type":"sse","name":"InSSE","enabled":true}`))
	req3.Header.Set("Content-Type", "application/json")
	resp3, _ := http.DefaultClient.Do(req3)
	var saved struct {
		OK      bool                `json:"ok"`
		Channel model.ChannelConfig `json:"channel"`
	}
	_ = json.NewDecoder(resp3.Body).Decode(&saved)
	resp3.Body.Close()
	if resp3.StatusCode != http.StatusOK || saved.Channel.Direction != model.DirectionInbound {
		t.Fatalf("expected sse default direction=inbound, got %d %+v", resp3.StatusCode, saved)
	}

	// Notify targeting inbound-only channel should report skippedReasons[in-sse]=inbound_only
	nResp, _ := http.Post(ts.URL+"/api/v1/notify?wait=true", "application/json", strings.NewReader(`{"title":"T","body":"B","channels":["in-sse"]}`))
	var nr model.NotifyResponse
	_ = json.NewDecoder(nResp.Body).Decode(&nr)
	nResp.Body.Close()
	if nr.SkippedReasons["in-sse"] != "inbound_only" {
		t.Fatalf("expected skippedReasons[in-sse]=inbound_only, got %+v", nr.SkippedReasons)
	}
}

func TestChannel_Outbound_GoJose_AutoEncrypt_AllSchemes_And_NoDoubleEncrypt(t *testing.T) {
	var mu sync.Mutex
	captured := map[string]model.Notification{}
	mockWH := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var n model.Notification
		b, _ := io.ReadAll(r.Body)
		_ = json.Unmarshal(b, &n)
		mu.Lock()
		captured[r.URL.Path] = n
		mu.Unlock()
		w.WriteHeader(http.StatusOK)
	}))
	defer mockWH.Close()

	srv, err := New(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	srv.Start()
	defer srv.Stop()
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	// Register 2 P-256 device public keys for multi-recipient test
	pub1, _, _, _ := generateTestP256JWK(t)
	pub2, _, _, _ := generateTestP256JWK(t)
	for i, pub := range []string{pub1, pub2} {
		b, _ := json.Marshal(map[string]string{"deviceName": fmt.Sprintf("dev-%d", i+1), "publicKeyJwk": pub})
		r, _ := http.Post(ts.URL+"/api/v1/e2ee/devices", "application/json", strings.NewReader(string(b)))
		r.Body.Close()
	}

	putCh := func(id, payload string) {
		req, _ := http.NewRequest(http.MethodPut, ts.URL+"/api/v1/channels/"+id, strings.NewReader(payload))
		req.Header.Set("Content-Type", "application/json")
		r, err := http.DefaultClient.Do(req)
		if err != nil || r.StatusCode != http.StatusOK {
			t.Fatalf("put channel %s failed: status=%v err=%v", id, r.StatusCode, err)
		}
		r.Body.Close()
	}

	putCh("wh-ecdh", `{"type":"webhook","allowPrivateNet":true,"settings":{"url":"`+mockWH.URL+`/ecdh","e2eeEnabled":"true","e2eeScheme":"jwe-ecdh-p256","e2eeScope":"both"}}`)
	putCh("wh-pbes2", `{"type":"webhook","allowPrivateNet":true,"settings":{"url":"`+mockWH.URL+`/pbes2","e2eeEnabled":"true","e2eeScheme":"jwe-pbes2","e2eeScope":"body"},"inlineSecrets":{"e2eeKey":"secret-pass-123"}}`)
	putCh("wh-a256kw", `{"type":"webhook","allowPrivateNet":true,"settings":{"url":"`+mockWH.URL+`/a256kw","e2eeEnabled":"true","e2eeScheme":"jwe-a256kw","e2eeScope":"both"},"inlineSecrets":{"e2eeKey":"psk-high-entropy-xyz"}}`)

	// Send plaintext notification -> each channel auto-encrypts independently
	nResp, _ := http.Post(ts.URL+"/api/v1/notify?wait=true", "application/json", strings.NewReader(`{"title":"机密标题","body":"机密正文 42","channels":["wh-ecdh","wh-pbes2","wh-a256kw"]}`))
	var nr model.NotifyResponse
	_ = json.NewDecoder(nResp.Body).Decode(&nr)
	nResp.Body.Close()
	for _, d := range nr.Deliveries {
		if d.Status != model.DeliveryDelivered {
			t.Fatalf("expected delivered for %s, got %+v", d.ChannelID, d)
		}
	}

	mu.Lock()
	ecdhN := captured["/ecdh"]
	pbes2N := captured["/pbes2"]
	a256kwN := captured["/a256kw"]
	mu.Unlock()

	if !ecdhN.IsEncrypted || ecdhN.E2eeFormat != "jwe-json" || ecdhN.Title != e2ee.DefaultEncryptedTitle || !strings.Contains(ecdhN.Body, `"recipients"`) {
		t.Fatalf("expected multi-recipient JWE JSON for wh-ecdh, got %+v", ecdhN)
	}
	if !pbes2N.IsEncrypted || pbes2N.E2eeFormat != "jwe-compact" || pbes2N.Title != "机密标题" || !strings.HasPrefix(pbes2N.Body, "eyJ") {
		t.Fatalf("expected PBES2 JWE compact (body scope) for wh-pbes2, got %+v", pbes2N)
	}
	// Verify PBES2 header uses jose-jwt compatible default p2c=100000 (< 120000)
	if parts := strings.Split(pbes2N.Body, "."); len(parts) == 5 {
		hdrRaw, err := base64.RawURLEncoding.DecodeString(parts[0])
		if err != nil {
			t.Fatalf("decode pbes2 protected header failed: %v", err)
		}
		var hdr struct {
			Alg string `json:"alg"`
			P2C int    `json:"p2c"`
		}
		if err := json.Unmarshal(hdrRaw, &hdr); err != nil || hdr.Alg != "PBES2-HS512+A256KW" || hdr.P2C != 100000 {
			t.Fatalf("expected PBES2 p2c=100000, got %+v", hdr)
		}
		if e2ee.DefaultPBES2Iterations != 100000 || e2ee.MaxPBES2Iterations != 120000 {
			t.Fatalf("unexpected PBES2 constants: default=%d max=%d", e2ee.DefaultPBES2Iterations, e2ee.MaxPBES2Iterations)
		}
	}
	if _, err := e2ee.EncryptNotification(model.Notification{ID: "over", Title: "T", Body: "B"}, e2ee.EncryptOptions{
		Scheme: "jwe-pbes2", Scope: "body", Secret: "s", PBES2Count: e2ee.MaxPBES2Iterations + 1,
	}); err == nil {
		t.Fatalf("expected error when PBES2Count exceeds MaxPBES2Iterations (%d)", e2ee.MaxPBES2Iterations)
	}
	if !a256kwN.IsEncrypted || a256kwN.E2eeFormat != "jwe-compact" || a256kwN.Title != e2ee.DefaultEncryptedTitle || !strings.HasPrefix(a256kwN.Body, "eyJ") {
		t.Fatalf("expected A256KW JWE compact (both scope) for wh-a256kw, got %+v", a256kwN)
	}

	// Already-encrypted RFC 7516 JWE notification must NOT be double-encrypted
	preEnc := a256kwN.Body
	n2Resp, _ := http.Post(ts.URL+"/api/v1/notify?wait=true", "application/json", strings.NewReader(`{"title":"Enc","body":"`+preEnc+`","channels":["wh-a256kw"]}`))
	n2Resp.Body.Close()
	mu.Lock()
	after := captured["/a256kw"]
	mu.Unlock()
	if after.Body != preEnc {
		t.Fatalf("already-encrypted payload was double-encrypted: %q", after.Body)
	}
}

func TestInbound_SSE_HTTPPoll_And_WS_Adapters(t *testing.T) {
	// 1. Mock SSE server
	sseSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		flusher, _ := w.(http.Flusher)
		w.Header().Set("Content-Type", "text/event-stream")
		_, _ = fmt.Fprint(w, "event: ready\ndata: {\"ok\":true}\n\n")
		_, _ = fmt.Fprint(w, "event: notification\ndata: {\"title\":\"FromSSE\",\"body\":\"hello sse\",\"dedupeKey\":\"sse-1\"}\n\n")
		flusher.Flush()
		<-r.Context().Done()
	}))
	defer sseSrv.Close()

	// 2. Mock HTTP-Poll server
	pollSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = fmt.Fprint(w, `{"items":[{"id":"p1","title":"FromPoll","body":"hello poll"}]}`)
	}))
	defer pollSrv.Close()

	// 3. Upstream notify-center acting as WS server
	upstream, err := New(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	upstream.Start()
	defer upstream.Stop()
	upTS := httptest.NewServer(upstream.Handler())
	defer upTS.Close()

	srv, err := New(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	srv.Start()
	defer srv.Stop()
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	putCh := func(id, payload string) {
		req, _ := http.NewRequest(http.MethodPut, ts.URL+"/api/v1/channels/"+id, strings.NewReader(payload))
		req.Header.Set("Content-Type", "application/json")
		r, err := http.DefaultClient.Do(req)
		if err != nil || r.StatusCode != http.StatusOK {
			t.Fatalf("put %s failed: %v", id, err)
		}
		r.Body.Close()
	}

	wsURL := "ws" + strings.TrimPrefix(upTS.URL, "http") + "/api/v1/ws?deviceId=bridge-1&excludeSelf=true"
	putCh("in-sse", `{"type":"sse","direction":"inbound","allowPrivateNet":true,"settings":{"url":"`+sseSrv.URL+`"}}`)
	putCh("in-poll", `{"type":"http-poll","direction":"inbound","allowPrivateNet":true,"settings":{"url":"`+pollSrv.URL+`","pollIntervalSec":"60"}}`)
	putCh("bi-ws", `{"type":"ws","direction":"both","allowPrivateNet":true,"settings":{"url":"`+wsURL+`","deviceId":"bridge-1"}}`)

	// Wait for SSE and Poll messages to arrive
	deadline := time.Now().Add(4 * time.Second)
	var hasSSE, hasPoll, hasWS bool
	for time.Now().Before(deadline) {
		r, _ := http.Get(ts.URL + "/api/v1/inbox")
		var inbox model.InboxResponse
		_ = json.NewDecoder(r.Body).Decode(&inbox)
		r.Body.Close()
		for _, item := range inbox.Items {
			if item.Title == "FromSSE" {
				hasSSE = true
			}
			if item.Title == "FromPoll" {
				hasPoll = true
			}
			if item.Title == "FromUpstreamWS" {
				hasWS = true
			}
		}
		if hasSSE && hasPoll {
			break
		}
		time.Sleep(80 * time.Millisecond)
	}
	if !hasSSE || !hasPoll {
		t.Fatalf("expected SSE & Poll messages, got hasSSE=%v hasPoll=%v", hasSSE, hasPoll)
	}

	// Trigger upstream notification -> should arrive via bi-ws
	_, _ = http.Post(upTS.URL+"/api/v1/notify", "application/json", strings.NewReader(`{"title":"FromUpstreamWS","body":"hello ws"}`))
	// Also test outbound via bi-ws -> should arrive at upstream
	_, _ = http.Post(ts.URL+"/api/v1/notify?wait=true", "application/json", strings.NewReader(`{"title":"ToUpstreamWS","body":"reply ws","channels":["bi-ws"]}`))

	deadline = time.Now().Add(4 * time.Second)
	for time.Now().Before(deadline) && !hasWS {
		r, _ := http.Get(ts.URL + "/api/v1/inbox")
		var inbox model.InboxResponse
		_ = json.NewDecoder(r.Body).Decode(&inbox)
		r.Body.Close()
		for _, item := range inbox.Items {
			if item.Title == "FromUpstreamWS" {
				hasWS = true
			}
		}
		if !hasWS {
			time.Sleep(80 * time.Millisecond)
		}
	}
	if !hasWS {
		t.Fatalf("expected FromUpstreamWS via bi-ws inbound")
	}

	var gotReply bool
	deadline = time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) && !gotReply {
		r, _ := http.Get(upTS.URL + "/api/v1/inbox")
		var inbox model.InboxResponse
		_ = json.NewDecoder(r.Body).Decode(&inbox)
		r.Body.Close()
		for _, item := range inbox.Items {
			if item.Title == "ToUpstreamWS" {
				gotReply = true
			}
		}
		if !gotReply {
			time.Sleep(80 * time.Millisecond)
		}
	}
	if !gotReply {
		t.Fatalf("expected ToUpstreamWS at upstream via bi-ws outbound")
	}
}

func TestNotify_RequestLevel_E2ee_TriState_And_Force(t *testing.T) {
	var mu sync.Mutex
	captured := map[string]model.Notification{}
	mockWH := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var n model.Notification
		b, _ := io.ReadAll(r.Body)
		_ = json.Unmarshal(b, &n)
		mu.Lock()
		captured[r.URL.Path] = n
		mu.Unlock()
		w.WriteHeader(http.StatusOK)
	}))
	defer mockWH.Close()

	srv, err := New(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	srv.Start()
	defer srv.Stop()
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	putCh := func(id, payload string) {
		req, _ := http.NewRequest(http.MethodPut, ts.URL+"/api/v1/channels/"+id, strings.NewReader(payload))
		req.Header.Set("Content-Type", "application/json")
		r, err := http.DefaultClient.Do(req)
		if err != nil || r.StatusCode != http.StatusOK {
			t.Fatalf("put %s failed: %v", id, err)
		}
		r.Body.Close()
	}
	postNotify := func(body string) (int, model.NotifyResponse, string) {
		r, err := http.Post(ts.URL+"/api/v1/notify?wait=true", "application/json", strings.NewReader(body))
		if err != nil {
			t.Fatal(err)
		}
		raw, _ := io.ReadAll(r.Body)
		r.Body.Close()
		var nr model.NotifyResponse
		_ = json.Unmarshal(raw, &nr)
		return r.StatusCode, nr, string(raw)
	}

	putCh("wh-plain", `{"type":"webhook","allowPrivateNet":true,"settings":{"url":"`+mockWH.URL+`/plain"}}`)
	putCh("wh-opt", `{"type":"webhook","allowPrivateNet":true,"settings":{"url":"`+mockWH.URL+`/opt","e2eeEnabled":"true","e2eeForce":"false","e2eeScheme":"jwe-a256kw","e2eeScope":"both"},"inlineSecrets":{"e2eeKey":"ch-psk-1"}}`)
	putCh("wh-force", `{"type":"webhook","allowPrivateNet":true,"settings":{"url":"`+mockWH.URL+`/force","e2eeEnabled":"true","e2eeForce":"true","e2eeScheme":"jwe-a256kw","e2eeScope":"both"},"inlineSecrets":{"e2eeKey":"ch-psk-2"}}`)

	// 1. No public key registered -> request-level jwe-ecdh-p256 must return 400 (never degrade to plaintext!)
	st, _, raw := postNotify(`{"title":"S","body":"B","channels":["wh-plain"],"e2ee":{"enabled":true,"scheme":"jwe-ecdh-p256"}}`)
	if st != http.StatusBadRequest {
		t.Fatalf("expected 400 when no public key exists, got %d %s", st, raw)
	}

	// 2. Register P-256 public key -> request-level jwe-ecdh-p256 encrypts at ingress (inbox is ciphertext!)
	pub, _, _, _ := generateTestP256JWK(t)
	regBody, _ := json.Marshal(map[string]string{"deviceName": "req-dev", "publicKeyJwk": pub})
	rr, _ := http.Post(ts.URL+"/api/v1/e2ee/devices", "application/json", strings.NewReader(string(regBody)))
	rr.Body.Close()

	st, nr, raw := postNotify(`{"title":"SecretTitle","body":"SecretBody","channels":["wh-plain"],"e2ee":{"enabled":true,"scheme":"jwe-ecdh-p256","scope":"both"}}`)
	if st != http.StatusOK || !nr.OK {
		t.Fatalf("expected 200 ok for request-level e2ee, got %d %s", st, raw)
	}
	getR, _ := http.Get(ts.URL + "/api/v1/inbox/" + nr.NotificationID)
	var got struct{ Notification model.Notification }
	_ = json.NewDecoder(getR.Body).Decode(&got)
	getR.Body.Close()
	if !got.Notification.IsEncrypted || got.Notification.Title != e2ee.DefaultEncryptedTitle {
		t.Fatalf("expected inbox to store encrypted notification, got %+v", got.Notification)
	}
	mu.Lock()
	plainOut := captured["/plain"]
	mu.Unlock()
	if plainOut.Body != got.Notification.Body {
		t.Fatalf("expected outbound to reuse ingress ciphertext without double-encrypting")
	}

	// 3. Channel with e2eeForce=false respects request e2ee.enabled=false
	st, _, _ = postNotify(`{"title":"PlainOK","body":"hello plain","channels":["wh-opt"],"e2ee":{"enabled":false}}`)
	if st != http.StatusOK {
		t.Fatalf("expected 200 for opt-out, got %d", st)
	}
	mu.Lock()
	optOut := captured["/opt"]
	mu.Unlock()
	if optOut.IsEncrypted || optOut.Body != "hello plain" {
		t.Fatalf("expected plaintext when e2eeForce=false and enabled=false, got %+v", optOut)
	}

	// 4. Channel with e2eeForce=true blocks request e2ee.enabled=false downgrade!
	st, _, _ = postNotify(`{"title":"MustEnc","body":"top secret","channels":["wh-force"],"e2ee":{"enabled":false}}`)
	if st != http.StatusOK {
		t.Fatalf("expected 200 for forced channel, got %d", st)
	}
	mu.Lock()
	forceOut := captured["/force"]
	mu.Unlock()
	if !forceOut.IsEncrypted || forceOut.Title != e2ee.DefaultEncryptedTitle {
		t.Fatalf("expected e2eeForce=true to block downgrade, got %+v", forceOut)
	}

	// 5. Request-level symmetric without key falls back to channel e2eeKey
	st, _, _ = postNotify(`{"title":"SymReuse","body":"sym body","channels":["wh-plain","wh-opt"],"e2ee":{"enabled":true,"scheme":"jwe-a256kw","scope":"both"}}`)
	if st != http.StatusOK {
		t.Fatalf("expected 200 for sym fallback, got %d", st)
	}
	mu.Lock()
	optSym := captured["/opt"]
	mu.Unlock()
	if !optSym.IsEncrypted || optSym.E2eeScheme != "jwe-a256kw" {
		t.Fatalf("expected wh-opt to encrypt using its channel e2eeKey, got %+v", optSym)
	}

	// 6. Request-level ephemeral key encrypts at ingress and never leaks secret
	st, nr6, raw6 := postNotify(`{"title":"Eph","body":"eph body","channels":["wh-plain"],"e2ee":{"enabled":true,"scheme":"jwe-a256kw","scope":"both","key":"ephemeral-secret-999"}}`)
	if st != http.StatusOK || strings.Contains(raw6, "ephemeral-secret-999") {
		t.Fatalf("unexpected ephemeral key response: %d %s", st, raw6)
	}
	get6, _ := http.Get(ts.URL + "/api/v1/inbox/" + nr6.NotificationID)
	rawGet6, _ := io.ReadAll(get6.Body)
	get6.Body.Close()
	if strings.Contains(string(rawGet6), "ephemeral-secret-999") || strings.Contains(string(rawGet6), "eph body") {
		t.Fatalf("ephemeral secret or plaintext leaked in inbox: %s", string(rawGet6))
	}
}

func TestWebhook_SingleChannel_Bidir_SSE_And_PollFallback_SelfSuppress(t *testing.T) {
	var mu sync.Mutex
	var gotOutbound model.Notification
	var gotClientHeader string
	outSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		mu.Lock()
		_ = json.Unmarshal(b, &gotOutbound)
		gotClientHeader = r.Header.Get("X-Client-Device-Id")
		mu.Unlock()
		w.WriteHeader(http.StatusCreated)
	}))
	defer outSrv.Close()

	// SSE emits one self-echo (must be ignored) and one remote event (must ingest)
	sseSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		flusher, _ := w.(http.Flusher)
		w.Header().Set("Content-Type", "text/event-stream")
		_, _ = fmt.Fprint(w, "event: notification\ndata: {\"title\":\"SelfEcho\",\"body\":\"ignore\",\"originDeviceId\":\"lwt-node-1\"}\n\n")
		_, _ = fmt.Fprint(w, "event: notification\ndata: {\"title\":\"RemoteSSE\",\"body\":\"hello from mobile\",\"originDeviceId\":\"phone-9\"}\n\n")
		flusher.Flush()
		<-r.Context().Done()
	}))
	defer sseSrv.Close()

	// Poll fallback returns historical item (must be silently seeded when seedBaseline=true)
	pollSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = fmt.Fprint(w, `{"items":[{"inboxId":"hist-1","title":"OldHistory","body":"should not spam"}]}`)
	}))
	defer pollSrv.Close()

	srv, err := New(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	srv.Start()
	defer srv.Stop()
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	// 1. Single webhook channel configured with direction=both, url + streamUrl + inboundUrl
	chPayload := fmt.Sprintf(`{
		"type":"webhook","direction":"both","allowPrivateNet":true,
		"settings":{
			"url":"%s","streamUrl":"%s","inboundUrl":"%s",
			"streamEvent":"notification","deviceId":"lwt-node-1","seedBaseline":"true"
		}
	}`, outSrv.URL, sseSrv.URL, pollSrv.URL)
	req, _ := http.NewRequest(http.MethodPut, ts.URL+"/api/v1/channels/bidir-wh", strings.NewReader(chPayload))
	req.Header.Set("Content-Type", "application/json")
	r, _ := http.DefaultClient.Do(req)
	r.Body.Close()

	// 2. Outbound POST works and carries X-Client-Device-Id
	nResp, _ := http.Post(ts.URL+"/api/v1/notify?wait=true", "application/json", strings.NewReader(`{"title":"OutMsg","body":"hello remote","channels":["bidir-wh"]}`))
	nResp.Body.Close()
	mu.Lock()
	outTitle, hdrDev := gotOutbound.Title, gotClientHeader
	mu.Unlock()
	if outTitle != "OutMsg" || hdrDev != "lwt-node-1" {
		t.Fatalf("unexpected outbound: title=%q hdr=%q", outTitle, hdrDev)
	}

	// 3. Inbound receives RemoteSSE, suppresses SelfEcho
	deadline := time.Now().Add(3 * time.Second)
	var gotRemote, gotSelf bool
	for time.Now().Before(deadline) {
		ir, _ := http.Get(ts.URL + "/api/v1/inbox")
		var inbox model.InboxResponse
		_ = json.NewDecoder(ir.Body).Decode(&inbox)
		ir.Body.Close()
		for _, it := range inbox.Items {
			if it.Title == "RemoteSSE" {
				gotRemote = true
			}
			if it.Title == "SelfEcho" {
				gotSelf = true
			}
		}
		if gotRemote {
			break
		}
		time.Sleep(60 * time.Millisecond)
	}
	if !gotRemote || gotSelf {
		t.Fatalf("expected RemoteSSE ingested and SelfEcho suppressed, gotRemote=%v gotSelf=%v", gotRemote, gotSelf)
	}

	// 4. Separate poll channel with seedBaseline=true suppresses initial historical item
	pReq, _ := http.NewRequest(http.MethodPut, ts.URL+"/api/v1/channels/poll-seed", strings.NewReader(fmt.Sprintf(`{
		"type":"http-poll","direction":"inbound","allowPrivateNet":true,
		"settings":{"url":"%s","seedBaseline":"true","pollIntervalSec":"60"}
	}`, pollSrv.URL)))
	pReq.Header.Set("Content-Type", "application/json")
	pr, _ := http.DefaultClient.Do(pReq)
	pr.Body.Close()
	time.Sleep(200 * time.Millisecond)
	ir, _ := http.Get(ts.URL + "/api/v1/inbox")
	var inbox model.InboxResponse
	_ = json.NewDecoder(ir.Body).Decode(&inbox)
	ir.Body.Close()
	for _, it := range inbox.Items {
		if it.Title == "OldHistory" {
			t.Fatalf("seedBaseline=true should have silently skipped OldHistory")
		}
	}
}

