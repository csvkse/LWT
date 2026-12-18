package mcpclient

import (
	"encoding/json"
	"strings"
)

const (
	maxSchemaDepth = 6
	maxSchemaProps = 100
	maxSchemaBytes = 16 << 10
)

// SanitizeSchema bounds untrusted MCP tool inputSchema metadata to a small
// JSON-Schema subset suitable for model parameters. It always returns an
// object-shaped schema with deterministic structure.
func SanitizeSchema(in map[string]any) map[string]any {
	fallback := func() map[string]any {
		return map[string]any{"type": "object", "properties": map[string]any{}}
	}
	if in == nil {
		return fallback()
	}
	clean, ok := sanitizeSchemaMap(in, 0, true)
	if !ok || clean == nil {
		return fallback()
	}
	if typ, _ := clean["type"].(string); typ != "object" {
		return fallback()
	}
	if _, ok := clean["properties"].(map[string]any); !ok {
		clean["properties"] = map[string]any{}
	}
	raw, err := json.Marshal(clean)
	if err != nil || len(raw) > maxSchemaBytes {
		return fallback()
	}
	return clean
}

func sanitizeSchemaMap(in map[string]any, depth int, top bool) (map[string]any, bool) {
	if depth > maxSchemaDepth || in == nil {
		return nil, false
	}
	out := make(map[string]any)
	for key, value := range in {
		if !allowedSchemaKey(key) {
			continue
		}
		switch key {
		case "type":
			if s, ok := value.(string); ok && s != "" {
				out[key] = s
			}
		case "title", "description":
			if s, ok := value.(string); ok {
				s = strings.TrimSpace(s)
				if len(s) > 500 {
					s = s[:500]
				}
				out[key] = s
			}
		case "properties":
			props, ok := value.(map[string]any)
			if !ok {
				continue
			}
			cleanProps := make(map[string]any)
			count := 0
			for name, prop := range props {
				if count >= maxSchemaProps {
					break
				}
				pm, ok := prop.(map[string]any)
				if !ok {
					continue
				}
				cp, ok := sanitizeSchemaMap(pm, depth+1, false)
				if !ok {
					continue
				}
				if len(name) == 0 || len(name) > 128 {
					continue
				}
				cleanProps[name] = cp
				count++
			}
			out[key] = cleanProps
		case "items":
			item, ok := value.(map[string]any)
			if !ok {
				continue
			}
			ci, ok := sanitizeSchemaMap(item, depth+1, false)
			if ok {
				out[key] = ci
			}
		case "anyOf", "oneOf":
			list, ok := value.([]any)
			if !ok {
				continue
			}
			cleanList := make([]any, 0, len(list))
			for i, item := range list {
				if i >= 20 {
					break
				}
				im, ok := item.(map[string]any)
				if !ok {
					continue
				}
				ci, ok := sanitizeSchemaMap(im, depth+1, false)
				if ok {
					cleanList = append(cleanList, ci)
				}
			}
			if len(cleanList) > 0 {
				out[key] = cleanList
			}
		case "required":
			list, ok := value.([]any)
			if !ok {
				continue
			}
			cleanList := make([]any, 0, len(list))
			for i, item := range list {
				if i >= maxSchemaProps {
					break
				}
				if s, ok := item.(string); ok && len(s) <= 128 {
					cleanList = append(cleanList, s)
				}
			}
			if len(cleanList) > 0 {
				out[key] = cleanList
			}
		case "enum":
			if list, ok := value.([]any); ok && len(list) <= 100 {
				out[key] = list
			}
		case "additionalProperties":
			if b, ok := value.(bool); ok {
				out[key] = b
			} else if child, ok := value.(map[string]any); ok {
				if c, ok := sanitizeSchemaMap(child, depth+1, false); ok {
					out[key] = c
				}
			}
		case "minimum", "maximum", "minLength", "maxLength", "minItems", "maxItems":
			if isJSONNumber(value) {
				out[key] = value
			}
		case "default":
			out[key] = value
		}
	}
	if top {
		if _, ok := out["type"].(string); !ok {
			out["type"] = "object"
		}
	}
	return out, true
}

func allowedSchemaKey(key string) bool {
	switch key {
	case "type", "title", "description", "properties", "required", "items", "enum", "anyOf", "oneOf",
		"additionalProperties", "minimum", "maximum", "minLength", "maxLength", "minItems", "maxItems", "default":
		return true
	}
	return false
}

func isJSONNumber(v any) bool {
	switch v.(type) {
	case float64, float32, int, int64, int32, json.Number:
		return true
	}
	return false
}
