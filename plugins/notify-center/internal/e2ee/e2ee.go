package e2ee

import (
	"crypto/ecdh"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"regexp"
	"strings"

	"linuxwebtool.local/notify-center/internal/model"
)

const (
	DefaultEncryptedSummary = "🔒 加密通知（请在本地解密查看）"
	DefaultEncryptedTitle   = "🔒 加密通知"
)

var mtE2eePrefixRe = regexp.MustCompile(`(?i)^MTE2E:v(\d+):([a-z0-9._-]+):`)

// DefaultSchemes 与 DNSPodForNETCore / MobileTool 完全对齐的方案目录。
func DefaultSchemes() []model.E2eeScheme {
	return []model.E2eeScheme{
		{
			ID:          "jwe-ecdh-p256",
			Standard:    "RFC 7516 JWE",
			DisplayName: "JWE ECDH-ES+A256KW（P-256 非对称多设备，推荐）",
			Alg:         "ECDH-ES+A256KW",
			Enc:         "A256GCM",
			Asymmetric:  true,
		},
		{
			ID:          "jwe-pbes2",
			Standard:    "RFC 7516 JWE",
			DisplayName: "JWE PBES2-HS512+A256KW（自定义口令，p2c=600,000）",
			Alg:         "PBES2-HS512+A256KW",
			Enc:         "A256GCM",
			Asymmetric:  false,
		},
		{
			ID:          "jwe-a256kw",
			Standard:    "RFC 7516 JWE",
			DisplayName: "JWE A256KW（高熵预共享密钥 / HKDF 快速模式）",
			Alg:         "A256KW",
			Enc:         "A256GCM",
			Asymmetric:  false,
		},
		{
			ID:             "aes-256-gcm-v1",
			Standard:       "MTE2E v1",
			DisplayName:    "AES-256-GCM（MobileTool v1 口令兼容，只读）",
			Alg:            "PBKDF2-SHA256-100k+AES256GCM",
			Enc:            "A256GCM",
			Asymmetric:     false,
			ReadOnlyLegacy: true,
		},
		{
			ID:             "aes-256-gcm-key-v1",
			Standard:       "MTE2E v1",
			DisplayName:    "AES-256-GCM（MobileTool v1 密钥兼容，只读）",
			Alg:            "HKDF-SHA256+AES256GCM",
			Enc:            "A256GCM",
			Asymmetric:     false,
			ReadOnlyLegacy: true,
		},
	}
}

type Info struct {
	IsEncrypted bool
	Scheme      string
	Format      string
	Kid         string
}

// Inspect 以协议无关方式识别加密载荷，不做算法白名单以兼容未来插件扩展。
func Inspect(body string, metadata map[string]any) Info {
	fromMeta := inspectMetadata(metadata)
	fromBody := inspectBody(body)
	if fromMeta.IsEncrypted {
		out := fromMeta
		if out.Scheme == "" || out.Scheme == "unknown" || out.Scheme == "e2ee" {
			if fromBody.Scheme != "" {
				out.Scheme = fromBody.Scheme
			}
		}
		if out.Format == "" || out.Format == "meta" {
			if fromBody.Format != "" {
				out.Format = fromBody.Format
			}
		}
		if out.Kid == "" {
			out.Kid = fromBody.Kid
		}
		return out
	}
	return fromBody
}

func inspectMetadata(metadata map[string]any) Info {
	if len(metadata) == 0 {
		return Info{}
	}
	for k, v := range metadata {
		if !strings.EqualFold(k, "e2ee") {
			continue
		}
		switch val := v.(type) {
		case bool:
			if val {
				return Info{IsEncrypted: true, Scheme: "unknown", Format: "meta"}
			}
		case string:
			s := strings.TrimSpace(val)
			if s != "" && !strings.EqualFold(s, "false") && !strings.EqualFold(s, "none") {
				return Info{IsEncrypted: true, Scheme: s, Format: "meta"}
			}
		case map[string]any:
			scheme := firstString(val, "scheme", "alg")
			if scheme == "" {
				scheme = "e2ee"
			}
			format := firstString(val, "format")
			if format == "" {
				format = "meta"
			}
			kid := firstString(val, "kid")
			return Info{IsEncrypted: true, Scheme: scheme, Format: format, Kid: kid}
		}
	}
	return Info{}
}

func inspectBody(body string) Info {
	trimmed := strings.TrimSpace(body)
	if trimmed == "" {
		return Info{}
	}

	// 1. 通用 MTE2E:v{n}:{scheme}:...
	if m := mtE2eePrefixRe.FindStringSubmatch(trimmed); len(m) == 3 {
		return Info{
			IsEncrypted: true,
			Scheme:      "mte2ee-v" + m[1] + ":" + m[2],
			Format:      "mte2ee-v" + m[1],
		}
	}

	// 2. age-encryption.org/v{n}
	if strings.HasPrefix(strings.ToLower(trimmed), "age-encryption.org/") {
		return Info{
			IsEncrypted: true,
			Scheme:      "age",
			Format:      "age",
		}
	}

	// 3. RFC 7516 JWE Compact Serialization（5 段 Base64URL）
	if strings.HasPrefix(trimmed, "eyJ") && !strings.ContainsAny(trimmed, " \t\r\n") {
		parts := strings.Split(trimmed, ".")
		if len(parts) == 5 {
			if alg, kid, _, ok := parseJweHeader(parts[0]); ok {
				return Info{
					IsEncrypted: true,
					Scheme:      alg,
					Format:      "jwe-compact",
					Kid:         kid,
				}
			}
		}
	}

	// 4. RFC 7516 JWE General JSON Serialization
	if strings.HasPrefix(trimmed, "{") && strings.Contains(trimmed, `"ciphertext"`) && strings.Contains(trimmed, `"protected"`) {
		var obj struct {
			Protected  string `json:"protected"`
			Ciphertext string `json:"ciphertext"`
			Recipients []struct {
				Header map[string]any `json:"header"`
			} `json:"recipients"`
		}
		if json.Unmarshal([]byte(trimmed), &obj) == nil && obj.Protected != "" && obj.Ciphertext != "" {
			alg, kid, hasEnc, _ := parseJweHeader(obj.Protected)
			if hasEnc {
				if len(obj.Recipients) > 0 && len(obj.Recipients[0].Header) > 0 {
					if alg == "" {
						alg = firstString(obj.Recipients[0].Header, "alg")
					}
					if kid == "" {
						kid = firstString(obj.Recipients[0].Header, "kid")
					}
				}
				if len(obj.Recipients) > 1 {
					if alg == "" {
						alg = "jwe-multi"
					} else {
						alg += "+multi"
					}
				}
				if alg == "" {
					alg = "jwe"
				}
				return Info{
					IsEncrypted: true,
					Scheme:      alg,
					Format:      "jwe-json",
					Kid:         kid,
				}
			}
		}
	}

	return Info{}
}

func LooksLikeEncryptedPrefix(text string) bool {
	trimmed := strings.TrimSpace(text)
	if trimmed == "" {
		return false
	}
	if mtE2eePrefixRe.MatchString(trimmed) {
		return true
	}
	if strings.HasPrefix(strings.ToLower(trimmed), "age-encryption.org/") {
		return true
	}
	if strings.HasPrefix(trimmed, "eyJ") {
		firstSeg := trimmed
		if idx := strings.IndexByte(trimmed, '.'); idx > 0 {
			firstSeg = trimmed[:idx]
		}
		if _, _, _, ok := parseJweHeader(firstSeg); ok {
			return true
		}
		safeLen := (len(firstSeg) / 4) * 4
		if safeLen >= 12 {
			if raw, err := base64.RawURLEncoding.DecodeString(firstSeg[:safeLen]); err == nil {
				s := string(raw)
				if strings.HasPrefix(s, `{"alg":`) || strings.HasPrefix(s, `{"enc":`) {
					return true
				}
			}
		}
	}
	if strings.HasPrefix(trimmed, `{"protected":"eyJ`) || strings.HasPrefix(trimmed, `{"protected": "eyJ`) {
		return true
	}
	return false
}

// ResolveSafeSummary 在密文场景绝不截取密文碎片作为摘要。
func ResolveSafeSummary(explicitSummary, body string, metadata map[string]any) string {
	info := Inspect(body, metadata)
	if info.IsEncrypted {
		exp := strings.TrimSpace(explicitSummary)
		trimmedBody := strings.TrimSpace(body)
		isTruncatedBody := exp != "" && trimmedBody != "" &&
			strings.HasPrefix(trimmedBody, strings.TrimSpace(strings.TrimRight(exp, ".")))
		if exp != "" && !isTruncatedBody && !LooksLikeEncryptedPrefix(exp) {
			return exp
		}
		return DefaultEncryptedSummary
	}

	if exp := strings.TrimSpace(explicitSummary); exp != "" {
		return exp
	}
	trimmed := strings.TrimSpace(body)
	if trimmed == "" {
		return ""
	}
	runes := []rune(trimmed)
	if len(runes) > 120 {
		return string(runes[:120]) + "..."
	}
	return trimmed
}

func parseJweHeader(b64URL string) (alg, kid string, hasEnc, ok bool) {
	if b64URL == "" || len(b64URL) > 8192 {
		return "", "", false, false
	}
	raw, err := base64.RawURLEncoding.DecodeString(b64URL)
	if err != nil || len(raw) == 0 || raw[0] != '{' {
		return "", "", false, false
	}
	var hdr map[string]any
	if json.Unmarshal(raw, &hdr) != nil {
		return "", "", false, false
	}
	alg = firstString(hdr, "alg")
	kid = firstString(hdr, "kid")
	enc := firstString(hdr, "enc")
	hasEnc = enc != ""
	ok = hasEnc || alg != ""
	return alg, kid, hasEnc, ok
}

func firstString(m map[string]any, keys ...string) string {
	for _, k := range keys {
		if v, ok := m[k]; ok {
			if s, ok := v.(string); ok {
				s = strings.TrimSpace(s)
				if s != "" {
					return s
				}
			}
		}
	}
	return ""
}

// NormalizeP256PublicJWK 校验并规范化 P-256 公钥 JWK：
// 1. 严禁包含私钥分量 "d"（返回 errorCode = "private_key_forbidden"）
// 2. 使用 crypto/ecdh 验证 (x, y) 确实位于 P-256 曲线上
// 3. 按 RFC 7638 计算 JWK Thumbprint 前 16 位 Base64URL 作为规范 kid
func NormalizeP256PublicJWK(rawJWK string) (canonicalJWK, kid, errCode, errMsg string) {
	trimmed := strings.TrimSpace(rawJWK)
	if trimmed == "" {
		return "", "", "invalid_public_key", "公钥 JWK 不能为空"
	}
	var obj map[string]any
	if err := json.Unmarshal([]byte(trimmed), &obj); err != nil {
		return "", "", "invalid_public_key", "公钥 JWK 格式非法，无法解析"
	}
	if _, hasPriv := obj["d"]; hasPriv {
		return "", "", "private_key_forbidden", "安全拦截：禁止向服务端上传包含私钥分量 'd' 的 JWK，请仅上传公钥"
	}
	kty := firstString(obj, "kty")
	crv := firstString(obj, "crv")
	x := firstString(obj, "x")
	y := firstString(obj, "y")
	if kty != "EC" || crv != "P-256" {
		return "", "", "unsupported_key_type", "目前仅支持 kty='EC' 且 crv='P-256' 的非对称公钥 JWK"
	}
	if x == "" || y == "" {
		return "", "", "invalid_public_key", "P-256 公钥 JWK 缺少必需的 x/y 坐标字段"
	}
	xBytes, err := base64.RawURLEncoding.DecodeString(x)
	if err != nil || len(xBytes) != 32 {
		return "", "", "invalid_public_key", "P-256 公钥坐标 x 长度必须为 32 字节"
	}
	yBytes, err := base64.RawURLEncoding.DecodeString(y)
	if err != nil || len(yBytes) != 32 {
		return "", "", "invalid_public_key", "P-256 公钥坐标 y 长度必须为 32 字节"
	}

	// 验证点在 P-256 曲线上（0x04 || X || Y）
	uncompressed := make([]byte, 65)
	uncompressed[0] = 0x04
	copy(uncompressed[1:33], xBytes)
	copy(uncompressed[33:65], yBytes)
	if _, err := ecdh.P256().NewPublicKey(uncompressed); err != nil {
		return "", "", "invalid_public_key", "P-256 公钥坐标不在合法曲线上"
	}

	// RFC 7638 canonical JSON（键按字典序: crv, kty, x, y）
	thumbInput, _ := json.Marshal(struct {
		Crv string `json:"crv"`
		Kty string `json:"kty"`
		X   string `json:"x"`
		Y   string `json:"y"`
	}{
		Crv: "P-256",
		Kty: "EC",
		X:   x,
		Y:   y,
	})
	sum := sha256.Sum256(thumbInput)
	kid = base64.RawURLEncoding.EncodeToString(sum[:])[:16]

	canonicalBytes, _ := json.Marshal(map[string]string{
		"kty": "EC",
		"crv": "P-256",
		"x":   x,
		"y":   y,
		"kid": kid,
		"use": "enc",
	})
	return string(canonicalBytes), kid, "", ""
}
