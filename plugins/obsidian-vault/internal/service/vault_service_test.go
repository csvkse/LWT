package service_test

import (
	"bytes"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"lwt/obsidian-vault/internal/mcp"
	"lwt/obsidian-vault/internal/model"
	"lwt/obsidian-vault/internal/security"
	"lwt/obsidian-vault/internal/service"
	"lwt/obsidian-vault/internal/store"
)

func setupTestVault(t *testing.T) (*service.VaultService, model.Vault, string) {
	t.Helper()
	stateDir := t.TempDir()
	vaultDir := t.TempDir()

	// 创建标准 .obsidian 配置（只读）
	obsDir := filepath.Join(vaultDir, ".obsidian", "plugins", "obsidian-folder-notes")
	if err := os.MkdirAll(obsDir, 0o755); err != nil {
		t.Fatal(err)
	}
	_ = os.WriteFile(filepath.Join(vaultDir, ".obsidian", "app.json"), []byte(`{"attachmentFolderPath":"assets","newLinkFormat":"shortest"}`), 0o644)
	_ = os.WriteFile(filepath.Join(obsDir, "data.json"), []byte(`{"storageLocation":"inside","hideFolderNote":true}`), 0o644)

	// Folder Notes: Projects/Projects.md + 子笔记 + 双链 + 中文内容
	projDir := filepath.Join(vaultDir, "Projects")
	_ = os.MkdirAll(projDir, 0o755)
	_ = os.WriteFile(filepath.Join(projDir, "Projects.md"), []byte("---\ntitle: 项目中心\ntags: [moc]\n---\n\n参见 [[部署指南]] 与 [[不存在的笔记]]。\n"), 0o644)
	_ = os.WriteFile(filepath.Join(projDir, "部署指南.md"), []byte("# 部署指南\n\n使用 Alpine 容器部署笔记服务。\n"), 0o644)

	// Index 约定 fallback: Docs/index.md
	docsDir := filepath.Join(vaultDir, "Docs")
	_ = os.MkdirAll(docsDir, 0o755)
	_ = os.WriteFile(filepath.Join(docsDir, "index.md"), []byte("# 文档索引\n"), 0o644)

	// External 约定 fallback: Notes.md sibling of Notes/
	notesDir := filepath.Join(vaultDir, "Notes")
	_ = os.MkdirAll(notesDir, 0o755)
	_ = os.WriteFile(filepath.Join(vaultDir, "Notes.md"), []byte("# 外置笔记\n"), 0o644)
	_ = os.WriteFile(filepath.Join(notesDir, "item.md"), []byte("hello item\n"), 0o644)

	st, err := store.New(stateDir)
	if err != nil {
		t.Fatal(err)
	}
	svc := service.NewVaultService(st)
	t.Cleanup(svc.Close)

	// 默认 Vault 必须为空
	if got := svc.ListVaults(); len(got) != 0 {
		t.Fatalf("expected empty vaults initially, got %d", len(got))
	}

	v, err := svc.RegisterVault("测试库", vaultDir, false, nil)
	if err != nil {
		t.Fatal(err)
	}
	// 索引已改为异步后台执行，测试中等待首轮索引就绪
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		list := svc.ListVaults()
		if len(list) == 1 && !list[0].Indexing && !list[0].LastIndexedAt.IsZero() {
			v = list[0]
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	return svc, v, vaultDir
}

func TestFolderNotesObsidianConfigLinksAndSearch(t *testing.T) {
	svc, v, _ := setupTestVault(t)
	if !v.ObsidianConfig.HasObsidianDir || v.ObsidianConfig.AttachmentFolderPath != "assets" || !v.ObsidianConfig.HasFolderNotesPlugin {
		t.Fatalf("unexpected obsidian config: %+v", v.ObsidianConfig)
	}

	ov, err := svc.GetFolderOverview(v.ID, "Projects")
	if err != nil {
		t.Fatal(err)
	}
	if ov.FolderNote == nil || ov.FolderNote.Path != "Projects/Projects.md" || ov.FolderNoteKind != model.FolderNoteSameName {
		t.Fatalf("expected same-name folder note, got %+v", ov.FolderNoteKind)
	}

	docsOv, err := svc.GetFolderOverview(v.ID, "Docs")
	if err != nil || docsOv.FolderNote == nil || docsOv.FolderNoteKind != model.FolderNoteIndex {
		t.Fatalf("expected index folder note fallback, got %v %+v", err, docsOv.FolderNoteKind)
	}

	notesOv, err := svc.GetFolderOverview(v.ID, "Notes")
	if err != nil || notesOv.FolderNote == nil || notesOv.FolderNoteKind != model.FolderNoteExternal {
		t.Fatalf("expected external folder note fallback, got %v %+v", err, notesOv.FolderNoteKind)
	}

	// 双链解析与反链
	links, err := svc.GetLinks(v.ID, "Projects/Projects.md")
	if err != nil || len(links.Outlinks) != 2 {
		t.Fatalf("unexpected outlinks: %v %+v", err, links.Outlinks)
	}
	back, err := svc.GetLinks(v.ID, "Projects/部署指南.md")
	if err != nil || len(back.Backlinks) != 1 || back.Backlinks[0].Resolved != "Projects/Projects.md" {
		t.Fatalf("unexpected backlinks: %v %+v", err, back.Backlinks)
	}

	// 2 字中文搜索
	res, err := svc.Search(v.ID, "部署", "", 10)
	if err != nil || len(res) < 2 {
		t.Fatalf("expected >=2 results for 2-char Chinese search, got %v %d", err, len(res))
	}
}

func TestSecurityGuardsOptimisticLockAndTrash(t *testing.T) {
	svc, v, vaultDir := setupTestVault(t)

	// 高危系统目录禁止挂载
	if _, err := svc.RegisterVault("bad", "/etc", false, nil); err == nil {
		t.Fatal("expected /etc mount to be rejected")
	}

	// .obsidian 禁止写入/删除
	if _, err := svc.CreateNote(v.ID, ".obsidian/evil.md", "boom"); !errors.Is(err, security.ErrObsidianProtected) {
		t.Fatalf("expected obsidian protection error, got %v", err)
	}

	// 路径穿越与软链逃逸
	if _, err := svc.GetNote(v.ID, "../secret.md"); !errors.Is(err, security.ErrPathEscape) {
		t.Fatalf("expected path escape error, got %v", err)
	}
	outsideFile := filepath.Join(t.TempDir(), "outside.md")
	_ = os.WriteFile(outsideFile, []byte("secret"), 0o644)
	_ = os.Symlink(outsideFile, filepath.Join(vaultDir, "escape.md"))
	if _, err := svc.GetNote(v.ID, "escape.md"); !errors.Is(err, security.ErrPathEscape) {
		t.Fatalf("expected symlink escape error, got %v", err)
	}

	// ETag 乐观锁冲突检测
	n, err := svc.GetNote(v.ID, "Projects/部署指南.md")
	if err != nil {
		t.Fatal(err)
	}
	_, err = svc.SaveNote(v.ID, n.Path, "stale write", "wrong-etag")
	var ce *model.ConflictError
	if !errors.As(err, &ce) {
		t.Fatalf("expected ConflictError, got %v", err)
	}

	// 删除进入 .trash 并还原
	trashPath, err := svc.DeleteNote(v.ID, "Notes/item.md", false)
	if err != nil || !strings.HasPrefix(trashPath, ".trash/") {
		t.Fatalf("expected trash path, got %q %v", trashPath, err)
	}
	items, err := svc.ListTrash(v.ID)
	if err != nil || len(items) != 1 {
		t.Fatalf("expected 1 trash item, got %v %d", err, len(items))
	}
	restored, err := svc.RestoreTrash(v.ID, items[0].Name, "Notes")
	if err != nil || restored != "Notes/item.md" {
		t.Fatalf("unexpected restore result: %q %v", restored, err)
	}
}

func TestMcpEndpoint(t *testing.T) {
	svc, v, _ := setupTestVault(t)
	h := mcp.NewHandler(svc)

	call := func(body string) map[string]any {
		req := httptest.NewRequest(http.MethodPost, "/mcp", bytes.NewBufferString(body))
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		var out map[string]any
		if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
			t.Fatalf("invalid json: %s", rec.Body.String())
		}
		return out
	}

	list := call(`{"jsonrpc":"2.0","id":"1","method":"tools/list","params":{}}`)
	tools := list["result"].(map[string]any)["tools"].([]any)
	if len(tools) != 14 {
		t.Fatalf("expected 14 MCP tools, got %d", len(tools))
	}
	names := map[string]bool{}
	for _, item := range tools {
		if m, ok := item.(map[string]any); ok {
			if name, _ := m["name"].(string); name != "" {
				names[name] = true
			}
		}
	}
	for _, want := range []string{"obsidian_patch_note", "obsidian_move_note", "obsidian_list_tree", "obsidian_list_tags", "obsidian_query_graph", "obsidian_batch_notes"} {
		if !names[want] {
			t.Fatalf("missing expected MCP tool %q in %v", want, names)
		}
	}

	// dryRun 不落盘
	dry := call(`{"jsonrpc":"2.0","id":"2","method":"tools/call","params":{"name":"obsidian_create_note","arguments":{"vault":"` + v.ID + `","path":"dry.md","content":"x","dryRun":true}}}`)
	if dry["result"].(map[string]any)["isError"].(bool) {
		t.Fatalf("dryRun failed: %+v", dry)
	}
	if _, err := svc.GetNote(v.ID, "dry.md"); err == nil {
		t.Fatal("dryRun should not create file")
	}

	// 拒绝写 .obsidian
	bad := call(`{"jsonrpc":"2.0","id":"3","method":"tools/call","params":{"name":"obsidian_update_note","arguments":{"vault":"` + v.ID + `","path":".obsidian/app.json","content":"{}","append":true}}}`)
	if !bad["result"].(map[string]any)["isError"].(bool) {
		t.Fatalf("expected error updating .obsidian, got %+v", bad)
	}
}

func TestGetGraphLocalAndGlobal(t *testing.T) {
	svc, v, _ := setupTestVault(t)
	gLocal, err := svc.GetGraph(v.ID, "Projects/Projects.md", 1, 50)
	if err != nil {
		t.Fatal(err)
	}
	if len(gLocal.Nodes) != 2 || len(gLocal.Edges) != 1 {
		t.Fatalf("expected 2 nodes and 1 edge in local graph, got %d nodes / %d edges", len(gLocal.Nodes), len(gLocal.Edges))
	}
	gGlobal, err := svc.GetGraph(v.ID, "", 2, 50)
	if err != nil || len(gGlobal.Nodes) < 3 {
		t.Fatalf("unexpected global graph: %v %d nodes", err, len(gGlobal.Nodes))
	}
}

func TestTasksAndCanvas(t *testing.T) {
	svc, v, vaultDir := setupTestVault(t)
	_ = os.WriteFile(filepath.Join(vaultDir, "Tasks.md"), []byte("# 待办\n\n- [ ] 写文档 📅 2026-12-30 🔺\n- [x] 已完成\n\n```\n- [ ] 代码块中不应提取\n```\n"), 0o644)
	_ = os.WriteFile(filepath.Join(vaultDir, "Board.canvas"), []byte(`{"nodes":[{"id":"1","type":"text","x":0,"y":0,"width":200,"height":80,"text":"hi"}],"edges":[]}`), 0o644)
	_ = svc.ReindexVault(v.ID)
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if items, openCnt, doneCnt, err := svc.GetTasks(v.ID, "open", "", 20); err == nil && openCnt == 1 && doneCnt == 1 {
			if len(items) != 1 || items[0].Due != "2026-12-30" || items[0].Priority != "highest" || items[0].Line != 3 {
				t.Fatalf("unexpected task item: %+v", items)
			}
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	raw, err := svc.ReadCanvas(v.ID, "Board.canvas")
	if err != nil || !strings.Contains(string(raw), `"type":"text"`) {
		t.Fatalf("ReadCanvas failed: %v %s", err, string(raw))
	}
}

func TestPreferencesPersistenceAndClamping(t *testing.T) {
	stateDir := t.TempDir()
	st, err := store.New(stateDir)
	if err != nil {
		t.Fatal(err)
	}
	svc := service.NewVaultService(st)
	defer svc.Close()

	// 验证越界 clamp 与局部深合并
	p, err := svc.PatchPreferences(map[string]any{
		"layout": map[string]any{
			"leftWidth":  9999,
			"rightWidth": 50,
			"leftTab":    "invalid-tab",
			"rightTab":   "props",
		},
		"outline": map[string]any{
			"collapsedByNote": map[string]any{
				"v1::a.md": []any{"h2:sec:0"},
			},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	if p.Layout.LeftWidth != 520 || p.Layout.RightWidth != 180 || p.Layout.LeftTab != "files" || p.Layout.RightTab != "props" {
		t.Fatalf("unexpected clamped layout: %+v", p.Layout)
	}
	if len(p.Outline.CollapsedByNote["v1::a.md"]) != 1 {
		t.Fatalf("collapsedByNote not saved: %+v", p.Outline.CollapsedByNote)
	}

	// 验证跨重启持久化
	st2, err := store.New(stateDir)
	if err != nil {
		t.Fatal(err)
	}
	reloaded := st2.GetPreferences()
	if reloaded.Layout.RightTab != "props" || reloaded.Layout.LeftWidth != 520 || len(reloaded.Outline.CollapsedByNote["v1::a.md"]) != 1 {
		t.Fatalf("preferences did not persist across reload: %+v", reloaded)
	}

	// 验证重置恢复默认
	reset, err := svc.ResetPreferences()
	if err != nil || reset.Layout.RightTab != "outline" || len(reset.Outline.CollapsedByNote) != 0 {
		t.Fatalf("reset failed: %v %+v", err, reset)
	}
}

func TestSearchSnippetUnicodeAndMarkdownCleanup(t *testing.T) {
	vaultDir := t.TempDir()
	stateDir := t.TempDir()
	content := "---\ntitle: 测试\n---\n\n# 标题\n\n```python\nmessages = [{\"role\": \"user\", \"content\": \"你好，请介绍一下自己。\"}]\n```\n\n| key | val |\n| --- | --- |\n| **适用** | `openai` |\n\n" + strings.Repeat("填充中文内容。", 20) + " İ 你好边界测试\n"
	for i := 0; i < 3; i++ {
		name := filepath.Join(vaultDir, "doc"+string(rune('1'+i))+".md")
		if err := os.WriteFile(name, []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	st, err := store.New(stateDir)
	if err != nil {
		t.Fatal(err)
	}
	svc := service.NewVaultService(st)
	defer svc.Close()

	v, err := svc.RegisterVault("测试库", vaultDir, false, nil)
	if err != nil {
		t.Fatal(err)
	}
	// 等待异步索引完成
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		list := svc.ListVaults()
		if len(list) > 0 && !list[0].Indexing && list[0].NoteCount == 3 {
			break
		}
		time.Sleep(30 * time.Millisecond)
	}

	res, total, err := svc.SearchWithTotal(v.ID, "你好", "", 2)
	if err != nil {
		t.Fatal(err)
	}
	if total != 3 || len(res) != 2 {
		t.Fatalf("expected total=3 limit=2, got total=%d len=%d", total, len(res))
	}
	sn := res[0].Snippet
	if strings.Contains(sn, "```") || strings.Contains(sn, "**") || strings.Contains(sn, "|") {
		t.Fatalf("snippet still contains raw markdown noise: %q", sn)
	}
	if !strings.Contains(sn, "你好") {
		t.Fatalf("snippet missing keyword: %q", sn)
	}
	// 确认含大小写变字节长字符 İ 时不发生偏移 panic
	res2, _, err := svc.SearchWithTotal(v.ID, "你好边界测试", "", 5)
	if err != nil || len(res2) == 0 || !strings.Contains(res2[0].Snippet, "你好边界测试") {
		t.Fatalf("unicode case-folding snippet failed: err=%v res=%+v", err, res2)
	}
}
