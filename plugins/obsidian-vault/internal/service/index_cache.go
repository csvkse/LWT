package service

import (
	"compress/gzip"
	"encoding/gob"
	"os"
	"path/filepath"
	"time"

	"lwt/obsidian-vault/internal/model"
)

type cachedIndexSnapshot struct {
	Version      int
	VaultID      string
	SavedAt      time.Time
	ObsCfg       model.ObsidianConfig
	Folders      []string
	Summaries    []cachedNoteEntry
	AssetByName  map[string][]string
}

type cachedNoteEntry struct {
	Rel      string
	Summary  model.NoteSummary
	Raw      string
	Outlinks []model.LinkItem
	Backlinks []model.LinkItem
}

const indexCacheVersion = 1

func (s *VaultService) indexCachePath(vaultID string) string {
	return filepath.Join(s.store.Dir(), "index-"+vaultID+".gob.gz")
}

func (s *VaultService) saveIndexCache(idx *vaultIndex) {
	idx.cacheMu.Lock()
	defer idx.cacheMu.Unlock()

	idx.mu.RLock()
	assetCopy := make(map[string][]string, len(idx.assetByName))
	for k, v := range idx.assetByName {
		assetCopy[k] = append([]string(nil), v...)
	}
	snap := cachedIndexSnapshot{
		Version:     indexCacheVersion,
		VaultID:     idx.vault.ID,
		SavedAt:     idx.lastIndexed,
		ObsCfg:      idx.vault.ObsidianConfig,
		Folders:     append([]string{}, idx.folders...),
		AssetByName: assetCopy,
		Summaries:   make([]cachedNoteEntry, 0, len(idx.notes)),
	}
	for rel, rec := range idx.notes {
		snap.Summaries = append(snap.Summaries, cachedNoteEntry{
			Rel:       rel,
			Summary:   rec.summary,
			Raw:       rec.raw,
			Outlinks:  append([]model.LinkItem(nil), idx.outlinks[rel]...),
			Backlinks: append([]model.LinkItem(nil), idx.backlinks[rel]...),
		})
	}
	idx.mu.RUnlock()

	dst := s.indexCachePath(snap.VaultID)
	f, err := os.CreateTemp(filepath.Dir(dst), ".index-cache-*.tmp")
	if err != nil {
		return
	}
	tmp := f.Name()
	gz := gzip.NewWriter(f)
	if err := gob.NewEncoder(gz).Encode(&snap); err != nil {
		_ = gz.Close()
		_ = f.Close()
		_ = os.Remove(tmp)
		return
	}
	if err := gz.Close(); err != nil {
		_ = f.Close()
		_ = os.Remove(tmp)
		return
	}
	if err := f.Close(); err != nil {
		_ = os.Remove(tmp)
		return
	}
	_ = os.Rename(tmp, dst)
}

func (s *VaultService) loadIndexCache(idx *vaultIndex) bool {
	f, err := os.Open(s.indexCachePath(idx.vault.ID))
	if err != nil {
		return false
	}
	defer f.Close()
	gz, err := gzip.NewReader(f)
	if err != nil {
		return false
	}
	defer gz.Close()

	var snap cachedIndexSnapshot
	if err := gob.NewDecoder(gz).Decode(&snap); err != nil || snap.Version != indexCacheVersion {
		return false
	}

	notes := make(map[string]*noteRecord, len(snap.Summaries))
	byStem := make(map[string][]string, len(snap.Summaries))
	byAlias := make(map[string][]string)
	folderNotes := make(map[string]string)
	folderKinds := make(map[string]model.FolderNoteKind)
	noteToFolder := make(map[string]string)
	outlinks := make(map[string][]model.LinkItem, len(snap.Summaries))
	backlinks := make(map[string][]model.LinkItem, len(snap.Summaries))
	allTags := make(map[string]int)

	for _, e := range snap.Summaries {
		rec := &noteRecord{
			summary: e.Summary,
			raw:     e.Raw,
		}
		rec.fillSearchFields()
		notes[e.Rel] = rec
		stem := stripExtLower(e.Summary.Name)
		byStem[stem] = append(byStem[stem], e.Rel)
		for _, a := range e.Summary.Aliases {
			byAlias[toLowerFast(a)] = append(byAlias[toLowerFast(a)], e.Rel)
		}
		for _, t := range e.Summary.Tags {
			allTags[t]++
		}
		if e.Summary.IsFolderNote {
			folderNotes[e.Summary.FolderNoteFor] = e.Rel
			folderKinds[e.Summary.FolderNoteFor] = e.Summary.FolderNoteKind
			noteToFolder[e.Rel] = e.Summary.FolderNoteFor
		}
		outlinks[e.Rel] = e.Outlinks
		backlinks[e.Rel] = e.Backlinks
	}

	idx.mu.Lock()
	idx.vault.ObsidianConfig = snap.ObsCfg
	idx.vault.NoteCount = len(notes)
	idx.vault.FolderCount = len(snap.Folders)
	idx.vault.Available = true
	idx.notes = notes
	idx.folders = snap.Folders
	idx.byStem = byStem
	idx.byAlias = byAlias
	idx.folderNotes = folderNotes
	idx.folderKinds = folderKinds
	idx.noteToFolder = noteToFolder
	idx.outlinks = outlinks
	idx.backlinks = backlinks
	idx.allTags = allTags
	idx.assetByName = snap.AssetByName
	idx.lastIndexed = snap.SavedAt
	idx.mu.Unlock()
	return true
}
