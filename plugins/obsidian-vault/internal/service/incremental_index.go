package service

import (
	"os"
	"path"
	"sort"
	"strings"
	"time"

	"lwt/obsidian-vault/internal/model"
	"lwt/obsidian-vault/internal/parser"
	"lwt/obsidian-vault/internal/security"
)

// UpsertSingleNoteIndex 对外暴露单篇笔记增量索引更新入口（零全库 WalkDir）。
func (s *VaultService) UpsertSingleNoteIndex(vaultID, relPath string) error {
	idx, err := s.getIndex(vaultID)
	if err != nil {
		return err
	}
	return s.upsertSingleNoteIndex(idx, relPath)
}

// RemoveSingleNoteIndex 对外暴露单篇笔记增量索引删除入口（零全库 WalkDir）。
func (s *VaultService) RemoveSingleNoteIndex(vaultID, relPath string) error {
	idx, err := s.getIndex(vaultID)
	if err != nil {
		return err
	}
	s.removeSingleNoteIndex(idx, relPath)
	return nil
}

// FullIndexCount 返回指定 Vault 自启动以来触发全库 WalkDir 扫描（buildIndex）的次数（供监控与测试）。
func (s *VaultService) FullIndexCount(vaultID string) int64 {
	idx, err := s.getIndex(vaultID)
	if err != nil {
		return 0
	}
	return idx.fullRebuildCount.Load()
}

// upsertSingleNoteIndex 单文件增量读取、解析并局部更新索引（含 tags/stem/alias/正反链/folderNote），避免触发全库 WalkDir。
func (s *VaultService) upsertSingleNoteIndex(idx *vaultIndex, relPath string) error {
	idx.mu.RLock()
	rootPath := idx.vault.RootPath
	obsCfg := idx.vault.ObsidianConfig
	vaultOrder := append([]string{}, idx.vault.FolderNoteOrder...)
	idx.mu.RUnlock()

	abs, norm, err := security.ResolveInsideVault(rootPath, relPath)
	if err != nil {
		return err
	}
	if !security.IsMarkdownFile(norm) {
		return nil
	}

	fi, err := os.Stat(abs)
	if err != nil {
		if os.IsNotExist(err) {
			s.removeSingleNoteIndex(idx, norm)
			return nil
		}
		return err
	}
	if fi.IsDir() || fi.Size() > 10*1024*1024 {
		return nil
	}

	settings := s.store.GetSettings()
	if matchesIgnoreFilter(norm, obsCfg.UserIgnoreFilters) {
		return nil
	}

	rawBytes, err := os.ReadFile(abs)
	if err != nil {
		if os.IsNotExist(err) {
			s.removeSingleNoteIndex(idx, norm)
			return nil
		}
		return err
	}

	raw := string(rawBytes)
	name := path.Base(norm)
	stem := strings.TrimSuffix(name, path.Ext(name))
	parsed := parser.Parse(raw, stem)
	folder := path.Dir(norm)
	if folder == "." {
		folder = ""
	}
	etag := security.ComputeETag(rawBytes)

	rec := &noteRecord{
		raw:    raw,
		parsed: parsed,
		summary: model.NoteSummary{
			Path:         norm,
			Name:         name,
			Title:        parsed.Title,
			Folder:       folder,
			Excerpt:      parsed.Excerpt,
			Tags:         parsed.Tags,
			Aliases:      parsed.Aliases,
			WordCount:    parsed.WordCount,
			SizeBytes:    fi.Size(),
			ModifiedAt:   fi.ModTime().UTC(),
			ETag:         etag,
			OutlinkCount: len(parsed.Links),
		},
	}
	rec.fillSearchFields()

	idx.mu.Lock()
	oldRec, existed := idx.notes[norm]
	if existed {
		removeNoteMetadataLocked(idx, norm, oldRec)
	}

	// 写入新记录
	idx.notes[norm] = rec
	ensureFolderChainLocked(idx, folder)

	newStem := stripExtLower(rec.summary.Name)
	idx.byStem[newStem] = appendUniqueStr(idx.byStem[newStem], norm)
	for _, alias := range rec.summary.Aliases {
		la := toLowerFast(alias)
		idx.byAlias[la] = appendUniqueStr(idx.byAlias[la], norm)
	}
	for _, tag := range rec.summary.Tags {
		idx.allTags[tag]++
	}

	// 重算当前笔记的正向链并挂接反向链
	var outs []model.LinkItem
	for _, l := range rec.parsed.Links {
		if l.IsEmbed {
			outs = append(outs, l)
			continue
		}
		resolved := resolveWikiTarget(l.RawTarget, norm, obsCfg.NewLinkFormat, idx.notes, idx.byStem, idx.byAlias)
		item := model.LinkItem{
			RawTarget:  l.RawTarget,
			Resolved:   resolved,
			Display:    l.Display,
			IsResolved: resolved != "",
		}
		if resolved != "" {
			if targetRec, ok := idx.notes[resolved]; ok {
				item.Title = targetRec.summary.Title
			}
			idx.backlinks[resolved] = append(idx.backlinks[resolved], model.LinkItem{
				RawTarget:  l.RawTarget,
				Resolved:   norm,
				Title:      rec.summary.Title,
				Display:    l.Display,
				IsResolved: true,
			})
			if targetRec, ok := idx.notes[resolved]; ok {
				targetRec.summary.BacklinkCount = len(idx.backlinks[resolved])
			}
		}
		outs = append(outs, item)
	}
	idx.outlinks[norm] = outs
	rec.summary.OutlinkCount = len(outs)

	// 若标题变更，刷新指向本笔记的已有入链标题；若为新建或别名变更，修复其他笔记指向本笔记的断链
	if !existed || oldRec.summary.Title != rec.summary.Title || !equalStringSlice(oldRec.summary.Aliases, rec.summary.Aliases) {
		refreshInboundLinksForTargetLocked(idx, norm, rec, obsCfg.NewLinkFormat)
	}
	rec.summary.BacklinkCount = len(idx.backlinks[norm])

	// 局部重算相关目录的 Folder Note 绑定
	order := resolveFolderNoteOrder(vaultOrder, obsCfg, settings)
	recomputeFolderNoteLocked(idx, folder, obsCfg, order)
	// 若本笔记可能作为同级目录的 external Folder Note（例如 Folder.md 对应 Folder/）
	siblingFolder := strings.TrimSuffix(norm, path.Ext(norm))
	if hasFolderLocked(idx, siblingFolder) {
		recomputeFolderNoteLocked(idx, siblingFolder, obsCfg, order)
	}

	idx.vault.NoteCount = len(idx.notes)
	idx.vault.FolderCount = len(idx.folders)
	idx.lastIndexed = time.Now().UTC()
	idx.mu.Unlock()

	s.saveIndexCacheAsync(idx)
	return nil
}

// removeSingleNoteIndex 单文件增量删除索引（零全库 WalkDir）。
func (s *VaultService) removeSingleNoteIndex(idx *vaultIndex, relPath string) {
	norm, err := security.NormalizeRelPath(relPath)
	if err != nil || norm == "" {
		return
	}

	settings := s.store.GetSettings()

	idx.mu.Lock()
	oldRec, existed := idx.notes[norm]
	if !existed {
		idx.mu.Unlock()
		return
	}

	obsCfg := idx.vault.ObsidianConfig
	vaultOrder := append([]string{}, idx.vault.FolderNoteOrder...)
	oldFolder := oldRec.summary.Folder
	oldFolderFor := oldRec.summary.FolderNoteFor
	wasFolderNote := oldRec.summary.IsFolderNote

	removeNoteMetadataLocked(idx, norm, oldRec)
	delete(idx.notes, norm)

	// 处理原先指向 norm 的入链：尝试重新解析（如有同名备选）或降级为断链
	incoming := idx.backlinks[norm]
	delete(idx.backlinks, norm)
	affectedSources := make(map[string]bool, len(incoming))
	for _, b := range incoming {
		if b.Resolved != "" && b.Resolved != norm {
			affectedSources[b.Resolved] = true
		}
	}
	for srcRel := range affectedSources {
		srcRec, ok := idx.notes[srcRel]
		if !ok {
			continue
		}
		outs := idx.outlinks[srcRel]
		for i := range outs {
			if outs[i].IsEmbed || outs[i].Resolved != norm {
				continue
			}
			newRes := resolveWikiTarget(outs[i].RawTarget, srcRel, obsCfg.NewLinkFormat, idx.notes, idx.byStem, idx.byAlias)
			outs[i].Resolved = newRes
			outs[i].IsResolved = newRes != ""
			outs[i].Title = ""
			if newRes != "" {
				if tRec, ok := idx.notes[newRes]; ok {
					outs[i].Title = tRec.summary.Title
					idx.backlinks[newRes] = append(idx.backlinks[newRes], model.LinkItem{
						RawTarget:  outs[i].RawTarget,
						Resolved:   srcRel,
						Title:      srcRec.summary.Title,
						Display:    outs[i].Display,
						IsResolved: true,
					})
					tRec.summary.BacklinkCount = len(idx.backlinks[newRes])
				}
			}
		}
		idx.outlinks[srcRel] = outs
	}

	order := resolveFolderNoteOrder(vaultOrder, obsCfg, settings)
	if wasFolderNote {
		recomputeFolderNoteLocked(idx, oldFolderFor, obsCfg, order)
	}
	if oldFolder != oldFolderFor {
		recomputeFolderNoteLocked(idx, oldFolder, obsCfg, order)
	}

	idx.vault.NoteCount = len(idx.notes)
	idx.vault.FolderCount = len(idx.folders)
	idx.lastIndexed = time.Now().UTC()
	idx.mu.Unlock()

	s.saveIndexCacheAsync(idx)
}

func removeNoteMetadataLocked(idx *vaultIndex, norm string, oldRec *noteRecord) {
	oldStem := stripExtLower(oldRec.summary.Name)
	idx.byStem[oldStem] = removeStr(idx.byStem[oldStem], norm)
	if len(idx.byStem[oldStem]) == 0 {
		delete(idx.byStem, oldStem)
	}
	for _, alias := range oldRec.summary.Aliases {
		la := toLowerFast(alias)
		idx.byAlias[la] = removeStr(idx.byAlias[la], norm)
		if len(idx.byAlias[la]) == 0 {
			delete(idx.byAlias, la)
		}
	}
	for _, tag := range oldRec.summary.Tags {
		idx.allTags[tag]--
		if idx.allTags[tag] <= 0 {
			delete(idx.allTags, tag)
		}
	}
	// 移除本笔记发出的所有反向链引用
	for _, l := range idx.outlinks[norm] {
		if l.IsEmbed || !l.IsResolved || l.Resolved == "" {
			continue
		}
		bl := idx.backlinks[l.Resolved]
		filtered := bl[:0]
		for _, item := range bl {
			if item.Resolved != norm {
				filtered = append(filtered, item)
			}
		}
		if len(filtered) == 0 {
			delete(idx.backlinks, l.Resolved)
		} else {
			idx.backlinks[l.Resolved] = filtered
		}
		if targetRec, ok := idx.notes[l.Resolved]; ok {
			targetRec.summary.BacklinkCount = len(filtered)
		}
	}
	delete(idx.outlinks, norm)

	if oldRec.summary.IsFolderNote {
		if idx.folderNotes[oldRec.summary.FolderNoteFor] == norm {
			delete(idx.folderNotes, oldRec.summary.FolderNoteFor)
			delete(idx.folderKinds, oldRec.summary.FolderNoteFor)
		}
		delete(idx.noteToFolder, norm)
	}
}

func refreshInboundLinksForTargetLocked(idx *vaultIndex, targetNorm string, targetRec *noteRecord, linkFormat string) {
	for srcRel, outs := range idx.outlinks {
		if srcRel == targetNorm {
			continue
		}
		srcRec, ok := idx.notes[srcRel]
		if !ok {
			continue
		}
		for i := range outs {
			if outs[i].IsEmbed {
				continue
			}
			if outs[i].Resolved == targetNorm {
				outs[i].Title = targetRec.summary.Title
				continue
			}
			if !outs[i].IsResolved {
				res := resolveWikiTarget(outs[i].RawTarget, srcRel, linkFormat, idx.notes, idx.byStem, idx.byAlias)
				if res == targetNorm {
					outs[i].Resolved = targetNorm
					outs[i].IsResolved = true
					outs[i].Title = targetRec.summary.Title
					idx.backlinks[targetNorm] = append(idx.backlinks[targetNorm], model.LinkItem{
						RawTarget:  outs[i].RawTarget,
						Resolved:   srcRel,
						Title:      srcRec.summary.Title,
						Display:    outs[i].Display,
						IsResolved: true,
					})
				}
			}
		}
		idx.outlinks[srcRel] = outs
	}
}

func resolveFolderNoteOrder(vaultOrder []string, obsCfg model.ObsidianConfig, settings model.AppSettings) []string {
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
	return order
}

func recomputeFolderNoteLocked(idx *vaultIndex, folder string, obsCfg model.ObsidianConfig, order []string) {
	// 先清除该目录原先绑定的 Folder Note 标记
	if prevNote, ok := idx.folderNotes[folder]; ok {
		delete(idx.folderNotes, folder)
		delete(idx.folderKinds, folder)
		delete(idx.noteToFolder, prevNote)
		if prevRec, exists := idx.notes[prevNote]; exists && prevRec.summary.FolderNoteFor == folder {
			prevRec.summary.IsFolderNote = false
			prevRec.summary.FolderNoteFor = ""
			prevRec.summary.FolderNoteKind = model.FolderNoteNone
		}
	}

	if folder == "" {
		for _, cand := range []string{"index.md", "README.md"} {
			if rec, ok := idx.notes[cand]; ok {
				idx.folderNotes[""] = cand
				idx.folderKinds[""] = model.FolderNoteIndex
				idx.noteToFolder[cand] = ""
				rec.summary.IsFolderNote = true
				rec.summary.FolderNoteFor = ""
				rec.summary.FolderNoteKind = model.FolderNoteIndex
				break
			}
		}
		return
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
				if _, ok := idx.notes[p]; ok {
					chosen, chosenKind = p, model.FolderNoteSameName
				}
			}
			if chosen == "" {
				p := join(folder, base+".md")
				if _, ok := idx.notes[p]; ok {
					chosen, chosenKind = p, model.FolderNoteSameName
				}
			}
		case "index":
			for _, idxName := range []string{"index.md", "README.md", "Index.md"} {
				p := join(folder, idxName)
				if _, ok := idx.notes[p]; ok {
					chosen, chosenKind = p, model.FolderNoteIndex
					break
				}
			}
		case "external":
			p := join(parent, base+".md")
			if _, ok := idx.notes[p]; ok {
				chosen, chosenKind = p, model.FolderNoteExternal
			}
		}
		if chosen != "" {
			break
		}
	}
	if chosen != "" {
		idx.folderNotes[folder] = chosen
		idx.folderKinds[folder] = chosenKind
		idx.noteToFolder[chosen] = folder
		if rec, ok := idx.notes[chosen]; ok {
			rec.summary.IsFolderNote = true
			rec.summary.FolderNoteFor = folder
			rec.summary.FolderNoteKind = chosenKind
		}
	}
}

func ensureFolderChainLocked(idx *vaultIndex, folder string) {
	if folder == "" {
		return
	}
	parts := strings.Split(folder, "/")
	cur := ""
	added := false
	for _, p := range parts {
		if cur == "" {
			cur = p
		} else {
			cur = cur + "/" + p
		}
		if !hasFolderLocked(idx, cur) {
			idx.folders = append(idx.folders, cur)
			added = true
		}
	}
	if added {
		sort.Strings(idx.folders)
	}
}

func hasFolderLocked(idx *vaultIndex, folder string) bool {
	if folder == "" {
		return false
	}
	i := sort.SearchStrings(idx.folders, folder)
	return i < len(idx.folders) && idx.folders[i] == folder
}

func appendUniqueStr(slice []string, val string) []string {
	for _, s := range slice {
		if s == val {
			return slice
		}
	}
	return append(slice, val)
}

func removeStr(slice []string, val string) []string {
	out := slice[:0]
	for _, s := range slice {
		if s != val {
			out = append(out, s)
		}
	}
	return out
}

func equalStringSlice(a, b []string) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}
