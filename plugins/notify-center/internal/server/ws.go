package server

import (
	"bufio"
	"crypto/sha1"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"linuxwebtool.local/notify-center/internal/model"
	"linuxwebtool.local/notify-center/internal/store"
)

const (
	wsGUID           = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
	wsMaxPayloadSize = 128 * 1024
	wsWriteTimeout   = 10 * time.Second
	wsPingInterval   = 25 * time.Second

	wsOpCont   = 0x0
	wsOpText   = 0x1
	wsOpBinary = 0x2
	wsOpClose  = 0x8
	wsOpPing   = 0x9
	wsOpPong   = 0xA
)

type wsConn struct {
	conn    net.Conn
	br      *bufio.Reader
	writeMu sync.Mutex
	closed  bool
}

func (c *wsConn) writeFrame(opcode byte, payload []byte) error {
	c.writeMu.Lock()
	defer c.writeMu.Unlock()
	if c.closed {
		return errors.New("websocket closed")
	}
	_ = c.conn.SetWriteDeadline(time.Now().Add(wsWriteTimeout))

	header := make([]byte, 0, 10)
	header = append(header, 0x80|opcode) // FIN = 1
	n := len(payload)
	switch {
	case n <= 125:
		header = append(header, byte(n))
	case n <= 65535:
		header = append(header, 126, byte(n>>8), byte(n))
	default:
		var lenBuf [8]byte
		binary.BigEndian.PutUint64(lenBuf[:], uint64(n))
		header = append(header, 127)
		header = append(header, lenBuf[:]...)
	}

	if _, err := c.conn.Write(header); err != nil {
		return err
	}
	if n > 0 {
		if _, err := c.conn.Write(payload); err != nil {
			return err
		}
	}
	return nil
}

func (c *wsConn) writeJSON(v any) error {
	data, err := json.Marshal(v)
	if err != nil {
		return err
	}
	return c.writeFrame(wsOpText, data)
}

func (c *wsConn) close() {
	c.writeMu.Lock()
	if !c.closed {
		c.closed = true
		_ = c.conn.SetWriteDeadline(time.Now().Add(2 * time.Second))
		_, _ = c.conn.Write([]byte{0x88, 0x02, 0x03, 0xE8}) // Close 1000
		_ = c.conn.Close()
	}
	c.writeMu.Unlock()
}

func (c *wsConn) readMessage() (byte, []byte, error) {
	var msgOp byte
	var assembled []byte
	for {
		op, fin, payload, err := c.readFrame()
		if err != nil {
			return 0, nil, err
		}
		switch op {
		case wsOpPing:
			_ = c.writeFrame(wsOpPong, payload)
			continue
		case wsOpPong:
			continue
		case wsOpClose:
			return wsOpClose, payload, io.EOF
		case wsOpCont:
			if msgOp == 0 {
				return 0, nil, errors.New("unexpected continuation frame")
			}
			if len(assembled)+len(payload) > wsMaxPayloadSize {
				return 0, nil, errors.New("websocket message too large")
			}
			assembled = append(assembled, payload...)
			if fin {
				return msgOp, assembled, nil
			}
		case wsOpText, wsOpBinary:
			if fin {
				return op, payload, nil
			}
			msgOp = op
			assembled = append(assembled[:0], payload...)
		default:
			return 0, nil, fmt.Errorf("unsupported websocket opcode: %d", op)
		}
	}
}

func (c *wsConn) readFrame() (opcode byte, fin bool, payload []byte, err error) {
	var hdr [2]byte
	if _, err = io.ReadFull(c.br, hdr[:]); err != nil {
		return 0, false, nil, err
	}
	fin = (hdr[0] & 0x80) != 0
	opcode = hdr[0] & 0x0F
	masked := (hdr[1] & 0x80) != 0
	if !masked {
		// RFC 6455 §5.1: 客户端发送帧必须掩码。
		return 0, false, nil, errors.New("client websocket frame must be masked")
	}

	payloadLen := uint64(hdr[1] & 0x7F)
	switch payloadLen {
	case 126:
		var ext [2]byte
		if _, err = io.ReadFull(c.br, ext[:]); err != nil {
			return 0, false, nil, err
		}
		payloadLen = uint64(binary.BigEndian.Uint16(ext[:]))
	case 127:
		var ext [8]byte
		if _, err = io.ReadFull(c.br, ext[:]); err != nil {
			return 0, false, nil, err
		}
		payloadLen = binary.BigEndian.Uint64(ext[:])
	}
	if payloadLen > wsMaxPayloadSize {
		return 0, false, nil, errors.New("websocket frame exceeds limit")
	}

	var maskKey [4]byte
	if _, err = io.ReadFull(c.br, maskKey[:]); err != nil {
		return 0, false, nil, err
	}
	payload = make([]byte, payloadLen)
	if payloadLen > 0 {
		if _, err = io.ReadFull(c.br, payload); err != nil {
			return 0, false, nil, err
		}
		for i := range payload {
			payload[i] ^= maskKey[i&3]
		}
	}
	return opcode, fin, payload, nil
}

func headerContainsToken(h http.Header, key, token string) bool {
	for _, val := range h.Values(key) {
		for _, part := range strings.Split(val, ",") {
			if strings.EqualFold(strings.TrimSpace(part), token) {
				return true
			}
		}
	}
	return false
}

func isSameOriginWS(r *http.Request) bool {
	origin := strings.TrimSpace(r.Header.Get("Origin"))
	if origin == "" {
		return true
	}
	u, err := url.Parse(origin)
	if err != nil {
		return false
	}
	return strings.EqualFold(u.Host, r.Host)
}

func upgradeWebSocket(w http.ResponseWriter, r *http.Request) (*wsConn, error) {
	if r.Method != http.MethodGet {
		return nil, errors.New("method not allowed")
	}
	if !headerContainsToken(r.Header, "Connection", "upgrade") ||
		!strings.EqualFold(strings.TrimSpace(r.Header.Get("Upgrade")), "websocket") {
		return nil, errors.New("not a websocket upgrade request")
	}
	if strings.TrimSpace(r.Header.Get("Sec-WebSocket-Version")) != "13" {
		return nil, errors.New("unsupported Sec-WebSocket-Version")
	}
	wsKey := strings.TrimSpace(r.Header.Get("Sec-WebSocket-Key"))
	if wsKey == "" {
		return nil, errors.New("missing Sec-WebSocket-Key")
	}
	if !isSameOriginWS(r) {
		return nil, errors.New("cross-origin websocket rejected")
	}

	hj, ok := w.(http.Hijacker)
	if !ok {
		return nil, errors.New("hijacking unsupported")
	}
	netConn, rw, err := hj.Hijack()
	if err != nil {
		return nil, err
	}

	sum := sha1.Sum([]byte(wsKey + wsGUID))
	accept := base64.StdEncoding.EncodeToString(sum[:])

	var resp strings.Builder
	resp.WriteString("HTTP/1.1 101 Switching Protocols\r\n")
	resp.WriteString("Upgrade: websocket\r\n")
	resp.WriteString("Connection: Upgrade\r\n")
	resp.WriteString("Sec-WebSocket-Accept: ")
	resp.WriteString(accept)
	resp.WriteString("\r\n\r\n")
	if _, err := rw.WriteString(resp.String()); err != nil {
		_ = netConn.Close()
		return nil, err
	}
	if err := rw.Flush(); err != nil {
		_ = netConn.Close()
		return nil, err
	}

	return &wsConn{conn: netConn, br: rw.Reader}, nil
}

type wsInboundMessage struct {
	Type           string              `json:"type"` // register | notify | ack | ping
	ReqID          string              `json:"reqId,omitempty"`
	DeviceID       string              `json:"deviceId,omitempty"`
	ExcludeSelf    *bool               `json:"excludeSelf,omitempty"`
	Request        *model.NotifyRequest `json:"request,omitempty"`
	Wait           bool                `json:"wait,omitempty"`
	IDs            []string            `json:"ids,omitempty"`
	Action         string              `json:"action,omitempty"`
}

// handleWS 提供双向 JSON WebSocket 实时通道（支持防自发自收、状态同步与远程发信/确认）。
func (s *Server) handleWS(w http.ResponseWriter, r *http.Request) {
	ws, err := upgradeWebSocket(w, r)
	if err != nil {
		code := http.StatusBadRequest
		if strings.Contains(err.Error(), "cross-origin") {
			code = http.StatusForbidden
		}
		http.Error(w, err.Error(), code)
		return
	}
	defer ws.close()

	q := r.URL.Query()
	deviceID := strings.TrimSpace(q.Get("deviceId"))
	if deviceID == "" {
		deviceID = strings.TrimSpace(r.Header.Get("X-Client-Device-Id"))
	}
	excludeSelf := !strings.EqualFold(q.Get("excludeSelf"), "false")

	connID := store.NewID("ws_")
	sub, unsub := s.sseHub.SubscribeEvents(connID, deviceID, excludeSelf)
	defer unsub()

	_ = ws.writeJSON(map[string]any{
		"type":         "ready",
		"connId":       connID,
		"deviceId":     deviceID,
		"excludeSelf":  excludeSelf,
		"timestampUtc": time.Now().UTC(),
	})

	done := make(chan struct{})
	defer close(done)

	go func() {
		ticker := time.NewTicker(wsPingInterval)
		defer ticker.Stop()
		for {
			select {
			case <-done:
				return
			case ev, ok := <-sub.Events:
				if !ok {
					return
				}
				if err := ws.writeJSON(ev); err != nil {
					ws.close()
					return
				}
			case <-ticker.C:
				if err := ws.writeFrame(wsOpPing, nil); err != nil {
					ws.close()
					return
				}
			}
		}
	}()

	for {
		op, payload, err := ws.readMessage()
		if err != nil {
			return
		}
		if op != wsOpText {
			continue
		}
		var msg wsInboundMessage
		if err := json.Unmarshal(payload, &msg); err != nil {
			_ = ws.writeJSON(map[string]any{"type": "error", "error": "invalid json message"})
			continue
		}

		switch strings.ToLower(strings.TrimSpace(msg.Type)) {
		case "ping":
			_ = ws.writeJSON(map[string]any{
				"type":         "pong",
				"reqId":        msg.ReqID,
				"timestampUtc": time.Now().UTC(),
			})

		case "register":
			newDev := strings.TrimSpace(msg.DeviceID)
			newExcl := excludeSelf
			if msg.ExcludeSelf != nil {
				newExcl = *msg.ExcludeSelf
				excludeSelf = newExcl
			}
			sub.SetDevice(newDev, newExcl)
			_ = ws.writeJSON(map[string]any{
				"type":        "registered",
				"reqId":       msg.ReqID,
				"connId":      connID,
				"deviceId":    sub.DeviceID(),
				"excludeSelf": newExcl,
			})

		case "notify":
			if msg.Request == nil {
				_ = ws.writeJSON(map[string]any{"type": "notify_result", "reqId": msg.ReqID, "ok": false, "error": "缺少 request"})
				continue
			}
			req := *msg.Request
			if strings.TrimSpace(req.Title) == "" && strings.TrimSpace(req.Body) == "" {
				_ = ws.writeJSON(map[string]any{"type": "notify_result", "reqId": msg.ReqID, "ok": false, "error": "title 或 body 至少填一项"})
				continue
			}
			if len(req.Body) > 64*1024 {
				_ = ws.writeJSON(map[string]any{"type": "notify_result", "reqId": msg.ReqID, "ok": false, "error": "body 超过 64KB 上限"})
				continue
			}
			originDev := strings.TrimSpace(req.OriginDeviceID)
			if originDev == "" {
				originDev = sub.DeviceID()
			}
			if originDev == "" {
				originDev = connID
			}
			src := strings.TrimSpace(req.Source)
			if src == "" {
				src = "ws"
			}
			// 强制绑定真实 connID，杜绝客户端伪造来源。
			resp, err := s.dispatcher.NotifyWithOrigin(req, src, msg.Wait, connID, originDev)
			if err != nil {
				_ = ws.writeJSON(map[string]any{"type": "notify_result", "reqId": msg.ReqID, "ok": false, "error": s.masker.Scrub(err.Error())})
				continue
			}
			_ = ws.writeJSON(map[string]any{
				"type":   "notify_result",
				"reqId":  msg.ReqID,
				"ok":     true,
				"result": resp,
			})

		case "ack":
			action := strings.ToLower(strings.TrimSpace(msg.Action))
			if action == "" {
				action = "read"
			}
			updated, err := s.store.AckNotifications(msg.IDs, action)
			if err != nil {
				_ = ws.writeJSON(map[string]any{"type": "ack_result", "reqId": msg.ReqID, "ok": false, "error": err.Error()})
				continue
			}
			if updated > 0 {
				s.sseHub.BroadcastStateChanged(msg.IDs, action, connID, sub.DeviceID())
			}
			_ = ws.writeJSON(map[string]any{
				"type":    "ack_result",
				"reqId":   msg.ReqID,
				"ok":      true,
				"action":  action,
				"updated": updated,
			})

		default:
			_ = ws.writeJSON(map[string]any{
				"type":  "error",
				"reqId": msg.ReqID,
				"error": "unknown message type: " + msg.Type,
			})
		}
	}
}
