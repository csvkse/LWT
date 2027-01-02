package service

import (
	"context"
	"encoding/base64"
	"fmt"
	"strings"
	"unicode/utf8"

	"linuxwebtool.local/story-studio/internal/llm"
	"linuxwebtool.local/story-studio/internal/model"
	"linuxwebtool.local/story-studio/internal/store"
)

const (
	// LongNovelChapterThreshold is the chapter count above which focal-window
	// truncation is automatically enabled for workspace_manifest and BuildAssistantContext.
	LongNovelChapterThreshold = 60
	focalWindowHeadCount      = 10
	focalWindowTailCount      = 10
	focalWindowAroundRadius   = 15
)

// focalChapterMask determines which chapter indices (0-based) are visible when
// len(chapters) > LongNovelChapterThreshold:
// first 10 chapters + [focusIdx-15, focusIdx+15] + last 10 chapters.
// When len(chapters) <= LongNovelChapterThreshold, truncated is false and mask is nil.
func focalChapterMask(total, focusIdx int) (mask []bool, truncated bool) {
	if total <= LongNovelChapterThreshold {
		return nil, false
	}
	mask = make([]bool, total)
	headEnd := min(focalWindowHeadCount, total)
	for i := 0; i < headEnd; i++ {
		mask[i] = true
	}
	if focusIdx >= 0 && focusIdx < total {
		lo := max(0, focusIdx-focalWindowAroundRadius)
		hi := min(total-1, focusIdx+focalWindowAroundRadius)
		for i := lo; i <= hi; i++ {
			mask[i] = true
		}
	}
	tailStart := max(0, total-focalWindowTailCount)
	for i := tailStart; i < total; i++ {
		mask[i] = true
	}
	// Check whether any chapter was actually omitted.
	for _, keep := range mask {
		if !keep {
			return mask, true
		}
	}
	return nil, false
}

// formatFocalOmissionNote returns a concise notice for an omitted contiguous slice of chapters.
func formatFocalOmissionNote(chapters []model.NovelChapter, startIdx, endIdx int) string {
	count := endIdx - startIdx + 1
	fromNo := chapters[startIdx].ChapterNo
	toNo := chapters[endIdx].ChapterNo
	return fmt.Sprintf("...（已省略第%d-%d章，共%d章；如需检索或查看请使用 grep_novel / read_chapter 按需读取）\n", fromNo, toNo, count)
}

// EstimateTokens estimates token count for mixed CJK/ASCII text without external dependencies.
// CJK runes average ~0.7 tokens/char; ASCII averages ~0.25 tokens/char.
func EstimateTokens(text string) int {
	if text == "" {
		return 0
	}
	cjk, ascii := 0, 0
	for _, r := range text {
		if r >= 0x4E00 && r <= 0x9FFF || r >= 0x3000 && r <= 0x303F || r >= 0xFF00 && r <= 0xFFEF {
			cjk++
		} else {
			ascii++
		}
	}
	est := int(float64(cjk)*0.7 + float64(ascii)*0.25)
	if est < 1 && utf8.RuneCountInString(text) > 0 {
		est = 1
	}
	return est
}

// activeMessagesAfterAnchor returns messages after CompactAnchorID plus any earlier messages
// that still contain unapplied ChangeSets (Pinned Protection).
func activeMessagesAfterAnchor(sess store.AssistantSession) []store.AssistantMessage {
	if sess.CompactAnchorID == "" {
		return sess.Messages
	}
	anchorIdx := -1
	for i, m := range sess.Messages {
		if m.ID == sess.CompactAnchorID {
			anchorIdx = i
			break
		}
	}
	if anchorIdx < 0 {
		return sess.Messages
	}
	var out []store.AssistantMessage
	for i := 0; i <= anchorIdx; i++ {
		if hasPendingChange(sess.Messages[i]) {
			out = append(out, sess.Messages[i])
		}
	}
	out = append(out, sess.Messages[anchorIdx+1:]...)
	return out
}

func hasPendingChange(m store.AssistantMessage) bool {
	for _, c := range m.Changes {
		if !c.Applied {
			return true
		}
	}
	return false
}

// EstimateSessionUsage calculates current context window usage and per-bucket breakdown.
func (s *Service) EstimateSessionUsage(sess store.AssistantSession) store.AssistantUsage {
	cfg, _ := s.Store.GetSettings()
	cfg.NormalizeAgentSettings()

	sysTokens := 420
	novelTokens := 0
	if ctxText, err := s.BuildAssistantContext(sess.Context); err == nil {
		novelTokens = EstimateTokens(ctxText)
	}
	histTokens := EstimateTokens(sess.CompactSummary)
	attTokens := 0
	for _, m := range activeMessagesAfterAnchor(sess) {
		histTokens += EstimateTokens(m.Content) + 12
		for _, att := range m.Attachments {
			if att.EstTokens > 0 {
				attTokens += att.EstTokens
			} else if att.Kind == "image" {
				attTokens += 768
			} else {
				attTokens += max(att.Bytes/4, 32)
			}
		}
	}
	total := sysTokens + novelTokens + histTokens + attTokens
	ratio := float64(total) / float64(cfg.ContextWindow)
	if ratio > 1 {
		ratio = 1
	}
	return store.AssistantUsage{
		PromptTokens:  total,
		ContextWindow: cfg.ContextWindow,
		Ratio:         ratio,
		Source:        "estimated",
		Breakdown: store.AssistantUsageBreakdown{
			System:      sysTokens,
			Novel:       novelTokens,
			History:     histTokens,
			Attachments: attTokens,
		},
	}
}

// CompactAssistantSession performs non-destructive compaction by setting CompactAnchorID
// and summarizing older turns while preserving recent turns and any unapplied ChangeSets.
func (s *Service) CompactAssistantSession(ctx context.Context, sess store.AssistantSession, instruction string) (store.AssistantSession, int, int, error) {
	cfg, _ := s.Store.GetSettings()
	cfg.NormalizeAgentSettings()

	before := s.EstimateSessionUsage(sess).PromptTokens
	active := activeMessagesAfterAnchor(sess)
	keepMsgs := cfg.AgentKeepRecentTurns * 2
	if keepMsgs < 2 {
		keepMsgs = 2
	}
	if len(active) <= keepMsgs {
		// Nothing old enough to compact; still refresh usage
		u := s.EstimateSessionUsage(sess)
		sess.Usage = &u
		saved, err := s.Store.SaveAssistantSession(sess)
		return saved, before, u.PromptTokens, err
	}

	cutoff := len(active) - keepMsgs
	toCompact := active[:cutoff]
	anchorID := toCompact[len(toCompact)-1].ID

	var transcript strings.Builder
	if sess.CompactSummary != "" {
		fmt.Fprintf(&transcript, "【此前摘要】\n%s\n\n", sess.CompactSummary)
	}
	transcript.WriteString("【待压缩对话】\n")
	for _, m := range toCompact {
		fmt.Fprintf(&transcript, "%s: %s\n", m.Role, trimRunes(m.Content, 360))
	}

	sys := "你是小说创作会话压缩器。请将以下对话压缩为简洁的中文要点摘要（300字以内），保留核心剧情决策、人物设定变更、待办伏笔，不要寒暄。"
	prompt := transcript.String()
	if strings.TrimSpace(instruction) != "" {
		prompt += "\n额外要求：" + strings.TrimSpace(instruction)
	}

	summary := ""
	if raw, err := s.complete(ctx, messages(sys, prompt), 600, nil); err == nil && strings.TrimSpace(raw) != "" {
		summary = strings.TrimSpace(raw)
	} else {
		// Deterministic fallback summary when upstream LLM is unavailable
		var fb strings.Builder
		if sess.CompactSummary != "" {
			fb.WriteString(trimRunes(sess.CompactSummary, 160))
			fb.WriteString("；")
		}
		for _, m := range toCompact {
			if m.Role == "user" {
				fb.WriteString("作者提及：")
				fb.WriteString(trimRunes(m.Content, 60))
				fb.WriteString("；")
			}
		}
		summary = trimRunes(fb.String(), 320)
	}

	sess.CompactSummary = summary
	sess.CompactAnchorID = anchorID
	u := s.EstimateSessionUsage(sess)
	sess.Usage = &u
	saved, err := s.Store.SaveAssistantSession(sess)
	if err != nil {
		return sess, before, u.PromptTokens, err
	}
	return saved, before, u.PromptTokens, nil
}

// buildUserMessageWithAttachments loads uploaded attachments and constructs a plain or multimodal user message.
func (s *Service) buildUserMessageWithAttachments(prompt string, attIDs []string) (llm.Message, []store.AssistantAttachment, error) {
	if len(attIDs) == 0 {
		return llm.Message{Role: "user", Content: prompt}, nil, nil
	}
	var metas []store.AssistantAttachment
	var textRefs strings.Builder
	var imageParts []llm.ContentPart

	for _, id := range attIDs {
		id = strings.TrimSpace(id)
		if id == "" {
			continue
		}
		meta, data, err := s.Store.GetAssistantUpload(id)
		if err != nil {
			continue
		}
		metas = append(metas, meta)
		if meta.Kind == "image" {
			dataURI := fmt.Sprintf("data:%s;base64,%s", meta.Mime, base64.StdEncoding.EncodeToString(data))
			imageParts = append(imageParts, llm.ContentPart{
				Type:     "image_url",
				ImageURL: &llm.ImageURL{URL: dataURI},
			})
		} else {
			fmt.Fprintf(&textRefs, "\n\n【上传文件：%s】\n%s", meta.Name, trimRunes(string(data), 4000))
		}
	}

	fullPrompt := prompt + textRefs.String()
	if len(imageParts) > 0 {
		parts := make([]llm.ContentPart, 0, 1+len(imageParts))
		parts = append(parts, llm.ContentPart{Type: "text", Text: fullPrompt})
		parts = append(parts, imageParts...)
		return llm.Message{Role: "user", Content: fullPrompt, Parts: parts}, metas, nil
	}
	return llm.Message{Role: "user", Content: fullPrompt}, metas, nil
}
