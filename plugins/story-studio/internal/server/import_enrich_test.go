package server_test

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"linuxwebtool.local/story-studio/internal/llm"
	"linuxwebtool.local/story-studio/internal/model"
	"linuxwebtool.local/story-studio/internal/server"
	"linuxwebtool.local/story-studio/internal/service"
	"linuxwebtool.local/story-studio/internal/store"
)

type httpEnrichMockLLM struct{}

func (m *httpEnrichMockLLM) StreamChat(ctx context.Context, opts llm.RequestOptions, onDelta func(string) error) (string, error) {
	sys := ""
	if len(opts.Messages) > 0 {
		sys = opts.Messages[0].Content
	}
	var out string
	switch {
	case strings.Contains(sys, "专业小说逆向解析编辑"):
		out = `{"summary":"本章推进了核心调查并留下新线索。","beat_sheet":"地点：山谷｜人物：主角｜冲突：暗袭｜伏笔：古印"}`
	case strings.Contains(sys, "Map 阶段"):
		out = "阶段提要：主角深入调查，发现幕后势力与古印真相。"
	case strings.Contains(sys, "Reduce 阶段"):
		out = `{"premise":"山谷古印引发的玄奇冒险。","style_guide":"悬疑紧凑","outline_md":"# 反推总纲\n第一卷：初入山谷","bible":"## 核心人物\n- 少年\n## 世界观与规则\n- 古印法则\n## 伏笔与暗线\n- 古印由来"}`
	default:
		out = `{"summary":"默认","beat_sheet":"默认"}`
	}
	if onDelta != nil {
		_ = onDelta(out)
	}
	return out, nil
}

func TestImportEnrichHTTP_TriggerStatusAndApply(t *testing.T) {
	st, err := store.New(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	svc := service.New(st, &httpEnrichMockLLM{})
	srv := server.New(svc, server.Options{})
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	// 1. Upload & commit 4-chapter novel.
	raw := []byte(makeSampleChaptersText(4, false))
	body, ct := buildMultipartUpload(t, "file", "古印奇谭.txt", raw, map[string]string{
		"split_strategy": "zh_standard",
	})
	respUp, err := http.Post(ts.URL+"/api/novels/import/upload", ct, body)
	if err != nil {
		t.Fatal(err)
	}
	defer respUp.Body.Close()
	var impJob model.ImportJob
	if err := json.NewDecoder(respUp.Body).Decode(&impJob); err != nil {
		t.Fatal(err)
	}

	respCommit, err := http.Post(
		fmt.Sprintf("%s/api/novels/import/%s/commit", ts.URL, impJob.ID),
		"application/json",
		strings.NewReader(`{"title":"古印奇谭"}`),
	)
	if err != nil {
		t.Fatal(err)
	}
	defer respCommit.Body.Close()
	if respCommit.StatusCode != http.StatusOK {
		b, _ := io.ReadAll(respCommit.Body)
		t.Fatalf("commit failed: status=%d body=%s", respCommit.StatusCode, b)
	}
	var commitRes store.ImportBatchResult
	if err := json.NewDecoder(respCommit.Body).Decode(&commitRes); err != nil {
		t.Fatal(err)
	}

	// 2. Trigger async AI reverse-engineering.
	respStart, err := http.Post(
		fmt.Sprintf("%s/api/novels/import/%s/enrich", ts.URL, impJob.ID),
		"application/json",
		strings.NewReader(`{"batch_size":2}`),
	)
	if err != nil {
		t.Fatal(err)
	}
	defer respStart.Body.Close()
	if respStart.StatusCode != http.StatusAccepted {
		b, _ := io.ReadAll(respStart.Body)
		t.Fatalf("enrich start status=%d body=%s", respStart.StatusCode, b)
	}
	var started service.ImportEnrichJob
	if err := json.NewDecoder(respStart.Body).Decode(&started); err != nil {
		t.Fatal(err)
	}

	// 3. Poll GET /api/novels/import/{jobId}/enrich until ready_for_review.
	var ready service.ImportEnrichJob
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		respGet, err := http.Get(fmt.Sprintf("%s/api/novels/import/%s/enrich", ts.URL, impJob.ID))
		if err != nil {
			t.Fatal(err)
		}
		if err := json.NewDecoder(respGet.Body).Decode(&ready); err != nil {
			respGet.Body.Close()
			t.Fatal(err)
		}
		respGet.Body.Close()
		if ready.Status == service.ImportEnrichStatusReadyForReview {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	if ready.Status != service.ImportEnrichStatusReadyForReview || ready.Proposal == nil {
		t.Fatalf("expected ready_for_review with proposal, got status=%s", ready.Status)
	}

	// Ensure novel settings were not overwritten before explicit apply.
	detailBefore, err := st.GetNovel(commitRes.Novel.ID)
	if err != nil {
		t.Fatal(err)
	}
	if detailBefore.Project.OutlineMD != "" || detailBefore.Project.Bible != "" {
		t.Fatalf("novel settings should not be modified before apply")
	}

	// 4. Review & apply proposal via POST /api/novels/import/{jobId}/enrich/apply.
	applyBody := bytes.NewBufferString(`{"merge_mode":"replace"}`)
	respApply, err := http.Post(
		fmt.Sprintf("%s/api/novels/import/%s/enrich/apply", ts.URL, impJob.ID),
		"application/json",
		applyBody,
	)
	if err != nil {
		t.Fatal(err)
	}
	defer respApply.Body.Close()
	if respApply.StatusCode != http.StatusOK {
		b, _ := io.ReadAll(respApply.Body)
		t.Fatalf("enrich apply status=%d body=%s", respApply.StatusCode, b)
	}
	var applyRes service.ApplyImportEnrichResult
	if err := json.NewDecoder(respApply.Body).Decode(&applyRes); err != nil {
		t.Fatal(err)
	}
	if applyRes.EnrichJob.Status != service.ImportEnrichStatusApplied {
		t.Fatalf("expected applied status, got %s", applyRes.EnrichJob.Status)
	}
	if !strings.Contains(applyRes.Project.OutlineMD, "反推总纲") || !strings.Contains(applyRes.Project.Bible, "古印法则") {
		t.Fatalf("expected applied outline and bible, got outline=%q bible=%q", applyRes.Project.OutlineMD, applyRes.Project.Bible)
	}
	if len(applyRes.UpdatedChapters) != 4 {
		t.Fatalf("expected 4 updated chapters, got %d", len(applyRes.UpdatedChapters))
	}
}
