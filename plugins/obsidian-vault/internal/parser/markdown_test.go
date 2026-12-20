package parser

import (
	"strings"
	"testing"
)

func TestParseAndRenderObsidianMarkdown(t *testing.T) {
	raw := `---
title: 项目总览
tags:
  - project
  - 架构
aliases: [Overview, 总览]
---

# 忽略或主标题

%%隐藏注释不应出现%%

这是 ==高亮文本== 和 [[目标笔记|显示名]] 以及 ![[shot.png]] 和 #正文标签。

> [!WARNING] 注意事项
> 这里有 <script>alert(1)</script> 和 [危险链接](javascript:alert(2))。

` + "```go\n#notATag\n[[notALink]]\n```\n"

	parsed := Parse(raw, "fallback")
	if parsed.Title != "项目总览" {
		t.Fatalf("unexpected title: %q", parsed.Title)
	}
	if len(parsed.Aliases) != 2 {
		t.Fatalf("expected 2 aliases, got %v", parsed.Aliases)
	}
	tagMap := map[string]bool{}
	for _, tg := range parsed.Tags {
		tagMap[tg] = true
	}
	if !tagMap["project"] || !tagMap["架构"] || !tagMap["正文标签"] {
		t.Fatalf("missing expected tags: %v", parsed.Tags)
	}
	if tagMap["notATag"] {
		t.Fatalf("code fence tag leaked into tags: %v", parsed.Tags)
	}
	if len(parsed.Links) != 2 {
		t.Fatalf("expected 2 links (1 embed + 1 wikilink), got %+v", parsed.Links)
	}

	htmlOut := RenderHTML(raw, RenderOptions{
		ResolveLink: func(rawTarget string) (string, bool, bool) {
			return "#note:" + rawTarget, true, false
		},
		ResolveAsset: func(rawTarget string) (string, bool) {
			return "./api/v1/asset?path=" + rawTarget, true
		},
	})
	if strings.Contains(htmlOut, "<script>") {
		t.Fatalf("raw script tag was not sanitized: %s", htmlOut)
	}
	if strings.Contains(htmlOut, "javascript:") {
		t.Fatalf("javascript: href leaked: %s", htmlOut)
	}
	if strings.Contains(htmlOut, "隐藏注释不应出现") {
		t.Fatalf("obsidian comment leaked: %s", htmlOut)
	}
	if !strings.Contains(htmlOut, `obs-highlight`) {
		t.Fatalf("highlight missing: %s", htmlOut)
	}
	if !strings.Contains(htmlOut, `obs-callout-warning`) {
		t.Fatalf("callout missing: %s", htmlOut)
	}
}

func TestSyncTocBlockPreservesManualContent(t *testing.T) {
	initial := "# 我的文件夹\n\n手写说明保留。\n"
	once := SyncTocBlock(initial, "- [[a|A]]")
	if !strings.Contains(once, "手写说明保留。") || !strings.Contains(once, TocStartMarker) {
		t.Fatalf("unexpected sync output: %s", once)
	}
	twice := SyncTocBlock(once, "- [[a|A]]\n- [[b|B]]")
	if strings.Count(twice, TocStartMarker) != 1 || !strings.Contains(twice, "- [[b|B]]") || !strings.Contains(twice, "手写说明保留。") {
		t.Fatalf("second sync corrupted content: %s", twice)
	}
}

func TestExtractFrontmatterStripsDoubleUtf8Bom(t *testing.T) {
	raw := "\uFEFF\uFEFF---\ntitle: 项目总览\ntags: [moc, qa]\n---\n\n# 项目总览\n\n## 二级标题\n"
	fm, body := ExtractFrontmatter(raw)
	if fm == nil || fm["title"] != "项目总览" {
		t.Fatalf("expected frontmatter parsed despite BOM, got %+v", fm)
	}
	if strings.Contains(body, "tags:") {
		t.Fatalf("frontmatter leaked into body: %q", body)
	}
	parsed := Parse(raw, "fallback")
	if len(parsed.Headings) != 2 || parsed.Headings[0].Line != 6 || parsed.Headings[1].Line != 8 {
		t.Fatalf("expected heading lines 6 and 8, got %+v", parsed.Headings)
	}
}

func TestCodeBlockEdgeCases(t *testing.T) {
	raw := strings.Join([]string{
		"# 代码块回归测试",
		"",
		"行内多反引号: ``` ``**MLContext** `DbContext` #inlineFakeTag [[inlineFakeLink]]`` ``` 以及 #真实标签。",
		"",
		"嵌套四反引号:",
		"````markdown",
		"```python",
		"#nestedTag",
		"[[nestedLink]]",
		"printf(\"%%s\\n\")",
		"```",
		"```js",
		"#stillNested",
		"````",
		"",
		"波浪号围栏:",
		"~~~bash",
		"```",
		"#tildeTag",
		"echo \"%%VAR%%\"",
		"~~~",
		"",
		"Obsidian 嵌入示例:",
		"```C#",
		"![[my_amazing_image.png|Look at my caption!]]",
		"```",
		"",
		"> [!NOTE] 引用内代码",
		"> ```sql",
		"> SELECT * FROM t WHERE name LIKE '%%foo%%'; -- #calloutCodeTag",
		"> ```",
		"",
		"    #indentedCodeTag",
		"    [[indentedCodeLink]]",
		"",
		"%%顶部应该被删掉的注释%%",
	}, "\n")

	parsed := Parse(raw, "fallback")
	tags := map[string]bool{}
	for _, tg := range parsed.Tags {
		tags[tg] = true
	}
	if !tags["真实标签"] {
		t.Fatalf("missing real tag, got %v", parsed.Tags)
	}
	for _, bad := range []string{"inlineFakeTag", "nestedTag", "stillNested", "tildeTag", "calloutCodeTag", "indentedCodeTag"} {
		if tags[bad] {
			t.Fatalf("fake tag %q leaked from code into tags: %v", bad, parsed.Tags)
		}
	}
	if len(parsed.Links) != 0 {
		t.Fatalf("expected 0 links (all inside code), got %+v", parsed.Links)
	}

	out := RenderHTML(raw, RenderOptions{
		ResolveAsset: func(target string) (string, bool) {
			return "./api/v1/asset?path=" + target, true
		},
	})
	if strings.Contains(out, "顶部应该被删掉的注释") {
		t.Fatalf("outside comment leaked: %s", out)
	}
	if !strings.Contains(out, "%%s\\n") {
		t.Fatalf("%% inside fenced code was stripped: %s", out)
	}
	if !strings.Contains(out, "%%VAR%%") {
		t.Fatalf("%% inside tilde fence was stripped: %s", out)
	}
	if !strings.Contains(out, "%%foo%%") {
		t.Fatalf("%% inside callout fence was stripped: %s", out)
	}
	if !strings.Contains(out, "![[my_amazing_image.png|Look at my caption!]]") {
		t.Fatalf("![[embed]] inside code block was rewritten: %s", out)
	}
	if !strings.Contains(out, `language-C#`) {
		t.Fatalf("C# language class missing: %s", out)
	}
}
