package store

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"linuxwebtool.local/notify-center/internal/e2ee"
	"linuxwebtool.local/notify-center/internal/model"
)

const (
	MaxInboxItems    = 2000
	MaxDeliveries    = 4000
	DedupeWindow     = 5 * time.Minute
	stateFileName    = "notify-center-state.json"
	channelsFileName = "channels.json"
	devicesFileName  = "e2ee-devices.json"
)

type persistedState struct {
	Notifications []model.Notification `json:"notifications"`
	Deliveries    []model.Delivery     `json:"deliveries"`
}

type Store struct {
	mu            sync.RWMutex
	stateDir      string
	notifications []model.Notification
	deliveries    []model.Delivery
	channels      map[string]model.ChannelConfig
	e2eeDevices   map[string]model.E2eeDevice
}

func New(stateDir string) (*Store, error) {
	if err := os.MkdirAll(stateDir, 0o700); err != nil {
		return nil, fmt.Errorf("create state dir: %w", err)
	}
	s := &Store{
		stateDir:    stateDir,
		channels:    make(map[string]model.ChannelConfig),
		e2eeDevices: make(map[string]model.E2eeDevice),
	}
	s.load()
	return s, nil
}

func NewID(prefix string) string {
	b := make([]byte, 8)
	_, _ = rand.Read(b)
	return prefix + hex.EncodeToString(b)
}

func (s *Store) FindRecentByDedupe(dedupeKey string, now time.Time) (model.Notification, bool) {
	if dedupeKey == "" {
		return model.Notification{}, false
	}
	s.mu.RLock()
	defer s.mu.RUnlock()
	cutoff := now.Add(-DedupeWindow)
	for _, n := range s.notifications {
		if n.DedupeKey == dedupeKey && n.CreatedAtUTC.After(cutoff) {
			return n, true
		}
		if n.CreatedAtUTC.Before(cutoff) {
			break
		}
	}
	return model.Notification{}, false
}

func (s *Store) AddNotification(n model.Notification) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if n.ID == "" {
		n.ID = NewID("ntf_")
	}
	if n.CreatedAtUTC.IsZero() {
		n.CreatedAtUTC = time.Now().UTC()
	}
	enc := e2ee.Inspect(n.Body, n.Metadata)
	n.IsEncrypted = enc.IsEncrypted
	n.E2eeScheme = enc.Scheme
	n.E2eeFormat = enc.Format
	n.E2eeKid = enc.Kid
	n.Summary = e2ee.ResolveSafeSummary(n.Summary, n.Body, n.Metadata)
	s.notifications = append([]model.Notification{n}, s.notifications...)
	if len(s.notifications) > MaxInboxItems {
		s.notifications = s.notifications[:MaxInboxItems]
	}
	return s.saveStateLocked()
}

func (s *Store) ListInbox(cursor string, limit int, unreadOnly bool, severity, tag string) model.InboxResponse {
	return s.ListInboxFiltered(cursor, limit, unreadOnly, false, false, severity, tag, "")
}

func (s *Store) ListInboxFiltered(cursor string, limit int, unreadOnly, includeArchived, archivedOnly bool, severity, tag, keyword string) model.InboxResponse {
	if limit <= 0 || limit > 200 {
		limit = 50
	}
	kw := strings.ToLower(strings.TrimSpace(keyword))
	s.mu.RLock()
	defer s.mu.RUnlock()

	var afterTime time.Time
	var afterID string
	if cursor != "" {
		parts := strings.SplitN(cursor, "|", 2)
		if len(parts) == 2 {
			if nanos, err := strconv.ParseInt(parts[0], 10, 64); err == nil {
				afterTime = time.Unix(0, nanos).UTC()
				afterID = parts[1]
			}
		}
	}

	unread := 0
	items := make([]model.Notification, 0, limit)
	var lastIncluded model.Notification
	hasMore := false

	for _, n := range s.notifications {
		if !n.IsArchived && !n.IsRead {
			unread++
		}
		if archivedOnly {
			if !n.IsArchived {
				continue
			}
		} else if !includeArchived && n.IsArchived {
			continue
		}
		if unreadOnly && n.IsRead {
			continue
		}
		if severity != "" && !strings.EqualFold(n.Severity, severity) {
			continue
		}
		if tag != "" && !containsStringFold(n.Tags, tag) {
			continue
		}
		if kw != "" {
			matchTitle := strings.Contains(strings.ToLower(n.Title), kw)
			matchSummary := strings.Contains(strings.ToLower(n.Summary), kw)
			matchSource := strings.Contains(strings.ToLower(n.Source), kw)
			// 加密通知跳过密文正文匹配，避免 Base64 碎片造成误命中。
			matchBody := !n.IsEncrypted && strings.Contains(strings.ToLower(n.Body), kw)
			if !matchTitle && !matchSummary && !matchSource && !matchBody {
				continue
			}
		}
		if !afterTime.IsZero() {
			if n.CreatedAtUTC.After(afterTime) || (n.CreatedAtUTC.Equal(afterTime) && n.ID >= afterID) {
				continue
			}
		}
		if len(items) < limit {
			items = append(items, n)
			lastIncluded = n
		} else {
			hasMore = true
		}
	}

	nextCursor := ""
	if hasMore && lastIncluded.ID != "" {
		nextCursor = fmt.Sprintf("%d|%s", lastIncluded.CreatedAtUTC.UnixNano(), lastIncluded.ID)
	}
	return model.InboxResponse{
		Items:       items,
		NextCursor:  nextCursor,
		UnreadCount: unread,
	}
}

func (s *Store) AckNotifications(ids []string, action string) (int, error) {
	if len(ids) == 0 {
		return 0, nil
	}
	if action != "read" && action != "unread" && action != "archive" && action != "unarchive" {
		return 0, errors.New("action 仅支持 read / unread / archive / unarchive")
	}
	set := make(map[string]struct{}, len(ids))
	for _, id := range ids {
		set[id] = struct{}{}
	}

	s.mu.Lock()
	defer s.mu.Unlock()
	now := time.Now().UTC()
	updated := 0
	for i := range s.notifications {
		if _, ok := set[s.notifications[i].ID]; !ok {
			continue
		}
		switch action {
		case "read":
			s.notifications[i].IsRead = true
			s.notifications[i].AckedAtUTC = &now
		case "unread":
			s.notifications[i].IsRead = false
			s.notifications[i].AckedAtUTC = nil
		case "archive":
			s.notifications[i].IsArchived = true
			s.notifications[i].IsRead = true
			s.notifications[i].AckedAtUTC = &now
		case "unarchive":
			s.notifications[i].IsArchived = false
		}
		updated++
	}
	if updated > 0 {
		if err := s.saveStateLocked(); err != nil {
			return updated, err
		}
	}
	return updated, nil
}

func (s *Store) DeleteNotification(id string) (bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	idx := -1
	for i := range s.notifications {
		if s.notifications[i].ID == id {
			idx = i
			break
		}
	}
	if idx < 0 {
		return false, nil
	}
	s.notifications = append(s.notifications[:idx], s.notifications[idx+1:]...)
	if err := s.saveStateLocked(); err != nil {
		return true, err
	}
	return true, nil
}

func (s *Store) DeleteDelivery(id string) (bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	idx := -1
	for i := range s.deliveries {
		if s.deliveries[i].ID == id {
			idx = i
			break
		}
	}
	if idx < 0 {
		return false, nil
	}
	s.deliveries = append(s.deliveries[:idx], s.deliveries[idx+1:]...)
	if err := s.saveStateLocked(); err != nil {
		return true, err
	}
	return true, nil
}

func (s *Store) MarkAllRead() (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := time.Now().UTC()
	updated := 0
	for i := range s.notifications {
		if !s.notifications[i].IsArchived && !s.notifications[i].IsRead {
			s.notifications[i].IsRead = true
			s.notifications[i].AckedAtUTC = &now
			updated++
		}
	}
	if updated > 0 {
		if err := s.saveStateLocked(); err != nil {
			return updated, err
		}
	}
	return updated, nil
}

func (s *Store) ListChannels() []model.ChannelConfig {
	s.mu.RLock()
	defer s.mu.RUnlock()
	out := make([]model.ChannelConfig, 0, len(s.channels))
	for _, c := range s.channels {
		out = append(out, c)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].ID < out[j].ID })
	return out
}

func (s *Store) GetChannel(id string) (model.ChannelConfig, bool) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	c, ok := s.channels[id]
	return c, ok
}

func (s *Store) UpsertChannel(c model.ChannelConfig) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	c.UpdatedAtUTC = time.Now().UTC()
	s.channels[c.ID] = c
	return s.saveChannelsLocked()
}

func (s *Store) DeleteChannel(id string) (bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if _, ok := s.channels[id]; !ok {
		return false, nil
	}
	delete(s.channels, id)
	return true, s.saveChannelsLocked()
}

func (s *Store) AddDelivery(d model.Delivery) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if d.ID == "" {
		d.ID = NewID("dlv_")
	}
	d.UpdatedAtUTC = time.Now().UTC()
	s.deliveries = append([]model.Delivery{d}, s.deliveries...)
	if len(s.deliveries) > MaxDeliveries {
		s.deliveries = s.deliveries[:MaxDeliveries]
	}
	return s.saveStateLocked()
}

func (s *Store) UpdateDelivery(d model.Delivery) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	d.UpdatedAtUTC = time.Now().UTC()
	for i := range s.deliveries {
		if s.deliveries[i].ID == d.ID {
			s.deliveries[i] = d
			return s.saveStateLocked()
		}
	}
	return errors.New("delivery not found")
}

func (s *Store) GetDelivery(id string) (model.Delivery, bool) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	for _, d := range s.deliveries {
		if d.ID == id {
			return d, true
		}
	}
	return model.Delivery{}, false
}

func (s *Store) GetNotification(id string) (model.Notification, bool) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	for _, n := range s.notifications {
		if n.ID == id {
			return n, true
		}
	}
	return model.Notification{}, false
}

func (s *Store) ListDeliveries(status, notificationID, channelID string, limit int) []model.Delivery {
	if limit <= 0 || limit > 500 {
		limit = 100
	}
	s.mu.RLock()
	defer s.mu.RUnlock()
	out := make([]model.Delivery, 0, limit)
	for _, d := range s.deliveries {
		if status != "" && !strings.EqualFold(d.Status, status) {
			continue
		}
		if notificationID != "" && d.NotificationID != notificationID {
			continue
		}
		if channelID != "" && d.ChannelID != channelID {
			continue
		}
		out = append(out, d)
		if len(out) >= limit {
			break
		}
	}
	return out
}

func (s *Store) DueRetries(now time.Time) []model.Delivery {
	s.mu.RLock()
	defer s.mu.RUnlock()
	var out []model.Delivery
	for _, d := range s.deliveries {
		if d.Status == model.DeliveryRetrying && !d.NextRetryAtUTC.IsZero() && !d.NextRetryAtUTC.After(now) {
			out = append(out, d)
		}
	}
	return out
}

func (s *Store) QueueCounts() (pending, retrying, deadLetter int) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	for _, d := range s.deliveries {
		switch d.Status {
		case model.DeliveryPending, model.DeliveryDispatching:
			pending++
		case model.DeliveryRetrying:
			retrying++
		case model.DeliveryDeadLetter:
			deadLetter++
		}
	}
	return
}

func (s *Store) ListE2eeDevices(includeRevoked bool) []model.E2eeDevice {
	s.mu.RLock()
	defer s.mu.RUnlock()
	out := make([]model.E2eeDevice, 0, len(s.e2eeDevices))
	for _, d := range s.e2eeDevices {
		if !includeRevoked && !d.IsActive {
			continue
		}
		out = append(out, d)
	}
	sort.Slice(out, func(i, j int) bool {
		return out[i].CreatedAtUTC.After(out[j].CreatedAtUTC)
	})
	return out
}

func (s *Store) UpsertE2eeDevice(d model.E2eeDevice) (model.E2eeDevice, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := time.Now().UTC()
	// 同 kid 复用既有记录并刷新设备名与激活状态，避免重复设备公钥堆积。
	for id, existing := range s.e2eeDevices {
		if existing.KeyID == d.KeyID {
			existing.DeviceName = d.DeviceName
			existing.Algorithm = d.Algorithm
			existing.PublicKeyJwk = d.PublicKeyJwk
			existing.IsActive = true
			existing.LastSeenUTC = &now
			s.e2eeDevices[id] = existing
			return existing, s.saveDevicesLocked()
		}
	}
	if d.ID == "" {
		d.ID = NewID("dev_")
	}
	if d.CreatedAtUTC.IsZero() {
		d.CreatedAtUTC = now
	}
	d.LastSeenUTC = &now
	d.IsActive = true
	s.e2eeDevices[d.ID] = d
	return d, s.saveDevicesLocked()
}

func (s *Store) RevokeE2eeDevice(id string) (bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	d, ok := s.e2eeDevices[id]
	if !ok {
		return false, nil
	}
	d.IsActive = false
	s.e2eeDevices[id] = d
	return true, s.saveDevicesLocked()
}

func (s *Store) load() {
	if data, err := os.ReadFile(filepath.Join(s.stateDir, stateFileName)); err == nil {
		var ps persistedState
		if json.Unmarshal(data, &ps) == nil {
			for i := range ps.Notifications {
				enc := e2ee.Inspect(ps.Notifications[i].Body, ps.Notifications[i].Metadata)
				if enc.IsEncrypted && !ps.Notifications[i].IsEncrypted {
					ps.Notifications[i].IsEncrypted = true
					ps.Notifications[i].E2eeScheme = enc.Scheme
					ps.Notifications[i].E2eeFormat = enc.Format
					ps.Notifications[i].E2eeKid = enc.Kid
				}
				ps.Notifications[i].Summary = e2ee.ResolveSafeSummary(ps.Notifications[i].Summary, ps.Notifications[i].Body, ps.Notifications[i].Metadata)
			}
			s.notifications = ps.Notifications
			s.deliveries = ps.Deliveries
		}
	}
	if data, err := os.ReadFile(filepath.Join(s.stateDir, channelsFileName)); err == nil {
		var list []model.ChannelConfig
		if json.Unmarshal(data, &list) == nil {
			for _, c := range list {
				s.channels[c.ID] = c
			}
		}
	}
	if data, err := os.ReadFile(filepath.Join(s.stateDir, devicesFileName)); err == nil {
		var list []model.E2eeDevice
		if json.Unmarshal(data, &list) == nil {
			for _, d := range list {
				s.e2eeDevices[d.ID] = d
			}
		}
	}
}

func (s *Store) saveDevicesLocked() error {
	list := make([]model.E2eeDevice, 0, len(s.e2eeDevices))
	for _, d := range s.e2eeDevices {
		list = append(list, d)
	}
	sort.Slice(list, func(i, j int) bool { return list[i].ID < list[j].ID })
	payload, err := json.MarshalIndent(list, "", "  ")
	if err != nil {
		return err
	}
	return writeFileAtomic(filepath.Join(s.stateDir, devicesFileName), payload, 0o600)
}

func (s *Store) saveStateLocked() error {
	payload, err := json.MarshalIndent(persistedState{
		Notifications: s.notifications,
		Deliveries:    s.deliveries,
	}, "", "  ")
	if err != nil {
		return err
	}
	return writeFileAtomic(filepath.Join(s.stateDir, stateFileName), payload, 0o600)
}

func (s *Store) saveChannelsLocked() error {
	list := make([]model.ChannelConfig, 0, len(s.channels))
	for _, c := range s.channels {
		list = append(list, c)
	}
	sort.Slice(list, func(i, j int) bool { return list[i].ID < list[j].ID })
	payload, err := json.MarshalIndent(list, "", "  ")
	if err != nil {
		return err
	}
	return writeFileAtomic(filepath.Join(s.stateDir, channelsFileName), payload, 0o600)
}

func writeFileAtomic(path string, data []byte, mode os.FileMode) error {
	tmp := fmt.Sprintf("%s.%d.%d.tmp", path, os.Getpid(), time.Now().UnixNano())
	f, err := os.OpenFile(tmp, os.O_CREATE|os.O_EXCL|os.O_WRONLY, mode)
	if err != nil {
		return err
	}
	if _, err := f.Write(data); err != nil {
		_ = f.Close()
		_ = os.Remove(tmp)
		return err
	}
	if err := f.Sync(); err != nil {
		_ = f.Close()
		_ = os.Remove(tmp)
		return err
	}
	if err := f.Close(); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	if err := os.Rename(tmp, path); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	_ = os.Chmod(path, mode)
	return nil
}

func containsStringFold(list []string, target string) bool {
	for _, item := range list {
		if strings.EqualFold(item, target) {
			return true
		}
	}
	return false
}
