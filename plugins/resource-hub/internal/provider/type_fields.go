package provider

import (
	"fmt"
	"math"
	"slices"
	"strconv"
	"strings"
	"time"

	"linuxwebtool.local/resource-hub/internal/domain"
)

func (r *Registry) configuredContext(cfg domain.SourceConfig) (RuntimeContext, error) {
	rc := r.rc
	if r.store == nil || cfg.Adapter != "rest-json" {
		return rc, nil
	}
	types, err := r.store.ResourceTypes()
	if err != nil {
		return rc, err
	}
	for _, def := range types {
		if def.ID != cfg.ResourceTypes[0] {
			continue
		}
		rc.fields = def.Fields
		for _, f := range def.Fields {
			if f.Required && cfg.Mapping["metadata."+f.Key] == "" {
				return rc, domain.ErrBadRequest("MAPPING_REQUIRED", "缺少必填字段映射 metadata."+f.Key)
			}
		}
	}
	return rc, nil
}

func validateFields(fields []domain.TypeField, item domain.Resource, row int) error {
	for _, f := range fields {
		v := strings.TrimSpace(item.Metadata[f.Key])
		if v == "" && !f.Required {
			continue
		}
		valid := v != ""
		switch f.Type {
		case "date":
			_, err := time.Parse("2006-01-02", v)
			valid = err == nil
		case "number":
			n, err := strconv.ParseFloat(v, 64)
			valid = err == nil && !math.IsInf(n, 0) && !math.IsNaN(n)
		case "enum":
			valid = valid && slices.Contains(f.Values, v)
		}
		if !valid {
			return domain.ErrBadRequest("METADATA_INVALID", fmt.Sprintf("第 %d 条记录的字段 %s 缺失或类型有误", row, f.Key))
		}
	}
	return nil
}
