package provider

import (
	"fmt"
	"net/url"
	"regexp"
	"strconv"
	"strings"

	"linuxwebtool.local/resource-hub/internal/domain"
	"linuxwebtool.local/resource-hub/internal/security"
)

const SupportedSchemaVersion = 1

var (
	validSourceIDRe = regexp.MustCompile(`^[a-z0-9][a-z0-9\-_]{1,47}$`)
	templateVarRe   = regexp.MustCompile(`\{\{([a-zA-Z0-9_]+)\}\}`)
)

var allowedAdapters = map[string]bool{
	"arxiv":          true,
	"rfc-editor":     true,
	"git-tree":       true,
	"rest-json":      true,
	"json-dataset":   true,
	"local-dir":      true,
	"html-css":       true,
	"mediawiki":      true,
	"opds":           true,
	"out-of-process": true,
}

var forbiddenOutOfProcessOptions = map[string]bool{
	"command":    true,
	"cmd":        true,
	"executable": true,
	"exec":       true,
	"binary":     true,
	"bin":        true,
	"path":       true,
	"args":       true,
	"argv":       true,
	"script":     true,
	"shell":      true,
	"env":        true,
	"workdir":    true,
	"cwd":        true,
}

var allowedTemplateVars = map[string]bool{
	"keyword":    true,
	"page":       true,
	"cursor":     true,
	"limit":      true,
	"externalId": true,
	"language":   true,
}

// ValidateSourceConfig enforces schema version, ID format, adapter allowlist,
// host allowlist, size limits, template variable placement, and mapping syntax.
func ValidateSourceConfig(cfg domain.SourceConfig, allowHTTPForTest bool) error {
	if cfg.SchemaVersion != SupportedSchemaVersion {
		return domain.ErrBadRequest("INVALID_SCHEMA_VERSION",
			fmt.Sprintf("不支持的 schemaVersion=%d，仅支持 %d", cfg.SchemaVersion, SupportedSchemaVersion))
	}
	if !validSourceIDRe.MatchString(cfg.ID) {
		return domain.ErrBadRequest("INVALID_SOURCE_ID",
			fmt.Sprintf("来源 ID %q 非法，仅允许小写字母、数字、连字符和下划线（2-48 字符）", cfg.ID))
	}
	if strings.TrimSpace(cfg.Name) == "" {
		return domain.ErrBadRequest("INVALID_SOURCE_NAME", "来源名称不能为空")
	}
	if !allowedAdapters[cfg.Adapter] {
		return domain.ErrBadRequest("UNSUPPORTED_ADAPTER",
			fmt.Sprintf("不支持的适配器类型 %q", cfg.Adapter))
	}
	if len(cfg.ResourceTypes) == 0 {
		return domain.ErrBadRequest("MISSING_RESOURCE_TYPES", "必须至少声明一个 resourceTypes")
	}

	// Reject script-like fields or template injection in baseUrl / allowedHosts.
	if strings.Contains(cfg.BaseURL, "{{") || strings.Contains(cfg.BaseURL, "}}") {
		return domain.ErrBadRequest("TEMPLATE_IN_BASEURL", "模板变量禁止出现在 baseUrl 中，仅允许作为 query 参数值")
	}
	for _, h := range cfg.AllowedHosts {
		if strings.Contains(h, "{{") || strings.Contains(h, "://") || strings.Contains(h, "/") {
			return domain.ErrBadRequest("INVALID_ALLOWED_HOST", fmt.Sprintf("allowedHosts 包含非法域名 %q", h))
		}
	}

	// Validate query template variables.
	for k, v := range cfg.Query {
		if strings.Contains(k, "{{") {
			return domain.ErrBadRequest("TEMPLATE_IN_QUERY_KEY", "模板变量仅可出现在 query 值中，不可作为参数名")
		}
		matches := templateVarRe.FindAllStringSubmatch(v, -1)
		for _, m := range matches {
			if !allowedTemplateVars[m[1]] {
				return domain.ErrBadRequest("UNKNOWN_TEMPLATE_VAR", fmt.Sprintf("未知模板变量 {{%s}}", m[1]))
			}
		}
	}

	// Validate network targets for non-local adapters.
	if cfg.Adapter == "out-of-process" {
		adapterID := strings.TrimSpace(cfg.Options["adapterId"])
		if !validSourceIDRe.MatchString(adapterID) {
			return domain.ErrBadRequest("INVALID_ADAPTER_ID",
				"进程外适配器必须指定合法的 options.adapterId（仅允许引用本地管理员预配置白名单项）")
		}
		for k := range cfg.Options {
			if forbiddenOutOfProcessOptions[strings.ToLower(strings.TrimSpace(k))] {
				return domain.ErrBadRequest("OUT_OF_PROCESS_COMMAND_FORBIDDEN",
					fmt.Sprintf("禁止通过网页配置指定进程外适配器命令或路径字段 %q", k))
			}
		}
		if strings.TrimSpace(cfg.BaseURL) != "" || strings.TrimSpace(cfg.Path) != "" {
			return domain.ErrBadRequest("OUT_OF_PROCESS_COMMAND_FORBIDDEN",
				"进程外适配器不允许通过 baseUrl 或 path 指定外部路径")
		}
	} else if cfg.Adapter != "local-dir" {
		if strings.TrimSpace(cfg.BaseURL) == "" {
			return domain.ErrBadRequest("MISSING_BASE_URL", "网络来源必须配置 baseUrl")
		}
		if len(cfg.AllowedHosts) == 0 {
			return domain.ErrBadRequest("MISSING_ALLOWED_HOSTS", "网络来源必须显式声明 allowedHosts")
		}
		policy := security.NetworkPolicy{
			AllowedHosts:          cfg.AllowedHosts,
			AllowHTTPForTest:      allowHTTPForTest,
			AllowPrivateIPForTest: allowHTTPForTest,
		}
		if _, err := security.ValidateURL(cfg.BaseURL, policy); err != nil {
			return err
		}
	}

	// Validate limits bounds.
	if cfg.Limits.MaxResponseBytes > 100*1024*1024 {
		return domain.ErrBadRequest("LIMIT_TOO_LARGE", "maxResponseBytes 不得超过 100 MiB")
	}
	if cfg.Limits.MaxFileBytes > 2*1024*1024*1024 {
		return domain.ErrBadRequest("LIMIT_TOO_LARGE", "maxFileBytes 不得超过 2 GiB")
	}
	if cfg.Limits.TimeoutSec > 60 {
		return domain.ErrBadRequest("LIMIT_TOO_LARGE", "timeoutSec 不得超过 60 秒")
	}

	// Validate mapping syntax for rest-json.
	if cfg.Adapter == "rest-json" {
		if cfg.ItemsPath != "" && cfg.ItemsPath != "$" && !strings.HasPrefix(cfg.ItemsPath, "$.") {
			return domain.ErrBadRequest("INVALID_ITEMS_PATH", "itemsPath 必须以 $. 开头")
		}
		for field, expr := range cfg.Mapping {
			if expr != "" && !strings.HasPrefix(expr, "$.") {
				return domain.ErrBadRequest("INVALID_MAPPING",
					fmt.Sprintf("mapping.%s 必须以 $. 开头", field))
			}
		}
	}

	// Reject raw secrets embedded directly in headers (only credentialRef allowed).
	for k := range cfg.Headers {
		lk := strings.ToLower(strings.TrimSpace(k))
		if lk == "authorization" || lk == "cookie" {
			return domain.ErrBadRequest("INLINE_SECRET_FORBIDDEN", "禁止在 headers 中明文存储凭据，请使用 credentialRef")
		}
	}
	return nil
}

// StripCredentialsForExport returns a copy of cfg safe for export.
func StripCredentialsForExport(cfg domain.SourceConfig) domain.SourceConfig {
	out := cfg
	out.CredentialRef = ""
	if len(cfg.Headers) > 0 {
		out.Headers = make(map[string]string, len(cfg.Headers))
		for k, v := range cfg.Headers {
			lk := strings.ToLower(strings.TrimSpace(k))
			if lk == "authorization" || lk == "cookie" || strings.Contains(lk, "token") || strings.Contains(lk, "key") {
				continue
			}
			out.Headers[k] = v
		}
	}
	return out
}

// BuildEncodedQueryURL safely builds a URL where template variables are strictly
// substituted as URL-encoded query parameter values.
func BuildEncodedQueryURL(baseURL, path string, query map[string]string, vars map[string]string) (string, error) {
	u, err := url.Parse(baseURL)
	if err != nil {
		return "", err
	}
	if path != "" {
		if strings.HasPrefix(path, "/") {
			u.Path = strings.TrimRight(u.Path, "/") + path
		} else {
			u.Path = strings.TrimRight(u.Path, "/") + "/" + path
		}
	}
	q := u.Query()
	for k, tmpl := range query {
		val := templateVarRe.ReplaceAllStringFunc(tmpl, func(m string) string {
			sub := templateVarRe.FindStringSubmatch(m)
			if len(sub) < 2 {
				return ""
			}
			return vars[sub[1]]
		})
		if val == "" && strings.Contains(tmpl, "{{") {
			continue
		}
		q.Set(k, val)
	}
	u.RawQuery = q.Encode()
	return u.String(), nil
}

// EvalJSONPath evaluates a safe, restricted JSONPath subset:
// e.g., "$.results[*]", "$.id", "$.authors[0].name", "$.formats".
func EvalJSONPath(doc any, expr string) (any, bool) {
	expr = strings.TrimSpace(expr)
	if expr == "" || expr == "$" {
		return doc, true
	}
	if !strings.HasPrefix(expr, "$.") {
		return nil, false
	}
	parts := strings.Split(strings.TrimPrefix(expr, "$."), ".")
	cur := doc
	for _, part := range parts {
		if cur == nil {
			return nil, false
		}
		// Check for array index or wildcard: field[0] or field[*]
		if lb := strings.IndexByte(part, '['); lb >= 0 && strings.HasSuffix(part, "]") {
			field := part[:lb]
			idxStr := part[lb+1 : len(part)-1]
			if field != "" {
				m, ok := cur.(map[string]any)
				if !ok {
					return nil, false
				}
				cur, ok = m[field]
				if !ok {
					return nil, false
				}
			}
			arr, ok := cur.([]any)
			if !ok {
				return nil, false
			}
			if idxStr == "*" {
				return arr, true
			}
			idx, err := strconv.Atoi(idxStr)
			if err != nil || idx < 0 || idx >= len(arr) {
				return nil, false
			}
			cur = arr[idx]
		} else {
			m, ok := cur.(map[string]any)
			if !ok {
				return nil, false
			}
			cur, ok = m[part]
			if !ok {
				return nil, false
			}
		}
	}
	return cur, true
}

func jsonString(v any) string {
	switch x := v.(type) {
	case string:
		return strings.TrimSpace(x)
	case float64:
		if x == float64(int64(x)) {
			return strconv.FormatInt(int64(x), 10)
		}
		return strconv.FormatFloat(x, 'f', -1, 64)
	case int:
		return strconv.Itoa(x)
	case int64:
		return strconv.FormatInt(x, 10)
	default:
		return ""
	}
}

// MakeResourceID constructs a stable internal ID from sourceId + externalId.
func MakeResourceID(sourceID, externalID string) string {
	return sourceID + "::" + externalID
}

// ParseResourceID splits an internal resource ID into sourceId and externalId.
func ParseResourceID(resourceID string) (string, string, bool) {
	idx := strings.Index(resourceID, "::")
	if idx <= 0 || idx+2 >= len(resourceID) {
		return "", "", false
	}
	return resourceID[:idx], resourceID[idx+2:], true
}

// MakeGroupKey normalizes title + primary author + edition for grouping editions.
func MakeGroupKey(title string, authors []string, edition string) string {
	t := strings.ToLower(strings.TrimSpace(title))
	a := ""
	if len(authors) > 0 {
		a = strings.ToLower(strings.TrimSpace(authors[0]))
	}
	return t + "|" + a
}
