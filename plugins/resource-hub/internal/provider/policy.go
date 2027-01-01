package provider

import (
	"bytes"
	"context"
	"encoding/xml"
	"fmt"
	"io"
	"net/http"
	"regexp"
	"strings"
	"unicode/utf8"

	"linuxwebtool.local/resource-hub/internal/domain"
	"linuxwebtool.local/resource-hub/internal/security"
)

var legalTitle = regexp.MustCompile(`法律|法规|条例|规定|办法|决定|命令|中华人民共和国.{1,40}法`)
var federalID = regexp.MustCompile(`^[A-Za-z0-9-]{1,48}$`)

// Read only the official article container, excluding page chrome and scripts.
// A changed template must fail closed rather than save a navigation page.
func articleText(b []byte) (string, error) {
	d := xml.NewDecoder(bytes.NewReader(b))
	d.Strict = false
	d.AutoClose = xml.HTMLAutoClose
	d.Entity = xml.HTMLEntity
	depth, skip := 0, 0
	var text strings.Builder
	for {
		token, err := d.Token()
		if err != nil {
			break
		}
		switch t := token.(type) {
		case xml.StartElement:
			tag := strings.ToLower(t.Name.Local)
			if depth == 0 {
				for _, attr := range t.Attr {
					if attr.Name.Local == "id" && attr.Value == "UCAP-CONTENT" {
						depth = 1
						break
					}
				}
				continue
			}
			depth++
			if skip == 0 && (tag == "script" || tag == "style" || tag == "noscript") {
				skip = depth
			}
			if skip == 0 && (tag == "p" || tag == "br" || tag == "div" || tag == "tr") {
				text.WriteByte('\n')
			}
		case xml.EndElement:
			if depth == 0 {
				continue
			}
			if skip == depth {
				skip = 0
			}
			depth--
			if depth == 0 {
				content := strings.TrimSpace(text.String())
				if content != "" && utf8.ValidString(content) {
					return content, nil
				}
			}
		case xml.CharData:
			if depth > 0 && skip == 0 {
				text.WriteString(strings.TrimSpace(string(t)))
			}
		}
	}
	return "", domain.ErrUpstream("POLICY_BODY_MISSING", "未识别官方正文，请查看原始出处", false, nil)
}

func (p *RestJSONProvider) policyText(ctx context.Context, item domain.Resource) (domain.DownloadPlan, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, item.DetailURL, nil)
	if err != nil {
		return domain.DownloadPlan{}, err
	}
	resp, err := p.client.Do(req)
	if err != nil {
		return domain.DownloadPlan{}, domain.ErrUpstream("POLICY_FETCH", "政策正文请求失败", true, err)
	}
	defer resp.Body.Close()
	maxSize := p.cfg.Limits.WithDefaults().MaxResponseBytes
	b, err := io.ReadAll(io.LimitReader(resp.Body, maxSize+1))
	if err != nil || resp.StatusCode != 200 || int64(len(b)) > maxSize {
		return domain.DownloadPlan{}, domain.ErrUpstream("POLICY_RESPONSE", "政策正文不可用或超出大小限制", false, err)
	}
	body, err := articleText(b)
	if err != nil {
		return domain.DownloadPlan{}, err
	}
	text := fmt.Sprintf("%s\n发布日期：%s\n来源：%s\n\n%s\n", item.Title, item.Metadata["published"], item.DetailURL, body)
	if int64(len(text)) > p.cfg.Limits.WithDefaults().MaxFileBytes {
		return domain.DownloadPlan{}, domain.ErrBadRequest("FILE_TOO_LARGE", "正文超过大小限制")
	}
	return domain.DownloadPlan{Kind: "inline-text", InlineText: text, MIME: "text/plain", Encoding: "utf-8", Filename: security.SanitizeFilename(item.Title + ".txt"), MaxBytes: p.cfg.Limits.WithDefaults().MaxFileBytes}, nil
}
