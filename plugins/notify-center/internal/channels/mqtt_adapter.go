package channels

import (
	"bufio"
	"bytes"
	"context"
	"crypto/tls"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/url"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"linuxwebtool.local/notify-center/internal/model"
	"linuxwebtool.local/notify-center/internal/security"
)

// MQTTAdapter 是零外部依赖的纯 Go MQTT v3.1.1 客户端适配器（支持 TCP/TLS、QoS 0/1 发布与订阅收信）。
type MQTTAdapter struct {
	masker *security.Masker
	onMsg  func(channelID, topic string, payload []byte)

	mu      sync.Mutex
	clients map[string]*mqttClientState
}

type mqttClientState struct {
	channelID   string
	brokerURL   string
	clientID    string
	username    string
	password    string
	subTopic    string
	qos         byte
	conn        net.Conn
	writeMu     sync.Mutex
	nextPktID   atomic.Uint32
	pubAckCh    sync.Map // uint16 -> chan struct{}
	cancel      context.CancelFunc
	connected   atomic.Bool
	lastErrText atomic.Value
}

func NewMQTTAdapter(masker *security.Masker, onMsg func(channelID, topic string, payload []byte)) *MQTTAdapter {
	return &MQTTAdapter{
		masker:  masker,
		onMsg:   onMsg,
		clients: make(map[string]*mqttClientState),
	}
}

// Send 实现 ChannelAdapter 接口：向目标渠道的 publishTopic 发布 JSON 通知。
func (m *MQTTAdapter) Send(ctx context.Context, ch model.ChannelConfig, n model.Notification) (int, error) {
	topic := strings.TrimSpace(ch.Settings["publishTopic"])
	if topic == "" {
		return 0, &DeliveryError{Retryable: false, Message: "MQTT 渠道缺少 publishTopic"}
	}
	effectiveDedupeKey := strings.TrimSpace(n.DedupeKey)
	if effectiveDedupeKey == "" {
		effectiveDedupeKey = strings.TrimSpace(n.ID)
	}
	payload, err := json.Marshal(map[string]any{
		"id":             n.ID,
		"source":         n.Source,
		"originDeviceId": n.OriginDeviceID,
		"title":          n.Title,
		"summary":        n.Summary,
		"body":           n.Body,
		"severity":       n.Severity,
		"tags":           n.Tags,
		"metadata":       n.Metadata,
		"isEncrypted":    n.IsEncrypted,
		"e2eeScheme":     n.E2eeScheme,
		"e2eeFormat":     n.E2eeFormat,
		"e2eeKid":        n.E2eeKid,
		"dedupeKey":      effectiveDedupeKey,
		"createdAtUtc":   n.CreatedAtUTC,
	})
	if err != nil {
		return 0, &DeliveryError{Retryable: false, Message: err.Error()}
	}

	qos := parseQoS(ch.Settings["qos"])
	retain := strings.EqualFold(ch.Settings["retain"], "true")

	// 优先复用常驻连接；若未连接则临时直连发送一次，保证无订阅场景也可发消息。
	m.mu.Lock()
	existing := m.clients[ch.ID]
	m.mu.Unlock()
	if existing != nil && existing.connected.Load() {
		if err := existing.publish(ctx, topic, payload, qos, retain); err == nil {
			return 0, nil
		}
	}

	conn, err := dialMQTT(ctx, ch, m.masker)
	if err != nil {
		return 0, &DeliveryError{Retryable: true, Message: m.scrub(err.Error())}
	}
	defer func() {
		_ = sendPacket(conn, []byte{0xE0, 0x00}) // DISCONNECT
		_ = conn.Close()
	}()

	tmp := &mqttClientState{conn: conn}
	if err := tmp.publish(ctx, topic, payload, qos, retain); err != nil {
		return 0, &DeliveryError{Retryable: true, Message: m.scrub(err.Error())}
	}
	return 0, nil
}

// SyncSubscriptions 根据最新渠道配置热同步 MQTT 订阅长连接。
func (m *MQTTAdapter) SyncSubscriptions(channels []model.ChannelConfig) {
	desired := make(map[string]model.ChannelConfig)
	for _, ch := range channels {
		if ch.Type == model.ChannelMQTT && ch.Enabled && ch.CanInbound() && strings.TrimSpace(ch.Settings["subscribeTopic"]) != "" {
			desired[ch.ID] = ch
		}
	}

	m.mu.Lock()
	defer m.mu.Unlock()

	for id, st := range m.clients {
		if _, ok := desired[id]; !ok {
			st.stop()
			delete(m.clients, id)
		}
	}

	for id, ch := range desired {
		broker := strings.TrimSpace(ch.Settings["brokerUrl"])
		subTopic := strings.TrimSpace(ch.Settings["subscribeTopic"])
		username := strings.TrimSpace(ch.Settings["username"])
		password := ResolveSecret(ch, "password", m.masker)
		if cur, ok := m.clients[id]; ok {
			if cur.brokerURL == broker && cur.subTopic == subTopic && cur.username == username && cur.password == password {
				continue
			}
			cur.stop()
			delete(m.clients, id)
		}

		ctx, cancel := context.WithCancel(context.Background())
		st := &mqttClientState{
			channelID: ch.ID,
			brokerURL: broker,
			clientID:  firstNonEmpty(ch.Settings["clientId"], "lwt-notify-"+ch.ID),
			username:  username,
			password:  password,
			subTopic:  subTopic,
			qos:       parseQoS(ch.Settings["qos"]),
			cancel:    cancel,
		}
		m.clients[id] = st
		go m.runLoop(ctx, st, ch)
	}
}

func (m *MQTTAdapter) Status() map[string]string {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := make(map[string]string, len(m.clients))
	for id, st := range m.clients {
		if st.connected.Load() {
			out[id] = "connected"
		} else if v, ok := st.lastErrText.Load().(string); ok && v != "" {
			out[id] = "error: " + v
		} else {
			out[id] = "connecting"
		}
	}
	return out
}

func (m *MQTTAdapter) Close() {
	m.mu.Lock()
	defer m.mu.Unlock()
	for id, st := range m.clients {
		st.stop()
		delete(m.clients, id)
	}
}

func (m *MQTTAdapter) runLoop(ctx context.Context, st *mqttClientState, ch model.ChannelConfig) {
	backoff := 2 * time.Second
	for {
		if ctx.Err() != nil {
			return
		}
		conn, err := dialMQTT(ctx, ch, m.masker)
		if err != nil {
			st.connected.Store(false)
			st.lastErrText.Store(m.scrub(err.Error()))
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
		st.conn = conn
		st.connected.Store(true)
		st.lastErrText.Store("")

		if err := st.subscribe(st.subTopic, st.qos); err != nil {
			st.connected.Store(false)
			st.lastErrText.Store(m.scrub(err.Error()))
			_ = conn.Close()
			continue
		}

		keepCtx, keepCancel := context.WithCancel(ctx)
		go func() {
			t := time.NewTicker(30 * time.Second)
			defer t.Stop()
			for {
				select {
				case <-keepCtx.Done():
					return
				case <-t.C:
					st.writeMu.Lock()
					err := sendPacket(conn, []byte{0xC0, 0x00}) // PINGREQ
					st.writeMu.Unlock()
					if err != nil {
						_ = conn.Close()
						return
					}
				}
			}
		}()

		err = st.readLoop(func(topic string, payload []byte) {
			if m.onMsg != nil {
				m.onMsg(st.channelID, topic, payload)
			}
		})
		keepCancel()
		st.connected.Store(false)
		_ = conn.Close()
		if ctx.Err() != nil {
			return
		}
		if err != nil {
			st.lastErrText.Store(m.scrub(err.Error()))
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(backoff):
		}
	}
}

func (st *mqttClientState) stop() {
	if st.cancel != nil {
		st.cancel()
	}
	if st.conn != nil {
		st.writeMu.Lock()
		_ = sendPacket(st.conn, []byte{0xE0, 0x00})
		st.writeMu.Unlock()
		_ = st.conn.Close()
	}
}

func (st *mqttClientState) subscribe(topic string, qos byte) error {
	pktID := uint16(st.nextPktID.Add(1))
	var body bytes.Buffer
	_ = binary.Write(&body, binary.BigEndian, pktID)
	writeString(&body, topic)
	body.WriteByte(qos)

	st.writeMu.Lock()
	defer st.writeMu.Unlock()
	return sendPacket(st.conn, framePacket(0x82, body.Bytes()))
}

func (st *mqttClientState) publish(ctx context.Context, topic string, payload []byte, qos byte, retain bool) error {
	header := byte(0x30) | (qos << 1)
	if retain {
		header |= 0x01
	}
	var body bytes.Buffer
	writeString(&body, topic)
	var pktID uint16
	var ackCh chan struct{}
	if qos > 0 {
		pktID = uint16(st.nextPktID.Add(1))
		if pktID == 0 {
			pktID = uint16(st.nextPktID.Add(1))
		}
		_ = binary.Write(&body, binary.BigEndian, pktID)
		if st.cancel != nil {
			ackCh = make(chan struct{}, 1)
			st.pubAckCh.Store(pktID, ackCh)
			defer st.pubAckCh.Delete(pktID)
		}
	}
	body.Write(payload)

	st.writeMu.Lock()
	err := sendPacket(st.conn, framePacket(header, body.Bytes()))
	st.writeMu.Unlock()
	if err != nil {
		return err
	}

	if qos == 1 {
		if ackCh != nil {
			select {
			case <-ackCh:
				return nil
			case <-ctx.Done():
				return ctx.Err()
			case <-time.After(10 * time.Second):
				return errors.New("MQTT PUBACK 超时")
			}
		}
		// 一次性短连接：直接等待 PUBACK
		_ = st.conn.SetReadDeadline(time.Now().Add(8 * time.Second))
		r := bufio.NewReader(st.conn)
		pType, _, pBody, rErr := readPacket(r)
		if rErr != nil {
			return fmt.Errorf("读取 PUBACK 失败: %w", rErr)
		}
		if pType != 0x04 || len(pBody) < 2 || binary.BigEndian.Uint16(pBody[:2]) != pktID {
			return errors.New("收到无效 PUBACK")
		}
	}
	return nil
}

func (st *mqttClientState) readLoop(onPublish func(topic string, payload []byte)) error {
	r := bufio.NewReader(st.conn)
	for {
		pType, flags, body, err := readPacket(r)
		if err != nil {
			return err
		}
		switch pType {
		case 0x03: // PUBLISH
			if len(body) < 2 {
				continue
			}
			topicLen := int(binary.BigEndian.Uint16(body[:2]))
			if len(body) < 2+topicLen {
				continue
			}
			topic := string(body[2 : 2+topicLen])
			pos := 2 + topicLen
			qos := (flags >> 1) & 0x03
			var pktID uint16
			if qos > 0 {
				if len(body) < pos+2 {
					continue
				}
				pktID = binary.BigEndian.Uint16(body[pos : pos+2])
				pos += 2
			}
			payload := append([]byte(nil), body[pos:]...)
			if qos == 1 {
				ack := framePacket(0x40, []byte{byte(pktID >> 8), byte(pktID)})
				st.writeMu.Lock()
				_ = sendPacket(st.conn, ack)
				st.writeMu.Unlock()
			}
			if onPublish != nil {
				onPublish(topic, payload)
			}
		case 0x04: // PUBACK
			if len(body) >= 2 {
				id := binary.BigEndian.Uint16(body[:2])
				if v, ok := st.pubAckCh.Load(id); ok {
					select {
					case v.(chan struct{}) <- struct{}{}:
					default:
					}
				}
			}
		case 0x09, 0x0D: // SUBACK / PINGRESP
		}
	}
}

func dialMQTT(ctx context.Context, ch model.ChannelConfig, masker *security.Masker) (net.Conn, error) {
	rawURL := strings.TrimSpace(ch.Settings["brokerUrl"])
	if rawURL == "" {
		return nil, errors.New("MQTT 渠道缺少 brokerUrl")
	}
	u, err := url.Parse(rawURL)
	if err != nil {
		return nil, fmt.Errorf("无效 brokerUrl: %w", err)
	}
	scheme := strings.ToLower(u.Scheme)
	host := u.Host
	useTLS := scheme == "ssl" || scheme == "tls" || scheme == "mqtts"
	if scheme != "tcp" && scheme != "mqtt" && !useTLS {
		return nil, fmt.Errorf("不支持的 MQTT 协议 '%s'", scheme)
	}
	if u.Port() == "" {
		if useTLS {
			host += ":8883"
		} else {
			host += ":1883"
		}
	}

	dialer := &net.Dialer{Timeout: 8 * time.Second}
	var conn net.Conn
	if useTLS {
		conn, err = tls.DialWithDialer(dialer, "tcp", host, &tls.Config{
			ServerName: u.Hostname(),
			MinVersion: tls.VersionTLS12,
		})
	} else {
		conn, err = dialer.DialContext(ctx, "tcp", host)
	}
	if err != nil {
		return nil, err
	}

	username := strings.TrimSpace(ch.Settings["username"])
	password := ResolveSecret(ch, "password", masker)
	clientID := firstNonEmpty(ch.Settings["clientId"], "lwt-notify-"+ch.ID)

	var body bytes.Buffer
	writeString(&body, "MQTT")
	body.WriteByte(0x04) // MQTT 3.1.1
	connectFlags := byte(0x02) // Clean Session
	if username != "" {
		connectFlags |= 0x80
	}
	if password != "" {
		connectFlags |= 0x40
	}
	body.WriteByte(connectFlags)
	_ = binary.Write(&body, binary.BigEndian, uint16(60)) // KeepAlive
	writeString(&body, clientID)
	if username != "" {
		writeString(&body, username)
	}
	if password != "" {
		writeString(&body, password)
	}

	if err := sendPacket(conn, framePacket(0x10, body.Bytes())); err != nil {
		_ = conn.Close()
		return nil, err
	}

	_ = conn.SetReadDeadline(time.Now().Add(8 * time.Second))
	pType, _, pBody, err := readPacket(bufio.NewReader(conn))
	_ = conn.SetReadDeadline(time.Time{})
	if err != nil {
		_ = conn.Close()
		return nil, fmt.Errorf("MQTT CONNACK 失败: %w", err)
	}
	if pType != 0x02 || len(pBody) < 2 || pBody[1] != 0x00 {
		_ = conn.Close()
		code := byte(255)
		if len(pBody) >= 2 {
			code = pBody[1]
		}
		return nil, fmt.Errorf("MQTT 连接被拒绝 (CONNACK code=%d)", code)
	}
	return conn, nil
}

func writeString(b *bytes.Buffer, s string) {
	_ = binary.Write(b, binary.BigEndian, uint16(len(s)))
	b.WriteString(s)
}

func framePacket(fixedHeader byte, body []byte) []byte {
	var out bytes.Buffer
	out.WriteByte(fixedHeader)
	rem := len(body)
	for {
		enc := byte(rem % 128)
		rem /= 128
		if rem > 0 {
			enc |= 0x80
		}
		out.WriteByte(enc)
		if rem == 0 {
			break
		}
	}
	out.Write(body)
	return out.Bytes()
}

func sendPacket(conn net.Conn, pkt []byte) error {
	_ = conn.SetWriteDeadline(time.Now().Add(8 * time.Second))
	_, err := conn.Write(pkt)
	return err
}

func readPacket(r *bufio.Reader) (pType byte, flags byte, body []byte, err error) {
	hdr, err := r.ReadByte()
	if err != nil {
		return 0, 0, nil, err
	}
	pType = hdr >> 4
	flags = hdr & 0x0F
	mult := 1
	rem := 0
	for {
		b, err := r.ReadByte()
		if err != nil {
			return 0, 0, nil, err
		}
		rem += int(b&0x7F) * mult
		if (b & 0x80) == 0 {
			break
		}
		mult *= 128
		if mult > 128*128*128 {
			return 0, 0, nil, errors.New("MQTT remaining length overflow")
		}
	}
	body = make([]byte, rem)
	if _, err := io.ReadFull(r, body); err != nil {
		return 0, 0, nil, err
	}
	return pType, flags, body, nil
}

func parseQoS(raw string) byte {
	if strings.TrimSpace(raw) == "1" {
		return 1
	}
	return 0
}

func firstNonEmpty(a, b string) string {
	if strings.TrimSpace(a) != "" {
		return strings.TrimSpace(a)
	}
	return b
}

func (m *MQTTAdapter) scrub(s string) string {
	if m.masker == nil {
		return s
	}
	return m.masker.Scrub(s)
}
