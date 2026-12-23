package server

import (
	"bufio"
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"linuxwebtool.local/notify-center/internal/model"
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

func TestNotify_ConcurrentSameDedupeKey_StoresOnlyOnce(t *testing.T) {
	srv, err := New(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	srv.Start()
	defer srv.Stop()
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	const workers = 16
	start := make(chan struct{})
	var wg sync.WaitGroup
	for i := 0; i < workers; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			<-start
			req, _ := http.NewRequest(http.MethodPost, ts.URL+"/api/v1/notify", strings.NewReader(`{"title":"Concurrent","body":"same dedupe"}`))
			req.Header.Set("Content-Type", "application/json")
			req.Header.Set("Idempotency-Key", "concurrent-dedupe-key")
			resp, err := http.DefaultClient.Do(req)
			if err != nil {
				t.Errorf("request %d failed: %v", idx, err)
				return
			}
			_, _ = io.Copy(io.Discard, resp.Body)
			resp.Body.Close()
		}(i)
	}
	close(start)
	wg.Wait()

	resp := srv.store.ListInbox("", 50, false, "", "")
	if len(resp.Items) != 1 {
		t.Fatalf("expected exactly 1 stored notification, got %d", len(resp.Items))
	}
	if resp.Items[0].DedupeKey != "concurrent-dedupe-key" {
		t.Fatalf("unexpected dedupeKey: %q", resp.Items[0].DedupeKey)
	}
}

func TestStream_LastEventID_ReplaysOnlyIncrement(t *testing.T) {
	srv, err := New(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	srv.Start()
	defer srv.Stop()
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	post := func(title, originDevice string) string {
		req, _ := http.NewRequest(http.MethodPost, ts.URL+"/api/v1/notify", strings.NewReader(`{"title":"`+title+`","body":"body"}`))
		req.Header.Set("Content-Type", "application/json")
		if originDevice != "" {
			req.Header.Set("X-Client-Device-Id", originDevice)
		}
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		var body struct {
			NotificationID string `json:"notificationId"`
		}
		_ = json.NewDecoder(resp.Body).Decode(&body)
		resp.Body.Close()
		return body.NotificationID
	}
	id1 := post("First", "")
	_ = post("OwnDevice", "devA")
	id3 := post("Third", "")

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	req, _ := http.NewRequestWithContext(ctx, http.MethodGet, ts.URL+"/api/v1/stream?deviceId=devA", nil)
	req.Header.Set("Last-Event-ID", id1)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()

	done := make(chan []string, 1)
	go func() {
		var got []string
		pendingID := ""
		sc := bufio.NewScanner(resp.Body)
		for sc.Scan() {
			line := sc.Text()
			if strings.HasPrefix(line, "id: ") {
				pendingID = strings.TrimSpace(strings.TrimPrefix(line, "id: "))
			}
			if strings.HasPrefix(line, "event: notification") && pendingID != "" {
				got = append(got, pendingID)
				pendingID = ""
				if len(got) >= 1 {
					break
				}
			}
		}
		done <- got
	}()

	select {
	case got := <-done:
		if len(got) != 1 || got[0] != id3 {
			t.Fatalf("expected only incremental event %s (filtering own device), got %v", id3, got)
		}
	case <-time.After(3 * time.Second):
		cancel()
		t.Fatal("timed out waiting for SSE replay events")
	}
	cancel()
}

func TestInbox_ETag_IfNoneMatch304_AndSince(t *testing.T) {
	srv, err := New(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	srv.Start()
	defer srv.Stop()
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	post := func(title string) {
		resp, err := http.Post(ts.URL+"/api/v1/notify", "application/json", strings.NewReader(`{"title":"`+title+`","body":"body"}`))
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
	}
	post("First")
	time.Sleep(15 * time.Millisecond)
	cutoff := time.Now().UTC()
	time.Sleep(15 * time.Millisecond)
	post("Second")

	resp1, err := http.Get(ts.URL + "/api/v1/inbox")
	if err != nil {
		t.Fatal(err)
	}
	etag := resp1.Header.Get("ETag")
	resp1.Body.Close()
	if etag == "" || !strings.HasPrefix(etag, "W/\"") {
		t.Fatalf("expected weak ETag header, got %q", etag)
	}

	req304, _ := http.NewRequest(http.MethodGet, ts.URL+"/api/v1/inbox", nil)
	req304.Header.Set("If-None-Match", etag)
	resp304, err := http.DefaultClient.Do(req304)
	if err != nil {
		t.Fatal(err)
	}
	body304, _ := io.ReadAll(resp304.Body)
	resp304.Body.Close()
	if resp304.StatusCode != http.StatusNotModified {
		t.Fatalf("expected 304 Not Modified, got %d", resp304.StatusCode)
	}
	if len(body304) != 0 {
		t.Fatalf("expected empty 304 body, got %q", string(body304))
	}

	sinceResp, err := http.Get(ts.URL + "/api/v1/inbox?since=" + url.QueryEscape(cutoff.Format(time.RFC3339Nano)))
	if err != nil {
		t.Fatal(err)
	}
	var sinceBody struct {
		Items []struct{ Title string } `json:"items"`
	}
	_ = json.NewDecoder(sinceResp.Body).Decode(&sinceBody)
	sinceResp.Body.Close()
	if len(sinceBody.Items) != 1 || sinceBody.Items[0].Title != "Second" {
		t.Fatalf("expected only Second after since cutoff, got %+v", sinceBody.Items)
	}

	// 新增通知后版本递增，旧 ETag 不再命中 304。
	post("Third")
	reqOld, _ := http.NewRequest(http.MethodGet, ts.URL+"/api/v1/inbox", nil)
	reqOld.Header.Set("If-None-Match", etag)
	respOld, err := http.DefaultClient.Do(reqOld)
	if err != nil {
		t.Fatal(err)
	}
	respOld.Body.Close()
	if respOld.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 after inbox changed, got %d", respOld.StatusCode)
	}
	if respOld.Header.Get("ETag") == etag {
		t.Fatalf("expected ETag to change after new notification")
	}
}

func TestInboxItemRoutes_ReadAndArchive(t *testing.T) {
	srv, err := New(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	srv.Start()
	defer srv.Stop()
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	nResp, _ := http.Post(ts.URL+"/api/v1/notify", "application/json", strings.NewReader(`{"title":"Route Test","body":"body"}`))
	var created struct {
		NotificationID string `json:"notificationId"`
	}
	_ = json.NewDecoder(nResp.Body).Decode(&created)
	nResp.Body.Close()

	getDetail := func() (bool, bool) {
		resp, err := http.Get(ts.URL + "/api/v1/inbox/" + created.NotificationID)
		if err != nil {
			t.Fatal(err)
		}
		var body struct {
			Notification struct {
				IsRead     bool `json:"isRead"`
				IsArchived bool `json:"isArchived"`
			} `json:"notification"`
		}
		_ = json.NewDecoder(resp.Body).Decode(&body)
		resp.Body.Close()
		return body.Notification.IsRead, body.Notification.IsArchived
	}

	readResp, _ := http.Post(ts.URL+"/api/v1/inbox/"+created.NotificationID+"/read", "application/json", nil)
	readResp.Body.Close()
	if readResp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 for /read, got %d", readResp.StatusCode)
	}
	if isRead, isArchived := getDetail(); !isRead || isArchived {
		t.Fatalf("expected read=true archived=false, got read=%v archived=%v", isRead, isArchived)
	}

	archResp, _ := http.Post(ts.URL+"/api/v1/inbox/"+created.NotificationID+"/archive", "application/json", strings.NewReader(`{"archived":true}`))
	archResp.Body.Close()
	if archResp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 for /archive, got %d", archResp.StatusCode)
	}
	if isRead, isArchived := getDetail(); !isRead || !isArchived {
		t.Fatalf("expected read=true archived=true, got read=%v archived=%v", isRead, isArchived)
	}

	unarchResp, _ := http.Post(ts.URL+"/api/v1/inbox/"+created.NotificationID+"/archive", "application/json", strings.NewReader(`{"archived":false}`))
	unarchResp.Body.Close()
	if unarchResp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 for unarchive, got %d", unarchResp.StatusCode)
	}
	if _, isArchived := getDetail(); isArchived {
		t.Fatalf("expected archived=false after unarchive")
	}

	missingResp, _ := http.Post(ts.URL+"/api/v1/inbox/does-not-exist/read", "application/json", nil)
	missingResp.Body.Close()
	if missingResp.StatusCode != http.StatusNotFound {
		t.Fatalf("expected 404 for missing notification, got %d", missingResp.StatusCode)
	}
}

func TestModel_NormalizeType_EffectiveType_Tags(t *testing.T) {
	cases := []struct {
		in, want, warnPrefix string
	}{
		{"", model.NotificationTypeGeneral, ""},
		{"  Alert ", model.NotificationTypeAlert, ""},
		{"security.login", "security.login", ""},
		{"Bad Type", model.NotificationTypeGeneral, "invalid type"},
		{strings.Repeat("a", model.MaxTypeLen+1), model.NotificationTypeGeneral, "invalid type"},
	}
	for _, tc := range cases {
		got, warn := model.NormalizeType(tc.in)
		if got != tc.want {
			t.Fatalf("NormalizeType(%q)=%q want %q", tc.in, got, tc.want)
		}
		if tc.warnPrefix == "" && warn != "" {
			t.Fatalf("NormalizeType(%q) unexpected warn %q", tc.in, warn)
		}
		if tc.warnPrefix != "" && !strings.HasPrefix(warn, tc.warnPrefix) {
			t.Fatalf("NormalizeType(%q) warn=%q want prefix %q", tc.in, warn, tc.warnPrefix)
		}
	}

	if got := model.EffectiveType(model.Notification{Severity: model.SeverityCritical}); got != model.NotificationTypeAlert {
		t.Fatalf("effective critical=%q", got)
	}
	if got := model.EffectiveType(model.Notification{Source: "mcp-bridge"}); got != model.NotificationTypeTask {
		t.Fatalf("effective mcp=%q", got)
	}
	if got := model.EffectiveType(model.Notification{Source: "test-runner"}); got != model.NotificationTypeTest {
		t.Fatalf("effective test=%q", got)
	}
	if got := model.EffectiveType(model.Notification{}); got != model.NotificationTypeGeneral {
		t.Fatalf("effective default=%q", got)
	}
	if got := model.EffectiveType(model.Notification{Type: "task", Severity: model.SeverityCritical}); got != model.NotificationTypeTask {
		t.Fatalf("effective explicit=%q", got)
	}

	tagCases := []struct {
		in, group, label string
		ok               bool
	}{
		{"remote-build", "default", "remote-build", true},
		{"default/alert", "default", "alert", true},
		{"ops/deploy", "ops", "deploy", true},
		{"/deploy", "", "", false},
		{"ops/", "", "", false},
		{"a/b/c", "", "", false},
		{"", "", "", false},
		{"bad label", "", "", false},
	}
	for _, tc := range tagCases {
		g, l, ok := model.ParseTag(tc.in)
		if ok != tc.ok || g != tc.group || l != tc.label {
			t.Fatalf("ParseTag(%q)=(%q,%q,%v) want (%q,%q,%v)", tc.in, g, l, ok, tc.group, tc.label, tc.ok)
		}
	}

	tags, warns := model.NormalizeTags([]string{" ops/deploy ", "OPS/DEPLOY", "bad tag", "", "prod"})
	if len(tags) != 2 || tags[0] != "ops/deploy" || tags[1] != "prod" {
		t.Fatalf("NormalizeTags=%v", tags)
	}
	if len(warns) != 1 || !strings.Contains(warns[0], "bad tag") {
		t.Fatalf("NormalizeTags warnings=%v", warns)
	}
	many := make([]string, 0, 20)
	for i := 0; i < 20; i++ {
		many = append(many, "tag"+string(rune('a'+i)))
	}
	kept, manyWarns := model.NormalizeTags(many)
	if len(kept) != model.MaxInboxTagCount || len(manyWarns) != 4 {
		t.Fatalf("NormalizeTags cap kept=%d warns=%d", len(kept), len(manyWarns))
	}
}

func seedInbox(t *testing.T, srv *Server) {
	t.Helper()
	seed := []model.Notification{
		{Title: "Deploy", Body: "deploy body", Severity: model.SeverityError, Type: "alert", Tags: []string{"ops/deploy", "prod"}},
		{Title: "Build", Body: "build body", Severity: model.SeverityInfo, Type: "task", Tags: []string{"default/alert", "remote-build"}},
		{Title: "Restart", Body: "restart body", Severity: model.SeverityWarn, Type: "system", Tags: []string{"ops/restart"}},
		{Title: "Test", Body: "test body", Severity: model.SeverityCritical, Type: "test"},
	}
	for _, n := range seed {
		if err := srv.store.AddNotification(n); err != nil {
			t.Fatal(err)
		}
	}
}

func TestInboxFilter_CompositeFilters(t *testing.T) {
	srv, err := New(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	seedInbox(t, srv)
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	titles := func(query string) []string {
		resp, err := http.Get(ts.URL + "/api/v1/inbox?" + query)
		if err != nil {
			t.Fatal(err)
		}
		var body struct {
			Items []struct{ Title string } `json:"items"`
		}
		_ = json.NewDecoder(resp.Body).Decode(&body)
		resp.Body.Close()
		out := make([]string, 0, len(body.Items))
		for _, it := range body.Items {
			out = append(out, it.Title)
		}
		return out
	}
	assertTitles := func(query string, want ...string) {
		t.Helper()
		got := titles(query)
		if len(got) != len(want) {
			t.Fatalf("query %q got %v want %v", query, got, want)
		}
		seen := map[string]bool{}
		for _, g := range got {
			seen[g] = true
		}
		for _, w := range want {
			if !seen[w] {
				t.Fatalf("query %q got %v want %v", query, got, want)
			}
		}
	}

	assertTitles("type=alert,system", "Deploy", "Restart")
	assertTitles("tags=ops/deploy,prod", "Deploy")
	assertTitles("tags=ops/deploy,prod&tagMode=all", "Deploy")
	assertTitles("tags=ops/deploy,ops/restart&tagMode=all")
	assertTitles("excludeTags="+url.QueryEscape("ops/*"), "Build", "Test")
	assertTitles("tagGroup=default", "Build", "Deploy")
	assertTitles("tag=alert", "Build")
	assertTitles("tag=default/alert", "Build")
	assertTitles("type=alert&severity=error&q=deploy", "Deploy")
	assertTitles("tags=ops/*&tags=prod", "Deploy", "Restart")
	assertTitles("type=task&excludeTags=ops/*", "Build")

	// store.InboxFilter 结构体与旧 ListInboxFiltered 签名均生效。
	if res := srv.store.ListInboxFiltered("", 10, false, false, false, "critical", "", "", time.Time{}); len(res.Items) != 1 || res.Items[0].Title != "Test" {
		t.Fatalf("legacy filter got %+v", res.Items)
	}
}

func TestInboxStats_ReadOnlyAndCounts(t *testing.T) {
	dir := t.TempDir()
	srv, err := New(dir)
	if err != nil {
		t.Fatal(err)
	}
	seedInbox(t, srv)
	stateFile := filepath.Join(dir, "notify-center-state.json")
	before, err := os.Stat(stateFile)
	if err != nil {
		t.Fatal(err)
	}
	versionBefore := srv.store.InboxVersion()

	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()
	resp, err := http.Get(ts.URL + "/api/v1/inbox/stats")
	if err != nil {
		t.Fatal(err)
	}
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("stats status=%d", resp.StatusCode)
	}
	var stats struct {
		OK              bool   `json:"ok"`
		Total           int    `json:"total"`
		Unread          int    `json:"unread"`
		UntaggedCount   int    `json:"untaggedCount"`
		DefaultGroupKey string `json:"defaultGroupKey"`
		ByType          []struct {
			Type  string `json:"type"`
			Count int    `json:"count"`
		} `json:"byType"`
		BySeverity []struct {
			Severity string `json:"severity"`
			Count    int    `json:"count"`
		} `json:"bySeverity"`
		TopTags []struct {
			Tag   string `json:"tag"`
			Group string `json:"group"`
			Label string `json:"label"`
			Count int    `json:"count"`
		} `json:"topTags"`
		TagGroups []struct {
			Key   string `json:"key"`
			Count int    `json:"count"`
		} `json:"tagGroups"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&stats); err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if !stats.OK || stats.Total != 4 || stats.Unread != 4 || stats.UntaggedCount != 1 || stats.DefaultGroupKey != "default" {
		t.Fatalf("unexpected stats header: %+v", stats)
	}
	if len(stats.ByType) != 4 || len(stats.BySeverity) != 4 {
		t.Fatalf("unexpected facets: %+v %+v", stats.ByType, stats.BySeverity)
	}
	typeCount := map[string]int{}
	for _, bt := range stats.ByType {
		typeCount[bt.Type] = bt.Count
	}
	for _, typ := range []string{"alert", "task", "system", "test"} {
		if typeCount[typ] != 1 {
			t.Fatalf("byType %s=%d stats=%+v", typ, typeCount[typ], stats.ByType)
		}
	}
	tagCount := map[string]int{}
	for _, tt := range stats.TopTags {
		tagCount[tt.Tag] = tt.Count
		if tt.Tag == "remote-build" && tt.Group != "default" {
			t.Fatalf("expected remote-build in default group, got %+v", tt)
		}
	}
	for _, tag := range []string{"ops/deploy", "prod", "default/alert", "remote-build", "ops/restart"} {
		if tagCount[tag] != 1 {
			t.Fatalf("topTags %s=%d all=%+v", tag, tagCount[tag], stats.TopTags)
		}
	}
	groupCount := map[string]int{}
	for _, g := range stats.TagGroups {
		groupCount[g.Key] = g.Count
	}
	if groupCount["default"] != 3 || groupCount["ops"] != 2 {
		t.Fatalf("tagGroups=%+v", stats.TagGroups)
	}

	after, err := os.Stat(stateFile)
	if err != nil {
		t.Fatal(err)
	}
	if !after.ModTime().Equal(before.ModTime()) || srv.store.InboxVersion() != versionBefore {
		t.Fatalf("stats must be read-only: mtime %v -> %v version %d -> %d", before.ModTime(), after.ModTime(), versionBefore, srv.store.InboxVersion())
	}

	// filtered stats & status filters
	resp2, err := http.Get(ts.URL + "/api/v1/inbox/stats?type=alert&tags=ops/deploy")
	if err != nil {
		t.Fatal(err)
	}
	var filtered struct {
		Total int `json:"total"`
	}
	_ = json.NewDecoder(resp2.Body).Decode(&filtered)
	resp2.Body.Close()
	if filtered.Total != 1 {
		t.Fatalf("filtered stats total=%d want 1", filtered.Total)
	}
	resp3, _ := http.Get(ts.URL + "/api/v1/inbox/stats?since=not-a-time")
	if resp3.StatusCode != http.StatusBadRequest {
		t.Fatalf("expected 400 for invalid since, got %d", resp3.StatusCode)
	}
	resp3.Body.Close()
}

func putChannel(t *testing.T, baseURL, id, payload string) {
	t.Helper()
	req, _ := http.NewRequest(http.MethodPut, baseURL+"/api/v1/channels/"+id, strings.NewReader(payload))
	req.Header.Set("Content-Type", "application/json")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	raw, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("put channel %s status=%d body=%s", id, resp.StatusCode, string(raw))
	}
}

func TestNotify_DryRun_NoStoreNoBroadcast(t *testing.T) {
	dir := t.TempDir()
	srv, err := New(dir)
	if err != nil {
		t.Fatal(err)
	}
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()
	putChannel(t, ts.URL, "ch-on", `{"type":"webhook","name":"On","tags":["ops/*"],"settings":{"url":"https://example.com/hook"}}`)
	putChannel(t, ts.URL, "ch-off", `{"type":"webhook","name":"Off","enabled":false,"tags":["ops/*"],"settings":{"url":"https://example.com/hook"}}`)

	sub, unsub := srv.sseHub.SubscribeEvents("dry-conn", "", false)
	defer unsub()

	postDry := func(body string) (int, map[string]any) {
		resp, err := http.Post(ts.URL+"/api/v1/notify?dryRun=true", "application/json", strings.NewReader(body))
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		var out map[string]any
		_ = json.NewDecoder(resp.Body).Decode(&out)
		return resp.StatusCode, out
	}
	status, body := postDry(`{"title":"Dry","body":"preview","type":" Bad Type ","tags":["ops/deploy","ops/deploy","bad tag"],"dedupeKey":"dry-dedupe"}`)
	if status != http.StatusOK || body["ok"] != true {
		t.Fatalf("dry-run status=%d body=%+v", status, body)
	}
	if body["queuedDeliveries"].(float64) != 1 {
		t.Fatalf("expected 1 target, got %+v", body)
	}
	deliveries, _ := body["deliveries"].([]any)
	if len(deliveries) != 1 {
		t.Fatalf("expected preview deliveries, got %+v", body["deliveries"])
	}
	dlv := deliveries[0].(map[string]any)
	if dlv["channelId"] != "ch-on" || dlv["status"] != model.DeliveryPending || dlv["id"] != "" {
		t.Fatalf("unexpected preview delivery: %+v", dlv)
	}
	warns, _ := body["warnings"].([]any)
	if len(warns) != 2 {
		t.Fatalf("expected 2 warnings (type+tag), got %+v", body["warnings"])
	}
	skipped, _ := body["skippedReasons"].(map[string]any)
	if skipped["ch-off"] != "disabled" {
		t.Fatalf("expected disabled skip reason, got %+v", body["skippedReasons"])
	}

	// dry-run 不落库、不产生状态文件、不广播、不触发去重缓存。
	if res := srv.store.ListInboxByFilter(model.InboxFilter{Limit: 10}); len(res.Items) != 0 {
		t.Fatalf("dry-run wrote inbox: %+v", res.Items)
	}
	if _, err := os.Stat(filepath.Join(dir, "notify-center-state.json")); !os.IsNotExist(err) {
		t.Fatalf("dry-run should not create state file, err=%v", err)
	}
	select {
	case ev := <-sub.Events:
		t.Fatalf("dry-run broadcast unexpected event: %+v", ev)
	case <-time.After(120 * time.Millisecond):
	}
	// 再次 dry-run 同一 dedupeKey 仍返回预览而非 deduplicated。
	_, body2 := postDry(`{"title":"Dry","body":"preview","dedupeKey":"dry-dedupe"}`)
	if body2["deduplicated"] == true {
		t.Fatalf("dry-run must not dedupe: %+v", body2)
	}
}

func TestNotify_RouteByTags_And_GroupWildcard(t *testing.T) {
	srv, err := New(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()
	putChannel(t, ts.URL, "ch-ops", `{"type":"webhook","name":"Ops","tags":["ops/*"],"settings":{"url":"https://example.com/hook"}}`)
	putChannel(t, ts.URL, "ch-prod", `{"type":"webhook","name":"Prod","tags":["prod"],"settings":{"url":"https://example.com/hook"}}`)
	putChannel(t, ts.URL, "ch-other", `{"type":"webhook","name":"Other","tags":["other"],"settings":{"url":"https://example.com/hook"}}`)
	putChannel(t, ts.URL, "ch-disabled", `{"type":"webhook","name":"Disabled","enabled":false,"tags":["ops/deploy"],"settings":{"url":"https://example.com/hook"}}`)

	preview := func(payload string) (map[string]string, map[string]any) {
		resp, err := http.Post(ts.URL+"/api/v1/notify?dryRun=true", "application/json", strings.NewReader(payload))
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		var out struct {
			Deliveries []struct {
				ChannelID string `json:"channelId"`
			} `json:"deliveries"`
			SkippedReasons map[string]any `json:"skippedReasons"`
		}
		if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
			t.Fatal(err)
		}
		ids := map[string]string{}
		for _, d := range out.Deliveries {
			ids[d.ChannelID] = d.ChannelID
		}
		return ids, out.SkippedReasons
	}

	// 默认 routeByTags=true: 仅命中 ops/* 通配渠道。
	got, _ := preview(`{"title":"R","body":"b","tags":["ops/deploy"]}`)
	if len(got) != 1 || got["ch-ops"] == "" {
		t.Fatalf("default routeByTags expected only ch-ops, got %v", got)
	}
	// routeByTags=false: 忽略 tags，命中全部 enabled/outbound 渠道。
	got, skipped := preview(`{"title":"R","body":"b","tags":["ops/deploy"],"routeByTags":false}`)
	if len(got) != 3 || got["ch-ops"] == "" || got["ch-prod"] == "" || got["ch-other"] == "" {
		t.Fatalf("routeByTags=false expected all enabled, got %v skipped=%v", got, skipped)
	}
	if skipped["ch-disabled"] != "disabled" {
		t.Fatalf("expected disabled skip, got %v", skipped)
	}
	// routeByTags=true 且 default/* 与扁平标签互通。
	got, _ = preview(`{"title":"R","body":"b","tags":["default/prod"]}`)
	if len(got) != 1 || got["ch-prod"] == "" {
		t.Fatalf("default/prod expected ch-prod, got %v", got)
	}
	// 显式 channels 优先于 tags。
	got, _ = preview(`{"title":"R","body":"b","tags":["ops/deploy"],"channels":["ch-other"]}`)
	if len(got) != 1 || got["ch-other"] == "" {
		t.Fatalf("explicit channels expected ch-other, got %v", got)
	}
}

func TestNotify_TypeTags_PersistedAndInboundNormalized(t *testing.T) {
	srv, err := New(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	resp, err := http.Post(ts.URL+"/api/v1/notify", "application/json", strings.NewReader(`{"title":"Typed","body":"b","type":" Security.Login ","tags":[" Ops/Deploy ","bad tag"],"channels":["none"],"saveToInbox":true}`))
	if err != nil {
		t.Fatal(err)
	}
	var nResp struct {
		OK       bool     `json:"ok"`
		Warnings []string `json:"warnings"`
	}
	_ = json.NewDecoder(resp.Body).Decode(&nResp)
	resp.Body.Close()
	if !nResp.OK || len(nResp.Warnings) != 1 || !strings.Contains(nResp.Warnings[0], "bad tag") {
		t.Fatalf("unexpected notify response: %+v", nResp)
	}

	srv.handleIncomingMessage("in-ch", "webhook", "", []byte(`{"title":"Inbound","body":"ib","type":"  WARN.Edge ","tags":["Ops/Deploy","ops/deploy","/bad"]}`))

	res := srv.store.ListInboxByFilter(model.InboxFilter{Limit: 10})
	if len(res.Items) != 2 {
		t.Fatalf("expected 2 notifications, got %d", len(res.Items))
	}
	var typed, inbound *model.Notification
	for i := range res.Items {
		switch res.Items[i].Title {
		case "Typed":
			typed = &res.Items[i]
		case "Inbound":
			inbound = &res.Items[i]
		}
	}
	if typed == nil || typed.Type != "security.login" || len(typed.Tags) != 1 || typed.Tags[0] != "Ops/Deploy" {
		t.Fatalf("unexpected typed notification: %+v", typed)
	}
	if inbound == nil || inbound.Type != "warn.edge" || len(inbound.Tags) != 1 || inbound.Tags[0] != "Ops/Deploy" {
		t.Fatalf("unexpected inbound notification: %+v", inbound)
	}
}

func TestNotify_E2EE_KeyNeverLeaks(t *testing.T) {
	const tempKey = "super-secret-temp-e2ee-key-1234567890"
	dir := t.TempDir()
	srv, err := New(dir)
	if err != nil {
		t.Fatal(err)
	}
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	payload := `{"title":"Secret","body":"classified payload","e2ee":{"enabled":true,"scheme":"jwe-pbes2","scope":"body","key":"` + tempKey + `"}}`
	resp, err := http.Post(ts.URL+"/api/v1/notify", "application/json", strings.NewReader(payload))
	if err != nil {
		t.Fatal(err)
	}
	raw, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK && resp.StatusCode != http.StatusAccepted {
		t.Fatalf("notify status=%d body=%s", resp.StatusCode, string(raw))
	}
	if strings.Contains(string(raw), tempKey) || strings.Contains(string(raw), "classified payload") {
		t.Fatalf("response leaked secret/plaintext: %s", string(raw))
	}

	stateRaw, err := os.ReadFile(filepath.Join(dir, "notify-center-state.json"))
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(stateRaw), tempKey) {
		t.Fatalf("state file leaked e2ee temporary key")
	}
	if strings.Contains(string(stateRaw), "classified payload") {
		t.Fatalf("state file leaked plaintext body")
	}
	res := srv.store.ListInboxByFilter(model.InboxFilter{Limit: 10})
	if len(res.Items) != 1 || !res.Items[0].IsEncrypted {
		t.Fatalf("expected encrypted stored notification, got %+v", res.Items)
	}
	// dryRun 同样不得回显 key 或落库。
	dryPayload := `{"title":"DrySecret","body":"dry classified","e2ee":{"enabled":true,"scheme":"jwe-pbes2","key":"` + tempKey + `"},"saveToInbox":false}`
	dResp, err := http.Post(ts.URL+"/api/v1/notify?dryRun=true", "application/json", strings.NewReader(dryPayload))
	if err != nil {
		t.Fatal(err)
	}
	dRaw, _ := io.ReadAll(dResp.Body)
	dResp.Body.Close()
	if strings.Contains(string(dRaw), tempKey) || strings.Contains(string(dRaw), "dry classified") {
		t.Fatalf("dry-run response leaked secret: %s", string(dRaw))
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
