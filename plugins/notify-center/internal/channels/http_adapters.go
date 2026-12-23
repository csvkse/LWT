package channels

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"crypto/tls"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"text/template"
	"time"

	"linuxwebtool.local/notify-center/internal/e2ee"
	"linuxwebtool.local/notify-center/internal/model"
	"linuxwebtool.local/notify-center/internal/security"
)

const weComMaxMarkdownBytes = 2000

type HTTPAdapter struct {
	client *http.Client
	masker *security.Masker
}

func NewHTTPAdapter(masker *security.Masker) *HTTPAdapter {
	tr := &http.Transport{
		TLSClientConfig: &tls.Config{
			MinVersion: tls.VersionTLS12,
			// 严禁关闭 TLS 证书校验（InsecureSkipVerify 默认 false）。
		},
		MaxIdleConns:        32,
		IdleConnTimeout:     90 * time.Second,
		TLSHandshakeTimeout: 8 * time.Second,
	}
	return &HTTPAdapter{
		client: &http.Client{
			Transport: tr,
			Timeout:   15 * time.Second,
		},
		masker: masker,
	}
}

func (a *HTTPAdapter) Send(ctx context.Context, ch model.ChannelConfig, n model.Notification) (int, error) {
	req, err := a.buildRequest(ctx, ch, n)
	if err != nil {
		return 0, &DeliveryError{Retryable: false, Message: a.scrub(err.Error())}
	}
	resp, err := a.client.Do(req)
	if err != nil {
		return 0, &DeliveryError{Retryable: true, Message: a.scrub(err.Error())}
	}
	defer resp.Body.Close()
	bodyBytes, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
	bodyText := strings.TrimSpace(a.scrub(string(bodyBytes)))

	if resp.StatusCode >= 200 && resp.StatusCode < 300 {
		// PushPlus 业务层返回 code != 200 视为失败
		if ch.Type == model.ChannelPushPlus && len(bodyBytes) > 0 {
			var pp struct {
				Code int    `json:"code"`
				Msg  string `json:"msg"`
			}
			if json.Unmarshal(bodyBytes, &pp) == nil && pp.Code != 0 && pp.Code != 200 {
				retryable := pp.Code >= 500 || pp.Code == 429
				return resp.StatusCode, &DeliveryError{
					HTTPStatus: resp.StatusCode,
					Retryable:  retryable,
					Message:    a.scrub(fmt.Sprintf("PushPlus code=%d: %s", pp.Code, pp.Msg)),
				}
			}
		}
		return resp.StatusCode, nil
	}

	retryable := resp.StatusCode == http.StatusTooManyRequests || resp.StatusCode >= 500
	msg := fmt.Sprintf("HTTP %d", resp.StatusCode)
	if bodyText != "" {
		msg = fmt.Sprintf("HTTP %d: %s", resp.StatusCode, bodyText)
	}
	return resp.StatusCode, &DeliveryError{
		HTTPStatus: resp.StatusCode,
		Retryable:  retryable,
		Message:    msg,
	}
}

func (a *HTTPAdapter) buildRequest(ctx context.Context, ch model.ChannelConfig, n model.Notification) (*http.Request, error) {
	headers := make(http.Header)
	headers.Set("Content-Type", "application/json; charset=utf-8")
	effectiveDedupeKey := strings.TrimSpace(n.DedupeKey)
	if effectiveDedupeKey == "" {
		effectiveDedupeKey = strings.TrimSpace(n.ID)
	}
	if effectiveDedupeKey != "" {
		headers.Set("Idempotency-Key", effectiveDedupeKey)
		n.DedupeKey = effectiveDedupeKey
	}
	if devID := strings.TrimSpace(n.OriginDeviceID); devID != "" {
		headers.Set("X-Client-Device-Id", devID)
	} else if devID := strings.TrimSpace(ch.Settings["deviceId"]); devID != "" {
		headers.Set("X-Client-Device-Id", devID)
	}

	var targetURL string
	method := http.MethodPost
	var payload []byte
	var err error

	switch ch.Type {
	case model.ChannelWebhook, model.ChannelSSE:
		targetURL = ch.Settings["url"]
		if m := strings.ToUpper(strings.TrimSpace(ch.Settings["method"])); m == http.MethodPost || m == http.MethodPut || m == http.MethodPatch {
			method = m
		}
		if token := ResolveSecret(ch, "token", a.masker); token != "" {
			headerName := strings.TrimSpace(ch.Settings["authHeader"])
			if headerName == "" {
				headerName = "Authorization"
				headers.Set(headerName, "Bearer "+token)
			} else {
				headers.Set(headerName, token)
			}
		}
		if tplStr := strings.TrimSpace(ch.Settings["bodyTemplate"]); tplStr != "" {
			funcMap := template.FuncMap{
				"json": func(v any) (string, error) {
					b, marshalErr := json.Marshal(v)
					if marshalErr != nil {
						return "", marshalErr
					}
					return string(b), nil
				},
			}
			tpl, parseErr := template.New("body").Funcs(funcMap).Parse(tplStr)
			if parseErr != nil {
				return nil, fmt.Errorf("无效模板: %w", parseErr)
			}
			var buf bytes.Buffer
			if execErr := tpl.Execute(&buf, n); execErr != nil {
				return nil, fmt.Errorf("渲染模板失败: %w", execErr)
			}
			payload = buf.Bytes()
		} else {
			payload, err = json.Marshal(n)
		}

	case model.ChannelPushPlus:
		targetURL = strings.TrimSpace(ch.Settings["url"])
		if targetURL == "" {
			targetURL = "https://www.pushplus.plus/send"
		}
		token := ResolveSecret(ch, "token", a.masker)
		if token == "" {
			return nil, fmt.Errorf("PushPlus 缺少 token（请通过 envSecretKeys 或 inlineSecrets 配置）")
		}
		tpl := strings.TrimSpace(ch.Settings["template"])
		if tpl == "" {
			tpl = "markdown"
		}
		body := map[string]any{
			"token":    token,
			"title":    n.Title,
			"content":  n.Body,
			"template": tpl,
		}
		if topic := strings.TrimSpace(ch.Settings["topic"]); topic != "" {
			body["topic"] = topic
		}
		if channel := strings.TrimSpace(ch.Settings["channel"]); channel != "" {
			body["channel"] = channel
		}
		payload, err = json.Marshal(body)

	case model.ChannelBark:
		baseURL := strings.TrimRight(strings.TrimSpace(ch.Settings["url"]), "/")
		if baseURL == "" {
			baseURL = "https://api.day.app"
		}
		targetURL = baseURL + "/push"
		deviceKey := ResolveSecret(ch, "deviceKey", a.masker)
		if deviceKey == "" {
			return nil, fmt.Errorf("Bark 缺少 deviceKey")
		}
		body := map[string]any{
			"device_key": deviceKey,
			"title":      n.Title,
			"body":       n.Body,
		}
		if group := strings.TrimSpace(ch.Settings["group"]); group != "" {
			body["group"] = group
		}
		if sound := strings.TrimSpace(ch.Settings["sound"]); sound != "" {
			body["sound"] = sound
		}
		payload, err = json.Marshal(body)

	case model.ChannelNtfy:
		serverURL := strings.TrimRight(strings.TrimSpace(ch.Settings["url"]), "/")
		topic := strings.Trim(strings.TrimSpace(ch.Settings["topic"]), "/")
		if serverURL == "" {
			serverURL = "https://ntfy.sh"
		}
		if topic == "" {
			return nil, fmt.Errorf("ntfy 缺少 topic")
		}
		targetURL = serverURL + "/" + url.PathEscape(topic)
		headers.Set("Content-Type", "text/plain; charset=utf-8")
		headers.Set("Title", n.Title)
		headers.Set("Priority", ntfyPriority(n.Severity))
		if len(n.Tags) > 0 {
			headers.Set("Tags", strings.Join(n.Tags, ","))
		}
		if token := ResolveSecret(ch, "token", a.masker); token != "" {
			headers.Set("Authorization", "Bearer "+token)
		}
		payload = []byte(n.Body)

	case model.ChannelGotify:
		serverURL := strings.TrimRight(strings.TrimSpace(ch.Settings["url"]), "/")
		if serverURL == "" {
			return nil, fmt.Errorf("Gotify 缺少 url")
		}
		targetURL = serverURL + "/message"
		token := ResolveSecret(ch, "token", a.masker)
		if token == "" {
			return nil, fmt.Errorf("Gotify 缺少 token")
		}
		// 通过 Header 传递令牌，避免出现在 URL Query 中。
		headers.Set("X-Gotify-Key", token)
		payload, err = json.Marshal(map[string]any{
			"title":    n.Title,
			"message":  n.Body,
			"priority": gotifyPriority(n.Severity),
		})

	case model.ChannelWeCom:
		targetURL = strings.TrimSpace(ch.Settings["url"])
		if targetURL == "" {
			key := ResolveSecret(ch, "webhookKey", a.masker)
			if key == "" {
				return nil, fmt.Errorf("企业微信机器人缺少 url 或 webhookKey")
			}
			targetURL = "https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=" + url.QueryEscape(key)
		}
		content := fmt.Sprintf("### %s\n%s", n.Title, n.Body)
		if len([]byte(content)) > weComMaxMarkdownBytes {
			if n.IsEncrypted || e2ee.Inspect(n.Body, n.Metadata).IsEncrypted {
				// 加密载荷严禁截断（会破坏 GCM Tag），改发带通知 ID 的安全提醒。
				content = fmt.Sprintf("### %s\n[加密通知] 密文超出企业微信长度限制（%d 字节），请前往通知中心本地解密查看。\n\n通知 ID: `%s`", n.Title, len([]byte(n.Body)), n.ID)
			} else {
				content = truncateUTF8Bytes(content, weComMaxMarkdownBytes)
			}
		}
		payload, err = json.Marshal(map[string]any{
			"msgtype": "markdown",
			"markdown": map[string]string{
				"content": content,
			},
		})

	case model.ChannelDingTalk:
		targetURL = strings.TrimSpace(ch.Settings["url"])
		if secret := ResolveSecret(ch, "secret", a.masker); secret != "" {
			ts := strconv.FormatInt(time.Now().UnixMilli(), 10)
			sign := hmacSHA256Base64(secret, ts+"\n"+secret)
			sep := "?"
			if strings.Contains(targetURL, "?") {
				sep = "&"
			}
			targetURL = targetURL + sep + "timestamp=" + ts + "&sign=" + url.QueryEscape(sign)
		}
		payload, err = json.Marshal(map[string]any{
			"msgtype": "markdown",
			"markdown": map[string]string{
				"title": n.Title,
				"text":  fmt.Sprintf("### %s\n\n%s", n.Title, n.Body),
			},
		})

	case model.ChannelFeishu:
		targetURL = strings.TrimSpace(ch.Settings["url"])
		body := map[string]any{
			"msg_type": "text",
			"content": map[string]string{
				"text": fmt.Sprintf("[%s] %s\n%s", strings.ToUpper(n.Severity), n.Title, n.Body),
			},
		}
		if secret := ResolveSecret(ch, "secret", a.masker); secret != "" {
			ts := strconv.FormatInt(time.Now().Unix(), 10)
			body["timestamp"] = ts
			body["sign"] = hmacSHA256Base64(ts+"\n"+secret, "")
		}
		payload, err = json.Marshal(body)

	default:
		return nil, fmt.Errorf("HTTP 适配器不支持渠道类型: %s", ch.Type)
	}

	if err != nil {
		return nil, err
	}
	if _, err := security.ValidateOutboundURL(targetURL, ch.AllowPrivateNet); err != nil {
		return nil, err
	}

	req, err := http.NewRequestWithContext(ctx, method, targetURL, bytes.NewReader(payload))
	if err != nil {
		return nil, err
	}
	req.Header = headers
	return req, nil
}

func (a *HTTPAdapter) scrub(s string) string {
	if a.masker == nil {
		return s
	}
	return a.masker.Scrub(s)
}

func ntfyPriority(severity string) string {
	switch severity {
	case model.SeverityCritical:
		return "5"
	case model.SeverityError:
		return "4"
	case model.SeverityWarn:
		return "3"
	default:
		return "2"
	}
}

func gotifyPriority(severity string) int {
	switch severity {
	case model.SeverityCritical:
		return 10
	case model.SeverityError:
		return 8
	case model.SeverityWarn:
		return 5
	default:
		return 2
	}
}

func hmacSHA256Base64(key, msg string) string {
	mac := hmac.New(sha256.New, []byte(key))
	mac.Write([]byte(msg))
	return base64.StdEncoding.EncodeToString(mac.Sum(nil))
}

func truncateUTF8Bytes(s string, maxBytes int) string {
	if len(s) <= maxBytes {
		return s
	}
	suffix := "..."
	limit := maxBytes - len(suffix)
	if limit <= 0 {
		return suffix
	}
	b := []byte(s)
	cut := limit
	for cut > 0 && (b[cut]&0xC0) == 0x80 {
		cut--
	}
	return string(b[:cut]) + suffix
}
