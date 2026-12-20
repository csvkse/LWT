package server

import (
	"bufio"
	"bytes"
	"encoding/binary"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestInbox_PullCursor_Ack_And_Dedupe(t *testing.T) {
	srv, err := New(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	srv.Start()
	defer srv.Stop()

	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	// 1. 连续发送两条带相同 Idempotency-Key 的通知，应只落库 1 条。
	req1, _ := http.NewRequest(http.MethodPost, ts.URL+"/api/v1/notify", strings.NewReader(`{"title":"A","body":"first","severity":"warn","tags":["ops"]}`))
	req1.Header.Set("Content-Type", "application/json")
	req1.Header.Set("Idempotency-Key", "dedupe-123")
	resp1, err := http.DefaultClient.Do(req1)
	if err != nil {
		t.Fatal(err)
	}
	resp1.Body.Close()

	req2, _ := http.NewRequest(http.MethodPost, ts.URL+"/api/v1/notify", strings.NewReader(`{"title":"A","body":"dup","severity":"warn"}`))
	req2.Header.Set("Content-Type", "application/json")
	req2.Header.Set("Idempotency-Key", "dedupe-123")
	resp2, err := http.DefaultClient.Do(req2)
	if err != nil {
		t.Fatal(err)
	}
	var dupBody struct {
		Deduplicated bool `json:"deduplicated"`
	}
	_ = json.NewDecoder(resp2.Body).Decode(&dupBody)
	resp2.Body.Close()
	if !dupBody.Deduplicated {
		t.Fatalf("expected deduplicated=true on second request")
	}

	// 2. 再发两条构造游标翻页。
	for _, title := range []string{"B", "C"} {
		r, _ := http.Post(ts.URL+"/api/v1/notify", "application/json", strings.NewReader(`{"title":"`+title+`","body":"msg"}`))
		r.Body.Close()
		time.Sleep(5 * time.Millisecond)
	}

	// 3. Pull 游标分页（limit=2 -> 2 条 + nextCursor -> 1 条）。
	page1Resp, _ := http.Get(ts.URL + "/api/v1/inbox?limit=2")
	var page1 struct {
		Items       []struct{ ID, Title string } `json:"items"`
		NextCursor  string                       `json:"nextCursor"`
		UnreadCount int                          `json:"unreadCount"`
	}
	_ = json.NewDecoder(page1Resp.Body).Decode(&page1)
	page1Resp.Body.Close()
	if len(page1.Items) != 2 || page1.NextCursor == "" || page1.UnreadCount != 3 {
		t.Fatalf("unexpected page1: %+v", page1)
	}

	page2Resp, _ := http.Get(ts.URL + "/api/v1/inbox?limit=2&cursor=" + page1.NextCursor)
	var page2 struct {
		Items []struct{ ID, Title string } `json:"items"`
	}
	_ = json.NewDecoder(page2Resp.Body).Decode(&page2)
	page2Resp.Body.Close()
	if len(page2.Items) != 1 {
		t.Fatalf("expected 1 item on page2, got %d", len(page2.Items))
	}

	// 4. Ack 已读后 unreadCount 应减为 2。
	ackResp, _ := http.Post(ts.URL+"/api/v1/inbox/ack", "application/json", strings.NewReader(`{"ids":["`+page1.Items[0].ID+`"],"action":"read"}`))
	ackResp.Body.Close()
	afterResp, _ := http.Get(ts.URL + "/api/v1/inbox?unreadOnly=true")
	var after struct {
		UnreadCount int `json:"unreadCount"`
	}
	_ = json.NewDecoder(afterResp.Body).Decode(&after)
	afterResp.Body.Close()
	if after.UnreadCount != 2 {
		t.Fatalf("expected unreadCount=2, got %d", after.UnreadCount)
	}
}

func TestPushPlus_Success_Retry_DeadLetter_Replay_And_Masking(t *testing.T) {
	const secretToken = "pp-super-secret-token-xyz"
	var callCount atomic.Int32
	var forceStatus atomic.Int32
	forceStatus.Store(http.StatusUnauthorized)

	mockPP := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		callCount.Add(1)
		body, _ := io.ReadAll(r.Body)
		if !strings.Contains(string(body), secretToken) {
			t.Errorf("expected pushplus token in POST body")
		}
		st := int(forceStatus.Load())
		w.WriteHeader(st)
		if st == http.StatusOK {
			_, _ = w.Write([]byte(`{"code":200,"msg":"ok"}`))
		} else {
			_, _ = w.Write([]byte(`{"code":401,"msg":"bad token ` + secretToken + `"}`))
		}
	}))
	defer mockPP.Close()

	srv, err := New(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	srv.Start()
	defer srv.Stop()
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	// 配置 PushPlus 渠道（允许测试回环地址）。
	chPayload := `{
		"type":"pushplus",
		"name":"Test PushPlus",
		"allowPrivateNet":true,
		"settings":{"url":"` + mockPP.URL + `","template":"txt"},
		"inlineSecrets":{"token":"` + secretToken + `"}
	}`
	req, _ := http.NewRequest(http.MethodPut, ts.URL+"/api/v1/channels/pp-test", strings.NewReader(chPayload))
	req.Header.Set("Content-Type", "application/json")
	resp, _ := http.DefaultClient.Do(req)
	chRaw, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if strings.Contains(string(chRaw), secretToken) {
		t.Fatalf("channel API response leaked secret token!")
	}

	// 401 确定性失败应直接进入 dead_letter，且错误摘要脱敏不含 secretToken。
	nResp, _ := http.Post(ts.URL+"/api/v1/notify?wait=true", "application/json", strings.NewReader(`{"title":"Alert","body":"disk full","channels":["pp-test"]}`))
	var nBody struct {
		Deliveries []struct {
			ID              string `json:"id"`
			Status          string `json:"status"`
			LastErrorMasked string `json:"lastErrorMasked"`
		} `json:"deliveries"`
	}
	_ = json.NewDecoder(nResp.Body).Decode(&nBody)
	nResp.Body.Close()
	if len(nBody.Deliveries) != 1 || nBody.Deliveries[0].Status != "dead_letter" {
		t.Fatalf("expected dead_letter delivery, got %+v", nBody)
	}
	if strings.Contains(nBody.Deliveries[0].LastErrorMasked, secretToken) {
		t.Fatalf("delivery error leaked secret token: %s", nBody.Deliveries[0].LastErrorMasked)
	}

	// 切换 mock 返回 200 并手动重放死信。
	forceStatus.Store(http.StatusOK)
	repResp, _ := http.Post(ts.URL+"/api/v1/deliveries/"+nBody.Deliveries[0].ID+"/replay", "application/json", strings.NewReader(`{}`))
	var repBody struct {
		OK       bool `json:"ok"`
		Delivery struct {
			Status string `json:"status"`
		} `json:"delivery"`
	}
	_ = json.NewDecoder(repResp.Body).Decode(&repBody)
	repResp.Body.Close()
	if !repBody.OK || repBody.Delivery.Status != "delivered" {
		t.Fatalf("expected replay delivered, got %+v", repBody)
	}
}

func TestSSRF_RejectsMetadataAndFileAndDefaultPrivate(t *testing.T) {
	srv, _ := New(t.TempDir())
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	badURLs := []string{
		"file:///etc/passwd",
		"http://169.254.169.254/latest/meta-data/",
		"http://127.0.0.1:8080/hook",
	}
	for _, u := range badURLs {
		req, _ := http.NewRequest(http.MethodPut, ts.URL+"/api/v1/channels/bad", strings.NewReader(`{"type":"webhook","settings":{"url":"`+u+`"}}`))
		req.Header.Set("Content-Type", "application/json")
		resp, _ := http.DefaultClient.Do(req)
		resp.Body.Close()
		if resp.StatusCode != http.StatusBadRequest {
			t.Fatalf("expected 400 for SSRF url %s, got %d", u, resp.StatusCode)
		}
	}
}

func TestMQTT_Loopback_PublishAndSubscribe(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()

	published := make(chan string, 4)
	go func() {
		for {
			conn, aErr := ln.Accept()
			if aErr != nil {
				return
			}
			go func(c net.Conn) {
				defer c.Close()
				r := bufio.NewReader(c)
				for {
					hdr, rErr := r.ReadByte()
					if rErr != nil {
						return
					}
					pType := hdr >> 4
					rem := readRemLen(r)
					body := make([]byte, rem)
					_, _ = io.ReadFull(r, body)
					switch pType {
					case 0x01: // CONNECT -> CONNACK
						_, _ = c.Write([]byte{0x20, 0x02, 0x00, 0x00})
					case 0x08: // SUBSCRIBE -> SUBACK + inject one inbound message
						pktID := body[:2]
						_, _ = c.Write([]byte{0x90, 0x03, pktID[0], pktID[1], 0x00})
						msg := []byte(`{"title":"FromBroker","body":"hello mqtt","severity":"info"}`)
						var pub bytes.Buffer
						_ = binary.Write(&pub, binary.BigEndian, uint16(len("lwt/in")))
						pub.WriteString("lwt/in")
						pub.Write(msg)
						_, _ = c.Write(append([]byte{0x30, byte(pub.Len())}, pub.Bytes()...))
					case 0x03: // PUBLISH
						tLen := int(binary.BigEndian.Uint16(body[:2]))
						published <- string(body[2+tLen:])
					case 0x0C: // PINGREQ -> PINGRESP
						_, _ = c.Write([]byte{0xD0, 0x00})
					case 0x0E: // DISCONNECT
						return
					}
				}
			}(conn)
		}
	}()

	srv, err := New(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	srv.Start()
	defer srv.Stop()
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	chPayload := `{"type":"mqtt","name":"LocalMQTT","settings":{"brokerUrl":"tcp://` + ln.Addr().String() + `","publishTopic":"lwt/out","subscribeTopic":"lwt/in"}}`
	req, _ := http.NewRequest(http.MethodPut, ts.URL+"/api/v1/channels/mq1", strings.NewReader(chPayload))
	req.Header.Set("Content-Type", "application/json")
	resp, _ := http.DefaultClient.Do(req)
	resp.Body.Close()

	// 1. 验证 Outbound Publish。
	nResp, _ := http.Post(ts.URL+"/api/v1/notify?wait=true", "application/json", strings.NewReader(`{"title":"Out","body":"mqtt-out","channels":["mq1"]}`))
	nResp.Body.Close()
	select {
	case got := <-published:
		if !strings.Contains(got, "mqtt-out") {
			t.Fatalf("unexpected mqtt published payload: %s", got)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for MQTT publish")
	}

	// 2. 验证 Inbound Subscribe 自动进入收件箱。
	deadline := time.Now().Add(3 * time.Second)
	found := false
	for time.Now().Before(deadline) {
		r, _ := http.Get(ts.URL + "/api/v1/inbox")
		body, _ := io.ReadAll(r.Body)
		r.Body.Close()
		if strings.Contains(string(body), "FromBroker") {
			found = true
			break
		}
		time.Sleep(50 * time.Millisecond)
	}
	if !found {
		t.Fatal("expected inbound MQTT message in inbox")
	}
}

func TestWebhook_BodyTemplate_JsonEscape(t *testing.T) {
	var receivedBody []byte
	var receivedKey string
	mock := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		receivedKey = r.Header.Get("X-Api-Key")
		receivedBody, _ = io.ReadAll(r.Body)
		w.WriteHeader(http.StatusCreated)
		_, _ = w.Write([]byte(`{"ok":true}`))
	}))
	defer mock.Close()

	t.Setenv("TEST_USER_NOTIF_KEY", "unit-key-value-999")
	srv, err := New(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	srv.Start()
	defer srv.Stop()
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	tpl := `{"title":{{.Title | json}},"body":{{.Body | json}},"severity":{{.Severity | json}}}`
	chBody, _ := json.Marshal(map[string]any{
		"type":            "webhook",
		"name":            "JSON Escaped",
		"allowPrivateNet": true,
		"settings": map[string]string{
			"url":          mock.URL,
			"method":       "POST",
			"authHeader":   "X-Api-Key",
			"bodyTemplate": tpl,
		},
		"envSecretKeys": map[string]string{"token": "TEST_USER_NOTIF_KEY"},
	})
	req, _ := http.NewRequest(http.MethodPut, ts.URL+"/api/v1/channels/wh-json", bytes.NewReader(chBody))
	req.Header.Set("Content-Type", "application/json")
	resp, _ := http.DefaultClient.Do(req)
	resp.Body.Close()

	nPayload, _ := json.Marshal(map[string]any{
		"title":    `Quote "test"`,
		"body":     "line1\nline2 \"quoted\"",
		"severity": "warn",
		"channels": []string{"wh-json"},
	})
	nResp, _ := http.Post(ts.URL+"/api/v1/notify?wait=true", "application/json", bytes.NewReader(nPayload))
	nResp.Body.Close()

	if receivedKey != "unit-key-value-999" {
		t.Fatalf("expected X-Api-Key from env var, got %q", receivedKey)
	}
	var parsed map[string]string
	if err := json.Unmarshal(receivedBody, &parsed); err != nil {
		t.Fatalf("rendered body is not valid JSON: %s (%v)", string(receivedBody), err)
	}
	if parsed["title"] != `Quote "test"` || parsed["body"] != "line1\nline2 \"quoted\"" {
		t.Fatalf("unexpected decoded fields: %+v", parsed)
	}
}

func TestCRUD_Details_Delete_ReadAll_Unarchive(t *testing.T) {
	srv, err := New(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	srv.Start()
	defer srv.Stop()
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	// Create notification & verify detail
	nResp, _ := http.Post(ts.URL+"/api/v1/notify", "application/json", strings.NewReader(`{"title":"Detail Test","body":"full body","severity":"warn","tags":["qa"]}`))
	var created struct {
		NotificationID string `json:"notificationId"`
	}
	_ = json.NewDecoder(nResp.Body).Decode(&created)
	nResp.Body.Close()

	detResp, _ := http.Get(ts.URL + "/api/v1/inbox/" + created.NotificationID)
	if detResp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 for inbox detail, got %d", detResp.StatusCode)
	}
	detResp.Body.Close()

	// Archive -> visible under archivedOnly -> unarchive -> read-all -> delete
	r1, _ := http.Post(ts.URL+"/api/v1/inbox/ack", "application/json", strings.NewReader(`{"ids":["`+created.NotificationID+`"],"action":"archive"}`))
	r1.Body.Close()
	archResp, _ := http.Get(ts.URL + "/api/v1/inbox?archivedOnly=true")
	archRaw, _ := io.ReadAll(archResp.Body)
	archResp.Body.Close()
	if !strings.Contains(string(archRaw), created.NotificationID) {
		t.Fatalf("expected archived notification in archivedOnly query")
	}
	r2, _ := http.Post(ts.URL+"/api/v1/inbox/ack", "application/json", strings.NewReader(`{"ids":["`+created.NotificationID+`"],"action":"unarchive"}`))
	r2.Body.Close()
	r3, _ := http.Post(ts.URL+"/api/v1/inbox/read-all", "application/json", strings.NewReader(`{}`))
	r3.Body.Close()

	delReq, _ := http.NewRequest(http.MethodDelete, ts.URL+"/api/v1/inbox/"+created.NotificationID, nil)
	delResp, _ := http.DefaultClient.Do(delReq)
	delResp.Body.Close()
	if delResp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 deleting notification, got %d", delResp.StatusCode)
	}

	// Channel GET detail
	chReq, _ := http.NewRequest(http.MethodPut, ts.URL+"/api/v1/channels/c1", strings.NewReader(`{"type":"webhook","name":"C1","settings":{"url":"https://example.com/hook"}}`))
	chReq.Header.Set("Content-Type", "application/json")
	chResp, _ := http.DefaultClient.Do(chReq)
	chResp.Body.Close()
	getCh, _ := http.Get(ts.URL + "/api/v1/channels/c1")
	if getCh.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 for channel detail, got %d", getCh.StatusCode)
	}
	getCh.Body.Close()

	// Delivery detail + delete
	n2, _ := http.Post(ts.URL+"/api/v1/notify?wait=true", "application/json", strings.NewReader(`{"title":"Dlv","body":"body","channels":["c1"]}`))
	var n2Body struct {
		Deliveries []struct{ ID string } `json:"deliveries"`
	}
	_ = json.NewDecoder(n2.Body).Decode(&n2Body)
	n2.Body.Close()
	if len(n2Body.Deliveries) == 1 {
		did := n2Body.Deliveries[0].ID
		gDlv, _ := http.Get(ts.URL + "/api/v1/deliveries/" + did)
		if gDlv.StatusCode != http.StatusOK {
			t.Fatalf("expected 200 for delivery detail, got %d", gDlv.StatusCode)
		}
		gDlv.Body.Close()
		dReq, _ := http.NewRequest(http.MethodDelete, ts.URL+"/api/v1/deliveries/"+did, nil)
		dResp, _ := http.DefaultClient.Do(dReq)
		dResp.Body.Close()
		if dResp.StatusCode != http.StatusOK {
			t.Fatalf("expected 200 deleting delivery, got %d", dResp.StatusCode)
		}
	}
}

func TestInboundMessage_PreservesSourceCreatedAtUTC_WithoutBreakingOrder(t *testing.T) {
	srv, err := New(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}

	oldTime := "2026-12-19T08:00:00Z"
	srv.handleIncomingMessage("user-notifications", "http-poll", "", []byte(`{"title":"Old Polled","body":"delayed","createdAtUtc":"`+oldTime+`"}`))
	time.Sleep(5 * time.Millisecond)
	offsetTime := "2026-12-20T11:30:00+08:00"
	srv.handleIncomingMessage("user-notifications", "sse", "", []byte(`{"title":"Offset","body":"with-offset","timestamp":"`+offsetTime+`"}`))
	time.Sleep(5 * time.Millisecond)
	epochMs := int64(1797724800000) // 2026-12-20T00:00:00Z
	srv.handleIncomingMessage("user-notifications", "http-poll", "", []byte(`{"title":"Epoch","body":"ms","createdAt":1797724800000}`))
	time.Sleep(5 * time.Millisecond)
	srv.handleIncomingMessage("user-notifications", "http-poll", "", []byte(`{"title":"Zero","body":"bad","createdAtUtc":"0001-01-01T00:00:00Z"}`))

	resp := srv.store.ListInbox("", 10, false, "", "")
	if len(resp.Items) != 4 {
		t.Fatalf("expected 4 inbox items, got %d", len(resp.Items))
	}
	// 最新接收的排最前（保持 CreatedAtUTC 严格倒序不变式）
	if resp.Items[0].Title != "Zero" || resp.Items[0].SourceCreatedAtUTC != nil {
		t.Fatalf("expected zero source timestamp dropped, got title=%s src=%v", resp.Items[0].Title, resp.Items[0].SourceCreatedAtUTC)
	}
	if resp.Items[1].Title != "Epoch" || resp.Items[1].SourceCreatedAtUTC == nil || resp.Items[1].SourceCreatedAtUTC.UnixMilli() != epochMs {
		t.Fatalf("expected epoch ms preserved, got %+v", resp.Items[1].SourceCreatedAtUTC)
	}
	wantOffset, _ := time.Parse(time.RFC3339, offsetTime)
	if resp.Items[2].Title != "Offset" || resp.Items[2].SourceCreatedAtUTC == nil || !resp.Items[2].SourceCreatedAtUTC.Equal(wantOffset) {
		t.Fatalf("expected offset timestamp preserved, got %+v", resp.Items[2].SourceCreatedAtUTC)
	}
	wantOld, _ := time.Parse(time.RFC3339, oldTime)
	if resp.Items[3].Title != "Old Polled" || resp.Items[3].SourceCreatedAtUTC == nil || !resp.Items[3].SourceCreatedAtUTC.Equal(wantOld) {
		t.Fatalf("expected old RFC3339 timestamp preserved, got %+v", resp.Items[3].SourceCreatedAtUTC)
	}
	if !resp.Items[3].CreatedAtUTC.After(wantOld) {
		t.Fatalf("expected CreatedAtUTC to remain local receive time, got %v <= %v", resp.Items[3].CreatedAtUTC, wantOld)
	}
}

func readRemLen(r *bufio.Reader) int {
	mult, val := 1, 0
	for {
		b, _ := r.ReadByte()
		val += int(b&0x7F) * mult
		if (b & 0x80) == 0 {
			return val
		}
		mult *= 128
	}
}
