package service_test

import (
	"fmt"
	"strings"
	"sync"
	"testing"

	"lwt/obsidian-vault/internal/service"
)

func TestConcurrent50GoroutinesSameNoteZeroLostUpdate(t *testing.T) {
	svc, v, _ := setupTestVault(t)

	const notePath = "Projects/concurrent.md"
	if _, err := svc.CreateNote(v.ID, notePath, "# Concurrent Log\n"); err != nil {
		t.Fatal(err)
	}

	const workers = 50
	var wg sync.WaitGroup
	errCh := make(chan error, workers)
	for i := 0; i < workers; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			marker := fmt.Sprintf("- entry-%02d\n", idx)
			_, err := svc.MutateNote(v.ID, notePath, func(current, _ string) (string, error) {
				return current + marker, nil
			})
			if err != nil {
				errCh <- err
			}
		}(i)
	}
	wg.Wait()
	close(errCh)

	for err := range errCh {
		t.Fatalf("concurrent MutateNote failed: %v", err)
	}

	got, err := svc.GetNote(v.ID, notePath)
	if err != nil {
		t.Fatal(err)
	}
	for i := 0; i < workers; i++ {
		marker := fmt.Sprintf("- entry-%02d\n", i)
		if !strings.Contains(got.Raw, marker) {
			t.Fatalf("lost update detected: missing %q in note content", marker)
		}
	}
}

func TestKeyedMutexLockPairNoDeadlockAndCleanup(t *testing.T) {
	km := service.NewKeyedMutex()
	var wg sync.WaitGroup
	for i := 0; i < 40; i++ {
		wg.Add(2)
		go func() {
			defer wg.Done()
			unlock := km.LockPair("v1\x00a.md", "v1\x00b.md")
			unlock()
		}()
		go func() {
			defer wg.Done()
			unlock := km.LockPair("v1\x00b.md", "v1\x00a.md")
			unlock()
		}()
	}
	wg.Wait()
	if active := km.ActiveCount(); active != 0 {
		t.Fatalf("expected 0 active lock entries after unlock, got %d", active)
	}
}

func TestIncrementalSingleFileIndexAvoidsFullWalkDir(t *testing.T) {
	svc, v, _ := setupTestVault(t)

	initialRebuilds := svc.FullIndexCount(v.ID)

	// 1. 创建新笔记，包含指向已存在笔记的链接与新标签，且名称命中 Projects/Projects.md 原本的断链 [[不存在的笔记]]
	if _, err := svc.CreateNote(v.ID, "Projects/不存在的笔记.md", "---\ntags: [inc-tag]\n---\n\n# 不存在的笔记\n\n回链 [[部署指南]]。\n"); err != nil {
		t.Fatal(err)
	}
	if got := svc.FullIndexCount(v.ID); got != initialRebuilds {
		t.Fatalf("CreateNote triggered full WalkDir rebuild: before=%d after=%d", initialRebuilds, got)
	}

	// 验证新标签与正反链均已增量生效（且 Projects.md 的原断链自动修复）
	tags, err := svc.GetTags(v.ID)
	if err != nil || tags["inc-tag"] != 1 {
		t.Fatalf("expected incremental tag inc-tag=1, got %v %+v", err, tags)
	}
	links, err := svc.GetLinks(v.ID, "Projects/不存在的笔记.md")
	if err != nil || len(links.Outlinks) != 1 || !links.Outlinks[0].IsResolved || links.Outlinks[0].Resolved != "Projects/部署指南.md" {
		t.Fatalf("unexpected incremental outlinks: %v %+v", err, links.Outlinks)
	}
	if len(links.Backlinks) != 1 || links.Backlinks[0].Resolved != "Projects/Projects.md" {
		t.Fatalf("expected ghost link from Projects.md to resolve incrementally, got %+v", links.Backlinks)
	}

	// 2. 更新单篇笔记内容与标签，不应触发全量重建
	n, err := svc.GetNote(v.ID, "Projects/不存在的笔记.md")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := svc.SaveNote(v.ID, n.Path, "---\ntags: [updated-tag]\n---\n\n# 新标题\n\n更新正文关键词增量测试。\n", n.ETag); err != nil {
		t.Fatal(err)
	}
	if got := svc.FullIndexCount(v.ID); got != initialRebuilds {
		t.Fatalf("SaveNote triggered full WalkDir rebuild: before=%d after=%d", initialRebuilds, got)
	}
	tags, _ = svc.GetTags(v.ID)
	if tags["inc-tag"] != 0 || tags["updated-tag"] != 1 {
		t.Fatalf("tags not updated incrementally: %+v", tags)
	}
	searchRes, err := svc.Search(v.ID, "增量测试", "", 10)
	if err != nil || len(searchRes) != 1 || searchRes[0].Path != "Projects/不存在的笔记.md" {
		t.Fatalf("search did not reflect incremental save: %v %+v", err, searchRes)
	}

	// 3. 移动单篇笔记，不应触发全量重建
	movedPath, err := svc.MoveEntry(v.ID, "Projects/不存在的笔记.md", "Projects/已移动笔记.md")
	if err != nil || movedPath != "Projects/已移动笔记.md" {
		t.Fatalf("MoveEntry failed: %q %v", movedPath, err)
	}
	if got := svc.FullIndexCount(v.ID); got != initialRebuilds {
		t.Fatalf("MoveEntry triggered full WalkDir rebuild: before=%d after=%d", initialRebuilds, got)
	}

	// 4. 删除单篇笔记，不应触发全量重建，且标签与搜索立即移除
	if _, err := svc.DeleteNote(v.ID, "Projects/已移动笔记.md", true); err != nil {
		t.Fatal(err)
	}
	if got := svc.FullIndexCount(v.ID); got != initialRebuilds {
		t.Fatalf("DeleteNote triggered full WalkDir rebuild: before=%d after=%d", initialRebuilds, got)
	}
	tags, _ = svc.GetTags(v.ID)
	if tags["updated-tag"] != 0 {
		t.Fatalf("expected updated-tag removed after delete, got %+v", tags)
	}
	searchRes, _ = svc.Search(v.ID, "增量测试", "", 10)
	if len(searchRes) != 0 {
		t.Fatalf("expected deleted note absent from search, got %+v", searchRes)
	}
}
