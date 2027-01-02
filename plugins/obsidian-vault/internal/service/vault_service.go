package service

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"io/fs"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/fsnotify/fsnotify"

	"lwt/obsidian-vault/internal/model"
	"lwt/obsidian-vault/internal/obsidianconfig"
	"lwt/obsidian-vault/internal/parser"
	"lwt/obsidian-vault/internal/security"
	"lwt/obsidian-vault/internal/store"
)

var (
	ErrVaultNotFound = errors.New("vault not found")
	ErrNoteNotFound  = errors.New("note not found")
	ErrAlreadyExists = errors.New("target already exists")
	ErrReadOnlyVault = errors.New("vault is read-only")
	ErrNotMarkdown   = errors.New("only markdown files are supported for note operations")
)

type noteRecord struct {
	summary      model.NoteSummary
	raw          string
	lowerTitle   string
	lowerPath    string
	lowerRaw     string
	lowerAliases []string
	lowerTags    []string
	parsed       parser.ParsedNote
}

func (r *noteRecord) fillSearchFields() {
	r.lowerTitle = strings.ToLower(r.summary.Title)
	r.lowerPath = strings.ToLower(r.summary.Path)
	r.lowerRaw = strings.ToLower(r.raw)
	r.lowerAliases = make([]string, len(r.summary.Aliases))
	for i, a := range r.summary.Aliases {
		r.lowerAliases[i] = strings.ToLower(a)
	}
	r.lowerTags = make([]string, len(r.summary.Tags))
	for i, t := range r.summary.Tags {
		r.lowerTags[i] = strings.ToLower(t)
	}
}

func stripExtLower(name string) string {
	return strings.ToLower(strings.TrimSuffix(name, filepath.Ext(name)))
}

func toLowerFast(s string) string { return strings.ToLower(s) }

func compileHiddenRegex(obsCfg model.ObsidianConfig) *regexp.Regexp {
	if strings.TrimSpace(obsCfg.HiddenFolderRegex) == "" {
		return nil
	}
	re, err := regexp.Compile(obsCfg.HiddenFolderRegex)
	if err != nil {
		return nil
	}
	return re
}

func shouldIgnoreDir(name, rel string, obsCfg model.ObsidianConfig, extra []string, hiddenRe *regexp.Regexp) bool {
	switch name {
	case ".git", ".obsidian", ".trash", ".vs", "_gsdata_", "node_modules", ".stfolder", ".venv", "__pycache__":
		return true
	}
	for _, d := range extra {
		if strings.TrimSpace(d) == name {
			return true
		}
	}
	if hiddenRe != nil && (hiddenRe.MatchString(name) || hiddenRe.MatchString(rel)) {
		return true
	}
	return matchesIgnoreFilter(rel+"/", obsCfg.UserIgnoreFilters)
}

type vaultIndex struct {
	mu           sync.RWMutex
	vault        model.Vault
	notes        map[string]*noteRecord // relPath -> record
	folders      []string               // all non-ignored folder relPaths
	byStem       map[string][]string    // lowercase stem -> []relPath
	byAlias      map[string][]string    // lowercase alias -> []relPath
	folderNotes  map[string]string      // folderRel -> noteRel
	folderKinds  map[string]model.FolderNoteKind
	noteToFolder map[string]string // noteRel -> folderRel
	backlinks    map[string][]model.LinkItem
	outlinks     map[string][]model.LinkItem
	allTags      map[string]int
	assetByName  map[string][]string // lowercase filename -> []relPath
	lastIndexed  time.Time
	indexing     bool
	indexPhase   string
	indexScanned     atomic.Int64
	indexTotal       atomic.Int64
	fullRebuildCount atomic.Int64
	indexMu          sync.Mutex
	cacheMu          sync.Mutex
	watcherMu        sync.Mutex
	watcher      *fsnotify.Watcher
	stopWatch    chan struct{}
	watchStopped bool
}

// VaultEvent SSE 推送事件。
type VaultEvent struct {
	VaultID string `json:"vaultId"`
	Type    string `json:"type"` // reindexed | changed | removed
	Path    string `json:"path,omitempty"`
	At      string `json:"at"`
}

// VaultService 统一领域服务（REST API 与 MCP 共用）。
type VaultService struct {
	store     *store.Store
	mu        sync.RWMutex
	indexes   map[string]*vaultIndex
	noteLocks *KeyedMutex
	// cacheWG tracks async index-cache writes so Close can wait before callers
	// remove their state directories.
	cacheWG sync.WaitGroup

	subMu       sync.RWMutex
	subscribers map[chan VaultEvent]string // ch -> vaultId ("" for all)
}

func NewVaultService(st *store.Store) *VaultService {
	svc := &VaultService{
		store:       st,
		indexes:     make(map[string]*vaultIndex),
		noteLocks:   NewKeyedMutex(),
		subscribers: make(map[chan VaultEvent]string),
	}
	for _, v := range st.ListVaults() {
		svc.initVaultIndex(v)
	}
	return svc
}

func noteLockKey(vaultID, normPath string) string {
	return vaultID + "\x00" + normPath
}

// LockNote 获取单篇笔记的 Per-Note 互斥锁，供上层组合读改写事务使用。
func (s *VaultService) LockNote(vaultID, relPath string) func() {
	norm, err := security.NormalizeRelPath(relPath)
	if err != nil {
		norm = strings.TrimSpace(relPath)
	}
	return s.noteLocks.Lock(noteLockKey(vaultID, norm))
}

func (s *VaultService) Close() {
	s.mu.Lock()
	for _, idx := range s.indexes {
		idx.stopWatcher()
	}
	s.mu.Unlock()
	s.cacheWG.Wait()
}

// saveIndexCacheAsync persists the index cache without blocking the caller.
func (s *VaultService) saveIndexCacheAsync(idx *vaultIndex) {
	s.cacheWG.Add(1)
	go func() {
		defer s.cacheWG.Done()
		s.saveIndexCache(idx)
	}()
}

func (s *VaultService) Subscribe(vaultID string) (chan VaultEvent, func()) {
	ch := make(chan VaultEvent, 16)
	s.subMu.Lock()
	s.subscribers[ch] = vaultID
	s.subMu.Unlock()
	return ch, func() {
		s.subMu.Lock()
		delete(s.subscribers, ch)
		close(ch)
		s.subMu.Unlock()
	}
}

func (s *VaultService) broadcast(ev VaultEvent) {
	ev.At = time.Now().UTC().Format(time.RFC3339)
	s.subMu.RLock()
	defer s.subMu.RUnlock()
	for ch, filter := range s.subscribers {
		if filter != "" && filter != ev.VaultID {
			continue
		}
		select {
		case ch <- ev:
		default:
		}
	}
}

func (s *VaultService) GetSettings() model.AppSettings {
	return s.store.GetSettings()
}

func (s *VaultService) SaveSettings(next model.AppSettings) error {
	if err := s.store.SaveSettings(next); err != nil {
		return err
	}
	// 设置变化后重算各 Vault 索引（例如默认 Folder Note 优先级变更）
	for _, v := range s.store.ListVaults() {
		_ = s.ReindexVault(v.ID)
	}
	return nil
}

func (s *VaultService) GetPreferences() model.UserPreferences {
	return s.store.GetPreferences()
}

func (s *VaultService) PatchPreferences(patch map[string]any) (model.UserPreferences, error) {
	return s.store.PatchPreferences(patch)
}

func (s *VaultService) ResetPreferences() (model.UserPreferences, error) {
	return s.store.ResetPreferences()
}

// BrowseDirectories 仅列出目录元数据（供空态引导页与添加 Vault 选择器使用），不读取文件内容。
func (s *VaultService) BrowseDirectories(rawPath string) (model.BrowseResponse, error) {
	target := strings.TrimSpace(rawPath)
	if target == "" {
		// 优先落到宿主常用工作区根目录
		for _, cand := range []string{os.Getenv("LWT_DATA_ROOT"), os.Getenv("LWT_WORKSPACES_ROOT"), "/data/lwt", "/root", "/"} {
			if cand != "" {
				if fi, err := os.Stat(cand); err == nil && fi.IsDir() {
					target = cand
					break
				}
			}
		}
	}
	cleaned := filepath.Clean(target)
	if !filepath.IsAbs(cleaned) {
		return model.BrowseResponse{}, security.ErrInvalidPath
	}
	if security.IsVirtualPseudoFS(cleaned) {
		return model.BrowseResponse{}, security.ErrRestrictedRoot
	}

	fi, err := os.Stat(cleaned)
	if err != nil || !fi.IsDir() {
		return model.BrowseResponse{}, fmt.Errorf("目录不可访问: %s", cleaned)
	}

	entries, err := os.ReadDir(cleaned)
	if err != nil {
		return model.BrowseResponse{}, err
	}

	var list []model.BrowseEntry
	for _, e := range entries {
		if !e.IsDir() {
			continue
		}
		name := e.Name()
		full := filepath.Join(cleaned, name)
		if security.IsVirtualPseudoFS(full) {
			continue
		}
		hasObs := hasObsidianDir(full)
		list = append(list, model.BrowseEntry{
			Name:         name,
			Path:         full,
			HasObsidian:  hasObs,
			IsRestricted: security.IsRestrictedVaultRoot(full),
			ReadOnly:     !isWritableDir(full),
		})
	}
	sort.Slice(list, func(i, j int) bool {
		if list[i].HasObsidian != list[j].HasObsidian {
			return list[i].HasObsidian
		}
		return strings.ToLower(list[i].Name) < strings.ToLower(list[j].Name)
	})

	parent := filepath.Dir(cleaned)
	if parent == cleaned {
		parent = ""
	}

	var quick []model.BrowseEntry
	seen := make(map[string]bool)
	for _, r := range []string{os.Getenv("LWT_DATA_ROOT"), os.Getenv("LWT_WORKSPACES_ROOT"), "/data/lwt", "/root", "/home", "/mnt"} {
		if r == "" {
			continue
		}
		rc := filepath.Clean(r)
		if seen[rc] {
			continue
		}
		if fi, err := os.Stat(rc); err == nil && fi.IsDir() {
			seen[rc] = true
			quick = append(quick, model.BrowseEntry{
				Name:         filepath.Base(rc),
				Path:         rc,
				HasObsidian:  hasObsidianDir(rc),
				IsRestricted: security.IsRestrictedVaultRoot(rc),
				ReadOnly:     !isWritableDir(rc),
			})
		}
	}

	return model.BrowseResponse{
		Current:      cleaned,
		Parent:       parent,
		HasObsidian:  hasObsidianDir(cleaned),
		IsRestricted: security.IsRestrictedVaultRoot(cleaned),
		Entries:      list,
		QuickRoots:   quick,
	}, nil
}

func (s *VaultService) StateDir() string {
	if s == nil || s.store == nil {
		return ""
	}
	return s.store.Dir()
}

func (s *VaultService) ListVaults() []model.Vault {
	stored := s.store.ListVaults()
	out := make([]model.Vault, 0, len(stored))
	s.mu.RLock()
	defer s.mu.RUnlock()
	for _, v := range stored {
		if idx, ok := s.indexes[v.ID]; ok {
			idx.mu.RLock()
			copyV := idx.vault
			copyV.NoteCount = len(idx.notes)
			copyV.FolderCount = countUniqueFolders(idx.notes)
			copyV.LastIndexedAt = idx.lastIndexed
			copyV.Indexing = idx.indexing
			if idx.indexing {
				copyV.IndexPhase = idx.indexPhase
				copyV.IndexScanned = int(idx.indexScanned.Load())
				copyV.IndexTotal = int(idx.indexTotal.Load())
			}
			idx.mu.RUnlock()
			out = append(out, copyV)
		} else {
			out = append(out, v)
		}
	}
	return out
}

func (s *VaultService) RegisterVault(name, rootPath string, readOnly bool, folderNoteOrder []string) (model.Vault, error) {
	cleaned := filepath.Clean(strings.TrimSpace(rootPath))
	if !filepath.IsAbs(cleaned) {
		return model.Vault{}, fmt.Errorf("必须填写绝对路径")
	}
	if security.IsRestrictedVaultRoot(cleaned) {
		return model.Vault{}, fmt.Errorf("出于安全保护，禁止将系统目录挂载为 Vault: %s", cleaned)
	}
	resolved, err := filepath.EvalSymlinks(cleaned)
	if err != nil {
		return model.Vault{}, fmt.Errorf("目录不存在或无权访问: %w", err)
	}
	if security.IsRestrictedVaultRoot(resolved) {
		return model.Vault{}, fmt.Errorf("目标真实路径属于受保护系统目录: %s", resolved)
	}
	fi, err := os.Stat(resolved)
	if err != nil || !fi.IsDir() {
		return model.Vault{}, fmt.Errorf("目标不是有效目录: %s", resolved)
	}

	// 若同一路径已存在则更新并返回
	for _, existing := range s.store.ListVaults() {
		if filepath.Clean(existing.RootPath) == resolved {
			existing.Name = firstNonEmpty(strings.TrimSpace(name), existing.Name)
			existing.ReadOnly = readOnly
			if len(folderNoteOrder) > 0 {
				existing.FolderNoteOrder = folderNoteOrder
			}
			_ = s.store.UpsertVault(existing)
			s.initVaultIndex(existing)
			return s.getVaultSnapshot(existing.ID)
		}
	}

	id := newShortID()
	if strings.TrimSpace(name) == "" {
		name = filepath.Base(resolved)
	}
	v := model.Vault{
		ID:              id,
		Name:            strings.TrimSpace(name),
		RootPath:        resolved,
		ReadOnly:        readOnly,
		FolderNoteOrder: folderNoteOrder,
		CreatedAt:       time.Now().UTC(),
		Available:       true,
	}
	if err := s.store.UpsertVault(v); err != nil {
		return model.Vault{}, err
	}
	s.initVaultIndex(v)
	return s.getVaultSnapshot(v.ID)
}

func (s *VaultService) RemoveVault(id string) bool {
	s.mu.Lock()
	if idx, ok := s.indexes[id]; ok {
		idx.stopWatcher()
		delete(s.indexes, id)
	}
	s.mu.Unlock()
	_ = os.Remove(s.indexCachePath(id))
	return s.store.DeleteVault(id)
}

func (s *VaultService) ReindexVault(id string) error {
	idx, err := s.getIndex(id)
	if err != nil {
		return err
	}
	go func() {
		if err := s.buildIndex(idx); err == nil {
			s.broadcast(VaultEvent{VaultID: id, Type: "reindexed"})
		}
	}()
	return nil
}

func (s *VaultService) initVaultIndex(v model.Vault) {
	// 快速读取 .obsidian 配置，立即返回；全量扫描与 watcher 放入后台协程避免阻塞 HTTP 请求（尤其是 SMB/CIFS 挂载）
	v.ObsidianConfig = obsidianconfig.Read(v.RootPath)
	v.Available = true
	v.Indexing = true

	s.mu.Lock()
	if old, ok := s.indexes[v.ID]; ok {
		old.stopWatcher()
	}
	idx := &vaultIndex{
		vault:        v,
		notes:        make(map[string]*noteRecord),
		byStem:       make(map[string][]string),
		byAlias:      make(map[string][]string),
		folderNotes:  make(map[string]string),
		folderKinds:  make(map[string]model.FolderNoteKind),
		noteToFolder: make(map[string]string),
		backlinks:    make(map[string][]model.LinkItem),
		outlinks:     make(map[string][]model.LinkItem),
		allTags:      make(map[string]int),
		assetByName:  make(map[string][]string),
		indexing:     true,
		stopWatch:    make(chan struct{}),
	}
	s.indexes[v.ID] = idx
	s.mu.Unlock()

	// 优先加载持久化索引快照（重启/热更新秒开），无快照时再异步全盘扫描
	hasCache := s.loadIndexCache(idx)
	if hasCache {
		idx.mu.Lock()
		idx.indexing = false
		idx.vault.Indexing = false
		idx.mu.Unlock()
		if !v.ReadOnly {
			go s.startWatcher(idx)
		}
		return
	}

	go func() {
		if err := s.buildIndex(idx); err == nil {
			s.broadcast(VaultEvent{VaultID: v.ID, Type: "reindexed"})
		}
		if !v.ReadOnly {
			s.startWatcher(idx)
		}
	}()
}

func (s *VaultService) buildIndex(idx *vaultIndex) error {
	// 防止并发重入扫描
	if !idx.indexMu.TryLock() {
		return nil
	}
	defer idx.indexMu.Unlock()
	idx.fullRebuildCount.Add(1)

	idx.mu.Lock()
	idx.indexing = true
	idx.indexPhase = "scanning"
	idx.vault.Indexing = true
	idx.indexScanned.Store(0)
	idx.indexTotal.Store(0)
	rootPath := idx.vault.RootPath
	vaultOrder := idx.vault.FolderNoteOrder
	idx.mu.Unlock()

	defer func() {
		idx.mu.Lock()
		idx.indexing = false
		idx.indexPhase = ""
		idx.vault.Indexing = false
		idx.mu.Unlock()
	}()

	obsCfg := obsidianconfig.Read(rootPath)
	fi, err := os.Stat(rootPath)
	if err != nil || !fi.IsDir() {
		idx.mu.Lock()
		idx.vault.Available = false
		idx.vault.Error = "Vault 目录不可用"
		idx.vault.ObsidianConfig = obsCfg
		idx.mu.Unlock()
		return fmt.Errorf("vault dir unavailable")
	}

	settings := s.store.GetSettings()
	hiddenRe := compileHiddenRegex(obsCfg)

	notes := make(map[string]*noteRecord)
	byStem := make(map[string][]string)
	byAlias := make(map[string][]string)
	assetByName := make(map[string][]string)
	allTags := make(map[string]int)
	foldersSet := make(map[string]bool)
	foldersSet[""] = true

	realRoot, err := filepath.EvalSymlinks(rootPath)
	if err != nil {
		realRoot = rootPath
	}

	// 第 1 步：遍历收集目录与待读取的 Markdown 任务（复用 DirEntry.Info，消除 SMB/CIFS 重复 Stat 往返）
	type mdJob struct {
		full    string
		rel     string
		name    string
		size    int64
		modTime time.Time
	}
	var jobs []mdJob

	_ = filepath.WalkDir(realRoot, func(full string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return nil
		}
		if full == realRoot {
			return nil
		}
		relFS, err := filepath.Rel(realRoot, full)
		if err != nil {
			return nil
		}
		rel := filepath.ToSlash(relFS)
		name := d.Name()

		if d.IsDir() {
			if shouldIgnoreDir(name, rel, obsCfg, settings.ExtraIgnoreDirs, hiddenRe) {
				return filepath.SkipDir
			}
			foldersSet[rel] = true
			return nil
		}
		if name == ".DS_Store" || matchesIgnoreFilter(rel, obsCfg.UserIgnoreFilters) {
			return nil
		}

		if !security.IsMarkdownFile(name) {
			lowerName := strings.ToLower(name)
			assetByName[lowerName] = append(assetByName[lowerName], rel)
			return nil
		}

		var size int64
		var modTime time.Time
		if info, err := d.Info(); err == nil {
			if info.Size() > 10*1024*1024 {
				return nil
			}
			size = info.Size()
			modTime = info.ModTime().UTC()
		}
		jobs = append(jobs, mdJob{full: full, rel: rel, name: name, size: size, modTime: modTime})
		idx.indexTotal.Store(int64(len(jobs)))
		return nil
	})

	idx.mu.Lock()
	idx.indexPhase = "parsing"
	idx.mu.Unlock()
	idx.indexTotal.Store(int64(len(jobs)))

	// 第 2 步：有界并发读取与解析（显著加速 SMB/CIFS 等网络挂载）
	const workers = 16
	jobCh := make(chan mdJob, len(jobs))
	for _, j := range jobs {
		jobCh <- j
	}
	close(jobCh)

	type parsedItem struct {
		rel string
		rec *noteRecord
	}
	resCh := make(chan parsedItem, len(jobs))
	var wg sync.WaitGroup
	for i := 0; i < workers; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for j := range jobCh {
				rawBytes, err := os.ReadFile(j.full)
				if err != nil {
					idx.indexScanned.Add(1)
					continue
				}
				size := j.size
				modTime := j.modTime
				if size == 0 || modTime.IsZero() {
					if info, sErr := os.Stat(j.full); sErr == nil {
						size = info.Size()
						modTime = info.ModTime().UTC()
					}
				}
				raw := string(rawBytes)
				stem := strings.TrimSuffix(j.name, filepath.Ext(j.name))
				parsed := parser.Parse(raw, stem)
				folder := path.Dir(j.rel)
				if folder == "." {
					folder = ""
				}
				etag := security.ComputeETag(rawBytes)
				resCh <- parsedItem{
					rel: j.rel,
					rec: &noteRecord{
						raw:    raw,
						parsed: parsed,
						summary: model.NoteSummary{
							Path:         j.rel,
							Name:         j.name,
							Title:        parsed.Title,
							Folder:       folder,
							Excerpt:      parsed.Excerpt,
							Tags:         parsed.Tags,
							Aliases:      parsed.Aliases,
							WordCount:    parsed.WordCount,
							SizeBytes:    size,
							ModifiedAt:   modTime,
							ETag:         etag,
							OutlinkCount: len(parsed.Links),
						},
					},
				}
				idx.indexScanned.Add(1)
			}
		}()
	}
	wg.Wait()
	close(resCh)

	idx.mu.Lock()
	idx.indexPhase = "linking"
	idx.mu.Unlock()

	for item := range resCh {
		item.rec.fillSearchFields()
		notes[item.rel] = item.rec
		stem := strings.TrimSuffix(item.rec.summary.Name, filepath.Ext(item.rec.summary.Name))
		byStem[strings.ToLower(stem)] = append(byStem[strings.ToLower(stem)], item.rel)
		for _, alias := range item.rec.summary.Aliases {
			byAlias[strings.ToLower(alias)] = append(byAlias[strings.ToLower(alias)], item.rel)
		}
		for _, tag := range item.rec.summary.Tags {
			allTags[tag]++
		}
	}

	// 决定 Folder Notes 绑定优先级（尊重 .obsidian/plugins/obsidian-folder-notes/data.json）
	order := vaultOrder
	if len(order) == 0 {
		if obsCfg.HasFolderNotesPlugin && obsCfg.FolderNoteStorage != "" {
			order = uniqueOrder(append([]string{obsCfg.FolderNoteStorage}, settings.DefaultFolderNoteOrder...))
		} else {
			order = settings.DefaultFolderNoteOrder
		}
	}
	if len(order) == 0 {
		order = []string{"same-name", "index", "external"}
	}

	folderNotes := make(map[string]string)
	folderKinds := make(map[string]model.FolderNoteKind)
	noteToFolder := make(map[string]string)

	for folder := range foldersSet {
		if folder == "" {
			// 根目录可识别 index.md / README.md
			for _, cand := range []string{"index.md", "README.md"} {
				if _, ok := notes[cand]; ok {
					folderNotes[""] = cand
					folderKinds[""] = model.FolderNoteIndex
					noteToFolder[cand] = ""
					break
				}
			}
			continue
		}
		base := path.Base(folder)
		parent := path.Dir(folder)
		if parent == "." {
			parent = ""
		}
		join := func(dir, name string) string {
			if dir == "" {
				return name
			}
			return dir + "/" + name
		}
		customName := obsCfg.FolderNoteName
		var chosen string
		var chosenKind model.FolderNoteKind
		for _, mode := range order {
			switch mode {
			case "same-name":
				if customName != "" && customName != "index" {
					p := join(folder, customName+".md")
					if _, ok := notes[p]; ok {
						chosen, chosenKind = p, model.FolderNoteSameName
					}
				}
				if chosen == "" {
					p := join(folder, base+".md")
					if _, ok := notes[p]; ok {
						chosen, chosenKind = p, model.FolderNoteSameName
					}
				}
			case "index":
				for _, idxName := range []string{"index.md", "README.md", "Index.md"} {
					p := join(folder, idxName)
					if _, ok := notes[p]; ok {
						chosen, chosenKind = p, model.FolderNoteIndex
						break
					}
				}
			case "external":
				p := join(parent, base+".md")
				if _, ok := notes[p]; ok {
					chosen, chosenKind = p, model.FolderNoteExternal
				}
			}
			if chosen != "" {
				break
			}
		}
		if chosen != "" {
			folderNotes[folder] = chosen
			folderKinds[folder] = chosenKind
			noteToFolder[chosen] = folder
			if rec, ok := notes[chosen]; ok {
				rec.summary.IsFolderNote = true
				rec.summary.FolderNoteFor = folder
				rec.summary.FolderNoteKind = chosenKind
			}
		}
	}

	// 解析正反向双链
	outlinks := make(map[string][]model.LinkItem, len(notes))
	backlinks := make(map[string][]model.LinkItem)
	for rel, rec := range notes {
		var outs []model.LinkItem
		for _, l := range rec.parsed.Links {
			if l.IsEmbed {
				outs = append(outs, l)
				continue
			}
			resolved := resolveWikiTarget(l.RawTarget, rel, obsCfg.NewLinkFormat, notes, byStem, byAlias)
			item := model.LinkItem{
				RawTarget:  l.RawTarget,
				Resolved:   resolved,
				Display:    l.Display,
				IsResolved: resolved != "",
			}
			if resolved != "" {
				if targetRec, ok := notes[resolved]; ok {
					item.Title = targetRec.summary.Title
				}
				backlinks[resolved] = append(backlinks[resolved], model.LinkItem{
					RawTarget:  l.RawTarget,
					Resolved:   rel,
					Title:      rec.summary.Title,
					Display:    l.Display,
					IsResolved: true,
				})
			}
			outs = append(outs, item)
		}
		outlinks[rel] = outs
	}
	for rel, rec := range notes {
		rec.summary.BacklinkCount = len(backlinks[rel])
		rec.summary.OutlinkCount = len(outlinks[rel])
	}

	foldersList := make([]string, 0, len(foldersSet))
	for f := range foldersSet {
		if f != "" {
			foldersList = append(foldersList, f)
		}
	}
	sort.Strings(foldersList)

	idx.mu.Lock()
	idx.vault.Available = true
	idx.vault.Error = ""
	idx.vault.ObsidianConfig = obsCfg
	idx.vault.NoteCount = len(notes)
	idx.vault.FolderCount = len(foldersList)
	idx.notes = notes
	idx.folders = foldersList
	idx.byStem = byStem
	idx.byAlias = byAlias
	idx.folderNotes = folderNotes
	idx.folderKinds = folderKinds
	idx.noteToFolder = noteToFolder
	idx.outlinks = outlinks
	idx.backlinks = backlinks
	idx.allTags = allTags
	idx.assetByName = assetByName
	idx.lastIndexed = time.Now().UTC()
	idx.mu.Unlock()
	s.saveIndexCacheAsync(idx)
	return nil
}

func (idx *vaultIndex) stopWatcher() {
	idx.watcherMu.Lock()
	idx.watchStopped = true
	w := idx.watcher
	idx.watcher = nil
	stopCh := idx.stopWatch
	idx.stopWatch = nil
	idx.watcherMu.Unlock()
	if stopCh != nil {
		close(stopCh)
	}
	if w != nil {
		_ = w.Close()
	}
}

func (s *VaultService) startWatcher(idx *vaultIndex) {
	idx.watcherMu.Lock()
	stopped := idx.watchStopped || idx.watcher != nil
	idx.watcherMu.Unlock()
	if stopped {
		return
	}

	w, err := fsnotify.NewWatcher()
	if err != nil {
		return
	}
	_ = filepath.WalkDir(idx.vault.RootPath, func(p string, d fs.DirEntry, err error) error {
		if err != nil || !d.IsDir() {
			return nil
		}
		name := d.Name()
		if name == ".git" || name == ".obsidian" || name == ".vs" || name == "_gsdata_" || name == "node_modules" || name == ".trash" {
			return filepath.SkipDir
		}
		_ = w.Add(p)
		return nil
	})

	idx.watcherMu.Lock()
	if idx.watchStopped || idx.watcher != nil {
		idx.watcherMu.Unlock()
		_ = w.Close()
		return
	}
	idx.watcher = w
	stopCh := idx.stopWatch
	idx.watcherMu.Unlock()

	go func() {
		var timer *time.Timer
		var timerCh <-chan time.Time
		lastPath := ""
		for {
			select {
			case <-stopCh:
				if timer != nil {
					timer.Stop()
				}
				return
			case ev, ok := <-w.Events:
				if !ok {
					return
				}
				if ev.Has(fsnotify.Create) {
					if fi, err := os.Stat(ev.Name); err == nil && fi.IsDir() {
						_ = w.Add(ev.Name)
					}
				}
				if relFS, err := filepath.Rel(idx.vault.RootPath, ev.Name); err == nil {
					rel := filepath.ToSlash(relFS)
					if strings.HasPrefix(rel, ".git/") || strings.HasPrefix(rel, "node_modules/") {
						continue
					}
					lastPath = rel
				}
				if timer == nil {
					timer = time.NewTimer(300 * time.Millisecond)
					timerCh = timer.C
				} else {
					timer.Reset(300 * time.Millisecond)
				}
			case <-timerCh:
				_ = s.buildIndex(idx)
				s.broadcast(VaultEvent{VaultID: idx.vault.ID, Type: "changed", Path: lastPath})
				timer = nil
				timerCh = nil
			case <-w.Errors:
			}
		}
	}()
}

// GetTree 返回完整目录树及 Folder Note 绑定标记。
func (s *VaultService) GetTree(vaultID string, hideBound bool) ([]*model.TreeNode, error) {
	idx, err := s.getIndex(vaultID)
	if err != nil {
		return nil, err
	}
	idx.mu.RLock()
	defer idx.mu.RUnlock()

	dirs := map[string]*model.TreeNode{}
	root := &model.TreeNode{Name: "", Path: "", IsDir: true}
	dirs[""] = root

	ensureDir := func(dirRel string) *model.TreeNode {
		if n, ok := dirs[dirRel]; ok {
			return n
		}
		parts := strings.Split(dirRel, "/")
		cur := ""
		parent := root
		for _, part := range parts {
			if cur == "" {
				cur = part
			} else {
				cur = cur + "/" + part
			}
			node, ok := dirs[cur]
			if !ok {
				node = &model.TreeNode{
					Name:           part,
					Path:           cur,
					IsDir:          true,
					FolderNotePath: idx.folderNotes[cur],
					FolderNoteKind: idx.folderKinds[cur],
				}
				dirs[cur] = node
				parent.Children = append(parent.Children, node)
			}
			parent = node
		}
		return parent
	}

	// 先纳入空文件夹（如刚创建还没有笔记）
	for folder := range idx.folderNotes {
		if folder != "" {
			ensureDir(folder)
		}
	}

	// 添加笔记节点并累加目录计数
	var paths []string
	for p := range idx.notes {
		paths = append(paths, p)
	}
	sort.Strings(paths)

	for _, rel := range paths {
		rec := idx.notes[rel]
		parent := ensureDir(rec.summary.Folder)
		// 统计祖先目录笔记数
		for d := rec.summary.Folder; ; {
			dirs[d].NoteCount++
			if d == "" {
				break
			}
			p := path.Dir(d)
			if p == "." {
				p = ""
			}
			d = p
		}
		if hideBound && rec.summary.IsFolderNote && rec.summary.FolderNoteFor != "" {
			continue
		}
		parent.Children = append(parent.Children, &model.TreeNode{
			Name:         rec.summary.Name,
			Path:         rel,
			IsDir:        false,
			IsFolderNote: rec.summary.IsFolderNote,
		})
	}

	// 使用内存快照中的已扫描目录（避免 GetTree 每次重复遍历磁盘，防止 SMB/CIFS 卡死）
	for _, folder := range idx.folders {
		ensureDir(folder)
	}

	sortTree(root)
	return root.Children, nil
}

// GetFolderOverview 生成文件夹仪表盘（默认零文件侵入）。
func (s *VaultService) GetFolderOverview(vaultID, folderRel string) (model.FolderOverview, error) {
	idx, err := s.getIndex(vaultID)
	if err != nil {
		return model.FolderOverview{}, err
	}
	norm, err := security.NormalizeRelPath(folderRel)
	if err != nil {
		return model.FolderOverview{}, err
	}

	idx.mu.RLock()
	ov := model.FolderOverview{
		VaultID:    vaultID,
		Path:       norm,
		Name:       firstNonEmpty(path.Base(norm), idx.vault.Name),
		Subfolders: []model.FolderChildCard{},
		Notes:      []model.NoteSummary{},
		Tags:       []string{},
		ReadOnly:   idx.vault.ReadOnly,
	}
	if norm == "" {
		ov.Name = idx.vault.Name
	}

	tagSet := map[string]bool{}
	subfolderSet := map[string]*model.FolderChildCard{}
	prefix := ""
	if norm != "" {
		prefix = norm + "/"
	}

	for rel, rec := range idx.notes {
		if norm != "" && !strings.HasPrefix(rel, prefix) {
			continue
		}
		ov.TotalNotes++
		for _, t := range rec.summary.Tags {
			tagSet[t] = true
		}
		rest := strings.TrimPrefix(rel, prefix)
		if !strings.Contains(rest, "/") {
			ov.Notes = append(ov.Notes, rec.summary)
		} else {
			subName := strings.SplitN(rest, "/", 2)[0]
			subRel := prefix + subName
			card, ok := subfolderSet[subRel]
			if !ok {
				card = &model.FolderChildCard{
					Name:           subName,
					Path:           subRel,
					FolderNotePath: idx.folderNotes[subRel],
					FolderNoteKind: idx.folderKinds[subRel],
				}
				if fnPath := idx.folderNotes[subRel]; fnPath != "" {
					if fnRec, exists := idx.notes[fnPath]; exists {
						card.Excerpt = fnRec.summary.Excerpt
						card.ModifiedAt = fnRec.summary.ModifiedAt
					}
				}
				subfolderSet[subRel] = card
			}
			card.NoteCount++
			if rec.summary.ModifiedAt.After(card.ModifiedAt) {
				card.ModifiedAt = rec.summary.ModifiedAt
			}
		}
	}

	// 纳入空子目录（复用统一忽略规则，修复 .vs / _gsdata_ 泄漏）
	settings := s.store.GetSettings()
	hiddenRe := compileHiddenRegex(idx.vault.ObsidianConfig)
	if absDir, _, err := security.ResolveInsideVault(idx.vault.RootPath, norm); err == nil {
		if entries, err := os.ReadDir(absDir); err == nil {
			for _, e := range entries {
				if !e.IsDir() {
					continue
				}
				name := e.Name()
				subRel := prefix + name
				if shouldIgnoreDir(name, subRel, idx.vault.ObsidianConfig, settings.ExtraIgnoreDirs, hiddenRe) {
					continue
				}
				if _, ok := subfolderSet[subRel]; !ok {
					subfolderSet[subRel] = &model.FolderChildCard{
						Name:           name,
						Path:           subRel,
						FolderNotePath: idx.folderNotes[subRel],
						FolderNoteKind: idx.folderKinds[subRel],
					}
				}
			}
		}
	}

	fnPath := idx.folderNotes[norm]
	ov.FolderNoteKind = idx.folderKinds[norm]
	idx.mu.RUnlock()

	if fnPath != "" {
		if detail, err := s.GetNote(vaultID, fnPath); err == nil {
			ov.FolderNote = &detail
		}
	}

	for _, c := range subfolderSet {
		ov.Subfolders = append(ov.Subfolders, *c)
	}
	sort.Slice(ov.Subfolders, func(i, j int) bool {
		return strings.ToLower(ov.Subfolders[i].Name) < strings.ToLower(ov.Subfolders[j].Name)
	})
	sort.Slice(ov.Notes, func(i, j int) bool {
		if ov.Notes[i].IsFolderNote != ov.Notes[j].IsFolderNote {
			return ov.Notes[i].IsFolderNote
		}
		return ov.Notes[i].ModifiedAt.After(ov.Notes[j].ModifiedAt)
	})
	for t := range tagSet {
		ov.Tags = append(ov.Tags, t)
	}
	sort.Strings(ov.Tags)
	return ov, nil
}

// GetNote 读取单篇笔记详情（含实时 Goldmark 渲染与 ETag）。
func (s *VaultService) GetNote(vaultID, relPath string) (model.NoteDetail, error) {
	idx, err := s.getIndex(vaultID)
	if err != nil {
		return model.NoteDetail{}, err
	}
	abs, norm, err := security.ResolveInsideVault(idx.vault.RootPath, relPath)
	if err != nil {
		return model.NoteDetail{}, err
	}
	if !security.IsMarkdownFile(norm) {
		return model.NoteDetail{}, ErrNotMarkdown
	}
	rawBytes, err := os.ReadFile(abs)
	if err != nil {
		if os.IsNotExist(err) {
			return model.NoteDetail{}, ErrNoteNotFound
		}
		return model.NoteDetail{}, err
	}
	fi, err := os.Stat(abs)
	if err != nil {
		return model.NoteDetail{}, err
	}
	raw := string(rawBytes)
	etag := security.ComputeETag(rawBytes)
	stem := strings.TrimSuffix(path.Base(norm), path.Ext(norm))
	parsed := parser.Parse(raw, stem)

	idx.mu.RLock()
	htmlOut := parser.RenderHTML(raw, parser.RenderOptions{
		ResolveLink: func(rawTarget string) (string, bool, bool) {
			target, frag := splitFragment(rawTarget)
			res := resolveWikiTarget(target, norm, idx.vault.ObsidianConfig.NewLinkFormat, idx.notes, idx.byStem, idx.byAlias)
			if res == "" {
				return "#ghost:" + url.QueryEscape(target), false, false
			}
			href := "#note:" + url.QueryEscape(res)
			if frag != "" {
				href += "#" + url.QueryEscape(frag)
			}
			return href, true, false
		},
		ResolveAsset: func(rawTarget string) (string, bool) {
			assetRel := resolveAssetPath(rawTarget, norm, idx.vault.ObsidianConfig.AttachmentFolderPath, idx.assetByName)
			if assetRel == "" {
				return "", false
			}
			return fmt.Sprintf("./api/v1/asset?vault=%s&path=%s", url.QueryEscape(vaultID), url.QueryEscape(assetRel)), true
		},
	})
	outs := idx.outlinks[norm]
	backs := idx.backlinks[norm]
	folderFor := idx.noteToFolder[norm]
	isFolder := folderFor != "" || (idx.folderNotes[""] == norm)
	readOnly := idx.vault.ReadOnly || security.IsObsidianConfigPath(norm)
	idx.mu.RUnlock()

	folder := path.Dir(norm)
	if folder == "." {
		folder = ""
	}

	return model.NoteDetail{
		VaultID:     vaultID,
		Path:        norm,
		Title:       parsed.Title,
		Folder:      folder,
		Raw:         raw,
		HTML:        htmlOut,
		Frontmatter: parsed.Frontmatter,
		Tags:        parsed.Tags,
		Aliases:     parsed.Aliases,
		Headings:    parsed.Headings,
		Outlinks:    outs,
		Backlinks:   backs,
		ETag:        etag,
		SizeBytes:   fi.Size(),
		ModifiedAt:  fi.ModTime().UTC(),
		ReadOnly:    readOnly,
		IsFolder:    isFolder,
		FolderFor:   folderFor,
	}, nil
}

// CreateNote 创建新笔记（禁止覆盖已存在文件或写入 .obsidian/）。
func (s *VaultService) CreateNote(vaultID, relPath, content string) (model.NoteDetail, error) {
	idx, err := s.getIndex(vaultID)
	if err != nil {
		return model.NoteDetail{}, err
	}
	if idx.vault.ReadOnly {
		return model.NoteDetail{}, ErrReadOnlyVault
	}
	norm, err := security.NormalizeRelPath(relPath)
	if err != nil || norm == "" {
		return model.NoteDetail{}, security.ErrInvalidPath
	}
	if security.IsObsidianConfigPath(norm) {
		return model.NoteDetail{}, security.ErrObsidianProtected
	}
	if !security.IsMarkdownFile(norm) {
		norm += ".md"
	}

	unlock := s.noteLocks.Lock(noteLockKey(vaultID, norm))
	defer unlock()

	abs, norm, err := security.ResolveInsideVault(idx.vault.RootPath, norm)
	if err != nil {
		return model.NoteDetail{}, err
	}
	if _, err := os.Lstat(abs); err == nil {
		return model.NoteDetail{}, ErrAlreadyExists
	}
	if _, norm, err = security.WriteFileAtomicInVault(idx.vault.RootPath, norm, []byte(content), 0o644); err != nil {
		return model.NoteDetail{}, err
	}
	_ = s.upsertSingleNoteIndex(idx, norm)
	s.broadcast(VaultEvent{VaultID: vaultID, Type: "changed", Path: norm})
	return s.GetNote(vaultID, norm)
}

// CreateFolder 新建子文件夹（可选同步创建 Folder Note）。
func (s *VaultService) CreateFolder(vaultID, folderRel string, withFolderNote bool) (string, error) {
	idx, err := s.getIndex(vaultID)
	if err != nil {
		return "", err
	}
	if idx.vault.ReadOnly {
		return "", ErrReadOnlyVault
	}
	abs, norm, err := security.ResolveInsideVault(idx.vault.RootPath, folderRel)
	if err != nil || norm == "" {
		return "", security.ErrInvalidPath
	}
	if security.IsObsidianConfigPath(norm) {
		return "", security.ErrObsidianProtected
	}
	if err := os.MkdirAll(abs, 0o755); err != nil {
		return "", err
	}
	if withFolderNote {
		base := path.Base(norm)
		fnRel := norm + "/" + base + ".md"
		if idx.vault.ObsidianConfig.FolderNoteStorage == "index" {
			fnRel = norm + "/index.md"
		} else if idx.vault.ObsidianConfig.FolderNoteStorage == "external" {
			parent := path.Dir(norm)
			if parent == "." {
				fnRel = base + ".md"
			} else {
				fnRel = parent + "/" + base + ".md"
			}
		}
		if fnAbs, _, err := security.ResolveInsideVault(idx.vault.RootPath, fnRel); err == nil {
			if _, err := os.Stat(fnAbs); os.IsNotExist(err) {
				initial := fmt.Sprintf("---\ntitle: %s\n---\n\n# %s\n", base, base)
				_ = security.WriteFileAtomic(fnAbs, []byte(initial), 0o644)
			}
		}
	}
	_ = s.buildIndex(idx)
	s.broadcast(VaultEvent{VaultID: vaultID, Type: "changed", Path: norm})
	return norm, nil
}

// SaveNote 原子保存笔记并执行 ETag 乐观锁冲突检测（在 Per-Note Keyed Mutex 内原子执行）。
func (s *VaultService) SaveNote(vaultID, relPath, content, expectedETag string) (model.NoteDetail, error) {
	idx, err := s.getIndex(vaultID)
	if err != nil {
		return model.NoteDetail{}, err
	}
	if idx.vault.ReadOnly {
		return model.NoteDetail{}, ErrReadOnlyVault
	}
	abs, norm, err := security.ResolveInsideVault(idx.vault.RootPath, relPath)
	if err != nil {
		return model.NoteDetail{}, err
	}
	if security.IsObsidianConfigPath(norm) {
		return model.NoteDetail{}, security.ErrObsidianProtected
	}
	if !security.IsMarkdownFile(norm) {
		return model.NoteDetail{}, ErrNotMarkdown
	}

	unlock := s.noteLocks.Lock(noteLockKey(vaultID, norm))
	defer unlock()

	curBytes, err := os.ReadFile(abs)
	if err != nil {
		if os.IsNotExist(err) {
			return model.NoteDetail{}, ErrNoteNotFound
		}
		return model.NoteDetail{}, err
	}
	curETag := security.ComputeETag(curBytes)
	cleanExpected := strings.Trim(strings.TrimSpace(expectedETag), `"`)
	if cleanExpected != "" && cleanExpected != curETag {
		return model.NoteDetail{}, &model.ConflictError{
			CurrentETag: curETag,
			CurrentRaw:  string(curBytes),
			Message:     "文件已被外部修改，请对比差异后再决定覆盖或另存",
		}
	}
	if _, _, err := security.WriteFileAtomicInVault(idx.vault.RootPath, norm, []byte(content), 0o644); err != nil {
		return model.NoteDetail{}, err
	}
	_ = s.upsertSingleNoteIndex(idx, norm)
	s.broadcast(VaultEvent{VaultID: vaultID, Type: "changed", Path: norm})
	return s.GetNote(vaultID, norm)
}

// MutateNote 在 Per-Note Keyed Mutex 保护下执行原子「读盘 -> 变换 -> 原子写盘 -> 增量索引」，
// 彻底防止并发修改同一篇笔记时的 Lost Update。
func (s *VaultService) MutateNote(vaultID, relPath string, mutate func(current, currentETag string) (string, error)) (model.NoteDetail, error) {
	idx, err := s.getIndex(vaultID)
	if err != nil {
		return model.NoteDetail{}, err
	}
	if idx.vault.ReadOnly {
		return model.NoteDetail{}, ErrReadOnlyVault
	}
	abs, norm, err := security.ResolveInsideVault(idx.vault.RootPath, relPath)
	if err != nil {
		return model.NoteDetail{}, err
	}
	if security.IsObsidianConfigPath(norm) {
		return model.NoteDetail{}, security.ErrObsidianProtected
	}
	if !security.IsMarkdownFile(norm) {
		return model.NoteDetail{}, ErrNotMarkdown
	}

	unlock := s.noteLocks.Lock(noteLockKey(vaultID, norm))
	defer unlock()

	curBytes, err := os.ReadFile(abs)
	if err != nil {
		if os.IsNotExist(err) {
			return model.NoteDetail{}, ErrNoteNotFound
		}
		return model.NoteDetail{}, err
	}
	curETag := security.ComputeETag(curBytes)
	next, err := mutate(string(curBytes), curETag)
	if err != nil {
		return model.NoteDetail{}, err
	}
	if _, _, err := security.WriteFileAtomicInVault(idx.vault.RootPath, norm, []byte(next), 0o644); err != nil {
		return model.NoteDetail{}, err
	}
	_ = s.upsertSingleNoteIndex(idx, norm)
	s.broadcast(VaultEvent{VaultID: vaultID, Type: "changed", Path: norm})
	return s.GetNote(vaultID, norm)
}

// MoveEntry 重命名或移动笔记/文件夹。
func (s *VaultService) MoveEntry(vaultID, srcRel, dstRel string) (string, error) {
	idx, err := s.getIndex(vaultID)
	if err != nil {
		return "", err
	}
	if idx.vault.ReadOnly {
		return "", ErrReadOnlyVault
	}
	srcAbs, srcNorm, err := security.ResolveInsideVault(idx.vault.RootPath, srcRel)
	if err != nil || srcNorm == "" {
		return "", security.ErrInvalidPath
	}
	dstAbs, dstNorm, err := security.ResolveInsideVault(idx.vault.RootPath, dstRel)
	if err != nil || dstNorm == "" {
		return "", security.ErrInvalidPath
	}
	if security.IsObsidianConfigPath(srcNorm) || security.IsObsidianConfigPath(dstNorm) {
		return "", security.ErrObsidianProtected
	}

	unlock := s.noteLocks.LockPair(noteLockKey(vaultID, srcNorm), noteLockKey(vaultID, dstNorm))
	defer unlock()

	srcInfo, err := os.Lstat(srcAbs)
	if err != nil {
		if os.IsNotExist(err) {
			return "", ErrNoteNotFound
		}
		return "", err
	}
	if _, err := os.Lstat(dstAbs); err == nil {
		return "", ErrAlreadyExists
	}
	if err := os.MkdirAll(filepath.Dir(dstAbs), 0o755); err != nil {
		return "", err
	}
	if err := os.Rename(srcAbs, dstAbs); err != nil {
		return "", err
	}
	if !srcInfo.IsDir() && security.IsMarkdownFile(srcNorm) && security.IsMarkdownFile(dstNorm) {
		s.removeSingleNoteIndex(idx, srcNorm)
		_ = s.upsertSingleNoteIndex(idx, dstNorm)
	} else {
		_ = s.buildIndex(idx)
	}
	s.broadcast(VaultEvent{VaultID: vaultID, Type: "changed", Path: dstNorm})
	return dstNorm, nil
}

// DeleteNote 默认安全移入 <vault>/.trash/，仅 permanent=true 时物理删除。
func (s *VaultService) DeleteNote(vaultID, relPath string, permanent bool) (string, error) {
	idx, err := s.getIndex(vaultID)
	if err != nil {
		return "", err
	}
	if idx.vault.ReadOnly {
		return "", ErrReadOnlyVault
	}
	abs, norm, err := security.ResolveInsideVault(idx.vault.RootPath, relPath)
	if err != nil || norm == "" {
		return "", security.ErrInvalidPath
	}
	if security.IsObsidianConfigPath(norm) {
		return "", security.ErrObsidianProtected
	}

	unlock := s.noteLocks.Lock(noteLockKey(vaultID, norm))
	defer unlock()

	fi, err := os.Lstat(abs)
	if err != nil {
		if os.IsNotExist(err) {
			return "", ErrNoteNotFound
		}
		return "", err
	}
	isSingleMD := !fi.IsDir() && security.IsMarkdownFile(norm)

	if permanent {
		if err := os.RemoveAll(abs); err != nil {
			return "", err
		}
		if isSingleMD {
			s.removeSingleNoteIndex(idx, norm)
		} else {
			_ = s.buildIndex(idx)
		}
		s.broadcast(VaultEvent{VaultID: vaultID, Type: "removed", Path: norm})
		return "", nil
	}

	trashDir := filepath.Join(idx.vault.RootPath, ".trash")
	if err := os.MkdirAll(trashDir, 0o755); err != nil {
		return "", err
	}
	base := filepath.Base(abs)
	dst := filepath.Join(trashDir, base)
	if _, err := os.Stat(dst); err == nil {
		ext := filepath.Ext(base)
		stem := strings.TrimSuffix(base, ext)
		dst = filepath.Join(trashDir, fmt.Sprintf("%s-%d%s", stem, time.Now().Unix(), ext))
	}
	if err := os.Rename(abs, dst); err != nil {
		return "", err
	}
	trashRel := ".trash/" + filepath.Base(dst)
	if isSingleMD {
		s.removeSingleNoteIndex(idx, norm)
	} else {
		_ = s.buildIndex(idx)
	}
	s.broadcast(VaultEvent{VaultID: vaultID, Type: "removed", Path: norm})
	return trashRel, nil
}

func (s *VaultService) ListTrash(vaultID string) ([]model.TrashItem, error) {
	idx, err := s.getIndex(vaultID)
	if err != nil {
		return nil, err
	}
	trashDir := filepath.Join(idx.vault.RootPath, ".trash")
	entries, err := os.ReadDir(trashDir)
	if err != nil {
		if os.IsNotExist(err) {
			return []model.TrashItem{}, nil
		}
		return nil, err
	}
	items := make([]model.TrashItem, 0, len(entries))
	for _, e := range entries {
		info, err := e.Info()
		if err != nil {
			continue
		}
		items = append(items, model.TrashItem{
			Name:      e.Name(),
			TrashPath: ".trash/" + e.Name(),
			SizeBytes: info.Size(),
			DeletedAt: info.ModTime().UTC(),
			IsDir:     e.IsDir(),
		})
	}
	sort.Slice(items, func(i, j int) bool { return items[i].DeletedAt.After(items[j].DeletedAt) })
	return items, nil
}

func (s *VaultService) RestoreTrash(vaultID, name, targetFolder string) (string, error) {
	idx, err := s.getIndex(vaultID)
	if err != nil {
		return "", err
	}
	if idx.vault.ReadOnly {
		return "", ErrReadOnlyVault
	}
	cleanName := filepath.Base(strings.TrimSpace(name))
	if cleanName == "" || cleanName == "." || cleanName == ".." {
		return "", security.ErrInvalidPath
	}
	srcAbs := filepath.Join(idx.vault.RootPath, ".trash", cleanName)
	if _, err := os.Stat(srcAbs); err != nil {
		return "", ErrNoteNotFound
	}
	dirNorm, err := security.NormalizeRelPath(targetFolder)
	if err != nil {
		return "", err
	}
	dstRel := cleanName
	if dirNorm != "" {
		dstRel = dirNorm + "/" + cleanName
	}
	dstAbs, dstNorm, err := security.ResolveInsideVault(idx.vault.RootPath, dstRel)
	if err != nil {
		return "", err
	}
	if _, err := os.Stat(dstAbs); err == nil {
		ext := filepath.Ext(dstAbs)
		stem := strings.TrimSuffix(dstAbs, ext)
		dstAbs = fmt.Sprintf("%s-restored-%d%s", stem, time.Now().Unix(), ext)
		relFS, _ := filepath.Rel(idx.vault.RootPath, dstAbs)
		dstNorm = filepath.ToSlash(relFS)
	}
	if err := os.MkdirAll(filepath.Dir(dstAbs), 0o755); err != nil {
		return "", err
	}
	if err := os.Rename(srcAbs, dstAbs); err != nil {
		return "", err
	}
	_ = s.buildIndex(idx)
	s.broadcast(VaultEvent{VaultID: vaultID, Type: "changed", Path: dstNorm})
	return dstNorm, nil
}

// SyncFolderToc 显式更新 Folder Note 中 <!-- lwt:toc:start --> ... <!-- lwt:toc:end --> 区块。
func (s *VaultService) SyncFolderToc(vaultID, folderRel string) (model.NoteDetail, error) {
	ov, err := s.GetFolderOverview(vaultID, folderRel)
	if err != nil {
		return model.NoteDetail{}, err
	}
	if ov.ReadOnly {
		return model.NoteDetail{}, ErrReadOnlyVault
	}
	var lines []string
	for _, sub := range ov.Subfolders {
		if sub.FolderNotePath != "" {
			lines = append(lines, fmt.Sprintf("- 📁 [[%s|%s]]", strings.TrimSuffix(sub.FolderNotePath, ".md"), sub.Name))
		} else {
			lines = append(lines, fmt.Sprintf("- 📁 %s/", sub.Name))
		}
	}
	for _, n := range ov.Notes {
		if n.IsFolderNote && n.FolderNoteFor == ov.Path {
			continue
		}
		lines = append(lines, fmt.Sprintf("- [[%s|%s]]", strings.TrimSuffix(n.Path, ".md"), n.Title))
	}
	tocBody := strings.Join(lines, "\n")
	if tocBody == "" {
		tocBody = "_（当前目录暂无笔记）_"
	}

	if ov.FolderNote == nil {
		base := firstNonEmpty(path.Base(ov.Path), "index")
		fnRel := base + ".md"
		if ov.Path != "" {
			fnRel = ov.Path + "/" + base + ".md"
		}
		content := fmt.Sprintf("---\ntitle: %s\n---\n\n# %s\n\n%s\n", ov.Name, ov.Name, parser.SyncTocBlock("", tocBody))
		return s.CreateNote(vaultID, fnRel, content)
	}
	updated := parser.SyncTocBlock(ov.FolderNote.Raw, tocBody)
	return s.SaveNote(vaultID, ov.FolderNote.Path, updated, ov.FolderNote.ETag)
}

// Search 大小写不敏感检索（完美支持 1~2 字中文词与英文词），按标题/别名/标签/路径/正文加权排序。
func (s *VaultService) Search(vaultID, query, tag string, limit int) ([]model.SearchResult, error) {
	res, _, err := s.SearchWithTotal(vaultID, query, tag, limit)
	return res, err
}

// SearchWithTotal 返回截断后的结果与全库实际命中总数。
func (s *VaultService) SearchWithTotal(vaultID, query, tag string, limit int) ([]model.SearchResult, int, error) {
	idx, err := s.getIndex(vaultID)
	if err != nil {
		return nil, 0, err
	}
	if limit <= 0 || limit > 200 {
		limit = 50
	}
	qLower := strings.ToLower(strings.TrimSpace(query))
	tagLower := strings.ToLower(strings.TrimPrefix(strings.TrimSpace(tag), "#"))

	idx.mu.RLock()
	defer idx.mu.RUnlock()

	var results []model.SearchResult
	for _, rec := range idx.notes {
		if tagLower != "" {
			matched := false
			for _, t := range rec.lowerTags {
				if t == tagLower || strings.HasPrefix(t, tagLower+"/") {
					matched = true
					break
				}
			}
			if !matched {
				continue
			}
		}
		score := 0
		snippet := rec.summary.Excerpt
		if qLower == "" {
			score = 1
		} else {
			if strings.Contains(rec.lowerTitle, qLower) {
				score += 100
			}
			if strings.Contains(rec.lowerPath, qLower) {
				score += 50
			}
			for _, a := range rec.lowerAliases {
				if strings.Contains(a, qLower) {
					score += 80
					break
				}
			}
			for _, t := range rec.lowerTags {
				if strings.Contains(t, qLower) {
					score += 40
					break
				}
			}
			if strings.Contains(rec.lowerRaw, qLower) {
				score += 20
				if sn := makeSnippetForQuery(rec.raw, qLower); sn != "" {
					snippet = sn
				}
			}
			if score == 0 {
				continue
			}
		}
		results = append(results, model.SearchResult{
			NoteSummary: rec.summary,
			Score:       score,
			Snippet:     snippet,
		})
	}
	sort.Slice(results, func(i, j int) bool {
		if results[i].Score != results[j].Score {
			return results[i].Score > results[j].Score
		}
		return results[i].ModifiedAt.After(results[j].ModifiedAt)
	})
	total := len(results)
	if len(results) > limit {
		results = results[:limit]
	}
	return results, total, nil
}

func (s *VaultService) GetLinks(vaultID, relPath string) (model.LinkGraphResult, error) {
	idx, err := s.getIndex(vaultID)
	if err != nil {
		return model.LinkGraphResult{}, err
	}
	norm, err := security.NormalizeRelPath(relPath)
	if err != nil {
		return model.LinkGraphResult{}, err
	}
	idx.mu.RLock()
	defer idx.mu.RUnlock()
	outs := idx.outlinks[norm]
	backs := idx.backlinks[norm]
	if outs == nil {
		outs = []model.LinkItem{}
	}
	if backs == nil {
		backs = []model.LinkItem{}
	}
	return model.LinkGraphResult{Path: norm, Outlinks: outs, Backlinks: backs}, nil
}

// GetGraph 构建局部（center + BFS depth）或全局（按度数 Top-N）关系图谱快照。
func (s *VaultService) GetGraph(vaultID, centerRel string, depth, limit int) (model.GraphResponse, error) {
	idx, err := s.getIndex(vaultID)
	if err != nil {
		return model.GraphResponse{}, err
	}
	if depth <= 0 || depth > 3 {
		depth = 2
	}
	if limit <= 0 || limit > 500 {
		limit = 220
	}
	centerNorm, _ := security.NormalizeRelPath(centerRel)

	idx.mu.RLock()
	defer idx.mu.RUnlock()

	selected := map[string]bool{}
	truncated := false
	totalAll := len(idx.notes)

	if centerNorm != "" {
		if _, ok := idx.notes[centerNorm]; ok {
			type qItem struct {
				path string
				d    int
			}
			queue := []qItem{{centerNorm, 0}}
			selected[centerNorm] = true
			for len(queue) > 0 {
				cur := queue[0]
				queue = queue[1:]
				if cur.d >= depth {
					continue
				}
				neighbors := make([]string, 0, len(idx.outlinks[cur.path])+len(idx.backlinks[cur.path]))
				for _, l := range idx.outlinks[cur.path] {
					if l.IsResolved && l.Resolved != "" {
						neighbors = append(neighbors, l.Resolved)
					}
				}
				for _, l := range idx.backlinks[cur.path] {
					if l.IsResolved && l.Resolved != "" {
						neighbors = append(neighbors, l.Resolved)
					}
				}
				for _, nb := range neighbors {
					if _, exists := idx.notes[nb]; !exists || selected[nb] {
						continue
					}
					if len(selected) >= limit {
						truncated = true
						break
					}
					selected[nb] = true
					queue = append(queue, qItem{nb, cur.d + 1})
				}
				if truncated {
					break
				}
			}
		}
	}

	if len(selected) == 0 {
		// 全局视图：优先选取连接度最高的 Top-N 节点，保证 6,914 篇大库 60fps 流畅
		type ranked struct {
			rel string
			deg int
		}
		all := make([]ranked, 0, len(idx.notes))
		for rel, rec := range idx.notes {
			all = append(all, ranked{rel: rel, deg: rec.summary.BacklinkCount + rec.summary.OutlinkCount})
		}
		sort.Slice(all, func(i, j int) bool {
			if all[i].deg != all[j].deg {
				return all[i].deg > all[j].deg
			}
			return all[i].rel < all[j].rel
		})
		if len(all) > limit {
			all = all[:limit]
			truncated = true
		}
		for _, r := range all {
			selected[r.rel] = true
		}
	}

	edgeSeen := map[string]bool{}
	edges := []model.GraphEdge{}
	deg := map[string]int{}
	for src := range selected {
		for _, l := range idx.outlinks[src] {
			if !l.IsResolved || l.Resolved == "" || l.Resolved == src || !selected[l.Resolved] {
				continue
			}
			key := src + "\x00" + l.Resolved
			if edgeSeen[key] {
				continue
			}
			edgeSeen[key] = true
			edges = append(edges, model.GraphEdge{Source: src, Target: l.Resolved})
			deg[src]++
			deg[l.Resolved]++
		}
	}

	nodes := make([]model.GraphNode, 0, len(selected))
	for rel := range selected {
		rec := idx.notes[rel]
		group := "root"
		if rec.summary.Folder != "" {
			group = strings.SplitN(rec.summary.Folder, "/", 2)[0]
		}
		nodes = append(nodes, model.GraphNode{
			ID:           rel,
			Title:        rec.summary.Title,
			Folder:       rec.summary.Folder,
			Group:        group,
			Degree:       deg[rel],
			IsFolderNote: rec.summary.IsFolderNote,
			IsCenter:     centerNorm != "" && rel == centerNorm,
		})
	}
	sort.Slice(nodes, func(i, j int) bool { return nodes[i].ID < nodes[j].ID })

	return model.GraphResponse{
		Nodes:     nodes,
		Edges:     edges,
		TotalAll:  totalAll,
		Truncated: truncated,
		Center:    centerNorm,
		Depth:     depth,
	}, nil
}

func (s *VaultService) GetTags(vaultID string) (map[string]int, error) {
	idx, err := s.getIndex(vaultID)
	if err != nil {
		return nil, err
	}
	idx.mu.RLock()
	defer idx.mu.RUnlock()
	out := make(map[string]int, len(idx.allTags))
	for k, v := range idx.allTags {
		out[k] = v
	}
	return out, nil
}

// GetBookmarks 只读读取 Vault 的 .obsidian/bookmarks.json。
func (s *VaultService) GetBookmarks(vaultID string) ([]model.BookmarkItem, error) {
	idx, err := s.getIndex(vaultID)
	if err != nil {
		return nil, err
	}
	idx.mu.RLock()
	root := idx.vault.RootPath
	idx.mu.RUnlock()
	return obsidianconfig.ReadBookmarks(root), nil
}

var (
	reTaskLine = regexp.MustCompile(`^\s*(?:[-*+]|\d+\.)\s+\[([ xX])\]\s+(.*)$`)
	reDueDate  = regexp.MustCompile(`📅\s*(\d{4}-\d{2}-\d{2})`)
)

// GetTasks 从内存索引实时聚合全库 Markdown 任务（跳过围栏代码块，零缓存格式破坏）。
func (s *VaultService) GetTasks(vaultID, status, query string, limit int) ([]model.TaskItem, int, int, error) {
	idx, err := s.getIndex(vaultID)
	if err != nil {
		return nil, 0, 0, err
	}
	if limit <= 0 || limit > 300 {
		limit = 120
	}
	q := strings.ToLower(strings.TrimSpace(query))
	st := strings.ToLower(strings.TrimSpace(status))
	if st == "" {
		st = "open"
	}

	idx.mu.RLock()
	defer idx.mu.RUnlock()

	var items []model.TaskItem
	openTotal, doneTotal := 0, 0

	for rel, rec := range idx.notes {
		lines := strings.Split(strings.ReplaceAll(rec.raw, "\r\n", "\n"), "\n")
		inFence := false
		for i, line := range lines {
			t := strings.TrimSpace(line)
			if strings.HasPrefix(t, "```") || strings.HasPrefix(t, "~~~") {
				inFence = !inFence
				continue
			}
			if inFence {
				continue
			}
			m := reTaskLine.FindStringSubmatch(line)
			if m == nil {
				continue
			}
			done := strings.ToLower(m[1]) == "x"
			if done {
				doneTotal++
			} else {
				openTotal++
			}
			if (st == "open" && done) || (st == "done" && !done) {
				continue
			}
			text := strings.TrimSpace(m[2])
			if text == "" {
				continue
			}
			if q != "" && !strings.Contains(strings.ToLower(text), q) && !strings.Contains(rec.lowerTitle, q) && !strings.Contains(rec.lowerPath, q) {
				continue
			}
			due := ""
			if dm := reDueDate.FindStringSubmatch(text); dm != nil {
				due = dm[1]
			}
			prio := ""
			switch {
			case strings.Contains(text, "🔺"):
				prio = "highest"
			case strings.Contains(text, "⏫"):
				prio = "high"
			case strings.Contains(text, "🔼"):
				prio = "medium"
			case strings.Contains(text, "🔽"):
				prio = "low"
			}
			items = append(items, model.TaskItem{
				Path:     rel,
				Title:    rec.summary.Title,
				Line:     i + 1,
				Done:     done,
				Text:     text,
				Due:      due,
				Priority: prio,
			})
		}
	}

	sort.Slice(items, func(i, j int) bool {
		if items[i].Due != items[j].Due {
			if items[i].Due == "" {
				return false
			}
			if items[j].Due == "" {
				return true
			}
			return items[i].Due < items[j].Due
		}
		if items[i].Path != items[j].Path {
			return items[i].Path < items[j].Path
		}
		return items[i].Line < items[j].Line
	})
	if len(items) > limit {
		items = items[:limit]
	}
	return items, openTotal, doneTotal, nil
}

// ReadCanvas 安全读取 Vault 内 JSON Canvas (.canvas) 文件内容。
func (s *VaultService) ReadCanvas(vaultID, relPath string) ([]byte, error) {
	idx, err := s.getIndex(vaultID)
	if err != nil {
		return nil, err
	}
	if !strings.HasSuffix(strings.ToLower(relPath), ".canvas") {
		return nil, security.ErrInvalidPath
	}
	abs, _, err := security.ResolveInsideVault(idx.vault.RootPath, relPath)
	if err != nil {
		idx.mu.RLock()
		resolved := resolveAssetPath(relPath, "", idx.vault.ObsidianConfig.AttachmentFolderPath, idx.assetByName)
		idx.mu.RUnlock()
		if resolved == "" {
			return nil, ErrNoteNotFound
		}
		abs, _, err = security.ResolveInsideVault(idx.vault.RootPath, resolved)
		if err != nil {
			return nil, err
		}
	}
	info, err := os.Stat(abs)
	if err != nil || info.IsDir() || info.Size() > 5*1024*1024 {
		return nil, ErrNoteNotFound
	}
	return os.ReadFile(abs)
}

func (s *VaultService) GetWikilinkCandidates(vaultID string) ([]model.WikilinkCandidate, error) {
	return s.SearchWikilinks(vaultID, "", 0)
}

func (s *VaultService) SearchWikilinks(vaultID, query string, limit int) ([]model.WikilinkCandidate, error) {
	idx, err := s.getIndex(vaultID)
	if err != nil {
		return nil, err
	}
	q := strings.ToLower(strings.TrimSpace(query))
	idx.mu.RLock()
	defer idx.mu.RUnlock()
	var list []model.WikilinkCandidate
	for _, rec := range idx.notes {
		if q == "" || strings.Contains(rec.lowerTitle, q) || strings.Contains(rec.lowerPath, q) {
			stem := strings.TrimSuffix(rec.summary.Path, path.Ext(rec.summary.Path))
			list = append(list, model.WikilinkCandidate{
				Label:  rec.summary.Title,
				Target: stem,
				Path:   rec.summary.Path,
				Folder: rec.summary.Folder,
			})
		}
		for i, alias := range rec.summary.Aliases {
			if q == "" || strings.Contains(rec.lowerAliases[i], q) {
				stem := strings.TrimSuffix(rec.summary.Path, path.Ext(rec.summary.Path))
				list = append(list, model.WikilinkCandidate{
					Label:   alias,
					Target:  stem + "|" + alias,
					Path:    rec.summary.Path,
					Folder:  rec.summary.Folder,
					IsAlias: true,
				})
			}
		}
		if limit > 0 && len(list) >= limit*3 {
			break
		}
	}
	sort.Slice(list, func(i, j int) bool { return list[i].Label < list[j].Label })
	if limit > 0 && len(list) > limit {
		list = list[:limit]
	}
	return list, nil
}

// ResolveAssetAbs 解析并校验 Vault 内附件绝对路径（当 allowResolve=true 时支持按 Obsidian 最短路径 + attachmentFolderPath 回退查找，修复 CM6 ![[img.png]] 破图）。
func (s *VaultService) ResolveAssetAbs(vaultID, relPath string) (string, string, error) {
	return s.ResolveAssetAbsSmart(vaultID, relPath, "", false)
}

func (s *VaultService) ResolveAssetAbsSmart(vaultID, rawPath, sourceNote string, allowResolve bool) (string, string, error) {
	idx, err := s.getIndex(vaultID)
	if err != nil {
		return "", "", err
	}
	if security.IsObsidianConfigPath(rawPath) {
		return "", "", security.ErrObsidianProtected
	}
	if abs, norm, err := security.ResolveInsideVault(idx.vault.RootPath, rawPath); err == nil {
		if fi, statErr := os.Stat(abs); statErr == nil && !fi.IsDir() {
			return abs, norm, nil
		}
	}
	if allowResolve {
		idx.mu.RLock()
		resolved := resolveAssetPath(rawPath, sourceNote, idx.vault.ObsidianConfig.AttachmentFolderPath, idx.assetByName)
		idx.mu.RUnlock()
		if resolved != "" {
			if abs, norm, err := security.ResolveInsideVault(idx.vault.RootPath, resolved); err == nil {
				if fi, statErr := os.Stat(abs); statErr == nil && !fi.IsDir() {
					return abs, norm, nil
				}
			}
		}
	}
	return "", "", ErrNoteNotFound
}

func (s *VaultService) getIndex(vaultID string) (*vaultIndex, error) {
	s.mu.RLock()
	idx, ok := s.indexes[vaultID]
	s.mu.RUnlock()
	if !ok {
		return nil, ErrVaultNotFound
	}
	return idx, nil
}

func (s *VaultService) getVaultSnapshot(vaultID string) (model.Vault, error) {
	idx, err := s.getIndex(vaultID)
	if err != nil {
		return model.Vault{}, err
	}
	idx.mu.RLock()
	defer idx.mu.RUnlock()
	copyV := idx.vault
	copyV.NoteCount = len(idx.notes)
	copyV.FolderCount = len(idx.folders)
	copyV.LastIndexedAt = idx.lastIndexed
	copyV.Indexing = idx.indexing
	if idx.indexing {
		copyV.IndexPhase = idx.indexPhase
		copyV.IndexScanned = int(idx.indexScanned.Load())
		copyV.IndexTotal = int(idx.indexTotal.Load())
	}
	return copyV, nil
}

func resolveWikiTarget(rawTarget, sourceRel, linkFormat string, notes map[string]*noteRecord, byStem, byAlias map[string][]string) string {
	target, _ := splitFragment(rawTarget)
	target = strings.TrimSpace(strings.ReplaceAll(target, "\\", "/"))
	if target == "" {
		return ""
	}
	// 1. 精确相对路径
	for _, cand := range []string{target, target + ".md"} {
		clean := path.Clean(strings.TrimPrefix(cand, "/"))
		if _, ok := notes[clean]; ok {
			return clean
		}
	}
	// 2. 相对当前笔记所在目录
	srcDir := path.Dir(sourceRel)
	if srcDir != "." {
		for _, cand := range []string{srcDir + "/" + target, srcDir + "/" + target + ".md"} {
			clean := path.Clean(cand)
			if _, ok := notes[clean]; ok {
				return clean
			}
		}
	}
	// 3. 文件名 stem / alias 最短路径规则
	key := strings.ToLower(strings.TrimSuffix(path.Base(target), path.Ext(target)))
	candidates := append([]string{}, byStem[key]...)
	if len(candidates) == 0 {
		candidates = append(candidates, byAlias[key]...)
	}
	if len(candidates) == 0 {
		return ""
	}
	if len(candidates) == 1 {
		return candidates[0]
	}
	sort.Slice(candidates, func(i, j int) bool {
		if linkFormat == "shortest" && len(candidates[i]) != len(candidates[j]) {
			return len(candidates[i]) < len(candidates[j])
		}
		return candidates[i] < candidates[j]
	})
	return candidates[0]
}

func resolveAssetPath(rawTarget, sourceRel, attachFolder string, byName map[string][]string) string {
	clean := strings.TrimPrefix(strings.ReplaceAll(strings.TrimSpace(rawTarget), "\\", "/"), "/")
	if clean == "" {
		return ""
	}
	lower := strings.ToLower(path.Base(clean))
	cands := byName[lower]
	if len(cands) == 0 {
		return ""
	}
	if len(cands) == 1 {
		return cands[0]
	}
	srcDir := path.Dir(sourceRel)
	if attachFolder != "" && attachFolder != "/" {
		normAttach := strings.Trim(strings.ReplaceAll(attachFolder, "\\", "/"), "/")
		for _, c := range cands {
			if strings.HasPrefix(c, normAttach+"/") {
				return c
			}
		}
	}
	for _, c := range cands {
		if path.Dir(c) == srcDir {
			return c
		}
	}
	return cands[0]
}

func splitFragment(raw string) (string, string) {
	if i := strings.Index(raw, "#"); i >= 0 {
		return raw[:i], raw[i+1:]
	}
	return raw, ""
}

func matchesIgnoreFilter(rel string, filters []string) bool {
	for _, f := range filters {
		f = strings.TrimSpace(strings.ReplaceAll(f, "\\", "/"))
		if f == "" {
			continue
		}
		if strings.HasPrefix(rel, f) || strings.Contains(rel, "/"+f) {
			return true
		}
	}
	return false
}

func sortTree(node *model.TreeNode) {
	sort.Slice(node.Children, func(i, j int) bool {
		a, b := node.Children[i], node.Children[j]
		if a.IsDir != b.IsDir {
			return a.IsDir
		}
		return strings.ToLower(a.Name) < strings.ToLower(b.Name)
	})
	for _, c := range node.Children {
		if c.IsDir {
			sortTree(c)
		}
	}
}

func countUniqueFolders(notes map[string]*noteRecord) int {
	set := map[string]bool{}
	for _, rec := range notes {
		if rec.summary.Folder != "" {
			set[rec.summary.Folder] = true
		}
	}
	return len(set)
}

var (
	reSnippetFence   = regexp.MustCompile("(?m)^\\s*```[^\\n]*$")
	reSnippetHeading = regexp.MustCompile(`(?m)^\s{0,3}#{1,6}\s+`)
	reSnippetQuote   = regexp.MustCompile(`(?m)^\s*>\s?`)
	reSnippetSpace   = regexp.MustCompile(`\s+`)
	reSnippetRule    = regexp.MustCompile(`(?m)^\s*---+\s*$`)
)

func cleanSnippetMarkdown(raw string) string {
	s := strings.TrimLeft(raw, "\uFEFF")
	s = reSnippetFence.ReplaceAllString(s, " ")
	s = reSnippetRule.ReplaceAllString(s, " ")
	s = reSnippetHeading.ReplaceAllString(s, "")
	s = reSnippetQuote.ReplaceAllString(s, "")
	s = strings.ReplaceAll(s, "**", "")
	s = strings.ReplaceAll(s, "__", "")
	s = strings.ReplaceAll(s, "`", "")
	s = strings.ReplaceAll(s, "|", " ")
	s = strings.ReplaceAll(s, "\r", " ")
	s = strings.ReplaceAll(s, "\n", " ")
	s = reSnippetSpace.ReplaceAllString(s, " ")
	return strings.TrimSpace(s)
}

func isSnippetBreak(r rune) bool {
	return r == ' ' || r == '\t' || r == '，' || r == '。' || r == '；' || r == '：' || r == ',' || r == ';' || r == '.' || r == '、'
}

// makeSnippetForQuery 在清洗后的文本中按 rune 安全定位关键词，避免大小写变字节长导致的切片偏移，并优先在词/标点边界截断。
func makeSnippetForQuery(raw, qLower string) string {
	clean := cleanSnippetMarkdown(raw)
	if clean == "" {
		return ""
	}
	qRunes := []rune(qLower)
	if len(qRunes) == 0 {
		return ""
	}
	rawRunes := []rune(clean)
	lowerRunes := make([]rune, 0, len(rawRunes))
	origMap := make([]int, 0, len(rawRunes))
	for idx, r := range rawRunes {
		for _, lr := range strings.ToLower(string(r)) {
			lowerRunes = append(lowerRunes, lr)
			origMap = append(origMap, idx)
		}
	}

	// 以 lowerRunes 匹配并通过 origMap 精准映射回 rawRunes 索引（兼容 İ -> i̇ 等变长折叠）
	matchStart := -1
	matchEnd := -1
	if len(qRunes) <= len(lowerRunes) {
		limit := len(lowerRunes) - len(qRunes)
		for i := 0; i <= limit; i++ {
			ok := true
			for j := 0; j < len(qRunes); j++ {
				if lowerRunes[i+j] != qRunes[j] {
					ok = false
					break
				}
			}
			if ok {
				matchStart = origMap[i]
				matchEnd = origMap[i+len(qRunes)-1] + 1
				break
			}
		}
	}
	if matchStart < 0 {
		return ""
	}

	start := matchStart - 32
	if start < 0 {
		start = 0
	} else {
		// 向前/向后吸附到最近的词/标点边界（最多退让 14 个 rune，防止从单词中间腰斩）
		snapped := start
		for k := start; k < matchStart && k <= start+14; k++ {
			if isSnippetBreak(rawRunes[k]) {
				snapped = k + 1
				break
			}
		}
		if snapped < matchStart {
			start = snapped
		}
	}

	end := matchEnd + 84
	if end > len(rawRunes) {
		end = len(rawRunes)
	} else {
		for k := end; k > matchEnd && k >= end-14; k-- {
			if isSnippetBreak(rawRunes[k-1]) {
				end = k
				break
			}
		}
	}

	out := strings.TrimSpace(string(rawRunes[start:end]))
	if start > 0 {
		out = "…" + out
	}
	if end < len(rawRunes) {
		out += "…"
	}
	return out
}

func hasObsidianDir(dir string) bool {
	fi, err := os.Stat(filepath.Join(dir, ".obsidian"))
	return err == nil && fi.IsDir()
}

func isWritableDir(dir string) bool {
	info, err := os.Stat(dir)
	if err != nil {
		return false
	}
	return info.Mode().Perm()&0o200 != 0
}

func uniqueOrder(list []string) []string {
	seen := map[string]bool{}
	var out []string
	for _, item := range list {
		item = strings.TrimSpace(item)
		if item == "" || seen[item] {
			continue
		}
		seen[item] = true
		out = append(out, item)
	}
	return out
}

func firstNonEmpty(values ...string) string {
	for _, v := range values {
		if strings.TrimSpace(v) != "" {
			return v
		}
	}
	return ""
}

func newShortID() string {
	b := make([]byte, 6)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}
