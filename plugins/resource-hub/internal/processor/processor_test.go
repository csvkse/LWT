package processor

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/binary"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"unicode/utf16"
)

func TestDecodeToUTF8_BOMAndUTF16(t *testing.T) {
	ctx := context.Background()

	// UTF-8 BOM
	utf8BOM := append([]byte{0xEF, 0xBB, 0xBF}, []byte("黄帝内经")...)
	res := DecodeToUTF8(ctx, utf8BOM, "")
	if res.DetectedEncoding != "utf-8-bom" || res.Text != "黄帝内经" || res.NeedsConfirm {
		t.Fatalf("unexpected utf8-bom decode: %+v", res)
	}

	// UTF-16LE BOM
	u16 := utf16.Encode([]rune("素问"))
	var buf bytes.Buffer
	buf.Write([]byte{0xFF, 0xFE})
	for _, v := range u16 {
		_ = binary.Write(&buf, binary.LittleEndian, v)
	}
	res16 := DecodeToUTF8(ctx, buf.Bytes(), "")
	if res16.DetectedEncoding != "utf-16le" || res16.Text != "素问" || res16.NeedsConfirm {
		t.Fatalf("unexpected utf16le decode: %+v", res16)
	}
}

func TestDecodeToUTF8_GBKAndNoSilentDrop(t *testing.T) {
	ctx := context.Background()

	// Invalid random binary bytes must NOT silently drop characters; must set NeedsConfirm.
	badBytes := []byte{0x80, 0xFF, 0x00, 0xFE, 0x81, 0x01}
	uncertain := DecodeToUTF8(ctx, badBytes, "")
	if !uncertain.NeedsConfirm {
		t.Fatalf("expected NeedsConfirm=true for invalid binary bytes, got %+v", uncertain)
	}

	// Real GBK bytes for "黄帝内经" (if iconv is installed in test environment).
	if _, err := exec.LookPath("iconv"); err == nil {
		// GBK encoding of "黄帝内经": BB C6 B5 DB C4 DA BE AD
		gbkBytes := []byte{0xBB, 0xC6, 0xB5, 0xDB, 0xC4, 0xDA, 0xBE, 0xAD}
		res := DecodeToUTF8(ctx, gbkBytes, "gbk")
		if res.NeedsConfirm || res.Text != "黄帝内经" {
			t.Fatalf("expected clean GBK decode to 黄帝内经, got %+v", res)
		}
	}
}

func TestExtractEPUBText(t *testing.T) {
	tmp := t.TempDir()
	epubPath := filepath.Join(tmp, "sample.epub")

	f, err := os.Create(epubPath)
	if err != nil {
		t.Fatal(err)
	}
	zw := zip.NewWriter(f)
	w, err := zw.Create("OEBPS/ch1.xhtml")
	if err != nil {
		t.Fatal(err)
	}
	_, _ = w.Write([]byte(`<?xml version="1.0" encoding="utf-8"?><html><body><h1>第一章</h1><p>昔在黄帝，生而神灵。</p><script>bad()</script></body></html>`))
	_ = zw.Close()
	_ = f.Close()

	txt, err := ExtractEPUBText(epubPath)
	if err != nil {
		t.Fatalf("ExtractEPUBText failed: %v", err)
	}
	if !strings.Contains(txt, "第一章") || !strings.Contains(txt, "昔在黄帝，生而神灵。") {
		t.Fatalf("unexpected extracted EPUB text: %q", txt)
	}
	if strings.Contains(txt, "bad()") {
		t.Fatalf("script content must be stripped from EPUB text: %q", txt)
	}
}
