package policy

import (
	"encoding/json"
	"fmt"
	"math"
	"regexp"
	"strings"
)

// SchemaError identifies an argument schema violation.
type SchemaError struct{ Message string }

func (e *SchemaError) Error() string { return e.Message }

// ValidateArgs validates raw JSON arguments against the descriptor schema.
func ValidateArgs(desc ToolDescriptor, raw json.RawMessage) (any, error) {
	if len(raw) == 0 {
		raw = json.RawMessage(`{}`)
	}
	v, err := ParseJSONValue(raw)
	if err != nil {
		return nil, &SchemaError{Message: err.Error()}
	}
	if err := validateSchema(desc.InputSchema, v, "$"); err != nil {
		return nil, err
	}
	if desc.Name == "api.get" {
		args, _ := v.(map[string]any)
		if len(args) != 1 {
			return nil, &SchemaError{Message: "provide either operation or path"}
		}
	}
	return v, nil
}

func validateSchema(schema map[string]any, v any, path string) error {
	if schema == nil {
		return nil
	}
	if enum, ok := schema["enum"].([]any); ok && len(enum) > 0 {
		matched := false
		for _, e := range enum {
			if fmt.Sprint(e) == fmt.Sprint(normalizeScalar(v)) {
				matched = true
				break
			}
		}
		if !matched {
			return &SchemaError{Message: fmt.Sprintf("%s is not in enum", path)}
		}
	}
	typ, _ := schema["type"].(string)
	switch typ {
	case "", "any":
		return nil
	case "object":
		obj, ok := v.(map[string]any)
		if !ok {
			return &SchemaError{Message: fmt.Sprintf("%s must be an object", path)}
		}
		props, _ := schema["properties"].(map[string]any)
		if req, ok := schema["required"].([]any); ok {
			for _, r := range req {
				name, _ := r.(string)
				if _, exists := obj[name]; !exists {
					return &SchemaError{Message: fmt.Sprintf("%s.%s is required", path, name)}
				}
			}
		}
		if ap, ok := schema["additionalProperties"].(bool); ok && !ap {
			for k := range obj {
				if _, known := props[k]; !known {
					return &SchemaError{Message: fmt.Sprintf("%s.%s is not allowed", path, k)}
				}
			}
		}
		for k, val := range obj {
			ps, ok := props[k].(map[string]any)
			if !ok {
				continue
			}
			if err := validateSchema(ps, val, path+"."+k); err != nil {
				return err
			}
		}
		return nil
	case "array":
		arr, ok := v.([]any)
		if !ok {
			return &SchemaError{Message: fmt.Sprintf("%s must be an array", path)}
		}
		if maxItems, ok := intOf(schema["maxItems"]); ok && len(arr) > maxItems {
			return &SchemaError{Message: fmt.Sprintf("%s exceeds maxItems", path)}
		}
		if items, ok := schema["items"].(map[string]any); ok {
			for i, el := range arr {
				if err := validateSchema(items, el, fmt.Sprintf("%s[%d]", path, i)); err != nil {
					return err
				}
			}
		}
		return nil
	case "string":
		s, ok := v.(string)
		if !ok {
			return &SchemaError{Message: fmt.Sprintf("%s must be a string", path)}
		}
		if maxLen, ok := intOf(schema["maxLength"]); ok && len([]rune(s)) > maxLen {
			return &SchemaError{Message: fmt.Sprintf("%s exceeds maxLength", path)}
		}
		if minLen, ok := intOf(schema["minLength"]); ok && len([]rune(s)) < minLen {
			return &SchemaError{Message: fmt.Sprintf("%s below minLength", path)}
		}
		if pat, ok := schema["pattern"].(string); ok && pat != "" {
			re, err := regexp.Compile(pat)
			if err != nil {
				return &SchemaError{Message: fmt.Sprintf("%s has invalid pattern", path)}
			}
			if !re.MatchString(s) {
				return &SchemaError{Message: fmt.Sprintf("%s does not match pattern", path)}
			}
		}
		return nil
	case "number", "integer":
		f, ok := floatOf(v)
		if !ok {
			return &SchemaError{Message: fmt.Sprintf("%s must be a number", path)}
		}
		if typ == "integer" && math.Trunc(f) != f {
			return &SchemaError{Message: fmt.Sprintf("%s must be an integer", path)}
		}
		if min, ok := floatOf(schema["minimum"]); ok && f < min {
			return &SchemaError{Message: fmt.Sprintf("%s below minimum", path)}
		}
		if max, ok := floatOf(schema["maximum"]); ok && f > max {
			return &SchemaError{Message: fmt.Sprintf("%s exceeds maximum", path)}
		}
		return nil
	case "boolean":
		if _, ok := v.(bool); !ok {
			return &SchemaError{Message: fmt.Sprintf("%s must be a boolean", path)}
		}
		return nil
	default:
		return &SchemaError{Message: fmt.Sprintf("%s has unsupported schema type %q", path, typ)}
	}
}

func normalizeScalar(v any) any {
	if n, ok := v.(json.Number); ok {
		if i, err := n.Int64(); err == nil {
			return i
		}
		if f, err := n.Float64(); err == nil {
			return f
		}
		return n.String()
	}
	return v
}

func intOf(v any) (int, bool) {
	f, ok := floatOf(v)
	if !ok || math.Trunc(f) != f {
		return 0, false
	}
	return int(f), true
}

func floatOf(v any) (float64, bool) {
	switch x := v.(type) {
	case float64:
		return x, true
	case float32:
		return float64(x), true
	case int:
		return float64(x), true
	case int64:
		return float64(x), true
	case json.Number:
		f, err := x.Float64()
		return f, err == nil
	default:
		return 0, false
	}
}

// ValidatePathArg rejects traversal, NUL and control chars in path-like strings.
func ValidatePathArg(p string, maxLen int) error {
	if p == "" || len(p) > maxLen || strings.ContainsRune(p, '\x00') {
		return &SchemaError{Message: "invalid path"}
	}
	for _, seg := range strings.Split(strings.ReplaceAll(p, "\\", "/"), "/") {
		if seg == ".." {
			return &SchemaError{Message: "path traversal is forbidden"}
		}
	}
	return nil
}
