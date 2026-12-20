package model

import "time"

// FolderNoteKind 描述文件夹笔记的绑定来源约定。
type FolderNoteKind string

const (
	FolderNoteNone     FolderNoteKind = ""
	FolderNoteSameName FolderNoteKind = "same-name" // Folder/Folder.md
	FolderNoteIndex    FolderNoteKind = "index"     // Folder/index.md or README.md
	FolderNoteExternal FolderNoteKind = "external"  // Folder.md (sibling of Folder/)
)

// ObsidianConfig 从 .obsidian/ 只读读取的标准配置子集。
type ObsidianConfig struct {
	HasObsidianDir       bool     `json:"hasObsidianDir"`
	AttachmentFolderPath string   `json:"attachmentFolderPath,omitempty"`
	NewFileFolderPath    string   `json:"newFileFolderPath,omitempty"`
	NewLinkFormat        string   `json:"newLinkFormat,omitempty"` // shortest | relative | absolute
	UseMarkdownLinks     bool     `json:"useMarkdownLinks"`
	UserIgnoreFilters    []string `json:"userIgnoreFilters,omitempty"`
	// 来自 .obsidian/plugins/obsidian-folder-notes/data.json（若存在）
	HasFolderNotesPlugin bool   `json:"hasFolderNotesPlugin"`
	FolderNoteStorage    string `json:"folderNoteStorage,omitempty"` // inside | outside | index
	FolderNoteName       string `json:"folderNoteName,omitempty"`
	HideFolderNote       bool   `json:"hideFolderNote"`
	HiddenFolderRegex    string `json:"hiddenFolderRegex,omitempty"`
}

// Vault 表示一个显式注册的 Obsidian Vault 根目录。
type Vault struct {
	ID              string         `json:"id"`
	Name            string         `json:"name"`
	RootPath        string         `json:"rootPath"`
	ReadOnly        bool           `json:"readOnly"`
	FolderNoteOrder []string       `json:"folderNoteOrder,omitempty"` // e.g. ["same-name","index","external"]
	CreatedAt       time.Time      `json:"createdAt"`
	LastIndexedAt   time.Time      `json:"lastIndexedAt,omitempty"`
	NoteCount       int            `json:"noteCount"`
	FolderCount     int            `json:"folderCount"`
	Indexing        bool           `json:"indexing,omitempty"`
	IndexPhase      string         `json:"indexPhase,omitempty"` // scanning | parsing | linking
	IndexScanned    int            `json:"indexScanned,omitempty"`
	IndexTotal      int            `json:"indexTotal,omitempty"`
	ObsidianConfig  ObsidianConfig `json:"obsidianConfig"`
	Available       bool           `json:"available"`
	Error           string         `json:"error,omitempty"`
}

// AppSettings 全局插件偏好（存放在 LWT_VOLUME_DIR）。
type AppSettings struct {
	DefaultFolderNoteOrder []string `json:"defaultFolderNoteOrder"`
	HideBoundFolderNotes   bool     `json:"hideBoundFolderNotes"`
	ExtraIgnoreDirs        []string `json:"extraIgnoreDirs,omitempty"`
}

// Heading 表示笔记标题大纲节点。
type Heading struct {
	Level int    `json:"level"`
	Text  string `json:"text"`
	ID    string `json:"id"`
	Line  int    `json:"line,omitempty"` // 原始文件 1-indexed 行号（供 CM6 精确跳转）
}

// BookmarkItem 表示从 .obsidian/bookmarks.json 读取的书签节点。
type BookmarkItem struct {
	Type  string `json:"type"` // file | folder | group
	Title string `json:"title"`
	Path  string `json:"path,omitempty"`
}

// NoteSummary 笔记轻量元数据（列表、仪表盘、搜索与双链补全共用）。
type NoteSummary struct {
	Path           string         `json:"path"`
	Name           string         `json:"name"`
	Title          string         `json:"title"`
	Folder         string         `json:"folder"`
	Excerpt        string         `json:"excerpt,omitempty"`
	Tags           []string       `json:"tags,omitempty"`
	Aliases        []string       `json:"aliases,omitempty"`
	WordCount      int            `json:"wordCount"`
	SizeBytes      int64          `json:"sizeBytes"`
	ModifiedAt     time.Time      `json:"modifiedAt"`
	ETag           string         `json:"etag"`
	IsFolderNote   bool           `json:"isFolderNote,omitempty"`
	FolderNoteFor  string         `json:"folderNoteFor,omitempty"`
	FolderNoteKind FolderNoteKind `json:"folderNoteKind,omitempty"`
	OutlinkCount   int            `json:"outlinkCount"`
	BacklinkCount  int            `json:"backlinkCount"`
}

// LinkItem 表示一条正向或反向链接。
type LinkItem struct {
	RawTarget  string `json:"rawTarget"`
	Resolved   string `json:"resolved,omitempty"` // 空表示断链（ghost link）
	Title      string `json:"title,omitempty"`
	Display    string `json:"display,omitempty"`
	IsResolved bool   `json:"isResolved"`
	IsEmbed    bool   `json:"isEmbed,omitempty"`
}

// NoteDetail 笔记完整读取响应。
type NoteDetail struct {
	VaultID     string         `json:"vaultId"`
	Path        string         `json:"path"`
	Title       string         `json:"title"`
	Folder      string         `json:"folder"`
	Raw         string         `json:"raw"`
	HTML        string         `json:"html"`
	Frontmatter map[string]any `json:"frontmatter,omitempty"`
	Tags        []string       `json:"tags,omitempty"`
	Aliases     []string       `json:"aliases,omitempty"`
	Headings    []Heading      `json:"headings,omitempty"`
	Outlinks    []LinkItem     `json:"outlinks,omitempty"`
	Backlinks   []LinkItem     `json:"backlinks,omitempty"`
	ETag        string         `json:"etag"`
	SizeBytes   int64          `json:"sizeBytes"`
	ModifiedAt  time.Time      `json:"modifiedAt"`
	ReadOnly    bool           `json:"readOnly"`
	IsFolder    bool           `json:"isFolderNote,omitempty"`
	FolderFor   string         `json:"folderNoteFor,omitempty"`
}

// TreeNode 目录树节点。
type TreeNode struct {
	Name           string         `json:"name"`
	Path           string         `json:"path"`
	IsDir          bool           `json:"isDir"`
	NoteCount      int            `json:"noteCount,omitempty"`
	FolderNotePath string         `json:"folderNotePath,omitempty"`
	FolderNoteKind FolderNoteKind `json:"folderNoteKind,omitempty"`
	IsFolderNote   bool           `json:"isFolderNote,omitempty"`
	Children       []*TreeNode    `json:"children,omitempty"`
}

// FolderChildCard 子文件夹概览卡片。
type FolderChildCard struct {
	Name           string         `json:"name"`
	Path           string         `json:"path"`
	NoteCount      int            `json:"noteCount"`
	FolderNotePath string         `json:"folderNotePath,omitempty"`
	FolderNoteKind FolderNoteKind `json:"folderNoteKind,omitempty"`
	Excerpt        string         `json:"excerpt,omitempty"`
	ModifiedAt     time.Time      `json:"modifiedAt,omitempty"`
}

// FolderOverview 文件夹仪表盘聚合视图（默认零文件侵入）。
type FolderOverview struct {
	VaultID        string            `json:"vaultId"`
	Path           string            `json:"path"`
	Name           string            `json:"name"`
	FolderNote     *NoteDetail       `json:"folderNote,omitempty"`
	FolderNoteKind FolderNoteKind    `json:"folderNoteKind,omitempty"`
	Subfolders     []FolderChildCard `json:"subfolders"`
	Notes          []NoteSummary     `json:"notes"`
	Tags           []string          `json:"tags"`
	TotalNotes     int               `json:"totalNotes"`
	ReadOnly       bool              `json:"readOnly"`
}

// SearchResult 搜索命中条目。
type SearchResult struct {
	NoteSummary
	Score   int    `json:"score"`
	Snippet string `json:"snippet,omitempty"`
}

// BrowseEntry 目录选择器返回条目（仅目录元数据，不读文件内容）。
type BrowseEntry struct {
	Name        string `json:"name"`
	Path        string `json:"path"`
	HasObsidian bool   `json:"hasObsidian"`
	IsRestricted bool  `json:"isRestricted"`
	ReadOnly    bool   `json:"readOnly"`
}

// BrowseResponse 目录浏览响应。
type BrowseResponse struct {
	Current      string        `json:"current"`
	Parent       string        `json:"parent"`
	HasObsidian  bool          `json:"hasObsidian"`
	IsRestricted bool          `json:"isRestricted"`
	Entries      []BrowseEntry `json:"entries"`
	QuickRoots   []BrowseEntry `json:"quickRoots"`
}

// TrashItem .trash/ 回收站条目。
type TrashItem struct {
	Name       string    `json:"name"`
	TrashPath  string    `json:"trashPath"`
	SizeBytes  int64     `json:"sizeBytes"`
	DeletedAt  time.Time `json:"deletedAt"`
	IsDir      bool      `json:"isDir"`
}

// LinkGraphResult 正向/反向链接视图。
type LinkGraphResult struct {
	Path      string     `json:"path"`
	Outlinks  []LinkItem `json:"outlinks"`
	Backlinks []LinkItem `json:"backlinks"`
}

// GraphNode 关系图谱节点。
type GraphNode struct {
	ID           string `json:"id"`
	Title        string `json:"title"`
	Folder       string `json:"folder"`
	Group        string `json:"group"` // 顶级目录名（着色用）
	Degree       int    `json:"degree"`
	IsFolderNote bool   `json:"isFolderNote,omitempty"`
	IsCenter     bool   `json:"isCenter,omitempty"`
}

// GraphEdge 关系图谱有向边。
type GraphEdge struct {
	Source string `json:"source"`
	Target string `json:"target"`
}

// GraphResponse 局部/全局关系图谱返回。
type GraphResponse struct {
	Nodes     []GraphNode `json:"nodes"`
	Edges     []GraphEdge `json:"edges"`
	TotalAll  int         `json:"totalAll"`
	Truncated bool        `json:"truncated"`
	Center    string      `json:"center,omitempty"`
	Depth     int         `json:"depth"`
}

// TaskItem 聚合自笔记正文的 Markdown 任务项（兼容 obsidian-tasks-plugin 日期与优先级）。
type TaskItem struct {
	Path     string `json:"path"`
	Title    string `json:"title"`
	Line     int    `json:"line"`
	Done     bool   `json:"done"`
	Text     string `json:"text"`
	Due      string `json:"due,omitempty"`
	Priority string `json:"priority,omitempty"` // highest | high | medium | low
}

// ConflictError 表示 ETag 乐观锁并发冲突（HTTP 409）。
type ConflictError struct {
	CurrentETag string `json:"currentEtag"`
	CurrentRaw  string `json:"currentRaw"`
	Message     string `json:"message"`
}

func (e *ConflictError) Error() string { return e.Message }

// WikilinkCandidate 供前端 CM6 [[ 联想补全。
type WikilinkCandidate struct {
	Label   string `json:"label"`
	Target  string `json:"target"`
	Path    string `json:"path"`
	Folder  string `json:"folder"`
	IsAlias bool   `json:"isAlias,omitempty"`
}
