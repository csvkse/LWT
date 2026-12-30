package processor

import (
	"bytes"
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"golang.org/x/text/encoding/simplifiedchinese"
	"golang.org/x/text/encoding/traditionalchinese"
)

func TestPureGoChineseEncodingsAndTruncatedPreview(t *testing.T) {
	ctx := context.Background()

	// GB18030 / GBK pure-Go decode without iconv.
	gbkBytes, err := simplifiedchinese.GBK.NewEncoder().Bytes([]byte("黄帝内经素问第一章"))
	if err != nil {
		t.Fatal(err)
	}
	res := DecodeToUTF8(ctx, gbkBytes, "")
	if res.NeedsConfirm || res.Text != "黄帝内经素问第一章" {
		t.Fatalf("expected pure-Go GBK decode, got %+v", res)
	}

	// Big5 pure-Go decode without iconv.
	big5Bytes, err := traditionalchinese.Big5.NewEncoder().Bytes([]byte("黃帝內經素問"))
	if err != nil {
		t.Fatal(err)
	}
	resBig5 := DecodeToUTF8(ctx, big5Bytes, "big5")
	if resBig5.NeedsConfirm || resBig5.Text != "黃帝內經素問" {
		t.Fatalf("expected pure-Go Big5 decode, got %+v", resBig5)
	}

	// Truncated Chinese UTF-8 preview (cut mid-character at 16 KiB boundary).
	utf8Text := strings.Repeat("黄帝内经素问上古天真论", 600) // > 16 KiB
	raw := []byte(utf8Text)
	// Cut at a boundary that splits a 3-byte Chinese UTF-8 char.
	cut := 16384
	for cut < len(raw) && (raw[cut]&0xC0) != 0x80 {
		cut--
	}
	sliced := raw[:cut]
	trimmed := TrimTruncatedTrailingBytes(sliced, "utf-8")
	dec := DecodeToUTF8(ctx, trimmed, "utf-8")
	if dec.NeedsConfirm || dec.DetectedEncoding != "utf-8" || !strings.HasPrefix(dec.Text, "黄帝内经素问") {
		t.Fatalf("expected clean UTF-8 decode after trimming split trailing rune, got %+v", dec)
	}
}

func TestOpenCCScriptConversion(t *testing.T) {
	trad, err := ConvertScript("黄帝内经与计算机软件", "s2t")
	if err != nil {
		t.Fatalf("s2t failed: %v", err)
	}
	if !strings.Contains(trad, "黃帝內經") {
		t.Fatalf("expected traditional Chinese output, got %q", trad)
	}

	simp, err := ConvertScript(trad, "t2s")
	if err != nil {
		t.Fatalf("t2s failed: %v", err)
	}
	if !strings.Contains(simp, "黄帝内经") {
		t.Fatalf("expected simplified Chinese round-trip, got %q", simp)
	}

	if _, err := ConvertScript("测试", "invalid-mode"); err == nil {
		t.Fatalf("expected error for invalid OpenCC mode")
	}
}

func TestExtractPDFTextLayerAndNoTextLayer(t *testing.T) {
	dir := t.TempDir()
	pdfPath := filepath.Join(dir, "sample.pdf")
	if err := os.WriteFile(pdfPath, buildMinimalPDF("Hello Resource Hub PDF"), 0o640); err != nil {
		t.Fatal(err)
	}

	text, err := ExtractPDFText(pdfPath)
	if err != nil {
		t.Fatalf("ExtractPDFText failed: %v", err)
	}
	if !strings.Contains(text, "Hello Resource Hub PDF") {
		t.Fatalf("expected extracted PDF text, got %q", text)
	}

	// Empty text layer PDF (e.g. scanned image only) should return PDF_NO_TEXT_LAYER.
	emptyPDF := filepath.Join(dir, "empty.pdf")
	if err := os.WriteFile(emptyPDF, buildMinimalPDF(""), 0o640); err != nil {
		t.Fatal(err)
	}
	if _, err := ExtractPDFText(emptyPDF); err == nil {
		t.Fatalf("expected error for PDF without text layer")
	}
}

// buildMinimalPDF builds a valid single-page PDF 1.4 document with an embedded text stream.
func buildMinimalPDF(text string) []byte {
	var buf bytes.Buffer
	buf.WriteString("%PDF-1.4\n")
	offsets := make([]int, 0, 6)
	writeObj := func(obj string) {
		offsets = append(offsets, buf.Len())
		buf.WriteString(obj)
	}

	writeObj("1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n")
	writeObj("2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n")
	writeObj("3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>\nendobj\n")

	stream := ""
	if text != "" {
		stream = fmt.Sprintf("BT /F1 12 Tf 72 720 Td (%s) Tj ET\n", text)
	}
	writeObj(fmt.Sprintf("4 0 obj\n<< /Length %d >>\nstream\n%sendstream\nendobj\n", len(stream), stream))
	writeObj("5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n")

	xrefOffset := buf.Len()
	buf.WriteString(fmt.Sprintf("xref\n0 %d\n", len(offsets)+1))
	buf.WriteString("0000000000 65535 f \n")
	for _, off := range offsets {
		buf.WriteString(fmt.Sprintf("%010d 00000 n \n", off))
	}
	buf.WriteString(fmt.Sprintf("trailer\n<< /Size %d /Root 1 0 R >>\nstartxref\n%d\n%%%%EOF\n", len(offsets)+1, xrefOffset))
	return buf.Bytes()
}
