package importer

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"unicode/utf8"

	"golang.org/x/text/encoding/simplifiedchinese"

	"linuxwebtool.local/story-studio/internal/model"
)

func buildTestZIP(t *testing.T, entries map[string]string) []byte {
	t.Helper()
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	for name, content := range entries {
		w, err := zw.Create(name)
		if err != nil {
			t.Fatalf("zip create %s: %v", name, err)
		}
		if _, err := w.Write([]byte(content)); err != nil {
			t.Fatalf("zip write %s: %v", name, err)
		}
	}
	if err := zw.Close(); err != nil {
		t.Fatalf("zip close: %v", err)
	}
	return buf.Bytes()
}

func buildTestEPUBSpineOrder(t *testing.T) []byte {
	t.Helper()
	// Filenames are deliberately out-of-order lexically (ch1.xhtml, ch10.xhtml, ch2.xhtml),
	// while OPF spine enforces ch1 -> ch2 -> ch10 and NCX provides volume + chapter titles.
	containerXML := `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>`

	contentOPF := `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="2.0">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:title>星海剑影</dc:title>
    <dc:creator>青衣客</dc:creator>
    <dc:description>一部测试 EPUB 顺序解析的长篇小说。</dc:description>
  </metadata>
  <manifest>
    <item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>
    <item id="c1" href="text/ch1.xhtml" media-type="application/xhtml+xml"/>
    <item id="c2" href="text/ch2.xhtml" media-type="application/xhtml+xml"/>
    <item id="c10" href="text/ch10.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine toc="ncx">
    <itemref idref="c1"/>
    <itemref idref="c2"/>
    <itemref idref="c10"/>
  </spine>
</package>`

	tocNCX := `<?xml version="1.0" encoding="UTF-8"?>
<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1">
  <navMap>
    <navPoint id="vol1" playOrder="1">
      <navLabel><text>第一卷 星海初开</text></navLabel>
      <content src="text/ch1.xhtml"/>
      <navPoint id="p1" playOrder="2">
        <navLabel><text>第一章 启程</text></navLabel>
        <content src="text/ch1.xhtml"/>
      </navPoint>
      <navPoint id="p2" playOrder="3">
        <navLabel><text>第二章 暗潮</text></navLabel>
        <content src="text/ch2.xhtml"/>
      </navPoint>
      <navPoint id="p10" playOrder="4">
        <navLabel><text>第十章 破晓</text></navLabel>
        <content src="text/ch10.xhtml"/>
      </navPoint>
    </navPoint>
  </navMap>
</ncx>`

	mkXHTML := func(h1, body string) string {
		return `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
<head><title>` + h1 + `</title><style>body{color:red;}</style><script>alert(1)</script></head>
<body><h1>` + h1 + `</h1><p>` + body + `</p></body></html>`
	}

	return buildTestZIP(t, map[string]string{
		"META-INF/container.xml": containerXML,
		"OEBPS/content.opf":      contentOPF,
		"OEBPS/toc.ncx":          tocNCX,
		"OEBPS/text/ch10.xhtml":  mkXHTML("第十章 破晓", "这里是第十章的正文，排在最后。"),
		"OEBPS/text/ch1.xhtml":   mkXHTML("第一章 启程", "这里是第一章的正文，排在最前。"),
		"OEBPS/text/ch2.xhtml":   mkXHTML("第二章 暗潮", "这里是第二章的正文，排在中间。"),
	})
}

func buildTestEPUB3Nav(t *testing.T) []byte {
	t.Helper()
	containerXML := `<?xml version="1.0"?><container version="1.0"><rootfiles><rootfile full-path="package.opf"/></rootfiles></container>`
	opf := `<?xml version="1.0"?>
<package version="3.0">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>EPUB3测试</dc:title></metadata>
  <manifest>
    <item id="nav" href="nav.xhtml" properties="nav" media-type="application/xhtml+xml"/>
    <item id="s1" href="part_b.xhtml" media-type="application/xhtml+xml"/>
    <item id="s2" href="part_a.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine>
    <itemref idref="nav"/>
    <itemref idref="s1"/>
    <itemref idref="s2"/>
  </spine>
</package>`
	nav := `<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
<body><nav epub:type="toc"><ol>
  <li><a href="part_b.xhtml">第一幕 序曲</a></li>
  <li><a href="part_a.xhtml">第二幕 终章</a></li>
</ol></nav></body></html>`
	return buildTestZIP(t, map[string]string{
		"META-INF/container.xml": containerXML,
		"package.opf":            opf,
		"nav.xhtml":              nav,
		"part_b.xhtml":           `<html><body><p>序曲正文内容。</p></body></html>`,
		"part_a.xhtml":           `<html><body><p>终章正文内容。</p></body></html>`,
	})
}

func buildTestDOCX(t *testing.T) []byte {
	t.Helper()
	stylesXML := `<?xml version="1.0" encoding="UTF-8"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/></w:style>
  <w:style w:type="paragraph" w:styleId="a2"><w:name w:val="标题 2"/></w:style>
</w:styles>`

	docXML := `<?xml version="1.0" encoding="UTF-8"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>第一卷 山海纪</w:t></w:r></w:p>
    <w:p><w:pPr><w:pStyle w:val="a2"/></w:pPr><w:r><w:t>第一章 云起</w:t></w:r></w:p>
    <w:p><w:r><w:t>清晨薄雾散去，</w:t><w:tab/><w:t>山门缓缓开启。</w:t><w:br/><w:t>少年拾级而上。</w:t></w:r></w:p>
    <w:p><w:pPr><w:pStyle w:val="a2"/></w:pPr><w:r><w:t>第二章 问道</w:t></w:r></w:p>
    <w:p><w:r><w:t>大殿之上钟声悠扬。</w:t></w:r></w:p>
  </w:body>
</w:document>`

	return buildTestZIP(t, map[string]string{
		"word/styles.xml":   stylesXML,
		"word/document.xml": docXML,
	})
}

func TestEPUBParser_SpineOrderAndMetadata_IMP_GATE_01(t *testing.T) {
	svc := NewService(t.TempDir())
	ctx := context.Background()

	job, err := svc.CreateFromReader(ctx, CreateOptions{Filename: "book.epub"}, bytes.NewReader(buildTestEPUBSpineOrder(t)))
	if err != nil {
		t.Fatalf("CreateFromReader(epub) error: %v", err)
	}
	if job.Status != model.ImportStatusPreviewReady {
		t.Fatalf("got status %q, want preview_ready", job.Status)
	}
	if job.Title != "星海剑影" || job.Author != "青衣客" {
		t.Fatalf("unexpected epub metadata: title=%q author=%q", job.Title, job.Author)
	}
	if len(job.Chapters) != 3 {
		t.Fatalf("got %d chapters, want 3", len(job.Chapters))
	}
	wantTitles := []string{"第一章 启程", "第二章 暗潮", "第十章 破晓"}
	for i, want := range wantTitles {
		if job.Chapters[i].Title != want {
			t.Fatalf("chapter %d title=%q, want %q", i, job.Chapters[i].Title, want)
		}
		_, content, err := svc.GetChapterContent(job.ID, i)
		if err != nil {
			t.Fatalf("GetChapterContent(%d): %v", i, err)
		}
		if strings.Contains(content, "alert(1)") || strings.Contains(content, "color:red") {
			t.Fatalf("script/style leaked into chapter %d content: %q", i, content)
		}
	}

	// Verify EPUB3 nav.xhtml spine ordering (part_b before part_a).
	job3, err := svc.CreateFromReader(ctx, CreateOptions{Filename: "book3.epub"}, bytes.NewReader(buildTestEPUB3Nav(t)))
	if err != nil {
		t.Fatalf("CreateFromReader(epub3) error: %v", err)
	}
	if len(job3.Chapters) != 2 || job3.Chapters[0].Title != "第一幕 序曲" || job3.Chapters[1].Title != "第二幕 终章" {
		t.Fatalf("unexpected epub3 chapters: %+v", job3.Chapters)
	}
}

func TestDOCXParser_HeadingStyles_IMP_GATE_01(t *testing.T) {
	svc := NewService(t.TempDir())
	job, err := svc.CreateFromReader(context.Background(), CreateOptions{Filename: "draft.docx"}, bytes.NewReader(buildTestDOCX(t)))
	if err != nil {
		t.Fatalf("CreateFromReader(docx) error: %v", err)
	}
	if len(job.Chapters) != 2 {
		t.Fatalf("got %d chapters, want 2: %+v", len(job.Chapters), job.Chapters)
	}
	if job.Chapters[0].Volume != "第一卷 山海纪" || job.Chapters[0].Title != "第一章 云起" {
		t.Fatalf("unexpected ch0: %+v", job.Chapters[0])
	}
	if job.Chapters[1].Volume != "第一卷 山海纪" || job.Chapters[1].Title != "第二章 问道" {
		t.Fatalf("unexpected ch1: %+v", job.Chapters[1])
	}
	_, content, err := svc.GetChapterContent(job.ID, 0)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(content, "\t") || !strings.Contains(content, "\n少年拾级而上") {
		t.Fatalf("expected tab and br preserved in docx content: %q", content)
	}
}

func TestZIPParser_NaturalSortAndSecurityGuards_IMP_GATE_01(t *testing.T) {
	svc := NewService(t.TempDir())
	ctx := context.Background()

	// 1. Natural sort: 1.txt -> 2.txt -> 10.txt; ignore __MACOSX and .DS_Store.
	zipBytes := buildTestZIP(t, map[string]string{
		"10.txt":          "第十章正文内容",
		"2.txt":           "第二章正文内容",
		"1.txt":           "第一章正文内容",
		"__MACOSX/._1.txt": "junk",
		".DS_Store":       "junk",
	})
	job, err := svc.CreateFromReader(ctx, CreateOptions{Filename: "chapters.zip"}, bytes.NewReader(zipBytes))
	if err != nil {
		t.Fatalf("CreateFromReader(zip) error: %v", err)
	}
	if len(job.Chapters) != 3 {
		t.Fatalf("got %d chapters, want 3", len(job.Chapters))
	}
	wantTitles := []string{"1", "2", "10"}
	for i, w := range wantTitles {
		if job.Chapters[i].Title != w {
			t.Fatalf("chapter %d title=%q, want %q", i, job.Chapters[i].Title, w)
		}
	}

	// 2. ZipSlip traversal rejected (HTTP 400).
	slipBytes := buildTestZIP(t, map[string]string{
		"../escape.txt": "evil",
	})
	_, err = svc.CreateFromReader(ctx, CreateOptions{Filename: "slip.zip"}, bytes.NewReader(slipBytes))
	if !errors.Is(err, ErrZipSlip) {
		t.Fatalf("expected ErrZipSlip, got %v", err)
	}
	var impErr *ImportError
	if !errors.As(err, &impErr) || impErr.HTTPStatus != 400 {
		t.Fatalf("expected HTTP 400 ImportError for ZipSlip, got %#v", err)
	}

	// 3. Symlink entry rejected.
	var symBuf bytes.Buffer
	zw := zip.NewWriter(&symBuf)
	hdr := &zip.FileHeader{Name: "link.txt"}
	hdr.SetMode(os.ModeSymlink | 0777)
	w, err := zw.CreateHeader(hdr)
	if err != nil {
		t.Fatal(err)
	}
	_, _ = w.Write([]byte("/etc/passwd"))
	_ = zw.Close()
	_, err = svc.CreateFromReader(ctx, CreateOptions{Filename: "symlink.zip"}, bytes.NewReader(symBuf.Bytes()))
	if !errors.Is(err, ErrZipSlip) {
		t.Fatalf("expected ErrZipSlip for symlink, got %v", err)
	}

	// 4. Zip Bomb (> 50 MiB uncompressed highly-compressible zero/space payload) rejected (HTTP 413).
	var bombBuf bytes.Buffer
	bzw := zip.NewWriter(&bombBuf)
	bw, err := bzw.Create("huge.txt")
	if err != nil {
		t.Fatal(err)
	}
	chunk := bytes.Repeat([]byte("A"), 1024*1024) // 1 MiB highly compressible
	for i := 0; i < 52; i++ {                     // 52 MiB uncompressed, compresses to ~50 KiB
		if _, err := bw.Write(chunk); err != nil {
			t.Fatal(err)
		}
	}
	if err := bzw.Close(); err != nil {
		t.Fatal(err)
	}
	_, err = svc.CreateFromReader(ctx, CreateOptions{Filename: "bomb.zip"}, bytes.NewReader(bombBuf.Bytes()))
	if !errors.Is(err, ErrZipBomb) {
		t.Fatalf("expected ErrZipBomb, got %v", err)
	}
	var bombErr *ImportError
	if !errors.As(err, &bombErr) || (bombErr.HTTPStatus != 413 && bombErr.HTTPStatus != 400) {
		t.Fatalf("expected HTTP 400/413 for ZipBomb, got %#v", err)
	}
}

func TestTextAndMarkdownFormats_MultiEncoding_IMP_GATE_01(t *testing.T) {
	svc := NewService(t.TempDir())
	ctx := context.Background()

	novel := "第一卷 潜龙在渊\n\n第一章 少年出山\n" + strings.Repeat("山风吹拂着青衫，少年一步步走向山外。", 10) + "\n\n第二章 客栈风云\n" + strings.Repeat("暮色四合，小镇客栈内人声鼎沸。", 10) + "\n"

	gbkRaw, _ := simplifiedchinese.GBK.NewEncoder().Bytes([]byte(novel))
	gb18030Raw, _ := simplifiedchinese.GB18030.NewEncoder().Bytes([]byte(novel))
	utf16LERaw := encodeUTF16(novel, binary.LittleEndian, true)

	for _, tc := range []struct {
		name string
		raw  []byte
	}{
		{"utf8.txt", []byte(novel)},
		{"gbk.txt", gbkRaw},
		{"gb18030.txt", gb18030Raw},
		{"utf16le.txt", utf16LERaw},
	} {
		t.Run(tc.name, func(t *testing.T) {
			job, err := svc.CreateFromReader(ctx, CreateOptions{Filename: tc.name}, bytes.NewReader(tc.raw))
			if err != nil {
				t.Fatalf("CreateFromReader(%s): %v", tc.name, err)
			}
			if job.Status != model.ImportStatusPreviewReady {
				t.Fatalf("got status %q, want preview_ready", job.Status)
			}
			if len(job.Chapters) != 2 {
				t.Fatalf("got %d chapters, want 2", len(job.Chapters))
			}
			if job.Chapters[0].Volume != "第一卷 潜龙在渊" || job.Chapters[0].Title != "第一章 少年出山" {
				t.Fatalf("unexpected ch0: %+v", job.Chapters[0])
			}
			_, body, err := svc.GetChapterContent(job.ID, 0)
			if err != nil {
				t.Fatal(err)
			}
			if strings.ContainsRune(body, utf8.RuneError) || !strings.Contains(body, "山风吹拂着青衫") {
				t.Fatalf("corrupted body for %s: %q", tc.name, body)
			}
		})
	}

	// Markdown with YAML Frontmatter, ## chapters, preserved ### subheadings, and ignored fenced code blocks.
	md := `---
title: 青冥录
author: 墨客
tags: [仙侠, 慢热]
premise: 少年偶得古剑，踏入修真界。
---

# 第一卷 初入青冥

## 第一章 遇剑

正文第一段。

### 场景一：古庙

` + "```" + `
# 这不是章节标题
` + "```" + `

## 第二章 试锋

正文第二段。
`
	mdJob, err := svc.CreateFromReader(ctx, CreateOptions{Filename: "novel.md"}, strings.NewReader(md))
	if err != nil {
		t.Fatalf("markdown import failed: %v", err)
	}
	if mdJob.Title != "青冥录" || mdJob.Author != "墨客" || len(mdJob.Tags) != 2 {
		t.Fatalf("unexpected frontmatter meta: title=%q author=%q tags=%v", mdJob.Title, mdJob.Author, mdJob.Tags)
	}
	if len(mdJob.Chapters) != 2 {
		t.Fatalf("got %d md chapters, want 2: %+v", len(mdJob.Chapters), mdJob.Chapters)
	}
	if mdJob.Chapters[0].Volume != "第一卷 初入青冥" || mdJob.Chapters[0].Title != "第一章 遇剑" {
		t.Fatalf("unexpected md ch0: %+v", mdJob.Chapters[0])
	}
	_, ch0Body, err := svc.GetChapterContent(mdJob.ID, 0)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(ch0Body, "### 场景一：古庙") || !strings.Contains(ch0Body, "# 这不是章节标题") {
		t.Fatalf("expected ### subheading and fenced code preserved in body: %q", ch0Body)
	}

	// Confirm staging files exist strictly under <stateDir>/.imports/<jobId>/chapters/.
	if _, err := os.Stat(filepath.Join(svc.rootDir, mdJob.ID, "job.json")); err != nil {
		t.Fatalf("expected job.json in staging dir: %v", err)
	}
}
