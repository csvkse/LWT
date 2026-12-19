package dispatcher

import (
	"context"
	"strings"
	"sync"
	"time"

	"linuxwebtool.local/notify-center/internal/channels"
	"linuxwebtool.local/notify-center/internal/model"
	"linuxwebtool.local/notify-center/internal/security"
	"linuxwebtool.local/notify-center/internal/store"
)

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

// SSEHub 维护无忙轮询的 SSE 订阅扇出。
type SSEHub struct {
	mu   sync.Mutex
	subs map[chan model.Notification]struct{}
}

func NewSSEHub() *SSEHub {
	return &SSEHub{subs: make(map[chan model.Notification]struct{})}
}

func (h *SSEHub) Subscribe() (chan model.Notification, func()) {
	ch := make(chan model.Notification, 32)
	h.mu.Lock()
	h.subs[ch] = struct{}{}
	h.mu.Unlock()
	return ch, func() {
		h.mu.Lock()
		if _, ok := h.subs[ch]; ok {
			delete(h.subs, ch)
			close(ch)
		}
		h.mu.Unlock()
	}
}

func (h *SSEHub) Broadcast(n model.Notification) {
	h.mu.Lock()
	defer h.mu.Unlock()
	for ch := range h.subs {
		select {
		case ch <- n:
		default:
			// 慢客户端不阻塞分发主链路
		}
	}
}

type Dispatcher struct {
	store   *store.Store
	http    *channels.HTTPAdapter
	mqtt    *channels.MQTTAdapter
	masker  *security.Masker
	sseHub  *SSEHub
	limiter *rateWindow
	queue   chan job

	ctx    context.Context
	cancel context.CancelFunc
	wg     sync.WaitGroup
}

func New(st *store.Store, httpAdapter *channels.HTTPAdapter, mqttAdapter *channels.MQTTAdapter, masker *security.Masker, hub *SSEHub) *Dispatcher {
	ctx, cancel := context.WithCancel(context.Background())
	return &Dispatcher{
		store:   st,
		http:    httpAdapter,
		mqtt:    mqttAdapter,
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
	title := strings.TrimSpace(req.Title)
	body := req.Body
	if title == "" {
		title = "LWT 通知"
	}
	severity := strings.ToLower(strings.TrimSpace(req.Severity))
	if severity == "" {
		severity = model.SeverityInfo
	}
	if !model.IsValidSeverity(severity) {
		severity = model.SeverityInfo
	}

	now := time.Now().UTC()
	dedupeKey := strings.TrimSpace(req.DedupeKey)
	if existing, found := d.store.FindRecentByDedupe(dedupeKey, now); found {
		return model.NotifyResponse{
			OK:             true,
			NotificationID: existing.ID,
			Deduplicated:   true,
		}, nil
	}

	if source == "" {
		source = strings.TrimSpace(req.Source)
	}
	if source == "" {
		source = "api"
	}

	notif := model.Notification{
		ID:           store.NewID("ntf_"),
		DedupeKey:    dedupeKey,
		Source:       source,
		Title:        title,
		Body:         body,
		Severity:     severity,
		Tags:         req.Tags,
		Metadata:     req.Metadata,
		CreatedAtUTC: now,
	}

	saveInbox := true
	if req.SaveToInbox != nil {
		saveInbox = *req.SaveToInbox
	}
	if saveInbox {
		if err := d.store.AddNotification(notif); err != nil {
			return model.NotifyResponse{}, err
		}
		if d.sseHub != nil {
			d.sseHub.Broadcast(notif)
		}
	}

	targets, skipped := d.resolveTargets(req.Channels, req.Tags, severity)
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
			dlv = d.executeDelivery(dlv, ch, notif)
		} else if dlv.Status == model.DeliveryPending {
			select {
			case d.queue <- job{deliveryID: dlv.ID, notificationID: notif.ID, channelID: ch.ID}:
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
	}, nil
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
	return d.pickAdapter(ch).Send(ctx, ch, n)
}

func (d *Dispatcher) resolveTargets(explicitIDs []string, tags []string, severity string) ([]model.ChannelConfig, map[string]string) {
	all := d.store.ListChannels()
	skipped := make(map[string]string)
	explicitSet := make(map[string]struct{}, len(explicitIDs))
	for _, id := range explicitIDs {
		explicitSet[strings.TrimSpace(id)] = struct{}{}
	}

	var targets []model.ChannelConfig
	for _, ch := range all {
		if len(explicitSet) > 0 {
			if _, ok := explicitSet[ch.ID]; !ok {
				continue
			}
		} else if len(tags) > 0 && !sharesTag(ch.Tags, tags) {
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
			d.executeDelivery(dlv, ch, notif)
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
	dlv.Status = model.DeliveryDispatching
	dlv.Attempt++
	_ = d.store.UpdateDelivery(dlv)

	ctx, cancel := context.WithTimeout(d.ctx, 18*time.Second)
	status, err := d.pickAdapter(ch).Send(ctx, ch, notif)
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
	if ch.Type == model.ChannelMQTT {
		return d.mqtt
	}
	return d.http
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
			if strings.EqualFold(rt, ct) {
				return true
			}
		}
	}
	return false
}
