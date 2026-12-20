package store

import (
	"encoding/json"
	"os"
	"path/filepath"
	"time"

	"lwt/obsidian-vault/internal/model"
	"lwt/obsidian-vault/internal/security"
)

const (
	prefsFileName      = "preferences.json"
	prefsSchemaVersion = 1
	maxCollapsedNotes  = 200
	maxTabsPerVault    = 30
	maxRecentPerVault  = 20
	maxExpandedFolders = 400
)

var (
	validLeftTabs  = map[string]bool{"files": true, "search": true, "bookmarks": true, "tags": true, "recent": true}
	validRightTabs = map[string]bool{"outline": true, "backlinks": true, "outlinks": true, "props": true}
	validModes     = map[string]bool{"live": true, "source": true, "reading": true}
	validTreeSorts = map[string]bool{"name-asc": true, "name-desc": true}
)

func DefaultPreferences() model.UserPreferences {
	return model.UserPreferences{
		SchemaVersion: prefsSchemaVersion,
		Revision:      0,
		UpdatedAt:     time.Now().UTC(),
		Layout: model.LayoutPrefs{
			LeftWidth:            280,
			RightWidth:           260,
			LeftCollapsed:        false,
			RightCollapsed:       false,
			LeftTab:              "files",
			RightTab:             "outline",
			HideBoundFolderNotes: true,
			HideDotDirs:          true,
			TreeSort:             "name-asc",
		},
		Editor: model.EditorPrefs{
			DefaultMode: "live",
			FontSize:    15,
			LineWidth:   820,
		},
		Outline: model.OutlinePrefs{
			AutoFollowScroll: true,
			ShowGuideLines:   true,
			CollapsedByNote:  map[string][]string{},
			CollapsedOrder:   []string{},
		},
		Vaults: map[string]model.VaultWorkspacePrefs{},
	}
}

func (s *Store) loadPreferences() {
	p := filepath.Join(s.dir, prefsFileName)
	raw, err := os.ReadFile(p)
	if err != nil {
		s.prefs = DefaultPreferences()
		return
	}
	var loaded model.UserPreferences
	if err := json.Unmarshal(raw, &loaded); err != nil {
		// 损坏时备份并平滑回退默认值，绝不阻塞启动
		_ = os.WriteFile(p+".bak", raw, 0o644)
		s.prefs = DefaultPreferences()
		return
	}
	s.prefs = normalizePreferences(loaded)
}

func (s *Store) GetPreferences() model.UserPreferences {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return clonePreferences(s.prefs)
}

// PatchPreferences 接受局部 JSON 对象补丁并深度合并，执行白名单归一化与安全 Clamp 后原子写盘。
func (s *Store) PatchPreferences(patch map[string]any) (model.UserPreferences, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	merged := clonePreferences(s.prefs)
	baseBytes, err := json.Marshal(merged)
	if err != nil {
		return merged, err
	}
	var baseMap map[string]any
	if err := json.Unmarshal(baseBytes, &baseMap); err != nil {
		return merged, err
	}

	// 特殊合并 collapsedByNote：支持按 noteKey 增量更新并维护 LRU（空数组代表全部展开并移除键）
	if outRaw, ok := patch["outline"].(map[string]any); ok {
		if cbRaw, hasCB := outRaw["collapsedByNote"].(map[string]any); hasCB {
			if merged.Outline.CollapsedByNote == nil {
				merged.Outline.CollapsedByNote = map[string][]string{}
			}
			for key, val := range cbRaw {
				var keys []string
				if arr, ok := val.([]any); ok {
					for _, item := range arr {
						if str, ok := item.(string); ok && str != "" {
							keys = append(keys, str)
						}
					}
				}
				if len(keys) == 0 {
					delete(merged.Outline.CollapsedByNote, key)
					merged.Outline.CollapsedOrder = removeString(merged.Outline.CollapsedOrder, key)
				} else {
					merged.Outline.CollapsedByNote[key] = keys
					merged.Outline.CollapsedOrder = append(removeString(merged.Outline.CollapsedOrder, key), key)
				}
			}
			// LRU 裁剪保留最近 200 篇笔记
			for len(merged.Outline.CollapsedOrder) > maxCollapsedNotes {
				oldest := merged.Outline.CollapsedOrder[0]
				merged.Outline.CollapsedOrder = merged.Outline.CollapsedOrder[1:]
				delete(merged.Outline.CollapsedByNote, oldest)
			}
			delete(outRaw, "collapsedByNote")
			outBytes, _ := json.Marshal(merged.Outline)
			var outMap map[string]any
			_ = json.Unmarshal(outBytes, &outMap)
			baseMap["outline"] = outMap
		}
	}

	// 合并 vaults 映射（按 vaultId 局部合并）
	if vRaw, ok := patch["vaults"].(map[string]any); ok {
		baseVaults, _ := baseMap["vaults"].(map[string]any)
		if baseVaults == nil {
			baseVaults = map[string]any{}
		}
		for vid, vp := range vRaw {
			if vpMap, ok := vp.(map[string]any); ok {
				cur, _ := baseVaults[vid].(map[string]any)
				if cur == nil {
					cur = map[string]any{}
				}
				for k, v := range vpMap {
					cur[k] = v
				}
				baseVaults[vid] = cur
			}
		}
		baseMap["vaults"] = baseVaults
		delete(patch, "vaults")
	}

	// 合并其余一级域（layout / editor / outline 标量）
	for _, section := range []string{"layout", "editor", "outline"} {
		if secPatch, ok := patch[section].(map[string]any); ok {
			cur, _ := baseMap[section].(map[string]any)
			if cur == nil {
				cur = map[string]any{}
			}
			for k, v := range secPatch {
				cur[k] = v
			}
			baseMap[section] = cur
		}
	}

	nextBytes, err := json.Marshal(baseMap)
	if err != nil {
		return merged, err
	}
	var next model.UserPreferences
	if err := json.Unmarshal(nextBytes, &next); err != nil {
		return merged, err
	}
	next = normalizePreferences(next)
	next.Revision = s.prefs.Revision + 1
	next.UpdatedAt = time.Now().UTC()

	if err := s.persistPreferencesLocked(next); err != nil {
		return s.prefs, err
	}
	s.prefs = next
	return clonePreferences(s.prefs), nil
}

func (s *Store) ResetPreferences() (model.UserPreferences, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	next := DefaultPreferences()
	next.Revision = s.prefs.Revision + 1
	next.UpdatedAt = time.Now().UTC()
	if err := s.persistPreferencesLocked(next); err != nil {
		return s.prefs, err
	}
	s.prefs = next
	return clonePreferences(s.prefs), nil
}

func (s *Store) persistPreferencesLocked(p model.UserPreferences) error {
	data, err := json.MarshalIndent(p, "", "  ")
	if err != nil {
		return err
	}
	return security.WriteFileAtomic(filepath.Join(s.dir, prefsFileName), data, 0o644)
}

func normalizePreferences(p model.UserPreferences) model.UserPreferences {
	def := DefaultPreferences()
	p.SchemaVersion = prefsSchemaVersion
	p.Layout.LeftWidth = clampInt(p.Layout.LeftWidth, 180, 520, def.Layout.LeftWidth)
	p.Layout.RightWidth = clampInt(p.Layout.RightWidth, 180, 460, def.Layout.RightWidth)
	if !validLeftTabs[p.Layout.LeftTab] {
		p.Layout.LeftTab = def.Layout.LeftTab
	}
	if !validRightTabs[p.Layout.RightTab] {
		p.Layout.RightTab = def.Layout.RightTab
	}
	if !validTreeSorts[p.Layout.TreeSort] {
		p.Layout.TreeSort = def.Layout.TreeSort
	}
	if !validModes[p.Editor.DefaultMode] {
		p.Editor.DefaultMode = def.Editor.DefaultMode
	}
	p.Editor.FontSize = clampInt(p.Editor.FontSize, 12, 24, def.Editor.FontSize)
	p.Editor.LineWidth = clampInt(p.Editor.LineWidth, 560, 1400, def.Editor.LineWidth)
	if p.Outline.CollapsedByNote == nil {
		p.Outline.CollapsedByNote = map[string][]string{}
	}
	if p.Vaults == nil {
		p.Vaults = map[string]model.VaultWorkspacePrefs{}
	}
	for vid, vp := range p.Vaults {
		if len(vp.Tabs) > maxTabsPerVault {
			vp.Tabs = vp.Tabs[len(vp.Tabs)-maxTabsPerVault:]
		}
		for i := range vp.Tabs {
			if vp.Tabs[i].Type != "folder" {
				vp.Tabs[i].Type = "note"
			}
			if vp.Tabs[i].Mode != "" && !validModes[vp.Tabs[i].Mode] {
				vp.Tabs[i].Mode = "live"
			}
			if vp.Tabs[i].ScrollTop < 0 {
				vp.Tabs[i].ScrollTop = 0
			}
		}
		if len(vp.Recent) > maxRecentPerVault {
			vp.Recent = vp.Recent[:maxRecentPerVault]
		}
		if len(vp.ExpandedFolders) > maxExpandedFolders {
			vp.ExpandedFolders = vp.ExpandedFolders[:maxExpandedFolders]
		}
		p.Vaults[vid] = vp
	}
	return p
}

func clonePreferences(p model.UserPreferences) model.UserPreferences {
	b, _ := json.Marshal(p)
	var out model.UserPreferences
	_ = json.Unmarshal(b, &out)
	return out
}

func clampInt(val, minVal, maxVal, fallback int) int {
	if val == 0 {
		return fallback
	}
	if val < minVal {
		return minVal
	}
	if val > maxVal {
		return maxVal
	}
	return val
}

func removeString(list []string, target string) []string {
	var out []string
	for _, s := range list {
		if s != target {
			out = append(out, s)
		}
	}
	return out
}
