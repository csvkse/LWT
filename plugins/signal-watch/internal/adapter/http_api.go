package adapter

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"sort"
	"strconv"
	"strings"
	"time"

	"lwt/plugins/signal-watch/internal/model"
	"lwt/plugins/signal-watch/internal/netsec"
)

type httpAPIConfig struct {
	URL            string            `json:"url"`
	Method         string            `json:"method"`
	Query          map[string]string `json:"query"`
	Headers        map[string]string `json:"headers"`
	ItemsPath      string            `json:"itemsPath"`
	Mapping        map[string]any    `json:"mapping"`
	CursorNextPath string            `json:"cursorNextPath"`
	AuthEnvRef     string            `json:"authEnvRef"`
	MaxItemsPerRun int               `json:"maxItemsPerRun"`

	// X API v2 specialized mode (Section 2.4(3) & R5)
	XAPIMode               string   `json:"xApiMode"` // "user_timeline_v2"
	XAPIBaseURL            string   `json:"xApiBaseUrl"` // default https://api.x.com
	WatchlistUsernames     []string `json:"watchlistUsernames"`
	MaxResultsPerUser      int      `json:"maxResultsPerUser"`
	MaxPagesPerUser        int      `json:"maxPagesPerUser"`
	ExcludeRetweets        bool     `json:"excludeRetweets"`
	ExcludeRepliesToOthers bool     `json:"excludeRepliesToOthers"`
	MergeSelfThread        bool     `json:"mergeSelfThread"`
}

type HTTPAPIAdapter struct {
	limiter *DomainRateLimiter
}

func NewHTTPAPIAdapter(lim *DomainRateLimiter) *HTTPAPIAdapter {
	return &HTTPAPIAdapter{limiter: lim}
}

func (a *HTTPAPIAdapter) Type() string { return "http_api" }

func (a *HTTPAPIAdapter) Capabilities() AdapterCapabilities {
	return AdapterCapabilities{SupportsCursor: true, SupportsBackfill: true, MaxItemsPerRun: 500}
}

func (a *HTTPAPIAdapter) ValidateConfig(raw json.RawMessage, netCfg model.NetworkConfig) error {
	var cfg httpAPIConfig
	if err := json.Unmarshal(raw, &cfg); err != nil {
		return fmt.Errorf("http_api config: %w", err)
	}
	if cfg.XAPIMode == "user_timeline_v2" {
		if len(cfg.WatchlistUsernames) == 0 {
			return fmt.Errorf("http_api(x): watchlistUsernames cannot be empty")
		}
		base := firstStr(cfg.XAPIBaseURL, "https://api.x.com")
		return netsec.ValidateNetworkConfig(base, netCfg)
	}
	if strings.TrimSpace(cfg.URL) == "" {
		return fmt.Errorf("http_api: url is required")
	}
	return netsec.ValidateNetworkConfig(cfg.URL, netCfg)
}

func (a *HTTPAPIAdapter) Fetch(ctx context.Context, req FetchRequest) (*FetchResult, error) {
	var cfg httpAPIConfig
	if err := json.Unmarshal(req.Source.Config, &cfg); err != nil {
		return nil, &AdapterError{Code: ErrCodeConfigInvalid, Message: err.Error()}
	}
	if cfg.XAPIMode == "user_timeline_v2" {
		return a.fetchXTimelineV2(ctx, req, cfg)
	}
	return a.fetchGenericAPI(ctx, req, cfg)
}

func (a *HTTPAPIAdapter) fetchGenericAPI(ctx context.Context, req FetchRequest, cfg httpAPIConfig) (*FetchResult, error) {
	start := time.Now()
	if err := a.limiter.Wait(ctx, cfg.URL, time.Duration(req.Source.Politeness.MinIntervalSec)*time.Second); err != nil {
		return nil, err
	}
	client, err := getClient(req)
	if err != nil {
		return nil, &AdapterError{Code: ErrCodeConfigInvalid, Message: err.Error()}
	}

	u, err := url.Parse(cfg.URL)
	if err != nil {
		return nil, &AdapterError{Code: ErrCodeConfigInvalid, Message: err.Error()}
	}
	q := u.Query()
	wm := int64(0)
	cursor := ""
	if req.Checkpoint != nil {
		wm = req.Checkpoint.WatermarkUnix
		if wm > int64(req.Source.Politeness.LookbackSec) {
			wm -= int64(req.Source.Politeness.LookbackSec)
		}
		cursor = req.Checkpoint.Cursor
	}
	for k, v := range cfg.Query {
		v = strings.ReplaceAll(v, "{{checkpoint.watermark_unix}}", strconv.FormatInt(wm, 10))
		v = strings.ReplaceAll(v, "{{checkpoint.cursor}}", cursor)
		q.Set(k, v)
	}
	u.RawQuery = q.Encode()

	method := firstStr(strings.ToUpper(cfg.Method), http.MethodGet)
	httpReq, err := http.NewRequestWithContext(ctx, method, u.String(), nil)
	if err != nil {
		return nil, &AdapterError{Code: ErrCodeConfigInvalid, Message: err.Error()}
	}
	httpReq.Header.Set("User-Agent", "LWT-SignalWatch/0.1")
	for k, v := range cfg.Headers {
		httpReq.Header.Set(k, v)
	}
	if cfg.AuthEnvRef != "" {
		if tok := strings.TrimSpace(os.Getenv(cfg.AuthEnvRef)); tok != "" {
			httpReq.Header.Set("Authorization", "Bearer "+tok)
		}
	}

	resp, err := client.Do(httpReq)
	if err != nil {
		return nil, &AdapterError{Code: ErrCodeTransient, Message: err.Error()}
	}
	defer resp.Body.Close()

	if resp.StatusCode == http.StatusTooManyRequests {
		retryAfter, _ := strconv.Atoi(resp.Header.Get("Retry-After"))
		return nil, &AdapterError{Code: ErrCodeRateLimited, Message: "HTTP 429", RetryAfterSec: retryAfter}
	}
	if resp.StatusCode == http.StatusForbidden || resp.StatusCode == http.StatusServiceUnavailable {
		return nil, &AdapterError{Code: ErrCodeChallengeBlocked, Message: fmt.Sprintf("HTTP %d", resp.StatusCode)}
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, &AdapterError{Code: ErrCodeTransient, Message: fmt.Sprintf("HTTP %d", resp.StatusCode)}
	}

	body, err := netsec.ReadBoundedBody(resp, netsec.MaxAPIBodyBytes)
	if err != nil {
		return nil, &AdapterError{Code: ErrCodeTransient, Message: err.Error()}
	}

	var root any
	if err := json.Unmarshal(body, &root); err != nil {
		return nil, &AdapterError{Code: ErrCodeTransient, Message: fmt.Sprintf("invalid json: %v", err)}
	}

	rawItems := extractJSONArray(root, cfg.ItemsPath)
	maxItems := req.MaxItems
	if cfg.MaxItemsPerRun > 0 && (maxItems <= 0 || cfg.MaxItemsPerRun < maxItems) {
		maxItems = cfg.MaxItemsPerRun
	}
	if maxItems <= 0 {
		maxItems = 100
	}
	if req.DryRun && maxItems > 5 {
		maxItems = 5
	}

	now := time.Now().UTC()
	var items []*model.SignalItem
	for _, rawIt := range rawItems {
		if len(items) >= maxItems {
			break
		}
		it := mapJSONItem(rawIt, cfg.Mapping, req.Source, now)
		if it.Title == "" && it.Summary == "" {
			continue
		}
		items = append(items, it)
	}

	nextCP := &model.Checkpoint{
		SourceID:      req.Source.ID,
		WatermarkUnix: now.Unix(),
		Extra:         map[string]any{},
	}
	if cfg.CursorNextPath != "" {
		if curVal := extractJSONString(root, cfg.CursorNextPath); curVal != "" {
			nextCP.Cursor = curVal
		}
	}
	return &FetchResult{
		Items:          items,
		NextCheckpoint: nextCP,
		LatencyMs:      time.Since(start).Milliseconds(),
	}, nil
}

// fetchXTimelineV2 implements Section 2.4(3) & R5:
// 1. username -> user_id resolution cache (TTL 24h) in checkpoint.extra.user_id_map
// 2. per-user since_id cursor & maxPagesPerUser pagination
// 3. Self-Thread merge by conversation_id + same author_id replied_to + quoted block
func (a *HTTPAPIAdapter) fetchXTimelineV2(ctx context.Context, req FetchRequest, cfg httpAPIConfig) (*FetchResult, error) {
	start := time.Now()
	token := strings.TrimSpace(os.Getenv(cfg.AuthEnvRef))
	if token == "" {
		return nil, &AdapterError{Code: ErrCodeConfigInvalid, Message: fmt.Sprintf("missing env token %q", cfg.AuthEnvRef)}
	}
	client, err := getClient(req)
	if err != nil {
		return nil, &AdapterError{Code: ErrCodeConfigInvalid, Message: err.Error()}
	}
	baseURL := strings.TrimRight(firstStr(cfg.XAPIBaseURL, "https://api.x.com"), "/")

	extra := map[string]any{}
	if req.Checkpoint != nil && req.Checkpoint.Extra != nil {
		for k, v := range req.Checkpoint.Extra {
			extra[k] = v
		}
	}

	userIDMap := toStringMap(extra["user_id_map"])
	sinceIDs := toStringMap(extra["since_ids"])
	var mapUpdatedUnix int64
	if f, ok := extra["user_id_map_updated_unix"].(float64); ok {
		mapUpdatedUnix = int64(f)
	}

	now := time.Now().UTC()
	needResolve := now.Unix()-mapUpdatedUnix > 24*3600
	for _, un := range cfg.WatchlistUsernames {
		if userIDMap[strings.ToLower(un)] == "" {
			needResolve = true
			break
		}
	}
	if needResolve {
		resolved, err := resolveXUserIDs(ctx, client, baseURL, token, cfg.WatchlistUsernames)
		if err == nil {
			for k, v := range resolved {
				userIDMap[strings.ToLower(k)] = v
			}
			extra["user_id_map"] = userIDMap
			extra["user_id_map_updated_unix"] = float64(now.Unix())
		}
	}

	maxPerUser := cfg.MaxResultsPerUser
	if maxPerUser <= 0 || maxPerUser > 100 {
		maxPerUser = 20
	}
	maxPages := cfg.MaxPagesPerUser
	if maxPages <= 0 {
		maxPages = 2
	}
	if req.DryRun {
		maxPages = 1
		if maxPerUser > 5 {
			maxPerUser = 5
		}
	}

	var allItems []*model.SignalItem
	for _, uname := range cfg.WatchlistUsernames {
		uid := userIDMap[strings.ToLower(uname)]
		if uid == "" {
			continue
		}
		var userTweets []xTweet
		nextToken := ""
		sinceID := sinceIDs[uid]
		for page := 0; page < maxPages; page++ {
			if err := a.limiter.Wait(ctx, baseURL, time.Duration(req.Source.Politeness.MinIntervalSec)*time.Second); err != nil {
				return nil, err
			}
			q := url.Values{}
			q.Set("max_results", strconv.Itoa(maxPerUser))
			q.Set("tweet.fields", "created_at,public_metrics,conversation_id,referenced_tweets,author_id,note_tweet")
			var excludes []string
			if cfg.ExcludeRetweets {
				excludes = append(excludes, "retweets")
			}
			if len(excludes) > 0 {
				q.Set("exclude", strings.Join(excludes, ","))
			}
			if sinceID != "" && !req.DryRun {
				q.Set("since_id", sinceID)
			}
			if nextToken != "" {
				q.Set("pagination_token", nextToken)
			}
			endpoint := fmt.Sprintf("%s/2/users/%s/tweets?%s", baseURL, url.PathEscape(uid), q.Encode())
			hreq, _ := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
			hreq.Header.Set("Authorization", "Bearer "+token)
			resp, err := client.Do(hreq)
			if err != nil {
				break
			}
			if resp.StatusCode == http.StatusTooManyRequests {
				resetUnix, _ := strconv.ParseInt(resp.Header.Get("x-rate-limit-reset"), 10, 64)
				_ = resp.Body.Close()
				retryAfter := int(resetUnix - time.Now().Unix())
				if retryAfter < 60 {
					retryAfter = 60
				}
				return nil, &AdapterError{Code: ErrCodeRateLimited, Message: "X API 429", RetryAfterSec: retryAfter}
			}
			body, _ := netsec.ReadBoundedBody(resp, netsec.MaxAPIBodyBytes)
			_ = resp.Body.Close()
			if resp.StatusCode < 200 || resp.StatusCode >= 300 {
				break
			}
			var tr xTimelineResp
			if json.Unmarshal(body, &tr) != nil {
				break
			}
			userTweets = append(userTweets, tr.Data...)
			if tr.Meta.NewestID != "" && (sinceIDs[uid] == "" || compareSnowflake(tr.Meta.NewestID, sinceIDs[uid]) > 0) {
				sinceIDs[uid] = tr.Meta.NewestID
			}
			if tr.Meta.NextToken == "" {
				break
			}
			nextToken = tr.Meta.NextToken
		}

		merged := mergeXSelfThreads(userTweets, uid, uname, req.Source, cfg.ExcludeRepliesToOthers, cfg.MergeSelfThread, now)
		allItems = append(allItems, merged...)
		if req.DryRun && len(allItems) >= 5 {
			allItems = allItems[:5]
			break
		}
	}

	extra["since_ids"] = sinceIDs
	nextCP := &model.Checkpoint{
		SourceID:      req.Source.ID,
		WatermarkUnix: now.Unix(),
		Extra:         extra,
	}
	return &FetchResult{
		Items:          allItems,
		NextCheckpoint: nextCP,
		LatencyMs:      time.Since(start).Milliseconds(),
	}, nil
}

type xTweet struct {
	ID               string `json:"id"`
	AuthorID         string `json:"author_id"`
	ConversationID   string `json:"conversation_id"`
	Text             string `json:"text"`
	CreatedAt        string `json:"created_at"`
	NoteTweet        *struct{ Text string `json:"text"` } `json:"note_tweet"`
	ReferencedTweets []struct {
		Type string `json:"type"`
		ID   string `json:"id"`
	} `json:"referenced_tweets"`
	PublicMetrics struct {
		LikeCount    int64 `json:"like_count"`
		ReplyCount   int64 `json:"reply_count"`
		RetweetCount int64 `json:"retweet_count"`
	} `json:"public_metrics"`
}

type xTimelineResp struct {
	Data []xTweet `json:"data"`
	Meta struct {
		NewestID  string `json:"newest_id"`
		NextToken string `json:"next_token"`
	} `json:"meta"`
}

func resolveXUserIDs(ctx context.Context, client *http.Client, baseURL, token string, usernames []string) (map[string]string, error) {
	endpoint := fmt.Sprintf("%s/2/users/by?usernames=%s", baseURL, url.QueryEscape(strings.Join(usernames, ",")))
	req, _ := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	req.Header.Set("Authorization", "Bearer "+token)
	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	body, err := netsec.ReadBoundedBody(resp, netsec.MaxAPIBodyBytes)
	if err != nil {
		return nil, err
	}
	var res struct {
		Data []struct {
			ID       string `json:"id"`
			Username string `json:"username"`
		} `json:"data"`
	}
	if err := json.Unmarshal(body, &res); err != nil {
		return nil, err
	}
	out := make(map[string]string, len(res.Data))
	for _, u := range res.Data {
		out[strings.ToLower(u.Username)] = u.ID
	}
	return out, nil
}

func mergeXSelfThreads(tweets []xTweet, authorID, username string, src model.SourceConfig, excludeRepliesToOthers, mergeThread bool, now time.Time) []*model.SignalItem {
	// Index author's tweets by ID and group by conversation_id.
	byID := make(map[string]xTweet, len(tweets))
	for _, tw := range tweets {
		byID[tw.ID] = tw
	}

	groups := make(map[string][]xTweet)
	for _, tw := range tweets {
		isRetweet := false
		isReplyToOther := false
		for _, ref := range tw.ReferencedTweets {
			if ref.Type == "retweeted" {
				isRetweet = true
			}
			if ref.Type == "replied_to" {
				if _, sameAuthor := byID[ref.ID]; !sameAuthor && tw.ConversationID != tw.ID {
					isReplyToOther = true
				}
			}
		}
		if isRetweet {
			continue
		}
		if excludeRepliesToOthers && isReplyToOther {
			continue
		}
		key := tw.ID
		if mergeThread && tw.ConversationID != "" {
			key = tw.ConversationID
		}
		groups[key] = append(groups[key], tw)
	}

	var items []*model.SignalItem
	for _, grp := range groups {
		sort.Slice(grp, func(i, j int) bool { return grp[i].CreatedAt < grp[j].CreatedAt })
		root := grp[0]
		var parts []string
		var likes, replies int64
		for _, tw := range grp {
			txt := tw.Text
			if tw.NoteTweet != nil && strings.TrimSpace(tw.NoteTweet.Text) != "" {
				txt = tw.NoteTweet.Text
			}
			for _, ref := range tw.ReferencedTweets {
				if ref.Type == "quoted" {
					txt += fmt.Sprintf("\n\n> Quoted Tweet: https://x.com/i/web/status/%s", ref.ID)
				}
			}
			parts = append(parts, strings.TrimSpace(txt))
			likes += tw.PublicMetrics.LikeCount
			replies += tw.PublicMetrics.ReplyCount
		}
		fullBody := strings.Join(parts, "\n\n---\n\n")
		title := fmt.Sprintf("@%s: %s", username, truncateRunes(parts[0], 100))
		pub, ok := parseTimeFlexible(root.CreatedAt)
		if !ok {
			pub = now
		}
		upv := likes
		cmt := replies
		items = append(items, &model.SignalItem{
			SourceID:           src.ID,
			SourceFamily:       src.SourceFamily,
			Category:           src.Category,
			Kind:               "api_post",
			ExternalUID:        "x:" + root.ID,
			CanonicalURL:       fmt.Sprintf("https://x.com/%s/status/%s", username, root.ID),
			Title:              title,
			Summary:            truncateRunes(fullBody, 600),
			BodyText:           fullBody,
			Authors:            []string{"@" + username},
			PublishedAt:        pub,
			PublishedEstimated: !ok,
			FetchedAt:          now,
			Metrics: model.ItemMetrics{
				Upvotes:  &upv,
				Comments: &cmt,
			},
			Metadata: map[string]any{
				"conversation_id": root.ConversationID,
				"thread_length":   len(grp),
			},
		})
	}
	return items
}

func compareSnowflake(a, b string) int {
	if len(a) != len(b) {
		if len(a) > len(b) {
			return 1
		}
		return -1
	}
	return strings.Compare(a, b)
}

func toStringMap(v any) map[string]string {
	out := map[string]string{}
	if m, ok := v.(map[string]any); ok {
		for k, val := range m {
			if s, ok := val.(string); ok {
				out[k] = s
			}
		}
	} else if m, ok := v.(map[string]string); ok {
		for k, val := range m {
			out[k] = val
		}
	}
	return out
}

// Lightweight JSONPath helpers supporting $.a.b and $.arr[0].field.
func extractJSONPath(root any, path string) any {
	p := strings.TrimPrefix(strings.TrimSpace(path), "$")
	p = strings.TrimPrefix(p, ".")
	if p == "" {
		return root
	}
	cur := root
	for _, seg := range strings.Split(p, ".") {
		if cur == nil {
			return nil
		}
		idx := -1
		if lb := strings.IndexByte(seg, '['); lb >= 0 && strings.HasSuffix(seg, "]") {
			idxStr := seg[lb+1 : len(seg)-1]
			idx, _ = strconv.Atoi(idxStr)
			seg = seg[:lb]
		}
		if seg != "" {
			m, ok := cur.(map[string]any)
			if !ok {
				return nil
			}
			cur = m[seg]
		}
		if idx >= 0 {
			arr, ok := cur.([]any)
			if !ok || idx >= len(arr) {
				return nil
			}
			cur = arr[idx]
		}
	}
	return cur
}

func extractJSONArray(root any, path string) []any {
	v := extractJSONPath(root, path)
	if arr, ok := v.([]any); ok {
		return arr
	}
	return nil
}

func extractJSONString(root any, path string) string {
	v := extractJSONPath(root, path)
	switch t := v.(type) {
	case string:
		return strings.TrimSpace(t)
	case float64:
		return strconv.FormatInt(int64(t), 10)
	default:
		return ""
	}
}

func extractJSONInt64(root any, path string) *int64 {
	v := extractJSONPath(root, path)
	switch t := v.(type) {
	case float64:
		n := int64(t)
		return &n
	case string:
		if n, err := strconv.ParseInt(t, 10, 64); err == nil {
			return &n
		}
	}
	return nil
}

func mapJSONItem(raw any, mapping map[string]any, src model.SourceConfig, now time.Time) *model.SignalItem {
	strField := func(k string) string {
		if p, ok := mapping[k].(string); ok {
			return extractJSONString(raw, p)
		}
		return ""
	}
	var authors []string
	switch av := mapping["authors"].(type) {
	case string:
		if s := extractJSONString(raw, av); s != "" {
			authors = []string{s}
		}
	case []any:
		for _, elem := range av {
			if ps, ok := elem.(string); ok {
				if s := extractJSONString(raw, ps); s != "" {
					authors = append(authors, s)
				}
			}
		}
	}
	pub, ok := parseTimeFlexible(strField("published_at"))
	if !ok {
		pub = now
	}
	it := &model.SignalItem{
		SourceID:           src.ID,
		SourceFamily:       src.SourceFamily,
		Category:           src.Category,
		Kind:               "api_post",
		ExternalUID:        strField("external_uid"),
		CanonicalURL:       strField("canonical_url"),
		Title:              strField("title"),
		Summary:            strField("summary"),
		Authors:            authors,
		PublishedAt:        pub,
		PublishedEstimated: !ok,
		FetchedAt:          now,
	}
	if p, ok := mapping["metrics.upvotes"].(string); ok {
		it.Metrics.Upvotes = extractJSONInt64(raw, p)
	}
	if p, ok := mapping["metrics.comments"].(string); ok {
		it.Metrics.Comments = extractJSONInt64(raw, p)
	}
	if p, ok := mapping["metrics.stars"].(string); ok {
		it.Metrics.Stars = extractJSONInt64(raw, p)
	}
	if p, ok := mapping["metrics.citations"].(string); ok {
		it.Metrics.Citations = extractJSONInt64(raw, p)
	}
	if it.ExternalUID == "" {
		it.ExternalUID = it.CanonicalURL
	}
	return it
}

func truncateRunes(s string, max int) string {
	r := []rune(strings.TrimSpace(s))
	if len(r) <= max {
		return string(r)
	}
	return string(r[:max]) + "..."
}
