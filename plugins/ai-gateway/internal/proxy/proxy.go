package proxy

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"linuxwebtool.local/ai-gateway/internal/auth"
	"linuxwebtool.local/ai-gateway/internal/breaker"
	"linuxwebtool.local/ai-gateway/internal/config"
	"linuxwebtool.local/ai-gateway/internal/protocol"
	"linuxwebtool.local/ai-gateway/internal/ssrf"
	"linuxwebtool.local/ai-gateway/internal/store"
)

const Version = "1.0.0"

// Proxy implements the data plane (/v1/* and /v1beta/*).
type Proxy struct {
	Store   *store.Store
	Breaker *breaker.Breaker
	Limiter *auth.RateLimiter
	Version string

	// NewGuard is injectable for tests (DNS rebinding etc.).
	NewGuard func(policy ssrf.Policy) *ssrf.Guard

	clientMu   sync.Mutex
	clients    map[string]*http.Client
	concMu     sync.Mutex
	active     int
	keyMu      sync.Mutex
	keyNext    map[string]uint64
	logWriteMu sync.Mutex
}

func New(st *store.Store, br *breaker.Breaker) *Proxy {
	return &Proxy{
		Store:   st,
		Breaker: br,
		Limiter: auth.NewRateLimiter(),
		Version: Version,
		NewGuard: func(policy ssrf.Policy) *ssrf.Guard {
			return ssrf.NewGuard(policy)
		},
		clients: make(map[string]*http.Client),
		keyNext: make(map[string]uint64),
	}
}

func (p *Proxy) nextKeyStart(channelID string, n int) int {
	if n <= 1 {
		return 0
	}
	p.keyMu.Lock()
	defer p.keyMu.Unlock()
	if p.keyNext == nil {
		p.keyNext = make(map[string]uint64)
	}
	cur := p.keyNext[channelID]
	p.keyNext[channelID] = cur + 1
	return int(cur % uint64(n))
}

func (p *Proxy) acquire(max int) bool {
	p.concMu.Lock()
	defer p.concMu.Unlock()
	if p.active >= max {
		return false
	}
	p.active++
	return true
}

// acquireWithWait attempts to acquire a concurrency slot, waiting briefly up to maxWait
// when saturated so bursty multi-agent requests smooth out instead of hard-failing with 429.
func (p *Proxy) acquireWithWait(ctx context.Context, max int, maxWait time.Duration) bool {
	if p.acquire(max) {
		return true
	}
	if maxWait <= 0 {
		return false
	}
	deadline := time.NewTimer(maxWait)
	defer deadline.Stop()
	ticker := time.NewTicker(25 * time.Millisecond)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return false
		case <-deadline.C:
			return false
		case <-ticker.C:
			if p.acquire(max) {
				return true
			}
		}
	}
}

func (p *Proxy) release() {
	p.concMu.Lock()
	p.active--
	p.concMu.Unlock()
}

type logState struct {
	entry   store.LogEntry
	start   time.Time
	proto   string
	logging bool
}

func newLogState(proto string) *logState {
	return &logState{
		start: time.Now(),
		proto: proto,
		entry: store.LogEntry{
			RequestID:       newRequestID(),
			IngressProtocol: proto,
			CreatedAt:       time.Now().UTC().Format(time.RFC3339),
		},
	}
}

func newRequestID() string {
	b := make([]byte, 12)
	if _, err := rand.Read(b); err != nil {
		return "gw_req"
	}
	return "gw_" + hex.EncodeToString(b)
}

func (p *Proxy) finishLog(ls *logState) {
	if ls == nil || ls.logging {
		return
	}
	ls.logging = true
	ls.entry.LatencyMs = time.Since(ls.start).Milliseconds()
	_ = p.Store.AppendLog(ls.entry)
}

func (ls *logState) setClient(c *store.ClientKey) {
	if c != nil {
		ls.entry.ClientKeyID = c.ID
	}
}

func (p *Proxy) writeJSON(w http.ResponseWriter, ls *logState, status int, body []byte) int {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("X-Request-Id", ls.entry.RequestID)
	w.WriteHeader(status)
	n, _ := w.Write(body)
	ls.entry.HTTPStatus = status
	ls.entry.BytesOut += int64(n)
	return n
}

func (p *Proxy) writeError(w http.ResponseWriter, ls *logState, ge *protocol.GatewayError) {
	if ge == nil {
		ge = protocol.NewError(http.StatusInternalServerError, "internal_error", "internal gateway error")
	}
	if ls.entry.ErrorCode == "" {
		ls.entry.ErrorCode = ge.Code
	}
	w.Header().Set("X-Gateway-Error-Category", ge.Code)
	if isRetryableStatus(ge.Status) {
		w.Header().Set("X-Gateway-Retryable", "true")
	} else {
		w.Header().Set("X-Gateway-Retryable", "false")
	}
	body := protocol.ErrorBody(ls.proto, ge)
	p.writeJSON(w, ls, ge.Status, body)
}

// ServeHTTP handles /v1 and /v1beta data plane requests.
func (p *Proxy) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	rule, ge := matchEndpoint(r)
	protoName := "openai_chat"
	if rule != nil {
		protoName = rule.ingressProto
	}
	if r.URL.Path == "/v1beta/models" || strings.HasPrefix(r.URL.Path, "/v1beta/") {
		protoName = protocol.ProtoGemini
	}
	if (strings.HasPrefix(r.URL.Path, "/v1/models") || r.URL.Path == "/models" || strings.HasPrefix(r.URL.Path, "/models/")) && r.Header.Get("anthropic-version") != "" {
		protoName = protocol.ProtoAnthropic
	}
	ls := newLogState(protoName)
	if tid := strings.TrimSpace(r.Header.Get("X-LWT-Trace-Id")); tid != "" {
		if len(tid) > 96 {
			tid = tid[:96]
		}
		ls.entry.TraceID = tid
	} else if tp := strings.TrimSpace(r.Header.Get("traceparent")); tp != "" {
		if len(tp) > 96 {
			tp = tp[:96]
		}
		ls.entry.TraceID = tp
	}
	defer p.finishLog(ls)
	w.Header().Set("X-Request-Id", ls.entry.RequestID)

	snap := p.Store.Snapshot()
	if !snap.Settings.DataPlaneEnabled {
		ls.entry.HTTPStatus = http.StatusNotFound
		ls.entry.ErrorCode = "gateway_disabled"
		p.writeError(w, ls, protocol.NewError(http.StatusNotFound, "gateway_disabled", "data plane is disabled"))
		return
	}
	if ge != nil {
		p.writeError(w, ls, ge)
		return
	}

	// Authentication applies to every data plane endpoint, including /models.
	client, authErr := p.authenticate(r, snap)
	if authErr != nil {
		p.writeError(w, ls, authErr)
		return
	}
	ls.setClient(client)
	p.Store.TouchClientLastUsed(client.ID)

	if rule.models || rule.modelItem {
		if !p.Limiter.Allow(client.ID, client.RateLimitRpm) {
			p.writeError(w, ls, protocol.NewError(http.StatusTooManyRequests, "rate_limited", "client rate limit exceeded"))
			return
		}
		p.handleModels(w, r, ls, snap, client, rule)
		return
	}

	if !p.Limiter.Allow(client.ID, client.RateLimitRpm) {
		p.writeError(w, ls, protocol.NewError(http.StatusTooManyRequests, "rate_limited", "client rate limit exceeded"))
		return
	}
	if !p.acquireWithWait(r.Context(), snap.Settings.MaxConcurrency, 2*time.Second) {
		w.Header().Set("Retry-After", "1")
		p.writeError(w, ls, protocol.NewError(http.StatusTooManyRequests, "rate_limited", "gateway concurrency limit reached"))
		return
	}
	defer p.release()

	// Enforce body size limit.
	limited := http.MaxBytesReader(w, r.Body, snap.Settings.MaxBodyBytes)
	body, err := io.ReadAll(limited)
	if err != nil {
		var mbe *http.MaxBytesError
		if errors.As(err, &mbe) {
			p.writeError(w, ls, protocol.NewError(http.StatusRequestEntityTooLarge, "request_too_large", "request body exceeds configured limit"))
			return
		}
		p.writeError(w, ls, protocol.NewError(http.StatusBadRequest, "invalid_request", "failed to read request body"))
		return
	}
	ls.entry.BytesIn = len(body)
	ct := r.Header.Get("Content-Type")
	if ct != "" && !strings.HasPrefix(strings.ToLower(strings.TrimSpace(ct)), "application/json") {
		p.writeError(w, ls, protocol.NewError(http.StatusBadRequest, "invalid_request", "Content-Type must be application/json"))
		return
	}

	if rule.unsupported != "" {
		p.writeError(w, ls, protocol.NewError(http.StatusNotImplemented, "unsupported_endpoint", rule.unsupported))
		return
	}
	if rule.countTokens {
		p.handleCountTokens(w, ls, snap, client, body)
		return
	}

	// Extract the ingress model and stream flag.
	ingressModel := ""
	stream := rule.streamPath
	includeUsage := false
	streamOptionsSet := false
	switch rule.ingressProto {
	case protocol.ProtoGemini:
		ingressModel = rule.pathModel
		if _, err := protocol.JSONObject(body); err != nil {
			if ge, ok := err.(*protocol.GatewayError); ok {
				p.writeError(w, ls, ge)
			} else {
				p.writeError(w, ls, protocol.NewError(http.StatusBadRequest, "invalid_request", "request body must be a JSON object"))
			}
			return
		}
	default:
		obj, err := protocol.JSONObject(body)
		if err != nil {
			if ge, ok := err.(*protocol.GatewayError); ok {
				p.writeError(w, ls, ge)
			} else {
				p.writeError(w, ls, protocol.NewError(http.StatusBadRequest, "invalid_request", "request body must be a JSON object"))
			}
			return
		}
		ingressModel, _ = obj["model"].(string)
		stream, _ = obj["stream"].(bool)
		if so, ok := obj["stream_options"].(map[string]any); ok {
			streamOptionsSet = true
			includeUsage, _ = so["include_usage"].(bool)
		}
	}
	if strings.TrimSpace(ingressModel) == "" {
		p.writeError(w, ls, protocol.NewError(http.StatusBadRequest, "invalid_request", "model is required"))
		return
	}
	ls.entry.Alias = ingressModel
	ls.entry.Stream = stream

	if err := auth.ValidateScope(client.AllowedProtocols, client.AllowedAliases, rule.ingressProto, ingressModel); err != nil {
		p.writeError(w, ls, protocol.NewError(http.StatusForbidden, "forbidden_scope", err.Error()))
		return
	}

	var targets []store.AliasTarget
	if alias, ok := snap.Aliases[ingressModel]; ok && alias.Enabled {
		targets = append([]store.AliasTarget(nil), alias.Targets...)
	} else if pt := passthroughTargets(snap, client, ingressModel); len(pt) > 0 {
		targets = pt
	} else {
		p.writeError(w, ls, protocol.NewError(http.StatusNotFound, "model_not_found", "model alias not found"))
		return
	}
	sort.SliceStable(targets, func(i, j int) bool { return targets[i].Priority < targets[j].Priority })

	ingressCodec, _ := protocol.CodecFor(rule.ingressProto)
	var canonicalReq *protocol.Request
	canonicalDecoded := false
	var canonicalErr *protocol.GatewayError
	getCanonical := func() (*protocol.Request, *protocol.GatewayError) {
		if canonicalDecoded {
			return canonicalReq, canonicalErr
		}
		canonicalDecoded = true
		req, err := ingressCodec.DecodeRequest(body, ingressModel)
		if err != nil {
			if ge, ok := err.(*protocol.GatewayError); ok {
				canonicalErr = ge
			} else {
				canonicalErr = protocol.NewError(http.StatusBadRequest, "invalid_request", "invalid request")
			}
			return nil, canonicalErr
		}
		canonicalReq = req
		return canonicalReq, nil
	}

	var lastErr *protocol.GatewayError
	var lastStatus int
	var lastRetryAfter string
	attempted := false

	for _, target := range targets {
		ch, ok := snap.Channels[target.ChannelID]
		if !ok || !ch.Enabled {
			continue
		}
		if !protocol.ValidProtocol(ch.UpstreamProtocol) {
			lastErr = protocol.NewError(http.StatusNotImplemented, "unsupported_endpoint", "upstream protocol is not supported")
			continue
		}
		targetCodec, ok := protocol.CodecFor(ch.UpstreamProtocol)
		if !ok {
			lastErr = protocol.NewError(http.StatusNotImplemented, "unsupported_endpoint", "upstream protocol is not supported")
			continue
		}
		allowed, _ := p.Breaker.Allow(ch.ID)
		if !allowed {
			continue
		}
		attempted = true
		sameProtocol := ch.UpstreamProtocol == rule.ingressProto

		// Validate the upstream base URL with SSRF policy.
		policy := ssrf.Policy{
			AllowInsecureHTTP: ch.AllowInsecureHTTP,
			AllowPrivate:      ch.AllowPrivate || snap.Settings.AllowPrivateUpstreamsDefault,
		}
		guard := p.NewGuard(policy)
		if err := guard.ValidateBaseURL(r.Context(), ch.BaseURL); err != nil {
			p.Breaker.Record(ch.ID, breaker.OutcomeRetryable, "ssrf_blocked", 0)
			lastErr = protocol.NewError(http.StatusBadGateway, "upstream_unavailable", "upstream address rejected by SSRF policy")
			lastStatus = http.StatusBadGateway
			continue
		}

		var reqBody []byte
		if sameProtocol {
			if verr := protocol.ValidateSameProtocolImages(ch.UpstreamProtocol, body); verr != nil {
				p.Breaker.Record(ch.ID, breaker.OutcomeAbort, "", 0)
				if ge, ok := verr.(*protocol.GatewayError); ok {
					p.writeError(w, ls, ge)
				} else {
					p.writeError(w, ls, protocol.NewError(http.StatusBadRequest, "invalid_request", "invalid multimodal image payload"))
				}
				return
			}
			switch ch.UpstreamProtocol {
			case protocol.ProtoOpenAIChat, protocol.ProtoAnthropic, protocol.ProtoOpenAIResponses:
				reqBody, err = protocol.RewriteModel(body, target.UpstreamModel)
				if err != nil {
					p.Breaker.Record(ch.ID, breaker.OutcomeAbort, "", 0)
					if ge, ok := err.(*protocol.GatewayError); ok {
						p.writeError(w, ls, ge)
					} else {
						p.writeError(w, ls, protocol.NewError(http.StatusBadRequest, "invalid_request", "invalid request body"))
					}
					return
				}
				if ch.UpstreamProtocol == protocol.ProtoOpenAIChat && stream && !streamOptionsSet {
					reqBody, err = injectOpenAIStreamUsage(reqBody)
					if err != nil {
						p.Breaker.Record(ch.ID, breaker.OutcomeAbort, "", 0)
						p.writeError(w, ls, protocol.NewError(http.StatusBadRequest, "invalid_request", "invalid request body"))
						return
					}
				}
			case protocol.ProtoGemini:
				reqBody = body
			}
		} else {
			creq, ge := getCanonical()
			if ge != nil {
				p.Breaker.Record(ch.ID, breaker.OutcomeAbort, "", 0)
				p.writeError(w, ls, ge)
				return
			}
			reqBody, err = targetCodec.EncodeRequest(creq, target.UpstreamModel, stream)
			if err != nil {
				p.Breaker.Record(ch.ID, breaker.OutcomeAbort, "", 0)
				if ge, ok := err.(*protocol.GatewayError); ok {
					p.writeError(w, ls, ge)
				} else {
					p.writeError(w, ls, protocol.NewError(http.StatusBadRequest, "invalid_request", "failed to encode upstream request"))
				}
				return
			}
		}

		var upstreamURL string
		switch ch.UpstreamProtocol {
		case protocol.ProtoOpenAIChat:
			upstreamURL, err = protocol.OpenAIChatURL(ch.BaseURL)
		case protocol.ProtoAnthropic:
			upstreamURL, err = protocol.AnthropicMessagesURL(ch.BaseURL)
		case protocol.ProtoGemini:
			action := "generateContent"
			if stream {
				action = "streamGenerateContent"
			}
			upstreamURL, err = protocol.GeminiURL(ch.BaseURL, target.UpstreamModel, action, stream)
		}
		if err != nil {
			p.Breaker.Record(ch.ID, breaker.OutcomeAbort, "", 0)
			lastErr = protocol.NewError(http.StatusBadGateway, "upstream_unavailable", "invalid upstream base URL")
			continue
		}

		keys := []string{""}
		if snap.HasKey(ch.ID) {
			ks, derr := snap.DecryptChannelKeys(ch.ID)
			if derr != nil || len(ks) == 0 {
				p.Breaker.Record(ch.ID, breaker.OutcomeAuthFailure, "secret_decrypt_failed", 0)
				lastErr = protocol.NewError(http.StatusBadGateway, "upstream_auth_failed", "upstream credential unavailable")
				continue
			}
			keys = ks
		}
		startIdx := p.nextKeyStart(ch.ID, len(keys))
		var keyFailure *protocol.GatewayError
		var keyFailureReason string
		var keyFailureStatus int
		var keyFailureRetryAfter time.Duration
		var keyFailureKind string

		for ki := 0; ki < len(keys); ki++ {
			key := keys[(startIdx+ki)%len(keys)]
			client := p.httpClient(snap.Settings, policy, guard)
			ctx := r.Context()
			var cancel context.CancelFunc
			timeout := time.Duration(0)
			if stream {
				if snap.Settings.MaxStreamDurationMs > 0 {
					timeout = time.Duration(snap.Settings.MaxStreamDurationMs) * time.Millisecond
				}
				if ch.TimeoutMs > 0 {
					timeout = time.Duration(ch.TimeoutMs) * time.Millisecond
				}
			} else {
				timeout = time.Duration(snap.Settings.NonStreamTimeoutMs) * time.Millisecond
				if ch.TimeoutMs > 0 {
					timeout = time.Duration(ch.TimeoutMs) * time.Millisecond
				}
			}
			if timeout > 0 {
				ctx, cancel = context.WithTimeout(ctx, timeout)
			} else {
				ctx, cancel = context.WithCancel(ctx)
			}

			upReq, err := http.NewRequestWithContext(ctx, http.MethodPost, upstreamURL, strings.NewReader(string(reqBody)))
			if err != nil {
				cancel()
				keyFailureKind = "abort"
				keyFailureReason = "request_build_failed"
				keyFailure = protocol.NewError(http.StatusBadGateway, "upstream_unavailable", "failed to build upstream request")
				keyFailureStatus = 0
				keyFailureRetryAfter = 0
				continue
			}
			upReq.Header.Set("Content-Type", "application/json")
			upReq.Header.Set("User-Agent", "lwt-ai-gateway/"+p.Version)
			if stream {
				upReq.Header.Set("Accept", "text/event-stream")
			} else {
				upReq.Header.Set("Accept", "application/json")
			}
			setAuthHeader(upReq, ch.AuthStyle, key)
			if ch.UpstreamProtocol == protocol.ProtoAnthropic {
				ver := r.Header.Get("anthropic-version")
				if ver == "" {
					ver = "2023-06-01"
				}
				upReq.Header.Set("anthropic-version", ver)
				if beta := strings.TrimSpace(r.Header.Get("anthropic-beta")); beta != "" {
					upReq.Header.Set("anthropic-beta", beta)
				}
			}
			if ch.UpstreamProtocol == protocol.ProtoOpenAIChat && sameProtocol {
				if beta := r.Header.Get("openai-beta"); beta != "" {
					upReq.Header.Set("openai-beta", beta)
				}
			}
			for hk, hv := range sanitizeExtraHeaders(ch.ExtraHeaders) {
				upReq.Header.Set(hk, hv)
			}

			resp, err := client.Do(upReq)
			if err != nil {
				cancel()
				if r.Context().Err() != nil {
					ls.entry.ClientCancelled = true
					ls.entry.ErrorCode = "client_cancelled"
					ls.entry.HTTPStatus = 499
					return
				}
				reason := "network_error"
				ge := protocol.NewError(http.StatusBadGateway, "upstream_unavailable", "upstream request failed")
				if errors.Is(err, ssrf.ErrBlockedIP) || errors.Is(err, ssrf.ErrRedirect) {
					reason = "ssrf_blocked"
					ge = protocol.NewError(http.StatusBadGateway, "upstream_unavailable", "upstream address rejected by SSRF policy")
				} else if errors.Is(err, context.DeadlineExceeded) || isTimeout(err) || errors.Is(ctx.Err(), context.DeadlineExceeded) {
					reason = "upstream_timeout"
					ge = protocol.NewError(http.StatusGatewayTimeout, "upstream_timeout", "upstream request timed out")
				}
				keyFailureKind = "retryable"
				keyFailureReason = reason
				keyFailure = ge
				keyFailureStatus = 0
				keyFailureRetryAfter = 0
				continue
			}

			status := resp.StatusCode
			if status < 200 || status >= 300 {
				retryAfter := parseRetryAfter(resp.Header.Get("Retry-After"))
				_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
				_ = resp.Body.Close()
				cancel()
				if status == http.StatusUnauthorized || status == http.StatusForbidden {
					keyFailureKind = "auth"
					keyFailureReason = "upstream_auth_failed"
					keyFailure = protocol.NewError(http.StatusBadGateway, "upstream_auth_failed", "upstream authentication failed")
					keyFailureStatus = status
					keyFailureRetryAfter = 0
					continue
				}
				if isRetryableStatus(status) {
					ra := time.Duration(0)
					if status == http.StatusTooManyRequests && retryAfter > 0 {
						if retryAfter > 10*time.Minute {
							retryAfter = 10 * time.Minute
						}
						ra = retryAfter
					}
					keyFailureKind = "retryable"
					keyFailureReason = fmt.Sprintf("upstream_%d", status)
					keyFailureStatus = status
					keyFailureRetryAfter = ra
					if status == http.StatusTooManyRequests {
						keyFailure = protocol.NewError(http.StatusTooManyRequests, "upstream_rate_limited", "upstream rate limit exceeded")
					} else if status == http.StatusGatewayTimeout || status == http.StatusRequestTimeout {
						keyFailure = protocol.NewError(http.StatusGatewayTimeout, "upstream_timeout", "upstream timed out")
					} else {
						keyFailure = protocol.NewError(http.StatusBadGateway, "upstream_unavailable", "upstream service unavailable")
					}
					continue
				}
				// Non-retryable client error: do not echo upstream body and do not retry other keys.
				p.Breaker.Record(ch.ID, breaker.OutcomeNonRetryable, fmt.Sprintf("upstream_%d", status), 0)
				ge := mapUpstreamClientError(status)
				p.writeError(w, ls, ge)
				return
			}

			p.Breaker.Record(ch.ID, breaker.OutcomeSuccess, "", 0)
			ls.entry.ChannelID = ch.ID
			ls.entry.UpstreamModel = target.UpstreamModel
			ls.entry.UpstreamProtocol = ch.UpstreamProtocol
			ls.entry.TTFBMs = time.Since(ls.start).Milliseconds()
			defer cancel()
			defer resp.Body.Close()

			if stream {
				p.proxyStream(w, r, resp, ls, snap.Settings, rule.ingressProto, ch.UpstreamProtocol, ingressModel, sameProtocol, ingressCodec, targetCodec, includeUsage)
			} else {
				p.proxyNonStream(w, resp, ls, snap.Settings, rule.ingressProto, ch.UpstreamProtocol, ingressModel, sameProtocol, ingressCodec, targetCodec)
			}
			return
		}

		if keyFailureKind == "auth" {
			p.Breaker.Record(ch.ID, breaker.OutcomeAuthFailure, keyFailureReason, 0)
		} else if keyFailureKind == "retryable" {
			p.Breaker.Record(ch.ID, breaker.OutcomeRetryable, keyFailureReason, keyFailureRetryAfter)
		} else {
			p.Breaker.Record(ch.ID, breaker.OutcomeAbort, "", 0)
		}
		if keyFailureRetryAfter > 0 {
			lastRetryAfter = formatRetryAfter(keyFailureRetryAfter)
		}
		if keyFailure != nil {
			lastErr = keyFailure
		}
		lastStatus = keyFailureStatus
		continue
	}

	if lastStatus == http.StatusTooManyRequests && lastErr != nil {
		if lastRetryAfter != "" {
			w.Header().Set("Retry-After", lastRetryAfter)
		}
		p.writeError(w, ls, lastErr)
		return
	}
	if lastErr != nil {
		p.writeError(w, ls, lastErr)
		return
	}
	if !attempted || len(targets) == 0 {
		p.writeError(w, ls, protocol.NewError(http.StatusServiceUnavailable, "no_available_channel", "no available channel for model"))
		return
	}
	p.writeError(w, ls, protocol.NewError(http.StatusServiceUnavailable, "no_available_channel", "no available channel for model"))
}

func (p *Proxy) authenticate(r *http.Request, snap *store.Snapshot) (*store.ClientKey, *protocol.GatewayError) {
	key, _ := auth.ExtractClientKey(r)
	if key == "" {
		return nil, protocol.NewError(http.StatusUnauthorized, "client_key_invalid", "missing client key")
	}
	hash := auth.HashClientKey(key)
	var matched *store.ClientKey
	for _, c := range snap.Clients {
		cp := c
		if auth.ConstantTimeEqual(hash, c.KeyHash) {
			if matched == nil {
				matched = &cp
			}
		}
	}
	if matched == nil {
		return nil, protocol.NewError(http.StatusUnauthorized, "client_key_invalid", "invalid client key")
	}
	if matched.Status != "active" {
		return nil, protocol.NewError(http.StatusUnauthorized, "client_key_revoked", "client key has been revoked")
	}
	return matched, nil
}

type visibleModel struct {
	ID              string
	Upstream        bool
	ContextWindow   int
	MaxOutputTokens int
}

func aliasAllowedForClient(client *store.ClientKey, alias string) bool {
	if client == nil || len(client.AllowedAliases) == 0 {
		return true
	}
	for _, x := range client.AllowedAliases {
		if x == alias {
			return true
		}
	}
	return false
}

func containsString(list []string, want string) bool {
	for _, v := range list {
		if v == want {
			return true
		}
	}
	return false
}

func channelPassthroughEnabled(snap *store.Snapshot, ch store.Channel) bool {
	return snap.Settings.AllowPassthroughModels || ch.AllowPassthroughModels
}

func passthroughTargets(snap *store.Snapshot, client *store.ClientKey, model string) []store.AliasTarget {
	if !aliasAllowedForClient(client, model) {
		return nil
	}
	channels := make([]store.Channel, 0)
	for _, ch := range snap.Channels {
		if !ch.Enabled || !channelPassthroughEnabled(snap, ch) {
			continue
		}
		if len(ch.AllowedModels) > 0 && !containsString(ch.AllowedModels, model) {
			continue
		}
		channels = append(channels, ch)
	}
	sort.SliceStable(channels, func(i, j int) bool {
		if channels[i].Priority != channels[j].Priority {
			return channels[i].Priority < channels[j].Priority
		}
		return channels[i].ID < channels[j].ID
	})
	out := make([]store.AliasTarget, 0, len(channels))
	for _, ch := range channels {
		out = append(out, store.AliasTarget{ChannelID: ch.ID, UpstreamModel: model, Priority: ch.Priority})
	}
	return out
}

func (p *Proxy) visibleModels(snap *store.Snapshot, client *store.ClientKey) []visibleModel {
	seen := map[string]bool{}
	out := make([]visibleModel, 0)
	for _, a := range snap.SortedAliases() {
		if !a.Enabled {
			continue
		}
		if !aliasAllowedForClient(client, a.Alias) {
			continue
		}
		seen[a.Alias] = true
		out = append(out, visibleModel{
			ID:              a.Alias,
			ContextWindow:   a.ContextWindow,
			MaxOutputTokens: a.MaxOutputTokens,
		})
	}
	channels := make([]store.Channel, 0)
	for _, ch := range snap.Channels {
		if !ch.Enabled || !channelPassthroughEnabled(snap, ch) {
			continue
		}
		channels = append(channels, ch)
	}
	sort.SliceStable(channels, func(i, j int) bool {
		if channels[i].Priority != channels[j].Priority {
			return channels[i].Priority < channels[j].Priority
		}
		return channels[i].ID < channels[j].ID
	})
	for _, ch := range channels {
		models := ch.AllowedModels
		if len(models) == 0 {
			models = ch.SyncedModels
		}
		sorted := append([]string(nil), models...)
		sort.Strings(sorted)
		for _, m := range sorted {
			m = strings.TrimSpace(m)
			if m == "" || seen[m] || !aliasAllowedForClient(client, m) {
				continue
			}
			seen[m] = true
			out = append(out, visibleModel{ID: m, Upstream: true})
		}
	}
	return out
}

func applyModelMeta(obj map[string]any, contextWindow, maxOutputTokens int) map[string]any {
	if contextWindow > 0 {
		obj["context_window"] = contextWindow
	}
	if maxOutputTokens > 0 {
		obj["max_output_tokens"] = maxOutputTokens
	}
	return obj
}

func singleModelBody(format string, m visibleModel) []byte {
	id := m.ID
	switch format {
	case "anthropic":
		b, _ := json.Marshal(applyModelMeta(map[string]any{
			"type":         "model",
			"id":           id,
			"display_name": id,
			"created_at":   "1970-01-01T00:00:00Z",
		}, m.ContextWindow, m.MaxOutputTokens))
		return b
	case "gemini":
		b, _ := json.Marshal(applyModelMeta(map[string]any{
			"name":                       "models/" + id,
			"displayName":                id,
			"description":                "LWT AI Gateway model",
			"version":                    "1",
			"supportedGenerationMethods": []string{"generateContent", "streamGenerateContent"},
		}, m.ContextWindow, m.MaxOutputTokens))
		return b
	default:
		owner := "lwt-ai-gateway"
		if m.Upstream {
			owner = "lwt-upstream"
		}
		b, _ := json.Marshal(applyModelMeta(map[string]any{
			"id": id, "object": "model", "created": 0, "owned_by": owner,
		}, m.ContextWindow, m.MaxOutputTokens))
		return b
	}
}

func modelsBody(format string, models []visibleModel) []byte {
	switch format {
	case "anthropic":
		data := make([]any, 0, len(models))
		for _, m := range models {
			data = append(data, applyModelMeta(map[string]any{
				"type":         "model",
				"id":           m.ID,
				"display_name": m.ID,
				"created_at":   "1970-01-01T00:00:00Z",
			}, m.ContextWindow, m.MaxOutputTokens))
		}
		first, last := "", ""
		if len(models) > 0 {
			first, last = models[0].ID, models[len(models)-1].ID
		}
		b, _ := protocol.MarshalNoEscape(map[string]any{
			"data": data, "has_more": false, "first_id": first, "last_id": last,
		})
		return b
	case "gemini":
		items := make([]any, 0, len(models))
		for _, m := range models {
			items = append(items, applyModelMeta(map[string]any{
				"name":                       "models/" + m.ID,
				"displayName":                m.ID,
				"description":                "LWT AI Gateway alias",
				"version":                    "1",
				"supportedGenerationMethods": []string{"generateContent", "streamGenerateContent"},
			}, m.ContextWindow, m.MaxOutputTokens))
		}
		b, _ := protocol.MarshalNoEscape(map[string]any{"models": items})
		return b
	default:
		data := make([]any, 0, len(models))
		for _, m := range models {
			owner := "lwt-ai-gateway"
			if m.Upstream {
				owner = "lwt-upstream"
			}
			data = append(data, applyModelMeta(map[string]any{
				"id": m.ID, "object": "model", "created": 0, "owned_by": owner,
			}, m.ContextWindow, m.MaxOutputTokens))
		}
		b, _ := protocol.MarshalNoEscape(map[string]any{"object": "list", "data": data})
		return b
	}
}

func (p *Proxy) handleModels(w http.ResponseWriter, r *http.Request, ls *logState, snap *store.Snapshot, client *store.ClientKey, rule *endpointRule) {
	format := "openai"
	if rule.geminiModels {
		format = "gemini"
	} else if r.Header.Get("anthropic-version") != "" {
		format = "anthropic"
		ls.proto = protocol.ProtoAnthropic
	}
	visible := p.visibleModels(snap, client)
	if rule.modelItem {
		for _, m := range visible {
			if m.ID == rule.pathModel {
				body := singleModelBody(format, m)
				p.writeJSON(w, ls, http.StatusOK, body)
				return
			}
		}
		p.writeError(w, ls, protocol.NewError(http.StatusNotFound, "model_not_found", "model not found"))
		return
	}
	body := modelsBody(format, visible)
	p.writeJSON(w, ls, http.StatusOK, body)
}

func (p *Proxy) handleCountTokens(w http.ResponseWriter, ls *logState, snap *store.Snapshot, client *store.ClientKey, body []byte) {
	obj, err := protocol.JSONObject(body)
	if err != nil {
		if ge, ok := err.(*protocol.GatewayError); ok {
			p.writeError(w, ls, ge)
		} else {
			p.writeError(w, ls, protocol.NewError(http.StatusBadRequest, "invalid_request", "request body must be a JSON object"))
		}
		return
	}
	model, _ := obj["model"].(string)
	model = strings.TrimSpace(model)
	if model == "" {
		p.writeError(w, ls, protocol.NewError(http.StatusBadRequest, "invalid_request", "model is required"))
		return
	}
	ls.entry.Alias = model
	if err := auth.ValidateScope(client.AllowedProtocols, client.AllowedAliases, protocol.ProtoAnthropic, model); err != nil {
		p.writeError(w, ls, protocol.NewError(http.StatusForbidden, "forbidden_scope", err.Error()))
		return
	}
	known := false
	if a, ok := snap.Aliases[model]; ok && a.Enabled {
		known = true
	}
	if !known && len(passthroughTargets(snap, client, model)) > 0 {
		known = true
	}
	if !known {
		p.writeError(w, ls, protocol.NewError(http.StatusNotFound, "model_not_found", "model alias not found"))
		return
	}
	tokens := estimateAnthropicTokens(obj)
	w.Header().Set("X-LWT-Token-Estimate", "heuristic")
	out, _ := json.Marshal(map[string]any{"input_tokens": tokens})
	p.writeJSON(w, ls, http.StatusOK, out)
}

func estimateAnthropicTokens(obj map[string]any) int {
	tokens := 0
	if msgs, ok := obj["messages"].([]any); ok {
		tokens += len(msgs) * 4
	}
	for k, v := range obj {
		if k == "model" {
			continue
		}
		tokens += estimateValueTokens(v)
	}
	if tokens < 1 {
		tokens = 1
	}
	return tokens
}

func estimateValueTokens(v any) int {
	switch x := v.(type) {
	case string:
		ascii, other := 0, 0
		for _, rn := range x {
			if rn < 128 {
				ascii++
			} else {
				other++
			}
		}
		return (ascii+3)/4 + other
	case []any:
		sum := 0
		for _, item := range x {
			sum += estimateValueTokens(item)
		}
		return sum
	case map[string]any:
		sum := 0
		for _, item := range x {
			sum += estimateValueTokens(item)
		}
		return sum
	}
	return 0
}

func injectOpenAIStreamUsage(body []byte) ([]byte, error) {
	obj, err := protocol.JSONObject(body)
	if err != nil {
		return nil, err
	}
	so, _ := obj["stream_options"].(map[string]any)
	if so == nil {
		so = map[string]any{}
	}
	so["include_usage"] = true
	obj["stream_options"] = so
	return json.Marshal(obj)
}

func (p *Proxy) httpClient(settings config.Settings, policy ssrf.Policy, guard *ssrf.Guard) *http.Client {
	key := fmt.Sprintf("%t|%t|%d|%d|%d", policy.AllowInsecureHTTP, policy.AllowPrivate, settings.ConnectTimeoutMs, settings.TLSHandshakeTimeoutMs, settings.FirstByteTimeoutMs)
	p.clientMu.Lock()
	defer p.clientMu.Unlock()
	if c, ok := p.clients[key]; ok {
		return c
	}
	c := guard.NewHTTPClient(ssrf.ClientSettings{
		ConnectTimeout:      time.Duration(settings.ConnectTimeoutMs) * time.Millisecond,
		TLSHandshakeTimeout: time.Duration(settings.TLSHandshakeTimeoutMs) * time.Millisecond,
		FirstByteTimeout:    time.Duration(settings.FirstByteTimeoutMs) * time.Millisecond,
	})
	p.clients[key] = c
	return c
}

func (p *Proxy) proxyNonStream(w http.ResponseWriter, resp *http.Response, ls *logState, settings config.Settings, ingressProto, upstreamProto, ingressModel string, same bool, ingressCodec, targetCodec protocol.Codec) {
	body, err := io.ReadAll(io.LimitReader(resp.Body, settings.MaxResponseBytes+1))
	if err != nil {
		if ls.entry.ClientCancelled {
			return
		}
		p.writeError(w, ls, protocol.NewError(http.StatusBadGateway, "upstream_error", "failed to read upstream response"))
		return
	}
	if int64(len(body)) > settings.MaxResponseBytes {
		p.writeError(w, ls, protocol.NewError(http.StatusBadGateway, "upstream_error", "upstream response exceeded size limit"))
		return
	}
	if same {
		ls.entry.BytesOut = int64(len(body))
		copyResponseHeaders(w.Header(), resp.Header)
		if w.Header().Get("Content-Type") == "" {
			w.Header().Set("Content-Type", "application/json")
		}
		w.Header().Set("X-Request-Id", ls.entry.RequestID)
		w.WriteHeader(resp.StatusCode)
		n, _ := w.Write(body)
		ls.entry.BytesOut = int64(n)
		ls.entry.HTTPStatus = resp.StatusCode
		// Optional usage observation for logs only; body bytes are untouched.
		if c, ok := protocol.CodecFor(ingressProto); ok {
			if r, err := c.DecodeResponse(body); err == nil {
				recordNonStreamUsage(&ls.entry, upstreamProto, body, r)
			}
		}
		return
	}
	decoded, err := targetCodec.DecodeResponse(body)
	if err != nil {
		p.writeError(w, ls, protocol.NewError(http.StatusBadGateway, "upstream_error", "upstream returned an invalid response"))
		return
	}
	decoded.Model = ingressModel
	out, err := ingressCodec.EncodeResponse(decoded, ingressModel)
	if err != nil {
		p.writeError(w, ls, protocol.NewError(http.StatusBadGateway, "upstream_error", "failed to encode response"))
		return
	}
	recordNonStreamUsage(&ls.entry, upstreamProto, body, decoded)
	ls.entry.HTTPStatus = http.StatusOK
	p.writeJSON(w, ls, http.StatusOK, out)
}

func (p *Proxy) proxyStream(w http.ResponseWriter, r *http.Request, resp *http.Response, ls *logState, settings config.Settings, ingressProto, upstreamProto, ingressModel string, same bool, ingressCodec, targetCodec protocol.Codec, includeUsage bool) {
	rc := http.NewResponseController(w)
	setSSEHeaders(w.Header(), resp.Header)
	w.Header().Set("X-Request-Id", ls.entry.RequestID)
	status := resp.StatusCode
	if status != http.StatusOK {
		status = http.StatusOK
	}
	w.WriteHeader(status)
	ls.entry.HTTPStatus = status
	flush := func() {
		_ = rc.SetWriteDeadline(time.Now().Add(30 * time.Second))
		_ = rc.Flush()
	}
	flush()

	buf := make([]byte, 32*1024)
	firstChunk := true
	var usageObs streamUsageObserver
	defer usageObs.apply(&ls.entry)
	if same {
		var sseParser protocol.IncrementalParser
		for {
			n, rerr := resp.Body.Read(buf)
			if n > 0 {
				for _, ev := range sseParser.Feed(buf[:n]) {
					usageObs.observe(upstreamProto, ev)
				}
				if firstChunk {
					firstChunk = false
					ls.entry.TTFBMs = time.Since(ls.start).Milliseconds()
				}
				_ = rc.SetWriteDeadline(time.Now().Add(30 * time.Second))
				wn, werr := w.Write(buf[:n])
				ls.entry.BytesOut += int64(wn)
				if werr != nil {
					if r.Context().Err() != nil {
						ls.entry.ClientCancelled = true
						ls.entry.ErrorCode = "client_cancelled"
					}
					return
				}
				flush()
			}
			if rerr != nil {
				for _, ev := range sseParser.Flush() {
					usageObs.observe(upstreamProto, ev)
				}
				if rerr != io.EOF {
					if r.Context().Err() != nil {
						ls.entry.ClientCancelled = true
						ls.entry.ErrorCode = "client_cancelled"
					} else {
						ls.entry.ErrorCode = "stream_error"
					}
				}
				return
			}
		}
	}

	decoder := targetCodec.NewStreamDecoder()
	var byteCounter countingWriter
	byteCounter.w = w
	byteCounter.count = &ls.entry.BytesOut
	encoder := ingressCodec.NewStreamEncoder(&byteCounter, ingressModel, protocol.StreamOptions{IncludeUsage: includeUsage})
	reader := protocol.NewReader(resp.Body)
	emit := func(ev protocol.StreamEvent) bool {
		if ev.Usage != nil && (ev.Type == protocol.EventUsage || ev.Type == protocol.EventDone || ev.Type == protocol.EventStart) {
			usageObs.observeCanonical(*ev.Usage)
		}
		if (ev.Type == protocol.EventStart || ev.Type == protocol.EventDone) && ev.ID != "" {
			setResponseID(&ls.entry, ev.ID)
		}
		if ev.Type == protocol.EventError {
			ls.entry.ErrorCode = "stream_error"
		}
		if err := encoder.WriteEvent(ev); err != nil {
			return false
		}
		if firstChunk && (ev.Type == protocol.EventText || ev.Type == protocol.EventToolStart || ev.Type == protocol.EventToolArgs) {
			firstChunk = false
			ls.entry.TTFBMs = time.Since(ls.start).Milliseconds()
		}
		flush()
		return true
	}
	for {
		sseEv, err := reader.Next()
		if err != nil {
			if err == io.EOF {
				for _, ev := range decoder.Finish() {
					if !emit(ev) {
						break
					}
				}
				_ = encoder.Close()
				return
			}
			if r.Context().Err() != nil {
				ls.entry.ClientCancelled = true
				ls.entry.ErrorCode = "client_cancelled"
				return
			}
			ls.entry.ErrorCode = "stream_error"
			evName, data := protocol.StreamErrorEvent(ingressProto, protocol.NewError(http.StatusBadGateway, "stream_error", "upstream stream interrupted"))
			_ = protocol.WriteSSE(&byteCounter, evName, data)
			flush()
			return
		}
		usageObs.observe(upstreamProto, sseEv)
		events, derr := decoder.DecodeEvent(sseEv)
		if derr != nil {
			ls.entry.ErrorCode = "stream_error"
			evName, data := protocol.StreamErrorEvent(ingressProto, protocol.NewError(http.StatusBadGateway, "stream_error", "upstream stream malformed"))
			_ = protocol.WriteSSE(&byteCounter, evName, data)
			flush()
			_ = encoder.Close()
			return
		}
		for _, ev := range events {
			if !emit(ev) {
				if r.Context().Err() != nil {
					ls.entry.ClientCancelled = true
					ls.entry.ErrorCode = "client_cancelled"
				}
				return
			}
			if ev.Type == protocol.EventError {
				_ = encoder.Close()
				return
			}
		}
	}
}

const (
	usageSourceUpstream = "upstream"
	usageSourceMissing  = "missing"
)

// hashResponseID is the gateway/AO correlation contract for request-level
// usage observability: an upstream response/message id is never written to
// logs verbatim; instead logs keep the first 16 lowercase hex characters of
// SHA-256 over its UTF-8 bytes. This matches AO's sha256(...)[:16] correlation
// mode and keeps model request -> message id correlation safe.
func hashResponseID(raw string) string {
	if raw == "" {
		return ""
	}
	sum := sha256.Sum256([]byte(raw))
	return hex.EncodeToString(sum[:])[:16]
}

func setResponseID(e *store.LogEntry, raw string) {
	if id := hashResponseID(raw); id != "" {
		e.ResponseID = id
	}
}

type streamUsageObserver struct {
	responseID     string
	seen           bool
	prompt         int
	completion     int
	total          int
	cacheRead      int
	cacheCreation  int
	reasoning      int
	anthropicInput int
}

func objMap(v any) map[string]any {
	m, _ := v.(map[string]any)
	return m
}

func objInt(v any) int {
	switch n := v.(type) {
	case json.Number:
		if i, err := n.Int64(); err == nil {
			return int(i)
		}
		if f, err := n.Float64(); err == nil {
			return int(f)
		}
	case float64:
		return int(n)
	case int:
		return n
	}
	return 0
}

func objString(v any) string {
	s, _ := v.(string)
	return s
}

func (o *streamUsageObserver) observeID(proto string, obj map[string]any) {
	raw := ""
	switch proto {
	case protocol.ProtoOpenAIChat:
		raw = objString(obj["id"])
	case protocol.ProtoOpenAIResponses:
		if r := objMap(obj["response"]); r != nil {
			raw = objString(r["id"])
		}
		if raw == "" {
			raw = objString(obj["response_id"])
		}
	case protocol.ProtoAnthropic:
		if msg := objMap(obj["message"]); msg != nil {
			raw = objString(msg["id"])
		}
		if raw == "" {
			raw = objString(obj["id"])
		}
	case protocol.ProtoGemini:
		raw = objString(obj["responseId"])
	}
	if raw != "" {
		o.responseID = hashResponseID(raw)
	}
}

func (o *streamUsageObserver) observeOpenAIUsage(u map[string]any) {
	o.seen = true
	if v := objInt(u["prompt_tokens"]); v > 0 {
		o.prompt = v
	}
	if v := objInt(u["completion_tokens"]); v > 0 {
		o.completion = v
	}
	if v := objInt(u["total_tokens"]); v > 0 {
		o.total = v
	}
	if d := objMap(u["prompt_tokens_details"]); d != nil {
		if v := objInt(d["cached_tokens"]); v > 0 {
			o.cacheRead = v
		}
		if v := objInt(d["cache_creation_tokens"]); v > 0 {
			o.cacheCreation = v
		}
	}
	if v := objInt(u["cache_read_input_tokens"]); v > 0 {
		o.cacheRead = v
	}
	if v := objInt(u["cache_creation_input_tokens"]); v > 0 {
		o.cacheCreation = v
	}
	if o.total < o.prompt+o.completion {
		o.total = o.prompt + o.completion
	}
}

func (o *streamUsageObserver) observeResponsesUsage(u map[string]any) {
	o.seen = true
	if v := objInt(u["input_tokens"]); v > 0 {
		o.prompt = v
	}
	if v := objInt(u["output_tokens"]); v > 0 {
		o.completion = v
	}
	if v := objInt(u["total_tokens"]); v > 0 {
		o.total = v
	}
	if d := objMap(u["input_tokens_details"]); d != nil {
		if v := objInt(d["cached_tokens"]); v > 0 {
			o.cacheRead = v
		}
		if v := objInt(d["cache_creation_tokens"]); v > 0 {
			o.cacheCreation = v
		}
	}
	if d := objMap(u["output_tokens_details"]); d != nil {
		if v := objInt(d["reasoning_tokens"]); v > 0 {
			o.reasoning = v
		}
	}
	if o.total < o.prompt+o.completion {
		o.total = o.prompt + o.completion
	}
}

func (o *streamUsageObserver) observeAnthropicUsage(u map[string]any) {
	o.seen = true
	if v := objInt(u["input_tokens"]); v > 0 {
		o.anthropicInput = v
	}
	if v := objInt(u["output_tokens"]); v > 0 {
		o.completion = v
	}
	if v := objInt(u["cache_read_input_tokens"]); v > 0 {
		o.cacheRead = v
	}
	if v := objInt(u["cache_creation_input_tokens"]); v > 0 {
		o.cacheCreation = v
	}
	// Anthropic input_tokens excludes cache reads/writes; canonical prompt
	// semantics include them so logs reconcile with the Anthropic result usage.
	o.prompt = o.anthropicInput + o.cacheRead + o.cacheCreation
	o.total = o.prompt + o.completion
}

func (o *streamUsageObserver) observeGeminiUsage(u map[string]any) {
	o.seen = true
	if v := objInt(u["promptTokenCount"]); v > 0 {
		o.prompt = v
	}
	if v := objInt(u["candidatesTokenCount"]); v > 0 {
		o.completion = v
	}
	if v := objInt(u["totalTokenCount"]); v > 0 {
		o.total = v
	}
	if v := objInt(u["cachedContentTokenCount"]); v > 0 {
		o.cacheRead = v
	}
	if v := objInt(u["thoughtsTokenCount"]); v > 0 {
		o.reasoning = v
	}
	minTotal := o.prompt + o.completion
	if o.total == 0 && o.reasoning > 0 {
		minTotal += o.reasoning
	}
	if o.total < minTotal {
		o.total = minTotal
	}
}

func (o *streamUsageObserver) observe(proto string, ev protocol.SSEEvent) {
	data := strings.TrimSpace(ev.Data)
	if data == "" || data == "[DONE]" {
		return
	}
	obj, err := protocol.JSONObject([]byte(data))
	if err != nil {
		return
	}
	o.observeID(proto, obj)
	switch proto {
	case protocol.ProtoOpenAIChat:
		if u := objMap(obj["usage"]); u != nil {
			o.observeOpenAIUsage(u)
		}
	case protocol.ProtoOpenAIResponses:
		if respObj := objMap(obj["response"]); respObj != nil {
			if u := objMap(respObj["usage"]); u != nil {
				o.observeResponsesUsage(u)
			}
		}
		if u := objMap(obj["usage"]); u != nil {
			o.observeResponsesUsage(u)
		}
	case protocol.ProtoAnthropic:
		typ := objString(obj["type"])
		if typ == "" {
			typ = ev.Event
		}
		switch typ {
		case "message_start":
			if msg := objMap(obj["message"]); msg != nil {
				if u := objMap(msg["usage"]); u != nil {
					o.observeAnthropicUsage(u)
				}
			}
		case "message_delta":
			if u := objMap(obj["usage"]); u != nil {
				o.observeAnthropicUsage(u)
			}
		}
	case protocol.ProtoGemini:
		if u := objMap(obj["usageMetadata"]); u != nil {
			o.observeGeminiUsage(u)
		}
	}
}

// observeCanonical supplements raw SSE observation for streams decoded through
// the cross-protocol path. Callers only pass non-nil usage (all-zero carriers
// are omitted by usagePtr), so this never turns a missing usage frame into an
// upstream-reported usage source.
func (o *streamUsageObserver) observeCanonical(u protocol.Usage) {
	if u.PromptTokens == 0 && u.CompletionTokens == 0 && u.TotalTokens == 0 &&
		u.CachedTokens == 0 && u.CacheCreationTokens == 0 && u.ReasoningTokens == 0 {
		return
	}
	o.seen = true
	if u.PromptTokens > 0 {
		o.prompt = u.PromptTokens
	}
	if u.CompletionTokens > 0 {
		o.completion = u.CompletionTokens
	}
	if u.TotalTokens > 0 {
		o.total = u.TotalTokens
	}
	if u.CachedTokens > 0 {
		o.cacheRead = u.CachedTokens
	}
	if u.CacheCreationTokens > 0 {
		o.cacheCreation = u.CacheCreationTokens
	}
	if u.ReasoningTokens > 0 {
		o.reasoning = u.ReasoningTokens
	}
	if o.total < o.prompt+o.completion {
		o.total = o.prompt + o.completion
	}
}

func (o *streamUsageObserver) usage() protocol.Usage {
	total := o.total
	if total == 0 {
		total = o.prompt + o.completion
	}
	return protocol.Usage{
		PromptTokens:        o.prompt,
		CompletionTokens:    o.completion,
		TotalTokens:         total,
		CachedTokens:        o.cacheRead,
		CacheCreationTokens: o.cacheCreation,
		ReasoningTokens:     o.reasoning,
	}
}

func (o *streamUsageObserver) apply(e *store.LogEntry) {
	if o.responseID != "" {
		e.ResponseID = o.responseID
	}
	if !o.seen {
		if e.UsageSource == "" {
			e.UsageSource = usageSourceMissing
		}
		return
	}
	e.UsageSource = usageSourceUpstream
	setUsage(e, o.usage())
}

func recordNonStreamUsage(e *store.LogEntry, upstreamProto string, body []byte, resp *protocol.Response) {
	if resp == nil {
		return
	}
	setResponseID(e, resp.ID)
	if rawUsagePresent(upstreamProto, body) || usageNonZero(resp.Usage) {
		e.UsageSource = usageSourceUpstream
		setUsage(e, resp.Usage)
		return
	}
	e.UsageSource = usageSourceMissing
}

func usageNonZero(u protocol.Usage) bool {
	return u.PromptTokens != 0 || u.CompletionTokens != 0 || u.TotalTokens != 0 ||
		u.CachedTokens != 0 || u.CacheCreationTokens != 0 || u.ReasoningTokens != 0
}

func rawUsagePresent(proto string, body []byte) bool {
	obj, err := protocol.JSONObject(body)
	if err != nil {
		return false
	}
	switch proto {
	case protocol.ProtoGemini:
		return objMap(obj["usageMetadata"]) != nil
	case protocol.ProtoOpenAIChat, protocol.ProtoOpenAIResponses, protocol.ProtoAnthropic:
		return objMap(obj["usage"]) != nil
	}
	return false
}

type countingWriter struct {
	w     io.Writer
	count *int64
}

func (c *countingWriter) Write(p []byte) (int, error) {
	n, err := c.w.Write(p)
	if c.count != nil {
		*c.count += int64(n)
	}
	return n, err
}

func setSSEHeaders(dst, src http.Header) {
	dst.Set("Content-Type", "text/event-stream")
	dst.Set("Cache-Control", "no-cache")
	dst.Set("X-Accel-Buffering", "no")
	dst.Del("Content-Length")
	_ = src
}

func copyResponseHeaders(dst, src http.Header) {
	for k, vals := range src {
		lk := strings.ToLower(k)
		allowed := lk == "content-type" || lk == "request-id" || lk == "x-request-id" || lk == "retry-after" || strings.HasPrefix(lk, "x-ratelimit-")
		if !allowed {
			continue
		}
		for _, v := range vals {
			dst.Add(k, v)
		}
	}
}

func setAuthHeader(req *http.Request, style, key string) {
	if key == "" {
		return
	}
	switch style {
	case "bearer":
		req.Header.Set("Authorization", "Bearer "+key)
	case "x-api-key":
		req.Header.Set("x-api-key", key)
	case "x-goog-api-key":
		req.Header.Set("x-goog-api-key", key)
	}
}

func sanitizeExtraHeaders(in map[string]string) map[string]string {
	out := map[string]string{}
	for k, v := range in {
		lk := strings.ToLower(strings.TrimSpace(k))
		if lk == "" || lk == "host" || lk == "cookie" || lk == "authorization" || lk == "x-api-key" ||
			lk == "x-goog-api-key" || lk == "content-length" || lk == "content-type" || strings.HasPrefix(lk, "x-lwt-") ||
			strings.HasPrefix(lk, "x-forwarded-") {
			continue
		}
		out[k] = v
	}
	return out
}

func setUsage(e *store.LogEntry, u protocol.Usage) {
	if u.PromptTokens > 0 {
		e.PromptTokens = u.PromptTokens
	}
	if u.CompletionTokens > 0 {
		e.CompletionTokens = u.CompletionTokens
	}
	if u.TotalTokens > 0 {
		e.TotalTokens = u.TotalTokens
	}
	if u.CachedTokens > 0 {
		e.CacheRead = u.CachedTokens
	}
	if u.CacheCreationTokens > 0 {
		e.CacheCreation = u.CacheCreationTokens
	}
	if sum := e.PromptTokens + e.CompletionTokens; e.TotalTokens < sum {
		e.TotalTokens = sum
	}
}

func isRetryableStatus(status int) bool {
	switch status {
	case http.StatusRequestTimeout, http.StatusTooManyRequests, http.StatusInternalServerError,
		http.StatusBadGateway, http.StatusServiceUnavailable, http.StatusGatewayTimeout, 529:
		return true
	}
	return false
}

func mapUpstreamClientError(status int) *protocol.GatewayError {
	switch status {
	case http.StatusBadRequest:
		return protocol.NewError(http.StatusBadRequest, "invalid_request", "upstream rejected the request")
	case http.StatusNotFound:
		return protocol.NewError(http.StatusNotFound, "model_not_found", "upstream model not found")
	case http.StatusRequestEntityTooLarge:
		return protocol.NewError(http.StatusRequestEntityTooLarge, "request_too_large", "upstream rejected the request size")
	case http.StatusTooManyRequests:
		return protocol.NewError(http.StatusTooManyRequests, "upstream_rate_limited", "upstream rate limit exceeded")
	default:
		return protocol.NewError(http.StatusBadGateway, "upstream_error", "upstream returned an error")
	}
}

func parseRetryAfter(v string) time.Duration {
	v = strings.TrimSpace(v)
	if v == "" {
		return 0
	}
	if secs, err := strconv.Atoi(v); err == nil {
		if secs < 0 {
			return 0
		}
		return time.Duration(secs) * time.Second
	}
	if t, err := http.ParseTime(v); err == nil {
		d := time.Until(t)
		if d > 0 {
			return d
		}
	}
	return 0
}

func formatRetryAfter(d time.Duration) string {
	secs := int(d.Seconds())
	if secs < 1 {
		secs = 1
	}
	return strconv.Itoa(secs)
}

func isTimeout(err error) bool {
	var ne interface{ Timeout() bool }
	return errors.As(err, &ne) && ne.Timeout()
}

type endpointRule struct {
	ingressProto string
	models       bool
	modelItem    bool
	geminiModels bool
	streamPath   bool
	pathModel    string
	countTokens  bool
	unsupported  string
}

func matchEndpoint(r *http.Request) (*endpointRule, *protocol.GatewayError) {
	path := r.URL.Path
	modelsProto := func() string {
		if r.Header.Get("anthropic-version") != "" {
			return protocol.ProtoAnthropic
		}
		return protocol.ProtoOpenAIChat
	}
	switch {
	case path == "/models" || path == "/models/" || path == "/v1/models" || path == "/v1/models/":
		if r.Method != http.MethodGet {
			return &endpointRule{ingressProto: protocol.ProtoOpenAIChat}, protocol.NewError(http.StatusMethodNotAllowed, "invalid_request", "method not allowed")
		}
		return &endpointRule{ingressProto: modelsProto(), models: true}, nil
	case strings.HasPrefix(path, "/models/") || strings.HasPrefix(path, "/v1/models/"):
		if r.Method != http.MethodGet {
			return &endpointRule{ingressProto: protocol.ProtoOpenAIChat}, protocol.NewError(http.StatusMethodNotAllowed, "invalid_request", "method not allowed")
		}
		raw := strings.TrimPrefix(path, "/v1/models/")
		if raw == path {
			raw = strings.TrimPrefix(path, "/models/")
		}
		id, err := url.PathUnescape(raw)
		if err != nil || id == "" || strings.Contains(id, "/") {
			return &endpointRule{ingressProto: modelsProto()}, protocol.NewError(http.StatusNotFound, "model_not_found", "model not found")
		}
		return &endpointRule{ingressProto: modelsProto(), models: true, modelItem: true, pathModel: id}, nil
	case path == "/v1beta/models" || path == "/v1beta/models/":
		if r.Method != http.MethodGet {
			return &endpointRule{ingressProto: protocol.ProtoGemini}, protocol.NewError(http.StatusMethodNotAllowed, "invalid_request", "method not allowed")
		}
		return &endpointRule{ingressProto: protocol.ProtoGemini, models: true, geminiModels: true}, nil
	case path == "/v1/chat/completions":
		if r.Method != http.MethodPost {
			return &endpointRule{ingressProto: protocol.ProtoOpenAIChat}, protocol.NewError(http.StatusMethodNotAllowed, "invalid_request", "method not allowed")
		}
		return &endpointRule{ingressProto: protocol.ProtoOpenAIChat}, nil
	case path == "/v1/messages":
		if r.Method != http.MethodPost {
			return &endpointRule{ingressProto: protocol.ProtoAnthropic}, protocol.NewError(http.StatusMethodNotAllowed, "invalid_request", "method not allowed")
		}
		return &endpointRule{ingressProto: protocol.ProtoAnthropic}, nil
	case path == "/v1/messages/count_tokens":
		if r.Method != http.MethodPost {
			return &endpointRule{ingressProto: protocol.ProtoAnthropic}, protocol.NewError(http.StatusMethodNotAllowed, "invalid_request", "method not allowed")
		}
		return &endpointRule{ingressProto: protocol.ProtoAnthropic, countTokens: true}, nil
	case path == "/v1/responses":
		if r.Method != http.MethodPost {
			return &endpointRule{ingressProto: protocol.ProtoOpenAIResponses}, protocol.NewError(http.StatusMethodNotAllowed, "invalid_request", "method not allowed")
		}
		return &endpointRule{ingressProto: protocol.ProtoOpenAIResponses}, nil
	case strings.HasPrefix(path, "/v1beta/models/"):
		rest := strings.TrimPrefix(path, "/v1beta/models/")
		idx := strings.LastIndex(rest, ":")
		if idx > 0 {
			if r.Method != http.MethodPost {
				return &endpointRule{ingressProto: protocol.ProtoGemini}, protocol.NewError(http.StatusMethodNotAllowed, "invalid_request", "method not allowed")
			}
			model := rest[:idx]
			action := rest[idx+1:]
			rule := &endpointRule{ingressProto: protocol.ProtoGemini, pathModel: model}
			switch action {
			case "generateContent":
				return rule, nil
			case "streamGenerateContent":
				if r.URL.Query().Get("alt") != "sse" {
					return rule, protocol.NewError(http.StatusBadRequest, "sse_required", "streamGenerateContent requires alt=sse")
				}
				rule.streamPath = true
				return rule, nil
			default:
				return rule, protocol.NewError(http.StatusNotFound, "unsupported_endpoint", "unknown Gemini action")
			}
		}
		if r.Method != http.MethodGet {
			return &endpointRule{ingressProto: protocol.ProtoGemini}, protocol.NewError(http.StatusMethodNotAllowed, "invalid_request", "method not allowed")
		}
		model, err := url.PathUnescape(rest)
		if err != nil || model == "" {
			return &endpointRule{ingressProto: protocol.ProtoGemini}, protocol.NewError(http.StatusNotFound, "model_not_found", "model not found")
		}
		model = strings.TrimPrefix(model, "models/")
		if model == "" || strings.Contains(model, "/") {
			return &endpointRule{ingressProto: protocol.ProtoGemini}, protocol.NewError(http.StatusNotFound, "model_not_found", "model not found")
		}
		return &endpointRule{ingressProto: protocol.ProtoGemini, models: true, modelItem: true, geminiModels: true, pathModel: model}, nil
	default:
		return nil, protocol.NewError(http.StatusNotFound, "unsupported_endpoint", "unknown endpoint")
	}
}
