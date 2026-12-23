package dispatcher

import (
	"context"
	"strings"
	"sync"
	"time"

	"linuxwebtool.local/notify-center/internal/channels"
	"linuxwebtool.local/notify-center/internal/e2ee"
	"linuxwebtool.local/notify-center/internal/model"
	"linuxwebtool.local/notify-center/internal/security"
	"linuxwebtool.local/notify-center/internal/store"
)

// ErrRequestE2ee 用于标识请求级 E2EE 参数或公钥缺失导致的确定性 400 错误（严禁静默降级明文）。
type ErrRequestE2ee struct{ Msg string }

func (e ErrRequestE2ee) Error() string { return e.Msg }

const (
	defaultQueueSize       = 256
	defaultWorkers         = 4
	defaultMaxAttempts     = 4
	defaultRateLimitPerMin = 30
)

type job struct {
	deliveryID     string
	notificationID string
	channelID      string
	e2eeOverride   *model.NotifyE2eeOptions
}

type rateWindow struct {
	mu     sync.Mutex
	counts map[string][]time.Time
}

func newRateWindow() *rateWindow {
	return &rateWindow{counts: make(map[string][]time.Time)}
}

func (r *rateWindow) allow(channelID string, limit int, now time.Time) bool {
	if limit <= 0 {
		limit = defaultRateLimitPerMin
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	cutoff := now.Add(-time.Minute)
	hist := r.counts[channelID]
	kept := hist[:0]
	for _, ts := range hist {
		if ts.After(cutoff) {
			kept = append(kept, ts)
		}
	}
	if len(kept) >= limit {
		r.counts[channelID] = kept
		return false
	}
	r.counts[channelID] = append(kept, now)
	return true
}

// Subscriber 表示一条 SSE 或 WebSocket 实时订阅连接，支持按 connID / deviceID 防自发自收。
type Subscriber struct {
	mu          sync.RWMutex
	ConnID      string
	deviceID    string
	excludeSelf bool
	Events      chan model.RealtimeEvent
}

func (sub *Subscriber) SetDevice(deviceID string, excludeSelf bool) {
	sub.mu.Lock()
	sub.deviceID = strings.TrimSpace(deviceID)
	sub.excludeSelf = excludeSelf
	sub.mu.Unlock()
}

func (sub *Subscriber) DeviceID() string {
	sub.mu.RLock()
	defer sub.mu.RUnlock()
	return sub.deviceID
}

func (sub *Subscriber) shouldSkip(originConnID, originDeviceID string) bool {
	sub.mu.RLock()
	dev := sub.deviceID
	excl := sub.excludeSelf
	sub.mu.RUnlock()
	if !excl {
		return false
	}
	if originConnID != "" && sub.ConnID == originConnID {
		return true
	}
	if originDeviceID != "" && dev != "" && strings.EqualFold(dev, originDeviceID) {
		return true
	}
	return false
}

// SSEHub 维护无忙轮询的 SSE / WebSocket 统一实时事件扇出。
type SSEHub struct {
	mu   sync.Mutex
	subs map[*Subscriber]struct{}
}

func NewSSEHub() *SSEHub {
	return &SSEHub{subs: make(map[*Subscriber]struct{})}
}

func (h *SSEHub) Subscribe() (chan model.Notification, func()) {
	sub, unsub := h.SubscribeEvents("", "", false)
	out := make(chan model.Notification, 32)
	done := make(chan struct{})
	go func() {
		defer close(out)
		for {
			select {
			case <-done:
				return
			case ev, ok := <-sub.Events:
				if !ok {
					return
				}
				if ev.Type == "notification" && ev.Notification != nil {
					select {
					case out <- *ev.Notification:
					default:
					}
				}
			}
		}
	}()
	return out, func() {
		close(done)
		unsub()
	}
}

func (h *SSEHub) SubscribeEvents(connID, deviceID string, excludeSelf bool) (*Subscriber, func()) {
	if strings.TrimSpace(connID) == "" {
		connID = store.NewID("conn_")
	}
	sub := &Subscriber{
		ConnID:      connID,
		deviceID:    strings.TrimSpace(deviceID),
		excludeSelf: excludeSelf,
		Events:      make(chan model.RealtimeEvent, 32),
	}
	h.mu.Lock()
	h.subs[sub] = struct{}{}
	h.mu.Unlock()
	return sub, func() {
		h.mu.Lock()
		if _, ok := h.subs[sub]; ok {
			delete(h.subs, sub)
			close(sub.Events)
		}
		h.mu.Unlock()
	}
}

func (h *SSEHub) Broadcast(n model.Notification) {
	h.BroadcastNotificationExcept(n, "", n.OriginDeviceID)
}

func (h *SSEHub) BroadcastNotificationExcept(n model.Notification, originConnID, originDeviceID string) {
	cp := n
	h.broadcastEvent(model.RealtimeEvent{
		Type:           "notification",
		Notification:   &cp,
		OriginConnID:   originConnID,
		OriginDeviceID: strings.TrimSpace(originDeviceID),
		TimestampUTC:   time.Now().UTC(),
	})
}

func (h *SSEHub) BroadcastStateChanged(ids []string, action, originConnID, originDeviceID string) {
	h.broadcastEvent(model.RealtimeEvent{
		Type:           "state_changed",
		IDs:            ids,
		Action:         action,
		OriginConnID:   originConnID,
		OriginDeviceID: strings.TrimSpace(originDeviceID),
		TimestampUTC:   time.Now().UTC(),
	})
}

func (h *SSEHub) broadcastEvent(ev model.RealtimeEvent) {
	h.mu.Lock()
	defer h.mu.Unlock()
	for sub := range h.subs {
		if sub.shouldSkip(ev.OriginConnID, ev.OriginDeviceID) {
			continue
		}
		select {
		case sub.Events <- ev:
		default:
			// 慢客户端不阻塞分发主链路
		}
	}
}

type Dispatcher struct {
	store   *store.Store
	http    *channels.HTTPAdapter
	mqtt    *channels.MQTTAdapter
	inbound *channels.InboundAdapter
	masker  *security.Masker
	sseHub  *SSEHub
	limiter *rateWindow
	queue   chan job

	ctx    context.Context
	cancel context.CancelFunc
	wg     sync.WaitGroup
}

func New(st *store.Store, httpAdapter *channels.HTTPAdapter, mqttAdapter *channels.MQTTAdapter, inboundAdapter *channels.InboundAdapter, masker *security.Masker, hub *SSEHub) *Dispatcher {
	ctx, cancel := context.WithCancel(context.Background())
	return &Dispatcher{
		store:   st,
		http:    httpAdapter,
		mqtt:    mqttAdapter,
		inbound: inboundAdapter,
		masker:  masker,
		sseHub:  hub,
		limiter: newRateWindow(),
		queue:   make(chan job, defaultQueueSize),
		ctx:     ctx,
		cancel:  cancel,
	}
}

func (d *Dispatcher) Start() {
	for i := 0; i < defaultWorkers; i++ {
		d.wg.Add(1)
		go d.worker()
	}
	d.wg.Add(1)
	go d.retryLoop()
}

func (d *Dispatcher) Stop() {
	d.cancel()
	done := make(chan struct{})
	go func() {
		d.wg.Wait()
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
	}
}

func (d *Dispatcher) Notify(req model.NotifyRequest, source string, wait bool) (model.NotifyResponse, error) {
	return d.NotifyWithOrigin(req, source, wait, "", req.OriginDeviceID)
}

func normalizeSeverity(raw string) string {
	severity := strings.ToLower(strings.TrimSpace(raw))
	if severity == "" || !model.IsValidSeverity(severity) {
		return model.SeverityInfo
	}
	return severity
}

func (d *Dispatcher) NotifyWithOrigin(req model.NotifyRequest, source string, wait bool, originConnID, originDeviceID string) (model.NotifyResponse, error) {
	title := strings.TrimSpace(req.Title)
	body := req.Body
	if title == "" {
		title = "LWT 通知"
	}
	severity := normalizeSeverity(req.Severity)
	notifType, typeWarn := model.NormalizeType(req.Type)
	tags, tagWarnings := model.NormalizeTags(req.Tags)
	warnings := make([]string, 0, len(tagWarnings)+1)
	if typeWarn != "" {
		warnings = append(warnings, typeWarn)
	}
	warnings = append(warnings, tagWarnings...)
	if len(warnings) == 0 {
		warnings = nil
	}

	now := time.Now().UTC()
	dedupeKey := strings.TrimSpace(req.DedupeKey)
	if existing, found := d.store.FindRecentByDedupe(dedupeKey, now); found {
		return model.NotifyResponse{
			OK:             true,
			NotificationID: existing.ID,
			Deduplicated:   true,
			Warnings:       warnings,
		}, nil
	}

	if source == "" {
		source = strings.TrimSpace(req.Source)
	}
	if source == "" {
		source = "api"
	}
	originDeviceID = strings.TrimSpace(originDeviceID)
	if originDeviceID == "" {
		originDeviceID = strings.TrimSpace(req.OriginDeviceID)
	}

	if req.E2ee != nil && req.E2ee.Key != "" && d.masker != nil {
		// 临时请求密钥立即加入脱敏表，绝不落盘、绝不进错误日志。
		d.masker.Register(req.E2ee.Key)
	}

	enc := e2ee.Inspect(body, req.Metadata)
	safeSummary := e2ee.ResolveSafeSummary(req.Summary, body, req.Metadata)

	notif := model.Notification{
		ID:             store.NewID("ntf_"),
		DedupeKey:      dedupeKey,
		Source:         source,
		OriginDeviceID: originDeviceID,
		Title:          title,
		Summary:        safeSummary,
		Body:           body,
		Severity:       severity,
		Type:           notifType,
		Tags:           tags,
		Metadata:       req.Metadata,
		IsEncrypted:    enc.IsEncrypted,
		E2eeScheme:     enc.Scheme,
		E2eeFormat:     enc.Format,
		E2eeKid:        enc.Kid,
		CreatedAtUTC:   now,
	}

	// 请求级显式启用 E2EE 且具备入口加密条件（非对称公钥或传入了临时对称密钥）时，
	// 在入口统一加密一次，确保收件箱、SSE/WS 推送与所有渠道都只看到密文。
	var deliveryOverride *model.NotifyE2eeOptions
	if req.E2ee != nil && req.E2ee.Enabled != nil {
		if *req.E2ee.Enabled && !notif.IsEncrypted {
			scheme := strings.ToLower(strings.TrimSpace(req.E2ee.Scheme))
			if scheme == "" {
				scheme = "jwe-ecdh-p256"
			}
			canEncryptAtIngress := scheme == "jwe-ecdh-p256" || strings.TrimSpace(req.E2ee.Key) != ""
			if canEncryptAtIngress {
				recipients := d.filterRecipients(req.E2ee.Recipients)
				encrypted, encErr := e2ee.EncryptNotification(notif, e2ee.EncryptOptions{
					Scheme:     scheme,
					Scope:      req.E2ee.Scope,
					Secret:     req.E2ee.Key,
					Recipients: recipients,
				})
				if encErr != nil {
					return model.NotifyResponse{}, ErrRequestE2ee{Msg: d.scrubErr(encErr)}
				}
				notif = encrypted
			} else {
				// 对称方案且未传临时 key：交由各出站渠道复用自身的 envSecretKeys/inlineSecrets.e2eeKey
				deliveryOverride = sanitizeOverride(req.E2ee)
			}
		} else if !*req.E2ee.Enabled {
			deliveryOverride = sanitizeOverride(req.E2ee)
		}
	}

	saveInbox := true
	if req.SaveToInbox != nil {
		saveInbox = *req.SaveToInbox
	}
	if saveInbox {
		stored, added, err := d.store.TryAddNotification(notif, now)
		if err != nil {
			return model.NotifyResponse{}, err
		}
		if !added {
			return model.NotifyResponse{
				OK:             true,
				NotificationID: stored.ID,
				Deduplicated:   true,
				Warnings:       warnings,
			}, nil
		}
		notif = stored
		if d.sseHub != nil {
			d.sseHub.BroadcastNotificationExcept(notif, originConnID, originDeviceID)
		}
	} else if d.sseHub != nil {
		d.sseHub.BroadcastNotificationExcept(notif, originConnID, originDeviceID)
	}

	targets, skipped := d.resolveTargets(req.Channels, tags, severity, req.RouteByTags)
	deliveries := make([]model.Delivery, 0, len(targets))
	queued := 0

	for _, ch := range targets {
		maxAttempts := ch.MaxAttempts
		if maxAttempts <= 0 || maxAttempts > 8 {
			maxAttempts = defaultMaxAttempts
		}
		dlv := model.Delivery{
			ID:             store.NewID("dlv_"),
			NotificationID: notif.ID,
			ChannelID:      ch.ID,
			ChannelType:    ch.Type,
			Status:         model.DeliveryPending,
			Attempt:        0,
			MaxAttempts:    maxAttempts,
			UpdatedAtUTC:   now,
		}
		if !d.limiter.allow(ch.ID, ch.RateLimitPerMin, now) {
			dlv.Status = model.DeliveryRetrying
			dlv.NextRetryAtUTC = now.Add(10 * time.Second)
			dlv.LastErrorMasked = "rate_limited"
		}
		if err := d.store.AddDelivery(dlv); err != nil {
			continue
		}
		if wait && dlv.Status == model.DeliveryPending {
			dlv = d.executeDeliveryWithOverride(dlv, ch, notif, deliveryOverride)
		} else if dlv.Status == model.DeliveryPending {
			select {
			case d.queue <- job{deliveryID: dlv.ID, notificationID: notif.ID, channelID: ch.ID, e2eeOverride: deliveryOverride}:
				queued++
			default:
				// 队列满则落为 retrying，由补偿循环稍后投递，绝不丢消息。
				dlv.Status = model.DeliveryRetrying
				dlv.NextRetryAtUTC = now.Add(5 * time.Second)
				dlv.LastErrorMasked = "queue_full"
				_ = d.store.UpdateDelivery(dlv)
			}
		}
		deliveries = append(deliveries, dlv)
	}

	return model.NotifyResponse{
		OK:               true,
		NotificationID:   notif.ID,
		Deduplicated:     false,
		QueuedDeliveries: queued,
		SkippedReasons:   skipped,
		Deliveries:       deliveries,
		Warnings:         warnings,
	}, nil
}

// PreviewTargets 仅执行归一化与目标渠道预检（dry-run），不落库、不广播、不投递、不触发去重缓存。
func (d *Dispatcher) PreviewTargets(req model.NotifyRequest) model.NotifyResponse {
	severity := normalizeSeverity(req.Severity)
	_, typeWarn := model.NormalizeType(req.Type)
	tags, tagWarnings := model.NormalizeTags(req.Tags)
	warnings := make([]string, 0, len(tagWarnings)+1)
	if typeWarn != "" {
		warnings = append(warnings, typeWarn)
	}
	warnings = append(warnings, tagWarnings...)
	if len(warnings) == 0 {
		warnings = nil
	}
	targets, skipped := d.resolveTargets(req.Channels, tags, severity, req.RouteByTags)
	now := time.Now().UTC()
	preview := make([]model.Delivery, 0, len(targets))
	for _, ch := range targets {
		maxAttempts := ch.MaxAttempts
		if maxAttempts <= 0 || maxAttempts > 8 {
			maxAttempts = defaultMaxAttempts
		}
		preview = append(preview, model.Delivery{
			ChannelID:    ch.ID,
			ChannelType:  ch.Type,
			Status:       model.DeliveryPending,
			MaxAttempts:  maxAttempts,
			UpdatedAtUTC: now,
		})
	}
	return model.NotifyResponse{
		OK:               true,
		QueuedDeliveries: len(targets),
		SkippedReasons:   skipped,
		Deliveries:       preview,
		Warnings:         warnings,
	}
}

func (d *Dispatcher) ReplayDelivery(deliveryID string) (model.Delivery, bool) {
	dlv, ok := d.store.GetDelivery(deliveryID)
	if !ok {
		return model.Delivery{}, false
	}
	ch, ok := d.store.GetChannel(dlv.ChannelID)
	if !ok {
		dlv.Status = model.DeliveryDeadLetter
		dlv.LastErrorMasked = "channel_deleted"
		_ = d.store.UpdateDelivery(dlv)
		return dlv, true
	}
	notif, ok := d.store.GetNotification(dlv.NotificationID)
	if !ok {
		dlv.Status = model.DeliveryDeadLetter
		dlv.LastErrorMasked = "notification_evicted"
		_ = d.store.UpdateDelivery(dlv)
		return dlv, true
	}
	dlv.Status = model.DeliveryPending
	dlv.Attempt = 0
	dlv.LastErrorMasked = ""
	dlv.NextRetryAtUTC = time.Time{}
	_ = d.store.UpdateDelivery(dlv)
	dlv = d.executeDelivery(dlv, ch, notif)
	return dlv, true
}

func (d *Dispatcher) TestChannel(ctx context.Context, ch model.ChannelConfig) (int, error) {
	n := model.Notification{
		ID:           store.NewID("tst_"),
		Source:       "channel-test",
		Title:        "LWT 通知中心连通性测试",
		Body:         "这是一条来自 notify-center 的测试通知。",
		Severity:     model.SeverityInfo,
		CreatedAtUTC: time.Now().UTC(),
	}
	n, err := d.applyChannelE2EE(ch, n)
	if err != nil {
		return 0, err
	}
	return d.pickAdapter(ch).Send(ctx, ch, n)
}

func (d *Dispatcher) applyChannelE2EE(ch model.ChannelConfig, n model.Notification) (model.Notification, error) {
	return d.applyChannelE2EEWithOverride(ch, n, nil)
}

func (d *Dispatcher) applyChannelE2EEWithOverride(ch model.ChannelConfig, n model.Notification, override *model.NotifyE2eeOptions) (model.Notification, error) {
	if n.IsEncrypted || e2ee.Inspect(n.Body, n.Metadata).IsEncrypted {
		return n, nil
	}
	chEnabled := strings.EqualFold(strings.TrimSpace(ch.Settings["e2eeEnabled"]), "true")
	chForce := strings.EqualFold(strings.TrimSpace(ch.Settings["e2eeForce"]), "true")

	effectiveEnabled := chEnabled || chForce
	if override != nil && override.Enabled != nil {
		if *override.Enabled {
			effectiveEnabled = true
		} else if !chForce {
			// 仅当渠道未设置 e2eeForce="true" 时允许外部调用跳过加密。
			effectiveEnabled = false
		}
	}
	if !effectiveEnabled {
		return n, nil
	}

	scheme := strings.TrimSpace(ch.Settings["e2eeScheme"])
	scope := strings.TrimSpace(ch.Settings["e2eeScope"])
	secret := channels.ResolveSecret(ch, "e2eeKey", d.masker)
	recipientFilter := splitCSV(ch.Settings["e2eeRecipients"])

	if override != nil {
		if s := strings.TrimSpace(override.Scheme); s != "" {
			scheme = s
		}
		if sc := strings.TrimSpace(override.Scope); sc != "" {
			scope = sc
		}
		if len(override.Recipients) > 0 {
			recipientFilter = override.Recipients
		}
		if override.Key != "" {
			secret = override.Key
		}
	}

	var recipients []model.E2eeDevice
	if scheme == "" || strings.EqualFold(scheme, "jwe-ecdh-p256") {
		recipients = d.filterRecipients(recipientFilter)
	}

	return e2ee.EncryptNotification(n, e2ee.EncryptOptions{
		Scheme:     scheme,
		Scope:      scope,
		Secret:     secret,
		Recipients: recipients,
	})
}

func (d *Dispatcher) filterRecipients(filter []string) []model.E2eeDevice {
	allDevices := d.store.ListE2eeDevices(false)
	if len(filter) == 0 {
		return allDevices
	}
	wanted := make(map[string]struct{}, len(filter))
	for _, part := range filter {
		if p := strings.TrimSpace(part); p != "" {
			wanted[p] = struct{}{}
		}
	}
	var out []model.E2eeDevice
	for _, dev := range allDevices {
		if _, ok := wanted[dev.KeyID]; ok {
			out = append(out, dev)
			continue
		}
		if _, ok := wanted[dev.ID]; ok {
			out = append(out, dev)
		}
	}
	return out
}

func (d *Dispatcher) scrubErr(err error) string {
	if err == nil {
		return ""
	}
	msg := err.Error()
	if d.masker != nil {
		msg = d.masker.Scrub(msg)
	}
	return msg
}

func sanitizeOverride(opt *model.NotifyE2eeOptions) *model.NotifyE2eeOptions {
	if opt == nil {
		return nil
	}
	cp := *opt
	cp.Key = "" // 绝不在队列对象中长期保留明文临时密钥
	return &cp
}

func splitCSV(raw string) []string {
	if strings.TrimSpace(raw) == "" {
		return nil
	}
	var out []string
	for _, p := range strings.Split(raw, ",") {
		if t := strings.TrimSpace(p); t != "" {
			out = append(out, t)
		}
	}
	return out
}

func (d *Dispatcher) resolveTargets(explicitIDs []string, tags []string, severity string, routeByTags *bool) ([]model.ChannelConfig, map[string]string) {
	all := d.store.ListChannels()
	skipped := make(map[string]string)
	explicitSet := make(map[string]struct{}, len(explicitIDs))
	for _, id := range explicitIDs {
		explicitSet[strings.TrimSpace(id)] = struct{}{}
	}
	useTagRouting := routeByTags == nil || *routeByTags

	var targets []model.ChannelConfig
	for _, ch := range all {
		if len(explicitSet) > 0 {
			if _, ok := explicitSet[ch.ID]; !ok {
				continue
			}
		} else if useTagRouting && len(tags) > 0 && !sharesTag(ch.Tags, tags) {
			continue
		}
		if !ch.CanOutbound() {
			if len(explicitSet) > 0 {
				skipped[ch.ID] = "inbound_only"
			}
			continue
		}
		if !ch.Enabled {
			skipped[ch.ID] = "disabled"
			continue
		}
		if ch.MinSeverity != "" && model.SeverityRank(severity) < model.SeverityRank(ch.MinSeverity) {
			skipped[ch.ID] = "severity_below_threshold"
			continue
		}
		targets = append(targets, ch)
	}
	if len(skipped) == 0 {
		skipped = nil
	}
	return targets, skipped
}

func (d *Dispatcher) worker() {
	defer d.wg.Done()
	for {
		select {
		case <-d.ctx.Done():
			return
		case j := <-d.queue:
			dlv, ok := d.store.GetDelivery(j.deliveryID)
			if !ok {
				continue
			}
			ch, ok := d.store.GetChannel(j.channelID)
			if !ok || !ch.Enabled {
				dlv.Status = model.DeliverySkipped
				dlv.LastErrorMasked = "channel_unavailable"
				_ = d.store.UpdateDelivery(dlv)
				continue
			}
			notif, ok := d.store.GetNotification(j.notificationID)
			if !ok {
				dlv.Status = model.DeliveryDeadLetter
				dlv.LastErrorMasked = "notification_evicted"
				_ = d.store.UpdateDelivery(dlv)
				continue
			}
			d.executeDeliveryWithOverride(dlv, ch, notif, j.e2eeOverride)
		}
	}
}

func (d *Dispatcher) retryLoop() {
	defer d.wg.Done()
	t := time.NewTicker(2 * time.Second)
	defer t.Stop()
	for {
		select {
		case <-d.ctx.Done():
			return
		case now := <-t.C:
			for _, dlv := range d.store.DueRetries(now) {
				select {
				case d.queue <- job{deliveryID: dlv.ID, notificationID: dlv.NotificationID, channelID: dlv.ChannelID}:
				default:
					break
				}
			}
		}
	}
}

func (d *Dispatcher) executeDelivery(dlv model.Delivery, ch model.ChannelConfig, notif model.Notification) model.Delivery {
	return d.executeDeliveryWithOverride(dlv, ch, notif, nil)
}

func (d *Dispatcher) executeDeliveryWithOverride(dlv model.Delivery, ch model.ChannelConfig, notif model.Notification, override *model.NotifyE2eeOptions) model.Delivery {
	dlv.Status = model.DeliveryDispatching
	dlv.Attempt++
	_ = d.store.UpdateDelivery(dlv)

	outboundNotif, encErr := d.applyChannelE2EEWithOverride(ch, notif, override)
	if encErr != nil {
		msg := d.scrubErr(encErr)
		dlv.Status = model.DeliveryDeadLetter
		dlv.LastErrorMasked = "e2ee_encrypt_failed: " + msg
		dlv.NextRetryAtUTC = time.Time{}
		_ = d.store.UpdateDelivery(dlv)
		return dlv
	}

	ctx, cancel := context.WithTimeout(d.ctx, 18*time.Second)
	status, err := d.pickAdapter(ch).Send(ctx, ch, outboundNotif)
	cancel()

	dlv.LastHTTPStatus = status
	if err == nil {
		dlv.Status = model.DeliveryDelivered
		dlv.LastErrorMasked = ""
		dlv.NextRetryAtUTC = time.Time{}
		_ = d.store.UpdateDelivery(dlv)
		return dlv
	}

	retryable := true
	if de, ok := err.(*channels.DeliveryError); ok {
		retryable = de.Retryable
	}
	errMsg := err.Error()
	if d.masker != nil {
		errMsg = d.masker.Scrub(errMsg)
	}
	dlv.LastErrorMasked = errMsg

	if !retryable || dlv.Attempt >= dlv.MaxAttempts {
		dlv.Status = model.DeliveryDeadLetter
		dlv.NextRetryAtUTC = time.Time{}
	} else {
		dlv.Status = model.DeliveryRetrying
		dlv.NextRetryAtUTC = time.Now().UTC().Add(backoffDuration(dlv.Attempt))
	}
	_ = d.store.UpdateDelivery(dlv)
	return dlv
}

func (d *Dispatcher) pickAdapter(ch model.ChannelConfig) channels.ChannelAdapter {
	switch ch.Type {
	case model.ChannelMQTT:
		return d.mqtt
	case model.ChannelWS:
		return d.inbound
	default:
		return d.http
	}
}

func backoffDuration(attempt int) time.Duration {
	switch attempt {
	case 1:
		return 2 * time.Second
	case 2:
		return 10 * time.Second
	case 3:
		return 30 * time.Second
	default:
		return 2 * time.Minute
	}
}

func sharesTag(chTags, reqTags []string) bool {
	if len(chTags) == 0 {
		return false
	}
	for _, rt := range reqTags {
		for _, ct := range chTags {
			if model.MatchTagRule(ct, rt) || model.MatchTagRule(rt, ct) {
				return true
			}
		}
	}
	return false
}
