package storage

import (
	"encoding/json"
	"fmt"
	"regexp"
	"slices"
	"strings"

	"linuxwebtool.local/resource-hub/internal/domain"
)

var typeKey = regexp.MustCompile(`^[a-z][a-z0-9_.-]{0,63}$`)
var fieldKey = regexp.MustCompile(`^[a-zA-Z][a-zA-Z0-9_]{0,47}$`)

func (s *Store) ResourceTypes() ([]domain.ResourceType, error) {
	types := domain.DefaultResourceTypes()
	rows, err := s.db.Query("SELECT payload FROM resource_types ORDER BY rowid")
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var raw string
		var def domain.ResourceType
		if err := rows.Scan(&raw); err != nil {
			return nil, err
		}
		if err := json.Unmarshal([]byte(raw), &def); err != nil {
			return nil, err
		}
		types = append(types, def)
	}
	return types, rows.Err()
}

// Persist a flattened snapshot. Parents must already exist and are immutable.
func (s *Store) RegisterType(def domain.ResourceType) error {
	invalid := func(msg string) error { return domain.ErrBadRequest("INVALID_RESOURCE_TYPE", msg) }
	if !typeKey.MatchString(def.ID) || strings.TrimSpace(def.Name) == "" || len(def.Name) > 160 {
		return invalid("类型 ID 或名称无效")
	}
	types, err := s.ResourceTypes()
	if err != nil {
		return err
	}
	if def.Extends == "" {
		def.Extends = "document"
	}
	found := false
	for _, t := range types {
		if t.ID == def.ID {
			return domain.ErrConflict("TYPE_EXISTS", "类型已存在，请使用新的 ID")
		}
		if t.ID == def.Extends {
			found = true
			def.Fields = append(slices.Clone(t.Fields), def.Fields...)
		}
	}
	if !found || len(def.Fields) > 32 {
		return invalid("父类型不存在或字段超过 32 个")
	}
	seen := map[string]bool{}
	for _, f := range def.Fields {
		if !fieldKey.MatchString(f.Key) || seen[f.Key] || strings.TrimSpace(f.Label) == "" || !slices.Contains([]string{"string", "enum", "number", "date"}, f.Type) || f.Type == "enum" && len(f.Values) == 0 {
			return invalid(fmt.Sprintf("字段 %q 重复或定义无效", f.Key))
		}
		seen[f.Key] = true
	}
	data, err := json.Marshal(def)
	if err != nil {
		return err
	}
	_, err = s.db.Exec("INSERT INTO resource_types(id,payload) VALUES(?,?)", def.ID, string(data))
	return err
}
