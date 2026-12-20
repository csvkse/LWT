package e2ee

import (
	"crypto/hkdf"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"strings"

	"github.com/go-jose/go-jose/v4"

	"linuxwebtool.local/notify-center/internal/model"
)

const (
	A256KWHKDFInfo           = "infiniweb-notify-jwe-a256kw-v1"
	DefaultPBES2Iterations   = 100000
	MaxPBES2Iterations       = 120000
	DefaultPBES2SaltLenBytes = 16
)

// DeriveA256KWKey 使用与 InfiniWeb / MobileTool / notifyE2ee.js 完全一致的 HKDF-SHA256 派生 32B KEK。
func DeriveA256KWKey(secret string) ([]byte, error) {
	if secret == "" {
		return nil, errors.New("A256KW 密钥不能为空")
	}
	return hkdf.Key(sha256.New, []byte(secret), nil, A256KWHKDFInfo, 32)
}

// EncryptOptions 描述渠道级出站自动加密参数。
type EncryptOptions struct {
	Scheme     string             // jwe-ecdh-p256 | jwe-pbes2 | jwe-a256kw
	Scope      string             // body | both
	Secret     string             // 对称方案（jwe-pbes2 / jwe-a256kw）密钥/口令
	Recipients []model.E2eeDevice // 非对称方案（jwe-ecdh-p256）目标设备公钥列表
	PBES2Count int                // 可选覆盖，<=0 时用 DefaultPBES2Iterations
}

// EncryptNotification 按 RFC 7516 JWE（github.com/go-jose/go-jose/v4）加密通知副本，绝不修改原对象。
// 若通知已处于加密态，直接原样返回，避免二次加密。
func EncryptNotification(n model.Notification, opts EncryptOptions) (model.Notification, error) {
	if n.IsEncrypted || Inspect(n.Body, n.Metadata).IsEncrypted {
		return n, nil
	}

	scheme := strings.ToLower(strings.TrimSpace(opts.Scheme))
	if scheme == "" {
		if len(opts.Recipients) > 0 {
			scheme = "jwe-ecdh-p256"
		} else {
			scheme = "jwe-pbes2"
		}
	}
	scope := strings.ToLower(strings.TrimSpace(opts.Scope))
	if scope != "body" && scope != "both" {
		scope = "both"
	}

	innerPlain := n.Body
	if scope == "both" {
		packed, err := json.Marshal(struct {
			JweScope string `json:"jwe_scope"`
			V        int    `json:"v"`
			Title    string `json:"title"`
			Body     string `json:"body"`
		}{
			JweScope: "both",
			V:        2,
			Title:    n.Title,
			Body:     n.Body,
		})
		if err != nil {
			return n, err
		}
		innerPlain = string(packed)
	}

	var cipherStr string
	var format string
	var alg string
	var kid string

	switch scheme {
	case "jwe-ecdh-p256":
		if len(opts.Recipients) == 0 {
			return n, errors.New("渠道已启用 jwe-ecdh-p256，但未找到可用的目标设备公钥（请先在「端对端加密」页登记 P-256 公钥）")
		}
		recips := make([]jose.Recipient, 0, len(opts.Recipients))
		for _, d := range opts.Recipients {
			var jwk jose.JSONWebKey
			if err := json.Unmarshal([]byte(d.PublicKeyJwk), &jwk); err != nil {
				return n, fmt.Errorf("设备 %s 公钥 JWK 解析失败: %w", d.DeviceName, err)
			}
			jwk.KeyID = d.KeyID
			recips = append(recips, jose.Recipient{
				Algorithm: jose.ECDH_ES_A256KW,
				Key:       &jwk,
				KeyID:     d.KeyID,
			})
		}
		enc, err := jose.NewMultiEncrypter(jose.A256GCM, recips, nil)
		if err != nil {
			return n, fmt.Errorf("创建 ECDH-ES+A256KW 加密器失败: %w", err)
		}
		jweObj, err := enc.Encrypt([]byte(innerPlain))
		if err != nil {
			return n, fmt.Errorf("ECDH-ES+A256KW 加密失败: %w", err)
		}
		if len(recips) == 1 {
			cipherStr, err = jweObj.CompactSerialize()
			format = "jwe-compact"
			kid = recips[0].KeyID
		} else {
			cipherStr = jweObj.FullSerialize()
			format = "jwe-json"
		}
		if err != nil {
			return n, err
		}
		alg = string(jose.ECDH_ES_A256KW)

	case "jwe-pbes2":
		if opts.Secret == "" {
			return n, errors.New("渠道已启用 jwe-pbes2，但未配置 e2eeKey 口令（请在 envSecretKeys 或 inlineSecrets 中配置）")
		}
		p2c := opts.PBES2Count
		if p2c <= 0 {
			p2c = DefaultPBES2Iterations
		}
		if p2c > MaxPBES2Iterations {
			return n, fmt.Errorf("PBES2 迭代次数 p2c=%d 超出安全上限 (%d)", p2c, MaxPBES2Iterations)
		}
		recip := jose.Recipient{
			Algorithm:  jose.PBES2_HS512_A256KW,
			Key:        []byte(opts.Secret),
			PBES2Count: p2c,
		}
		enc, err := jose.NewEncrypter(jose.A256GCM, recip, nil)
		if err != nil {
			return n, fmt.Errorf("创建 PBES2 加密器失败: %w", err)
		}
		jweObj, err := enc.Encrypt([]byte(innerPlain))
		if err != nil {
			return n, fmt.Errorf("PBES2 加密失败: %w", err)
		}
		cipherStr, err = jweObj.CompactSerialize()
		if err != nil {
			return n, err
		}
		format = "jwe-compact"
		alg = string(jose.PBES2_HS512_A256KW)

	case "jwe-a256kw":
		if opts.Secret == "" {
			return n, errors.New("渠道已启用 jwe-a256kw，但未配置 e2eeKey 预共享密钥（请在 envSecretKeys 或 inlineSecrets 中配置）")
		}
		kek, err := DeriveA256KWKey(opts.Secret)
		if err != nil {
			return n, err
		}
		recip := jose.Recipient{
			Algorithm: jose.A256KW,
			Key:       kek,
		}
		enc, err := jose.NewEncrypter(jose.A256GCM, recip, nil)
		if err != nil {
			return n, fmt.Errorf("创建 A256KW 加密器失败: %w", err)
		}
		jweObj, err := enc.Encrypt([]byte(innerPlain))
		if err != nil {
			return n, fmt.Errorf("A256KW 加密失败: %w", err)
		}
		cipherStr, err = jweObj.CompactSerialize()
		if err != nil {
			return n, err
		}
		format = "jwe-compact"
		alg = string(jose.A256KW)

	default:
		return n, fmt.Errorf("不支持的出站 E2EE 方案: %s", scheme)
	}

	out := n
	if scope == "both" {
		out.Title = DefaultEncryptedTitle
	}
	out.Summary = DefaultEncryptedSummary
	out.Body = cipherStr
	out.IsEncrypted = true
	out.E2eeScheme = scheme
	out.E2eeFormat = format
	out.E2eeKid = kid

	meta := make(map[string]any, len(n.Metadata)+1)
	for k, v := range n.Metadata {
		meta[k] = v
	}
	e2eeMeta := map[string]any{
		"v":      2,
		"scheme": scheme,
		"alg":    alg,
		"scope":  scope,
		"format": format,
	}
	if kid != "" {
		e2eeMeta["kid"] = kid
	}
	meta["e2ee"] = e2eeMeta
	out.Metadata = meta
	return out, nil
}
