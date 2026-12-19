package security

import (
	"errors"
	"fmt"
	"net"
	"net/url"
	"strings"
)

var (
	metadataCIDRs = mustParseCIDRs([]string{
		"169.254.0.0/16",
		"fe80::/10",
	})
	privateCIDRs = mustParseCIDRs([]string{
		"10.0.0.0/8",
		"172.16.0.0/12",
		"192.168.0.0/16",
		"127.0.0.0/8",
		"fc00::/7",
		"::1/128",
	})
)

func mustParseCIDRs(raw []string) []*net.IPNet {
	out := make([]*net.IPNet, 0, len(raw))
	for _, s := range raw {
		_, n, err := net.ParseCIDR(s)
		if err != nil {
			panic(err)
		}
		out = append(out, n)
	}
	return out
}

// ValidateOutboundURL 校验管理员配置的 HTTP 渠道出站地址，阻断非 http(s) 与云元数据 SSRF。
func ValidateOutboundURL(rawURL string, allowPrivate bool) (*url.URL, error) {
	if strings.TrimSpace(rawURL) == "" {
		return nil, errors.New("目标 URL 不能为空")
	}
	parsed, err := url.Parse(strings.TrimSpace(rawURL))
	if err != nil {
		return nil, fmt.Errorf("无效 URL: %w", err)
	}
	scheme := strings.ToLower(parsed.Scheme)
	if scheme != "http" && scheme != "https" {
		return nil, fmt.Errorf("禁止使用协议 '%s'，仅允许 http/https", scheme)
	}
	host := parsed.Hostname()
	if host == "" {
		return nil, errors.New("URL 缺少主机名")
	}

	if ip := net.ParseIP(host); ip != nil {
		if matchesAnyCIDR(ip, metadataCIDRs) {
			return nil, errors.New("禁止访问链路本地/云元数据地址")
		}
		if !allowPrivate && matchesAnyCIDR(ip, privateCIDRs) {
			return nil, errors.New("默认禁止访问内网/回环地址（如需访问自托管服务请显式开启 allowPrivateNet）")
		}
	} else if !allowPrivate && strings.EqualFold(host, "localhost") {
		return nil, errors.New("默认禁止访问 localhost（如需访问自托管服务请显式开启 allowPrivateNet）")
	}
	return parsed, nil
}

func matchesAnyCIDR(ip net.IP, nets []*net.IPNet) bool {
	for _, n := range nets {
		if n.Contains(ip) {
			return true
		}
	}
	return false
}
