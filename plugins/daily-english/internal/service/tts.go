package service

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"strings"
	"time"
	"unicode/utf8"

	"linuxwebtool.local/daily-english/internal/model"
)

// TTSClient is the narrow contract daily-english needs from local-tts. The
// production implementation goes through the LWT host plugin interop gateway;
// tests inject a fake.
type TTSClient interface {
	Available() bool
	Synthesize(ctx context.Context, text, voice string, speed float64) (model.SynthesisMeta, error)
	FetchAudio(ctx context.Context, audioID string, totalBytes int64, sha string) ([]byte, error)
}

// AudioChunk mirrors local-tts GET /api/audio/{id}/chunk.
type AudioChunk struct {
	AudioID    string `json:"audioId"`
	Offset     int    `json:"offset"`
	Length     int    `json:"length"`
	TotalBytes int64  `json:"totalBytes"`
	SHA256     string `json:"sha256"`
	EOF        bool   `json:"eof"`
	DataBase64 string `json:"dataBase64"`
}

// TTSError carries a sanitised error code from the local-tts contract.
type TTSError struct {
	Code    string
	Message string
	Status  int
}

func (e *TTSError) Error() string {
	if e.Code != "" {
		return e.Code + ": " + e.Message
	}
	return e.Message
}

// hostTTSClient talks to local-tts exclusively through the host plugin
// interop gateway (POST {LWT_HOST_INTERNAL_URL}/api/Plugins/Invoke) using the
// platform-injected plugin secret. It never stores or logs credentials.
type hostTTSClient struct {
	baseURL string
	secret  string
	http    *http.Client
}

// MaxHostResponseBytes mirrors PluginBroker.DefaultMaxResponseBytes.
const MaxHostResponseBytes = 256 * 1024

// newHostTTSClientFromEnv builds the production client from platform-injected
// environment variables. Returns nil when the host gateway is unavailable.
func newHostTTSClientFromEnv() TTSClient {
	base := strings.TrimSpace(os.Getenv("LWT_HOST_INTERNAL_URL"))
	secret := strings.TrimSpace(os.Getenv("LWT_INTERNAL_SECRET"))
	if base == "" || secret == "" {
		return nil
	}
	return &hostTTSClient{
		baseURL: strings.TrimRight(base, "/"),
		secret:  secret,
		http:    &http.Client{Timeout: 35 * time.Second},
	}
}

func (c *hostTTSClient) Available() bool { return c != nil && c.baseURL != "" && c.secret != "" }

type hostInvokeRequest struct {
	PluginID     string `json:"pluginId"`
	ActionOrPath string `json:"actionOrPath"`
	Method       string `json:"method,omitempty"`
	Payload      string `json:"payload,omitempty"`
	ContentType  string `json:"contentType,omitempty"`
}

type hostInvokeResponse struct {
	Success    bool   `json:"success"`
	StatusCode int    `json:"statusCode"`
	Output     string `json:"output"`
}

func (c *hostTTSClient) invoke(ctx context.Context, action, method string, payload []byte) (int, []byte, error) {
	reqBody := hostInvokeRequest{
		PluginID:     "local-tts",
		ActionOrPath: action,
		Method:       method,
	}
	if len(payload) > 0 {
		reqBody.Payload = string(payload)
		reqBody.ContentType = "application/json"
	}
	raw, err := json.Marshal(reqBody)
	if err != nil {
		return 0, nil, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.baseURL+"/api/Plugins/Invoke", bytes.NewReader(raw))
	if err != nil {
		return 0, nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json")
	req.Header.Set("X-LWT-Internal-Secret", c.secret)
	resp, err := c.http.Do(req)
	if err != nil {
		return 0, nil, &TTSError{Code: "gateway_unreachable", Message: "宿主插件互调网关不可达"}
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(io.LimitReader(resp.Body, MaxHostResponseBytes+1))
	if err != nil {
		return 0, nil, &TTSError{Code: "gateway_read", Message: "读取宿主互调响应失败"}
	}
	if len(body) > MaxHostResponseBytes {
		return 0, nil, &TTSError{Code: "gateway_too_large", Message: "宿主互调响应超过上限"}
	}
	if resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden {
		return resp.StatusCode, nil, &TTSError{Code: "gateway_denied", Message: "插件互调鉴权被拒绝", Status: resp.StatusCode}
	}
	var env hostInvokeResponse
	if err := json.Unmarshal(body, &env); err != nil {
		return resp.StatusCode, nil, &TTSError{Code: "gateway_bad_response", Message: "宿主互调响应格式错误", Status: resp.StatusCode}
	}
	out := []byte(env.Output)
	if !env.Success || env.StatusCode < 200 || env.StatusCode >= 300 {
		var e model.ErrorResponse
		code := ""
		msg := strings.TrimSpace(env.Output)
		if json.Unmarshal(out, &e) == nil && (e.Code != "" || e.Error != "") {
			code = e.Code
			msg = e.Error
		}
		if len(msg) > 160 {
			msg = msg[:160]
		}
		if code == "" {
			code = fmt.Sprintf("upstream_%d", env.StatusCode)
		}
		return env.StatusCode, nil, &TTSError{Code: code, Message: msg, Status: env.StatusCode}
	}
	return env.StatusCode, out, nil
}

func (c *hostTTSClient) Synthesize(ctx context.Context, text, voice string, speed float64) (model.SynthesisMeta, error) {
	payload, err := json.Marshal(map[string]any{
		"text":        text,
		"voice":       voice,
		"speed":       speed,
		"format":      "wav",
		"includeData": false,
	})
	if err != nil {
		return model.SynthesisMeta{}, err
	}
	_, out, err := c.invoke(ctx, "api/synthesize", http.MethodPost, payload)
	if err != nil {
		return model.SynthesisMeta{}, err
	}
	var meta model.SynthesisMeta
	if err := json.Unmarshal(out, &meta); err != nil || meta.AudioID == "" {
		return model.SynthesisMeta{}, &TTSError{Code: "invalid_response", Message: "合成响应格式错误"}
	}
	return meta, nil
}

func (c *hostTTSClient) FetchAudio(ctx context.Context, audioID string, totalBytes int64, sha string) ([]byte, error) {
	const chunkSize = 48 * 1024
	var buf bytes.Buffer
	offset := 0
	for {
		action := fmt.Sprintf("api/audio/%s/chunk?offset=%d&length=%d", audioID, offset, chunkSize)
		_, out, err := c.invoke(ctx, action, http.MethodGet, nil)
		if err != nil {
			return nil, err
		}
		var ch AudioChunk
		if err := json.Unmarshal(out, &ch); err != nil {
			return nil, &TTSError{Code: "invalid_chunk", Message: "音频分块响应格式错误"}
		}
		part, err := base64.StdEncoding.DecodeString(ch.DataBase64)
		if err != nil {
			return nil, &TTSError{Code: "invalid_chunk", Message: "音频分块解码失败"}
		}
		if len(part) == 0 && !ch.EOF {
			return nil, &TTSError{Code: "invalid_chunk", Message: "音频分块为空"}
		}
		buf.Write(part)
		offset += len(part)
		if ch.EOF {
			break
		}
		if buf.Len() > 5<<20 {
			return nil, &TTSError{Code: "too_large", Message: "音频超过大小上限"}
		}
		if totalBytes > 0 && int64(buf.Len()) >= totalBytes {
			break
		}
	}
	data := buf.Bytes()
	if totalBytes > 0 && int64(len(data)) != totalBytes {
		return nil, &TTSError{Code: "truncated", Message: "音频长度不完整"}
	}
	if sha != "" {
		sum := sha256.Sum256(data)
		if hex.EncodeToString(sum[:]) != sha {
			return nil, &TTSError{Code: "checksum", Message: "音频校验失败"}
		}
	}
	return data, nil
}

// --- audio synthesis orchestration -----------------------------------------

// effectiveTTSMode resolves auto/local-tts/browser-speech to the concrete
// mode that will be used right now.
func (s *Service) effectiveTTSMode() string {
	cfg := s.Settings()
	mode := cfg.Endpoint.TTSMode
	switch mode {
	case model.TTSModeBrowser:
		return model.TTSModeBrowser
	case model.TTSModeLocal:
		if s.ttsClient != nil && s.ttsClient.Available() {
			return model.TTSModeLocal
		}
		return model.TTSModeBrowser
	default: // auto or legacy empty
		if s.ttsClient != nil && s.ttsClient.Available() {
			return model.TTSModeLocal
		}
		return model.TTSModeBrowser
	}
}

// TTSStatus is exposed by /api/health and /api/meta.
type TTSStatus struct {
	Requested string  `json:"requested"`
	Mode      string  `json:"mode"`
	Available bool    `json:"available"`
	Fallback  string  `json:"fallback"`
	Voice     string  `json:"voice,omitempty"`
	Speed     float64 `json:"speed,omitempty"`
}

// TTSStatus reports the current TTS configuration and availability.
func (s *Service) TTSStatus() TTSStatus {
	cfg := s.Settings()
	eff := s.effectiveTTSMode()
	avail := s.ttsClient != nil && s.ttsClient.Available()
	req := cfg.Endpoint.TTSMode
	if req == "" {
		req = model.TTSModeAuto
	}
	return TTSStatus{
		Requested: req,
		Mode:      eff,
		Available: avail,
		Fallback:  model.TTSModeBrowser,
		Voice:     cfg.Endpoint.TTSVoice,
		Speed:     cfg.Endpoint.TTSSpeed,
	}
}

// AudioKeys returns the audio asset keys of a day in stable order: passage
// followed by every listening_mcq question id.
func AudioKeys(day *model.DayArtifact) []string {
	if day == nil {
		return nil
	}
	keys := []string{model.AudioKeyPassage}
	for _, q := range day.Questions {
		if q.Type == model.TypeListeningMCQ {
			keys = append(keys, q.ID)
		}
	}
	return keys
}

// AudioText returns the exact text spoken for an audio key.
func AudioText(day *model.DayArtifact, key string) string {
	if day == nil {
		return ""
	}
	if key == model.AudioKeyPassage {
		parts := make([]string, 0, len(day.Passage))
		for _, p := range day.Passage {
			if t := strings.TrimSpace(p.Text); t != "" {
				parts = append(parts, t)
			}
		}
		return strings.Join(parts, "\n\n")
	}
	for _, q := range day.Questions {
		if q.ID == key && q.Type == model.TypeListeningMCQ {
			opts := make([]string, 0, len(q.Options))
			for _, o := range q.Options {
				opts = append(opts, fmt.Sprintf("%s. %s", o.ID, o.Text))
			}
			return strings.TrimSpace(q.Text + " " + strings.Join(opts, ". "))
		}
	}
	return ""
}

// maxSynthesisChars keeps each chunk comfortably below local-tts maxChars
// (1200) and the host broker's 30s timeout while never shortening content:
// long articles are split at sentence/word boundaries and concatenated.
const maxSynthesisChars = 500

// SplitTextForTTS splits text into ordered chunks of at most maxChars runes at
// paragraph/sentence/word boundaries. Concatenating the chunks reproduces the
// full text (only whitespace at split points is trimmed).
func SplitTextForTTS(text string, maxChars int) []string {
	if maxChars <= 0 {
		maxChars = maxSynthesisChars
	}
	clean := strings.TrimSpace(strings.ReplaceAll(text, "\r\n", "\n"))
	if clean == "" {
		return nil
	}
	if utf8.RuneCountInString(clean) <= maxChars {
		return []string{clean}
	}
	var out []string
	var cur []rune
	flush := func() {
		s := strings.TrimSpace(string(cur))
		if s != "" {
			out = append(out, s)
		}
		cur = cur[:0]
	}
	appendPiece := func(piece string) {
		pr := []rune(piece)
		if len(pr) == 0 {
			return
		}
		if len(cur)+len(pr)+1 > maxChars && len(cur) > 0 {
			flush()
		}
		if len(pr) > maxChars {
			// Hard-split an over-long token without dropping content.
			for _, r := range pr {
				if len(cur) >= maxChars {
					flush()
				}
				cur = append(cur, r)
			}
			return
		}
		if len(cur) > 0 {
			cur = append(cur, ' ')
		}
		cur = append(cur, pr...)
	}
	for _, para := range strings.Split(clean, "\n") {
		if strings.TrimSpace(para) == "" {
			continue
		}
		for _, sent := range splitSentences(para) {
			appendPiece(sent)
		}
	}
	flush()
	return out
}

func splitSentences(s string) []string {
	var out []string
	var b strings.Builder
	for _, r := range s {
		b.WriteRune(r)
		if r == '.' || r == '!' || r == '?' || r == '。' || r == '！' || r == '？' || r == ';' || r == '；' {
			piece := strings.TrimSpace(b.String())
			if piece != "" {
				out = append(out, piece)
			}
			b.Reset()
		}
	}
	if rest := strings.TrimSpace(b.String()); rest != "" {
		out = append(out, rest)
	}
	return out
}

// wavInfo is the minimal PCM header metadata needed to concatenate segments.
type wavInfo struct {
	sampleRate    int
	channels      int
	bitsPerSample int
	formatTag     int
	data          []byte
}

func parseWAV(data []byte) (wavInfo, error) {
	var info wavInfo
	if len(data) < 44 || string(data[0:4]) != "RIFF" || string(data[8:12]) != "WAVE" {
		return info, errors.New("invalid wav header")
	}
	off := 12
	haveFmt, haveData := false, false
	for off+8 <= len(data) {
		id := string(data[off : off+4])
		size := int(binary.LittleEndian.Uint32(data[off+4 : off+8]))
		body := off + 8
		if size < 0 || body+size > len(data) {
			return info, errors.New("truncated wav chunk")
		}
		switch id {
		case "fmt ":
			if size < 16 {
				return info, errors.New("short fmt chunk")
			}
			info.formatTag = int(binary.LittleEndian.Uint16(data[body : body+2]))
			info.channels = int(binary.LittleEndian.Uint16(data[body+2 : body+4]))
			info.sampleRate = int(binary.LittleEndian.Uint32(data[body+4 : body+8]))
			info.bitsPerSample = int(binary.LittleEndian.Uint16(data[body+14 : body+16]))
			haveFmt = true
		case "data":
			info.data = data[body : body+size]
			haveData = true
		}
		next := body + size
		if size%2 == 1 {
			next++
		}
		if next <= off {
			return info, errors.New("invalid wav chunk length")
		}
		off = next
		if haveFmt && haveData {
			break
		}
	}
	if !haveFmt || !haveData || info.formatTag != 1 || info.channels < 1 || info.sampleRate <= 0 {
		return info, errors.New("unsupported wav")
	}
	if len(info.data) == 0 {
		return info, errors.New("empty wav data")
	}
	return info, nil
}

// concatWAV concatenates PCM WAV segments sharing the same format into one
// standard 44-byte-header WAV file.
func concatWAV(segments [][]byte) ([]byte, error) {
	if len(segments) == 0 {
		return nil, errors.New("no audio segments")
	}
	if len(segments) == 1 {
		if _, err := parseWAV(segments[0]); err != nil {
			return nil, err
		}
		return segments[0], nil
	}
	var first wavInfo
	var pcm bytes.Buffer
	for i, seg := range segments {
		info, err := parseWAV(seg)
		if err != nil {
			return nil, fmt.Errorf("segment %d: %w", i+1, err)
		}
		if i == 0 {
			first = info
		} else if info.sampleRate != first.sampleRate || info.channels != first.channels || info.bitsPerSample != first.bitsPerSample || info.formatTag != first.formatTag {
			return nil, errors.New("audio segments have different formats")
		}
		pcm.Write(info.data)
	}
	dataLen := pcm.Len()
	out := make([]byte, 0, 44+dataLen)
	out = append(out, "RIFF"...)
	out = binary.LittleEndian.AppendUint32(out, uint32(36+dataLen))
	out = append(out, "WAVE"...)
	out = append(out, "fmt "...)
	out = binary.LittleEndian.AppendUint32(out, 16)
	out = binary.LittleEndian.AppendUint16(out, 1)
	out = binary.LittleEndian.AppendUint16(out, uint16(first.channels))
	out = binary.LittleEndian.AppendUint32(out, uint32(first.sampleRate))
	blockAlign := first.channels * first.bitsPerSample / 8
	out = binary.LittleEndian.AppendUint32(out, uint32(first.sampleRate*blockAlign))
	out = binary.LittleEndian.AppendUint16(out, uint16(blockAlign))
	out = binary.LittleEndian.AppendUint16(out, uint16(first.bitsPerSample))
	out = append(out, "data"...)
	out = binary.LittleEndian.AppendUint32(out, uint32(dataLen))
	out = append(out, pcm.Bytes()...)
	return out, nil
}

// synthesizeAudioItem produces and caches the WAV for one key. It never
// truncates the text: long content is synthesized in ordered chunks and
// concatenated into a single WAV. Returns the persisted AudioItem.
func (s *Service) synthesizeAudioItem(ctx context.Context, date, key string, force bool) (model.AudioItem, error) {
	day, err := s.store.LoadDay(date)
	if err != nil {
		return model.AudioItem{}, err
	}
	if day == nil || day.Status != model.StatusReady || day.DeletedAt != nil {
		return model.AudioItem{}, ErrNotFound
	}
	text := AudioText(day, key)
	if strings.TrimSpace(text) == "" {
		return model.AudioItem{}, &ValidationError{Message: "没有可合成的文本"}
	}
	cfg := s.Settings()
	eff := s.effectiveTTSMode()
	textHash := sha256Hex([]byte(text))
	if !force {
		if cur, ok := day.Media.Audio.Items[key]; ok {
			if cur.Status == model.AudioItemReady && cur.TextHash == textHash {
				if _, err := s.store.LoadMedia(date, key); err == nil {
					return cur, nil
				}
			}
		}
	}
	now := s.now().UTC()
	base := model.AudioItem{
		TextHash:    textHash,
		Voice:       cfg.Endpoint.TTSVoice,
		GeneratedAt: &now,
	}
	if eff != model.TTSModeLocal {
		base.Status = model.AudioItemFallback
		base.Mode = model.TTSModeBrowser
		if cfg.Endpoint.TTSMode == model.TTSModeLocal {
			base.Reason = "local_tts_unavailable"
		} else {
			base.Reason = "browser_mode"
		}
		s.persistAudioItem(date, key, base)
		return base, nil
	}
	base.Mode = model.TTSModeLocal
	base.Status = model.AudioItemPending
	s.persistAudioItem(date, key, base)

	chunks := SplitTextForTTS(text, maxSynthesisChars)
	speed := cfg.Endpoint.TTSSpeed
	if speed <= 0 {
		speed = 1.0
	}
	segments := make([][]byte, 0, len(chunks))
	voiceUsed := cfg.Endpoint.TTSVoice
	backendUsed := ""
	for i, chunk := range chunks {
		callCtx, cancel := context.WithTimeout(ctx, 32*time.Second)
		meta, err := s.ttsClient.Synthesize(callCtx, chunk, cfg.Endpoint.TTSVoice, speed)
		cancel()
		if err != nil {
			item := base
			item.Status = model.AudioItemFailed
			item.Reason = ttsReason(err)
			s.persistAudioItem(date, key, item)
			s.store.AppendLog(fmt.Sprintf("audio date=%s key=%s failed=%s", date, key, item.Reason))
			return item, err
		}
		if meta.Voice != "" {
			voiceUsed = meta.Voice
		}
		if meta.Backend != "" {
			backendUsed = meta.Backend
		}
		var audio []byte
		if meta.DataBase64 != "" {
			decoded, derr := base64.StdEncoding.DecodeString(meta.DataBase64)
			if derr != nil {
				item := base
				item.Status = model.AudioItemFailed
				item.Reason = "invalid_inline_audio"
				s.persistAudioItem(date, key, item)
				return item, &TTSError{Code: "invalid_inline_audio", Message: "内联音频解码失败"}
			}
			audio = decoded
			if meta.SHA256 != "" && sha256Hex(audio) != meta.SHA256 {
				item := base
				item.Status = model.AudioItemFailed
				item.Reason = "checksum_mismatch"
				s.persistAudioItem(date, key, item)
				return item, &TTSError{Code: "checksum_mismatch", Message: "内联音频校验失败"}
			}
		} else {
			fetchCtx, fcancel := context.WithTimeout(ctx, 60*time.Second)
			audio, err = s.ttsClient.FetchAudio(fetchCtx, meta.AudioID, meta.Bytes, meta.SHA256)
			fcancel()
			if err != nil {
				item := base
				item.Status = model.AudioItemFailed
				item.Reason = ttsReason(err)
				s.persistAudioItem(date, key, item)
				s.store.AppendLog(fmt.Sprintf("audio date=%s key=%s chunk_failed=%s", date, key, item.Reason))
				return item, err
			}
		}
		segments = append(segments, audio)
		_ = i
	}
	merged, err := concatWAV(segments)
	if err != nil {
		item := base
		item.Status = model.AudioItemFailed
		item.Reason = "merge_failed"
		s.persistAudioItem(date, key, item)
		return item, err
	}
	if err := s.store.SaveMedia(date, key, merged); err != nil {
		item := base
		item.Status = model.AudioItemFailed
		item.Reason = "persist_failed"
		s.persistAudioItem(date, key, item)
		return item, err
	}
	item := base
	item.Status = model.AudioItemReady
	item.Mode = model.TTSModeLocal
	item.Voice = voiceUsed
	item.Backend = backendUsed
	item.Bytes = int64(len(merged))
	item.SHA256 = sha256Hex(merged)
	item.Segments = len(segments)
	item.Reason = ""
	item.URL = fmt.Sprintf("./api/days/%s/audio/%s", date, key)
	s.persistAudioItem(date, key, item)
	s.store.AppendLog(fmt.Sprintf("audio date=%s key=%s ready bytes=%d segments=%d backend=%s", date, key, len(merged), len(segments), backendUsed))
	return item, nil
}

func ttsReason(err error) string {
	var te *TTSError
	if errors.As(err, &te) {
		if te.Code != "" {
			return te.Code
		}
	}
	if errors.Is(err, context.DeadlineExceeded) {
		return "timeout"
	}
	return "synthesis_failed"
}

func sha256Hex(b []byte) string {
	sum := sha256.Sum256(b)
	return hex.EncodeToString(sum[:])
}

// persistAudioItem updates day.Media.Audio for one key under audioMu so
// concurrent prefetches never clobber each other's writes.
func (s *Service) persistAudioItem(date, key string, item model.AudioItem) {
	s.audioMu.Lock()
	defer s.audioMu.Unlock()
	day, err := s.store.LoadDay(date)
	if err != nil || day == nil {
		return
	}
	if day.Media.Audio.Items == nil {
		day.Media.Audio.Items = map[string]model.AudioItem{}
	}
	day.Media.Audio.Items[key] = item
	day.Media.Audio.Mode = item.Mode
	if item.Mode != "" {
		day.Media.Audio.Voice = item.Voice
		day.Media.Audio.Backend = item.Backend
	}
	ready, pending, failed := 0, 0, 0
	keys := AudioKeys(day)
	for _, k := range keys {
		switch day.Media.Audio.Items[k].Status {
		case model.AudioItemReady:
			ready++
		case model.AudioItemPending:
			pending++
		case model.AudioItemFailed:
			failed++
		}
	}
	switch {
	case pending > 0:
		day.Media.Audio.Status = model.AudioItemPending
	case ready == len(keys) && len(keys) > 0:
		day.Media.Audio.Status = model.AudioItemReady
	case ready > 0 && failed > 0:
		day.Media.Audio.Status = "partial"
	case failed > 0:
		day.Media.Audio.Status = model.AudioItemFailed
	default:
		day.Media.Audio.Status = model.AudioStatusNone
	}
	if failed > 0 && ready == 0 {
		for _, k := range keys {
			if it := day.Media.Audio.Items[k]; it.Status == model.AudioItemFailed {
				day.Media.Audio.Reason = it.Reason
				break
			}
		}
	} else {
		day.Media.Audio.Reason = ""
	}
	day.UpdatedAt = s.now().UTC()
	_ = s.store.SaveDay(day)
}

// PrefetchResult is returned by POST /api/days/{date}/audio/prefetch.
type PrefetchResult struct {
	Started bool     `json:"started"`
	Running bool     `json:"running"`
	Mode    string   `json:"mode"`
	Keys    []string `json:"keys"`
	Ready   int      `json:"ready"`
	Total   int      `json:"total"`
}

// PendingAudioKeys returns keys that still need generation (or all keys when
// force is true).
func (s *Service) PendingAudioKeys(day *model.DayArtifact, force bool) []string {
	if day == nil {
		return nil
	}
	var out []string
	for _, k := range AudioKeys(day) {
		if force {
			out = append(out, k)
			continue
		}
		it, ok := day.Media.Audio.Items[k]
		if ok && it.Status == model.AudioItemReady && it.TextHash == sha256Hex([]byte(AudioText(day, k))) {
			if _, err := s.store.LoadMedia(day.Date, k); err == nil {
				continue
			}
		}
		out = append(out, k)
	}
	return out
}

// TriggerPrefetch starts asynchronous audio pre-generation for missing keys.
// It never blocks the caller and never synthesizes in browser mode.
func (s *Service) TriggerPrefetch(date string, force bool) (PrefetchResult, error) {
	if !storeValidDate(date) {
		return PrefetchResult{}, invalidf("date 必须为 YYYY-MM-DD")
	}
	day, err := s.store.LoadDay(date)
	if err != nil {
		return PrefetchResult{}, err
	}
	if day == nil || day.Status != model.StatusReady || day.DeletedAt != nil {
		return PrefetchResult{}, ErrNotFound
	}
	eff := s.effectiveTTSMode()
	total := len(AudioKeys(day))
	ready := 0
	for _, k := range AudioKeys(day) {
		if it, ok := day.Media.Audio.Items[k]; ok && it.Status == model.AudioItemReady {
			ready++
		}
	}
	res := PrefetchResult{Mode: eff, Total: total, Ready: ready}
	if eff != model.TTSModeLocal {
		// Mark items as browser fallback so the UI can explain the state.
		for _, k := range AudioKeys(day) {
			it, ok := day.Media.Audio.Items[k]
			if !ok || it.Status == model.AudioStatusNone {
				item := model.AudioItem{Status: model.AudioItemFallback, Mode: model.TTSModeBrowser, Reason: "browser_mode"}
				if s.Settings().Endpoint.TTSMode == model.TTSModeLocal {
					item.Reason = "local_tts_unavailable"
				}
				s.persistAudioItem(date, k, item)
			}
		}
		res.Keys = []string{}
		return res, nil
	}
	keys := s.PendingAudioKeys(day, force)
	res.Keys = keys
	if len(keys) == 0 {
		return res, nil
	}
	s.prefetchMu.Lock()
	if s.prefetching == nil {
		s.prefetching = map[string]bool{}
	}
	if s.prefetching[date] {
		s.prefetchMu.Unlock()
		res.Running = true
		return res, nil
	}
	s.prefetching[date] = true
	s.prefetchMu.Unlock()

	s.prefetchWg.Add(1)
	go func() {
		defer s.prefetchWg.Done()
		defer func() {
			s.prefetchMu.Lock()
			delete(s.prefetching, date)
			s.prefetchMu.Unlock()
		}()
		for _, key := range keys {
			ctx, cancel := context.WithTimeout(context.Background(), 180*time.Second)
			_, _ = s.synthesizeAudioItem(ctx, date, key, force)
			cancel()
		}
	}()
	res.Started = true
	return res, nil
}

// WaitPrefetch waits for in-flight generation and background prefetch
// goroutines (tests only). Generation is waited first because persistReady
// starts the prefetch goroutine only after the day becomes ready.
func (s *Service) WaitPrefetch() {
	s.genWg.Wait()
	s.prefetchWg.Wait()
}

// AudioItemFor returns the current AudioItem for key.
func (s *Service) AudioItemFor(date, key string) (model.AudioItem, bool) {
	day, err := s.store.LoadDay(date)
	if err != nil || day == nil {
		return model.AudioItem{}, false
	}
	it, ok := day.Media.Audio.Items[key]
	return it, ok
}

// OpenAudio returns the stored WAV bytes for a day key.
func (s *Service) OpenAudio(date, key string) ([]byte, error) {
	if !storeValidDate(date) {
		return nil, invalidf("date 必须为 YYYY-MM-DD")
	}
	if key != model.AudioKeyPassage {
		// Only listening question keys are allowed; store validates characters.
		if len(key) < 2 || key[0] != 'q' {
			return nil, &ValidationError{Message: "音频标识无效"}
		}
	}
	return s.store.LoadMedia(date, key)
}

// AudioSummary describes available audio for a day.
type AudioSummary struct {
	Date     string                     `json:"date"`
	Mode     string                     `json:"mode"`
	Audio    model.AudioInfo            `json:"audio"`
	Items    map[string]model.AudioItem `json:"items"`
	Fallback string                     `json:"fallback"`
}

// AudioSummary returns the persisted audio state for a day.
func (s *Service) AudioSummary(date string) (*AudioSummary, error) {
	if !storeValidDate(date) {
		return nil, invalidf("date 必须为 YYYY-MM-DD")
	}
	day, err := s.store.LoadDay(date)
	if err != nil {
		return nil, err
	}
	if day == nil {
		return nil, ErrNotFound
	}
	items := map[string]model.AudioItem{}
	for k, v := range day.Media.Audio.Items {
		items[k] = v
	}
	return &AudioSummary{
		Date:     date,
		Mode:     s.effectiveTTSMode(),
		Audio:    day.Media.Audio,
		Items:    items,
		Fallback: model.TTSModeBrowser,
	}, nil
}

// PlaybackRequest is the body of POST /api/days/{date}/playback.
type PlaybackRequest struct {
	AttemptID string `json:"attemptId"`
	QID       string `json:"qid"`
	Status    string `json:"status"` // played | failed | unplayed
	Method    string `json:"method"` // local-tts | browser-speech
	Reason    string `json:"reason"`
}

// ReportPlayback persists the actual playback outcome for one listening
// question of an attempt. Only status=="played" marks Played=true; a later
// failure never erases an earlier success. Submitted attempts are immutable.
func (s *Service) ReportPlayback(date string, req PlaybackRequest) (model.PublicAttempt, error) {
	if !storeValidDate(date) {
		return model.PublicAttempt{}, invalidf("date 必须为 YYYY-MM-DD")
	}
	if strings.TrimSpace(req.AttemptID) == "" || strings.TrimSpace(req.QID) == "" {
		return model.PublicAttempt{}, invalidf("attemptId 与 qid 不能为空")
	}
	status := strings.TrimSpace(req.Status)
	switch status {
	case model.PlaybackPlayed, model.PlaybackFailed, model.PlaybackUnplayed:
	default:
		return model.PublicAttempt{}, invalidf("status 仅支持 played / failed / unplayed")
	}
	method := strings.TrimSpace(req.Method)
	if method != "" && method != model.TTSModeLocal && method != model.TTSModeBrowser {
		return model.PublicAttempt{}, invalidf("method 仅支持 local-tts 或 browser-speech")
	}
	reason := strings.TrimSpace(req.Reason)
	if len(reason) > 80 {
		reason = reason[:80]
	}
	s.attemptMu.Lock()
	defer s.attemptMu.Unlock()
	day, err := s.store.LoadDay(date)
	if err != nil {
		return model.PublicAttempt{}, err
	}
	if day == nil {
		return model.PublicAttempt{}, ErrNotFound
	}
	af, err := s.store.LoadAttempts(date)
	if err != nil {
		return model.PublicAttempt{}, err
	}
	idx := -1
	for i := range af.Attempts {
		if af.Attempts[i].ID == req.AttemptID {
			idx = i
			break
		}
	}
	if idx < 0 {
		return model.PublicAttempt{}, ErrNotFound
	}
	attempt := &af.Attempts[idx]
	if attempt.Submitted {
		return model.PublicAttempt{}, &ConflictError{Message: "该作答记录已提交，播放状态不可再修改"}
	}
	isListening := false
	for _, qid := range attempt.QuestionOrder {
		if qid == req.QID {
			for _, q := range day.Questions {
				if q.ID == req.QID && q.Type == model.TypeListeningMCQ {
					isListening = true
				}
			}
		}
	}
	if !isListening {
		return model.PublicAttempt{}, invalidf("qid 不是本次作答的听力题")
	}
	if attempt.Playback == nil {
		attempt.Playback = map[string]model.PlaybackState{}
	}
	prev := attempt.Playback[req.QID]
	now := s.now().UTC()
	next := model.PlaybackState{Played: prev.Played, Status: prev.Status, Method: prev.Method, Reason: prev.Reason, At: prev.At}
	if status == model.PlaybackPlayed {
		next.Played = true
		next.Status = model.PlaybackPlayed
		next.Method = method
		next.Reason = ""
		next.At = &now
	} else if !prev.Played {
		next.Played = false
		next.Status = status
		if method != "" {
			next.Method = method
		}
		next.Reason = reason
		next.At = &now
	}
	attempt.Playback[req.QID] = next
	attempt.PlaybackKnown = true
	if err := s.store.SaveAttempts(date, af); err != nil {
		return model.PublicAttempt{}, err
	}
	return publicAttempt(day, attempt, false), nil
}

// MaxSpeakSnippetRunes caps interactive word/sentence pronunciation requests.
const MaxSpeakSnippetRunes = 500

// SpeakSnippet synthesizes a short ad-hoc word or sentence via local-tts and
// returns raw WAV bytes. It is used by the interactive selection/click-to-speak
// UI and relies on local-tts server-side caching for repeat hits.
func (s *Service) SpeakSnippet(ctx context.Context, text string, speed float64) ([]byte, model.SynthesisMeta, error) {
	cleaned := strings.TrimSpace(text)
	if cleaned == "" {
		return nil, model.SynthesisMeta{}, invalidf("朗读文本不能为空")
	}
	if utf8.RuneCountInString(cleaned) > MaxSpeakSnippetRunes {
		return nil, model.SynthesisMeta{}, invalidf("单次划词朗读不能超过 %d 个字符", MaxSpeakSnippetRunes)
	}
	if speed <= 0 {
		speed = 1.0
	}
	if speed < 0.5 || speed > 2.0 {
		return nil, model.SynthesisMeta{}, invalidf("语速必须在 0.5 到 2.0 之间")
	}
	if s.effectiveTTSMode() != model.TTSModeLocal || s.ttsClient == nil || !s.ttsClient.Available() {
		return nil, model.SynthesisMeta{}, &TTSError{
			Code:    "tts_unavailable",
			Message: "服务端语音合成未启用或不可用",
			Status:  http.StatusServiceUnavailable,
		}
	}
	voice := strings.TrimSpace(s.Settings().Endpoint.TTSVoice)
	meta, err := s.ttsClient.Synthesize(ctx, cleaned, voice, speed)
	if err != nil {
		return nil, model.SynthesisMeta{}, err
	}
	data, err := s.ttsClient.FetchAudio(ctx, meta.AudioID, meta.Bytes, meta.SHA256)
	if err != nil {
		return nil, model.SynthesisMeta{}, err
	}
	return data, meta, nil
}
