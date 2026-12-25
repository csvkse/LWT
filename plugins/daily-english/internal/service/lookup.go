package service

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"sync"
	"unicode/utf8"

	"linuxwebtool.local/daily-english/internal/llm"
)

const (
	MaxLookupRunes        = 500
	MaxLookupContextRunes = 400
	maxLookupCacheEntries = 200
)

type LookupExample struct {
	En string `json:"en"`
	Zh string `json:"zh"`
}

type LookupKeyword struct {
	Word    string `json:"word"`
	Meaning string `json:"meaning"`
}

type LookupResult struct {
	Kind         string          `json:"kind"` // "word" | "sentence"
	Text         string          `json:"text"`
	Phonetic     string          `json:"phonetic,omitempty"`
	POS          string          `json:"pos,omitempty"`
	Translation  string          `json:"translation"`
	Examples     []LookupExample `json:"examples,omitempty"`
	Collocations []string        `json:"collocations,omitempty"`
	Keywords     []LookupKeyword `json:"keywords,omitempty"`
	Grammar      string          `json:"grammar,omitempty"`
	Cached       bool            `json:"cached"`
}

var (
	lookupCacheMu sync.RWMutex
	lookupCache   = map[string]LookupResult{}
)

func classifyLookupKind(text string) string {
	words := strings.Fields(text)
	if len(words) <= 2 && !strings.ContainsAny(text, ".?!;:") {
		return "word"
	}
	return "sentence"
}

// Lookup translates or explains an English word/sentence using the configured
// OpenAI-compatible AI endpoint, with in-memory caching for repeat lookups.
func (s *Service) Lookup(ctx context.Context, text, surrounding string) (LookupResult, error) {
	cleaned := strings.TrimSpace(text)
	if cleaned == "" {
		return LookupResult{}, invalidf("查询文本不能为空")
	}
	if utf8.RuneCountInString(cleaned) > MaxLookupRunes {
		return LookupResult{}, invalidf("单次查询不能超过 %d 个字符", MaxLookupRunes)
	}
	ctxText := strings.TrimSpace(surrounding)
	if utf8.RuneCountInString(ctxText) > MaxLookupContextRunes {
		ctxText = string([]rune(ctxText)[:MaxLookupContextRunes])
	}

	kind := classifyLookupKind(cleaned)
	cacheKey := kind + "|" + strings.ToLower(cleaned)

	lookupCacheMu.RLock()
	if hit, ok := lookupCache[cacheKey]; ok {
		lookupCacheMu.RUnlock()
		hit.Cached = true
		return hit, nil
	}
	lookupCacheMu.RUnlock()

	s.mu.Lock()
	cfg := s.settings
	key := s.secret
	s.mu.Unlock()
	if strings.TrimSpace(cfg.Endpoint.BaseURL) == "" || strings.TrimSpace(cfg.Endpoint.ChatModel) == "" || key == "" {
		return LookupResult{}, invalidf("尚未配置 AI 接口或凭据，请先在设置页完成配置")
	}

	caller, err := s.llmFactory(llm.Config{
		BaseURL:    cfg.Endpoint.BaseURL,
		ChatModel:  cfg.Endpoint.ChatModel,
		TimeoutSec: cfg.Endpoint.TimeoutSec,
		MaxRetries: 0,
	}, key)
	if err != nil {
		return LookupResult{}, invalidf("AI 接口配置无效: %v", err)
	}

	var sysPrompt, userPrompt string
	if kind == "word" {
		sysPrompt = `你是一位严谨简洁的英语词典助手。只输出一个合法 JSON 对象，不要输出 Markdown 代码块或任何多余说明。
JSON 字段：
{
  "phonetic": "美式或国际音标，如 /ˈbrekfəst/",
  "pos": "词性简写，如 n. / v. / adj.",
  "translation": "简洁准确的中文释义（如有语境则优先给出语境义）",
  "examples": [{"en": "简洁实用英文例句", "zh": "对应中文翻译"}],
  "collocations": ["常见搭配1", "常见搭配2"]
}
要求：examples 给 1-2 条；collocations 给 2-3 条。`
		userPrompt = fmt.Sprintf("查询词：%s", cleaned)
		if ctxText != "" {
			userPrompt += fmt.Sprintf("\n所在语境：%s", ctxText)
		}
	} else {
		sysPrompt = `你是一位严谨简洁的英语阅读翻译助手。只输出一个合法 JSON 对象，不要输出 Markdown 代码块或任何多余说明。
JSON 字段：
{
  "translation": "自然流畅的中文翻译",
  "keywords": [{"word": "重点词或短语", "meaning": "简洁中文释义"}],
  "grammar": "用 1 句简短中文点出核心句型或语法要点"
}
要求：keywords 给 2-4 条。`
		userPrompt = fmt.Sprintf("翻译并解析：%s", cleaned)
	}

	content, err := caller.Complete(ctx, []llm.Message{
		{Role: "system", Content: sysPrompt},
		{Role: "user", Content: userPrompt},
	}, 0.2)
	if err != nil {
		return LookupResult{}, fmt.Errorf("AI 查询失败: %w", err)
	}

	rawObj, ok := llm.ExtractJSONObject(content.Content)
	if !ok {
		return LookupResult{}, fmt.Errorf("AI 返回格式异常，无法解析 JSON")
	}

	var res LookupResult
	if err := json.Unmarshal(rawObj, &res); err != nil {
		return LookupResult{}, fmt.Errorf("解析 AI 释义失败: %w", err)
	}
	res.Kind = kind
	res.Text = cleaned
	res.Cached = false
	if strings.TrimSpace(res.Translation) == "" {
		return LookupResult{}, fmt.Errorf("AI 未返回有效释义")
	}

	lookupCacheMu.Lock()
	if len(lookupCache) >= maxLookupCacheEntries {
		for k := range lookupCache {
			delete(lookupCache, k)
			break
		}
	}
	lookupCache[cacheKey] = res
	lookupCacheMu.Unlock()

	return res, nil
}
