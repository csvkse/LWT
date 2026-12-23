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
	inboxVersion  uint64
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
	s.insertNotificationLocked(n)
	return s.saveStateLocked()
}

// TryAddNotification 在单次写锁内完成 DedupeWindow 查重与入库，消除并发 TOCTOU。
func (s *Store) TryAddNotification(n model.Notification, now time.Time) (model.Notification, bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if now.IsZero() {
		now = time.Now().UTC()
	}
	if n.DedupeKey != "" {
		cutoff := now.Add(-DedupeWindow)
		for _, existing := range s.notifications {
			if existing.DedupeKey == n.DedupeKey && existing.CreatedAtUTC.After(cutoff) {
				return existing, false, nil
			}
			if existing.CreatedAtUTC.Before(cutoff) {
				break
			}
		}
	}
	normalized := s.insertNotificationLocked(n)
	if err := s.saveStateLocked(); err != nil {
		return normalized, true, err
	}
	return normalized, true, nil
}

func (s *Store) insertNotificationLocked(n model.Notification) model.Notification {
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
	s.inboxVersion++
	return n
}

// InboxVersion 返回收件箱写操作版本号，用于生成弱 ETag。
func (s *Store) InboxVersion() uint64 {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.inboxVersion
}

// ListNotificationsAfterID 返回 lastEventID 之后按时间正序排列的最多 limit 条通知；找不到返回空切片。
func (s *Store) ListNotificationsAfterID(lastEventID string, limit int) []model.Notification {
	if lastEventID == "" || limit <= 0 {
		return []model.Notification{}
	}
	s.mu.RLock()
	defer s.mu.RUnlock()
	idx := -1
	for i := range s.notifications {
		if s.notifications[i].ID == lastEventID {
			idx = i
			break
		}
	}
	if idx < 0 {
		return []model.Notification{}
	}
	// notifications 按时间倒序（最新在前），比 lastEventID 更新的条目位于 [0, idx)。
	count := idx
	if count > limit {
		count = limit
	}
	out := make([]model.Notification, 0, count)
	for i := count - 1; i >= 0; i-- {
		out = append(out, s.notifications[i])
	}
	return out
}

// InboxFilter 与 model.InboxFilter 为同一类型别名，便于调用方以 store.InboxFilter 引用。
type InboxFilter = model.InboxFilter

func argString(v any) string {
	if s, ok := v.(string); ok {
		return s
	}
	return ""
}

func argInt(v any) int {
	switch x := v.(type) {
	case int:
		return x
	case int64:
		return int(x)
	case float64:
		return int(x)
	}
	return 0
}

func argBool(v any) bool {
	if b, ok := v.(bool); ok {
		return b
	}
	return false
}

func filterArg(arg any) (model.InboxFilter, bool) {
	switch f := arg.(type) {
	case model.InboxFilter:
		return f, true
	case *model.InboxFilter:
		if f != nil {
			return *f, true
		}
	}
	return model.InboxFilter{}, false
}

// ListInbox 兼容旧签名（cursor, limit, unreadOnly, severity, tag），也接受单个 InboxFilter。
func (s *Store) ListInbox(args ...any) model.InboxResponse {
	if len(args) == 1 {
		if f, ok := filterArg(args[0]); ok {
			return s.ListInboxByFilter(f)
		}
	}
	var f model.InboxFilter
	if len(args) > 0 {
		f.Cursor = argString(args[0])
	}
	if len(args) > 1 {
		f.Limit = argInt(args[1])
	}
	if len(args) > 2 {
		f.UnreadOnly = argBool(args[2])
	}
	if len(args) > 3 {
		f.Severity = argString(args[3])
	}
	if len(args) > 4 {
		f.Tag = argString(args[4])
	}
	return s.ListInboxByFilter(f)
}

// ListInboxFiltered 兼容旧位置参数签名，同时接受单个 InboxFilter。
func (s *Store) ListInboxFiltered(args ...any) model.InboxResponse {
	if len(args) == 1 {
		if f, ok := filterArg(args[0]); ok {
			return s.ListInboxByFilter(f)
		}
	}
	var f model.InboxFilter
	if len(args) > 0 {
		f.Cursor = argString(args[0])
	}
	if len(args) > 1 {
		f.Limit = argInt(args[1])
	}
	if len(args) > 2 {
		f.UnreadOnly = argBool(args[2])
	}
	if len(args) > 3 {
		f.IncludeArchived = argBool(args[3])
	}
	if len(args) > 4 {
		f.ArchivedOnly = argBool(args[4])
	}
	if len(args) > 5 {
		f.Severity = argString(args[5])
	}
	if len(args) > 6 {
		f.Tag = argString(args[6])
	}
	if len(args) > 7 {
		f.Keyword = argString(args[7])
	}
	if len(args) > 8 {
		if t, ok := args[8].(time.Time); ok {
			f.Since = t
		}
	}
	return s.ListInboxByFilter(f)
}

// ListInboxFilter / ListInboxWithFilter 为结构化过滤的显式别名。
func (s *Store) ListInboxFilter(f model.InboxFilter) model.InboxResponse {
	return s.ListInboxByFilter(f)
}

func (s *Store) ListInboxWithFilter(f model.InboxFilter) model.InboxResponse {
	return s.ListInboxByFilter(f)
}

type compiledInboxFilter struct {
	filter       model.InboxFilter
	kw           string
	types        []string
	tagRules     []string
	matchAllTags bool
	excludeRules []string
	tagGroup     string
	since        time.Time
}

func splitCommaValues(raw string) []string {
	if strings.TrimSpace(raw) == "" {
		return nil
	}
	parts := strings.Split(raw, ",")
	out := make([]string, 0, len(parts))
	for _, p := range parts {
		if v := strings.TrimSpace(p); v != "" {
			out = append(out, v)
		}
	}
	return out
}

func compileInboxFilter(f model.InboxFilter) compiledInboxFilter {
	cf := compiledInboxFilter{
		filter: f,
		kw:     strings.ToLower(strings.TrimSpace(f.Keyword)),
		since:  f.Since,
	}
	seenType := map[string]struct{}{}
	addType := func(raw string) {
		for _, v := range splitCommaValues(raw) {
			key := strings.ToLower(v)
			if _, ok := seenType[key]; ok {
				continue
			}
			seenType[key] = struct{}{}
			cf.types = append(cf.types, key)
		}
	}
	addType(f.Type)
	for _, t := range f.Types {
		addType(t)
	}

	seenTag := map[string]struct{}{}
	addTag := func(raw string) {
		for _, v := range splitCommaValues(raw) {
			key := strings.ToLower(v)
			if _, ok := seenTag[key]; ok {
				continue
			}
			seenTag[key] = struct{}{}
			cf.tagRules = append(cf.tagRules, v)
		}
	}
	addTag(f.Tag)
	for _, t := range f.Tags {
		addTag(t)
	}

	for _, raw := range f.ExcludeTags {
		for _, v := range splitCommaValues(raw) {
			cf.excludeRules = append(cf.excludeRules, v)
		}
	}

	cf.matchAllTags = strings.EqualFold(strings.TrimSpace(f.TagMode), "all")
	g := strings.TrimSpace(f.TagGroup)
	if strings.HasSuffix(g, "/*") {
		g = strings.TrimSpace(strings.TrimSuffix(g, "/*"))
	}
	cf.tagGroup = strings.ToLower(g)
	return cf
}

func tagInGroup(tag, group string) bool {
	if group == "" {
		return true
	}
	tg, _, ok := model.ParseTag(tag)
	if !ok {
		tg = model.DefaultTagGroup
	}
	return strings.EqualFold(tg, group)
}

func tagRuleMatchesList(rules []string, tags []string, matchAll bool) bool {
	if len(rules) == 0 {
		return true
	}
	if matchAll {
		for _, rule := range rules {
			matched := false
			for _, tag := range tags {
				if model.MatchTagRule(rule, tag) {
					matched = true
					break
				}
			}
			if !matched {
				return false
			}
		}
		return true
	}
	for _, rule := range rules {
		for _, tag := range tags {
			if model.MatchTagRule(rule, tag) {
				return true
			}
		}
	}
	return false
}

func matchInboxItem(n model.Notification, cf compiledInboxFilter) bool {
	if cf.filter.ArchivedOnly {
		if !n.IsArchived {
			return false
		}
	} else if !cf.filter.IncludeArchived && n.IsArchived {
		return false
	}
	if cf.filter.UnreadOnly && n.IsRead {
		return false
	}
	if cf.filter.Severity != "" && !strings.EqualFold(n.Severity, cf.filter.Severity) {
		return false
	}
	if len(cf.types) > 0 {
		effective := strings.ToLower(model.EffectiveType(n))
		matched := false
		for _, t := range cf.types {
			if effective == t {
				matched = true
				break
			}
		}
		if !matched {
			return false
		}
	}
	if cf.tagGroup != "" {
		matched := false
		for _, tag := range n.Tags {
			if tagInGroup(tag, cf.tagGroup) {
				matched = true
				break
			}
		}
		if !matched {
			return false
		}
	}
	if len(cf.tagRules) > 0 && !tagRuleMatchesList(cf.tagRules, n.Tags, cf.matchAllTags) {
		return false
	}
	if len(cf.excludeRules) > 0 {
		for _, rule := range cf.excludeRules {
			for _, tag := range n.Tags {
				if model.MatchTagRule(rule, tag) {
					return false
				}
			}
		}
	}
	if cf.kw != "" {
		matchTitle := strings.Contains(strings.ToLower(n.Title), cf.kw)
		matchSummary := strings.Contains(strings.ToLower(n.Summary), cf.kw)
		matchSource := strings.Contains(strings.ToLower(n.Source), cf.kw)
		// 加密通知跳过密文正文匹配，避免 Base64 碎片造成误命中。
		matchBody := !n.IsEncrypted && strings.Contains(strings.ToLower(n.Body), cf.kw)
		if !matchTitle && !matchSummary && !matchSource && !matchBody {
			return false
		}
	}
	if !cf.since.IsZero() && !n.CreatedAtUTC.After(cf.since) {
		return false
	}
	return true
}

func (s *Store) ListInboxByFilter(f model.InboxFilter) model.InboxResponse {
	limit := f.Limit
	if limit <= 0 || limit > 200 {
		limit = 50
	}
	cf := compileInboxFilter(f)
	s.mu.RLock()
	defer s.mu.RUnlock()

	var afterTime time.Time
	var afterID string
	if f.Cursor != "" {
		parts := strings.SplitN(f.Cursor, "|", 2)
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
		if !matchInboxItem(n, cf) {
			continue
		}
		if !n.IsArchived && !n.IsRead {
			unread++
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

// InboxStats 只读聚合过滤结果（读锁内单次遍历，绝不写盘或修改 inboxVersion）。
func (s *Store) InboxStats(f model.InboxFilter) model.InboxStats {
	cf := compileInboxFilter(f)
	stats := model.InboxStats{
		DefaultGroupKey: model.DefaultTagGroup,
		ByType:          []model.InboxTypeStat{},
		BySeverity:      []model.InboxSeverityStat{},
		TopTags:         []model.InboxTopTagStat{},
		TagGroups:       []model.InboxTagGroupStat{},
		ComputedAtUTC:   time.Now().UTC(),
	}
	typeCounts := map[string]int{}
	sevCounts := map[string]int{}
	type tagAgg struct {
		tag   string
		group string
		label string
		count int
	}
	tagCounts := map[string]*tagAgg{}
	type groupAgg struct {
		key      string
		display  string
		count    int
		children map[string]*tagAgg
	}
	groupCounts := map[string]*groupAgg{}

	s.mu.RLock()
	for _, n := range s.notifications {
		if !matchInboxItem(n, cf) {
			continue
		}
		stats.Total++
		if n.IsArchived {
			stats.Archived++
		}
		if !n.IsArchived && !n.IsRead {
			stats.Unread++
		}
		typ := model.EffectiveType(n)
		typeCounts[typ]++
		sev := strings.ToLower(strings.TrimSpace(n.Severity))
		if sev == "" {
			sev = model.SeverityInfo
		}
		sevCounts[sev]++
		if len(n.Tags) == 0 {
			stats.UntaggedCount++
		}
		seenTagForNotif := map[string]struct{}{}
		for _, rawTag := range n.Tags {
			tag := strings.TrimSpace(rawTag)
			if tag == "" {
				continue
			}
			group, label, ok := model.ParseTag(tag)
			if !ok {
				if strings.Contains(tag, "/") {
					continue
				}
				group, label = model.DefaultTagGroup, tag
			}
			key := strings.ToLower(group) + "/" + strings.ToLower(label)
			if _, dup := seenTagForNotif[key]; dup {
				continue
			}
			seenTagForNotif[key] = struct{}{}

			agg, exists := tagCounts[key]
			if !exists {
				agg = &tagAgg{tag: tag, group: group, label: label}
				tagCounts[key] = agg
			}
			agg.count++

			gKey := strings.ToLower(group)
			gAgg, gExists := groupCounts[gKey]
			if !gExists {
				display := group
				if gKey == model.DefaultTagGroup {
					display = "默认"
				}
				gAgg = &groupAgg{key: gKey, display: display, children: map[string]*tagAgg{}}
				groupCounts[gKey] = gAgg
			}
			if strings.EqualFold(gAgg.display, gAgg.key) && gKey != model.DefaultTagGroup {
				gAgg.display = group
			}
			gAgg.count++
			child, cExists := gAgg.children[key]
			if !cExists {
				child = &tagAgg{tag: tag, group: group, label: label}
				gAgg.children[key] = child
			}
			child.count++
		}
	}
	s.mu.RUnlock()

	for typ, count := range typeCounts {
		stats.ByType = append(stats.ByType, model.InboxTypeStat{
			Type:        typ,
			DisplayName: model.TypeDisplayName(typ),
			Count:       count,
		})
	}
	sort.Slice(stats.ByType, func(i, j int) bool {
		if stats.ByType[i].Count != stats.ByType[j].Count {
			return stats.ByType[i].Count > stats.ByType[j].Count
		}
		return stats.ByType[i].Type < stats.ByType[j].Type
	})

	for sev, count := range sevCounts {
		stats.BySeverity = append(stats.BySeverity, model.InboxSeverityStat{Severity: sev, Count: count})
	}
	sort.Slice(stats.BySeverity, func(i, j int) bool {
		ri, rj := model.SeverityRank(stats.BySeverity[i].Severity), model.SeverityRank(stats.BySeverity[j].Severity)
		if ri != rj {
			return ri > rj
		}
		return stats.BySeverity[i].Severity < stats.BySeverity[j].Severity
	})

	for _, agg := range tagCounts {
		stats.TopTags = append(stats.TopTags, model.InboxTopTagStat{
			Tag:   agg.tag,
			Group: agg.group,
			Label: agg.label,
			Count: agg.count,
		})
	}
	sort.Slice(stats.TopTags, func(i, j int) bool {
		if stats.TopTags[i].Count != stats.TopTags[j].Count {
			return stats.TopTags[i].Count > stats.TopTags[j].Count
		}
		return stats.TopTags[i].Tag < stats.TopTags[j].Tag
	})

	for _, gAgg := range groupCounts {
		groupStat := model.InboxTagGroupStat{
			Key:         gAgg.key,
			DisplayName: gAgg.display,
			Count:       gAgg.count,
			Children:    make([]model.InboxTagGroupChild, 0, len(gAgg.children)),
		}
		for _, child := range gAgg.children {
			groupStat.Children = append(groupStat.Children, model.InboxTagGroupChild{
				Tag:   child.tag,
				Label: child.label,
				Count: child.count,
			})
		}
		sort.Slice(groupStat.Children, func(i, j int) bool {
			if groupStat.Children[i].Count != groupStat.Children[j].Count {
				return groupStat.Children[i].Count > groupStat.Children[j].Count
			}
			return groupStat.Children[i].Label < groupStat.Children[j].Label
		})
		stats.TagGroups = append(stats.TagGroups, groupStat)
	}
	sort.Slice(stats.TagGroups, func(i, j int) bool {
		if stats.TagGroups[i].Count != stats.TagGroups[j].Count {
			return stats.TagGroups[i].Count > stats.TagGroups[j].Count
		}
		return stats.TagGroups[i].Key < stats.TagGroups[j].Key
	})

	return stats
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
		s.inboxVersion++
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
	s.inboxVersion++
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
		s.inboxVersion++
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
