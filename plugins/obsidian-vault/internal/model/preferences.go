package model

import "time"

// LayoutPrefs 全局布局偏好（跨标签/重启持久化）。
type LayoutPrefs struct {
	LeftWidth            int    `json:"leftWidth"`
	RightWidth           int    `json:"rightWidth"`
	LeftCollapsed        bool   `json:"leftCollapsed"`
	RightCollapsed       bool   `json:"rightCollapsed"`
	LeftTab              string `json:"leftTab"`              // files | search | bookmarks | tags | recent
	RightTab             string `json:"rightTab"`             // outline | backlinks | outlinks | props
	HideBoundFolderNotes bool   `json:"hideBoundFolderNotes"`
	HideDotDirs          bool   `json:"hideDotDirs"`
	TreeSort             string `json:"treeSort"`             // name-asc | name-desc
}

// EditorPrefs 编辑器全局偏好。
type EditorPrefs struct {
	DefaultMode string `json:"defaultMode"` // live | source | reading
	FontSize    int    `json:"fontSize"`
	LineWidth   int    `json:"lineWidth"`
}

// OutlinePrefs 大纲树偏好与按笔记折叠状态记忆（LRU 限 200 篇）。
type OutlinePrefs struct {
	AutoFollowScroll bool                `json:"autoFollowScroll"`
	ShowGuideLines   bool                `json:"showGuideLines"`
	CollapsedByNote  map[string][]string `json:"collapsedByNote"`
	CollapsedOrder   []string            `json:"collapsedOrder,omitempty"` // 维护 LRU 顺序（不膨胀）
}

// TabSnapshot 内容区单个标签的持久化快照。
type TabSnapshot struct {
	ID        string `json:"id"`
	Type      string `json:"type"` // note | folder
	Path      string `json:"path"`
	Title     string `json:"title,omitempty"`
	Mode      string `json:"mode,omitempty"` // live | source | reading
	Pinned    bool   `json:"pinned,omitempty"`
	ScrollTop int    `json:"scrollTop,omitempty"`
}

// RecentItem 最近打开项。
type RecentItem struct {
	Path  string `json:"path"`
	Title string `json:"title"`
}

// VaultWorkspacePrefs 按 Vault 隔离的工作台状态。
type VaultWorkspacePrefs struct {
	ActiveTabID     string        `json:"activeTabId,omitempty"`
	Tabs            []TabSnapshot `json:"tabs,omitempty"`
	Recent          []RecentItem  `json:"recent,omitempty"`
	ExpandedFolders []string      `json:"expandedFolders,omitempty"`
}

// UserPreferences 完整的用户偏好持久化模型（存于 LWT_VOLUME_DIR/state/preferences.json）。
type UserPreferences struct {
	SchemaVersion int                            `json:"schemaVersion"`
	Revision      int64                          `json:"revision"`
	UpdatedAt     time.Time                      `json:"updatedAt"`
	Layout        LayoutPrefs                    `json:"layout"`
	Editor        EditorPrefs                    `json:"editor"`
	Outline       OutlinePrefs                   `json:"outline"`
	Vaults        map[string]VaultWorkspacePrefs `json:"vaults"`
}
