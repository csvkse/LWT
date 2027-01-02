package importer

import (
	"bytes"
	"encoding/binary"
	"errors"
	"strings"
	"testing"
	"unicode/utf16"
	"unicode/utf8"

	"golang.org/x/text/encoding/simplifiedchinese"
	"golang.org/x/text/encoding/traditionalchinese"
)

func encodeUTF16(s string, order binary.ByteOrder, withBOM bool) []byte {
	u16 := utf16.Encode([]rune(s))
	out := make([]byte, 0, len(u16)*2+2)
	if withBOM {
		if order == binary.LittleEndian {
			out = append(out, 0xFF, 0xFE)
		} else {
			out = append(out, 0xFE, 0xFF)
		}
	}
	var buf [2]byte
	for _, u := range u16 {
		order.PutUint16(buf[:], u)
		out = append(out, buf[:]...)
	}
	return out
}

func TestDetectAndStreamEncodings_IMP_GATE_01(t *testing.T) {
	zhText := "第一章 初入江湖\n\n夜风微凉，少年立于青石桥头，目光望向远方灯火。\n他深吸一口气，迈出了离开山村的第一步。\n"
	tradText := "第一章 測試繁體\n\n夜風微涼，少年立於青石橋頭，目光望向遠方燈火，心中暗自發誓必將重振家門。\n這是一段繁體中文小說正文，包含常見標點符號與詞彙。\n"
	gb18030FourByte := "第一章 生僻字\n\n古碑上刻着一个奇字：𠮷，在夜色中泛着微光。\n"

	gbkBytes, err := simplifiedchinese.GBK.NewEncoder().Bytes([]byte(zhText))
	if err != nil {
		t.Fatalf("encode gbk: %v", err)
	}
	gb18030Bytes, err := simplifiedchinese.GB18030.NewEncoder().Bytes([]byte(gb18030FourByte))
	if err != nil {
		t.Fatalf("encode gb18030: %v", err)
	}
	big5Bytes, err := traditionalchinese.Big5.NewEncoder().Bytes([]byte(tradText))
	if err != nil {
		t.Fatalf("encode big5: %v", err)
	}

	cases := []struct {
		name        string
		raw         []byte
		declared    string
		wantEnc     string
		wantContent string
	}{
		{"UTF-8", []byte(zhText), "", "utf-8", zhText},
		{"UTF-8 BOM", append([]byte{0xEF, 0xBB, 0xBF}, []byte(zhText)...), "", "utf-8-bom", zhText},
		{"UTF-16LE BOM", encodeUTF16(zhText, binary.LittleEndian, true), "", "utf-16le", zhText},
		{"UTF-16BE BOM", encodeUTF16(zhText, binary.BigEndian, true), "", "utf-16be", zhText},
		{"GBK auto", gbkBytes, "", "gb18030", zhText},
		{"GBK explicit", gbkBytes, "gbk", "gbk", zhText},
		{"GB18030 4-byte", gb18030Bytes, "", "gb18030", gb18030FourByte},
		{"Big5 auto", big5Bytes, "", "big5", tradText},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			det, err := DetectEncodingFromReadSeeker(bytes.NewReader(tc.raw), tc.declared)
			if err != nil {
				t.Fatalf("DetectEncodingFromReadSeeker error: %v", err)
			}
			if det.NeedsConfirm {
				t.Fatalf("unexpected NeedsConfirm=true for %s (got enc=%s conf=%s)", tc.name, det.Encoding, det.Confidence)
			}
			if det.Encoding != tc.wantEnc {
				t.Fatalf("got encoding %q, want %q", det.Encoding, tc.wantEnc)
			}

			var lines []string
			if err := StreamDecodedLines(bytes.NewReader(tc.raw), det, func(line string) error {
				lines = append(lines, line)
				return nil
			}); err != nil {
				t.Fatalf("StreamDecodedLines error: %v", err)
			}
			got := strings.Join(lines, "\n") + "\n"
			if strings.ContainsRune(got, utf8.RuneError) {
				t.Fatalf("decoded output contains replacement char U+FFFD")
			}
			if got != tc.wantContent {
				t.Fatalf("decoded mismatch:\ngot:  %q\nwant: %q", got, tc.wantContent)
			}
		})
	}
}

func TestDetectEncoding_64KiBBoundaryTruncation(t *testing.T) {
	// Construct a UTF-8 file where a 3-byte Chinese rune straddles the 64 KiB boundary.
	pad := strings.Repeat("a", EncodingSampleSize-1) // byte 65535 is first byte of 3-byte rune '中'
	fullUTF8 := pad + "中文字幕结束\n"
	det, err := DetectEncodingFromReadSeeker(bytes.NewReader([]byte(fullUTF8)), "")
	if err != nil {
		t.Fatalf("utf8 boundary detect failed: %v", err)
	}
	if det.Encoding != "utf-8" || det.NeedsConfirm {
		t.Fatalf("utf8 boundary got %+v, want utf-8 confirmed", det)
	}

	// Construct a GB18030 file where a 2-byte GBK char straddles the 64 KiB boundary.
	gbkChar, err := simplifiedchinese.GB18030.NewEncoder().Bytes([]byte("江湖"))
	if err != nil {
		t.Fatal(err)
	}
	gbkPrefix, err := simplifiedchinese.GB18030.NewEncoder().Bytes([]byte("第一章 边界测试\n"))
	if err != nil {
		t.Fatal(err)
	}
	fillLen := EncodingSampleSize - len(gbkPrefix) - 1
	gbkFull := append(append(gbkPrefix, bytes.Repeat([]byte("x"), fillLen)...), gbkChar...)
	detGB, err := DetectEncodingFromReadSeeker(bytes.NewReader(gbkFull), "")
	if err != nil {
		t.Fatalf("gbk boundary detect failed: %v", err)
	}
	if detGB.Encoding != "gb18030" || detGB.NeedsConfirm {
		t.Fatalf("gbk boundary got %+v, want gb18030 confirmed", detGB)
	}
}

func TestDetectEncoding_MixedOrCorruptNeedsConfirmAndRejectsBinary(t *testing.T) {
	// 1. Mixed UTF-8 + GBK lines -> uncertain / NeedsConfirm (no silent corruption).
	gbkLine, err := simplifiedchinese.GBK.NewEncoder().Bytes([]byte("第二章 乱码混合测试正文内容\n"))
	if err != nil {
		t.Fatal(err)
	}
	mixed := append([]byte("第一章 正常中文标题与正文内容\n"), gbkLine...)
	det, err := DetectEncodingFromReadSeeker(bytes.NewReader(mixed), "")
	if err != nil {
		t.Fatalf("mixed detect returned unexpected error: %v", err)
	}
	if !det.NeedsConfirm || det.Confidence != "uncertain" {
		t.Fatalf("expected NeedsConfirm=true & uncertain for mixed encoding, got %+v", det)
	}
	if len(det.Previews) == 0 {
		t.Fatalf("expected multi-encoding previews when NeedsConfirm=true")
	}

	// 2. Invalid byte sequences (0x80 / 0xFF) -> NeedsConfirm.
	garbled := []byte{0xFF, 0x80, 0xFE, 0x80, 0xC0, 0xAF, '\n'}
	det2, err := DetectEncodingFromReadSeeker(bytes.NewReader(garbled), "")
	if err != nil {
		t.Fatalf("garbled detect returned unexpected error: %v", err)
	}
	if !det2.NeedsConfirm {
		t.Fatalf("expected NeedsConfirm=true for garbled bytes, got %+v", det2)
	}

	// 3. Binary file with NUL bytes -> ErrBinaryFile.
	bin := []byte("hello\x00world\x00binary")
	_, err = DetectEncodingFromReadSeeker(bytes.NewReader(bin), "")
	if !errors.Is(err, ErrBinaryFile) {
		t.Fatalf("expected ErrBinaryFile, got %v", err)
	}

	// 4. Streaming corruption past 64 KiB sample window -> ErrEncodingConfirm.
	validHead := bytes.Repeat([]byte("a"), EncodingSampleSize+10)
	corruptTail := append(validHead, []byte("\n\xFF\xFE\x80\n")...)
	det3, err := DetectEncodingFromReadSeeker(bytes.NewReader(corruptTail), "")
	if err != nil || det3.NeedsConfirm {
		t.Fatalf("expected initial 64KiB head to look utf-8, got det=%+v err=%v", det3, err)
	}
	err = StreamDecodedLines(bytes.NewReader(corruptTail), det3, func(string) error { return nil })
	if !errors.Is(err, ErrEncodingConfirm) {
		t.Fatalf("expected ErrEncodingConfirm on invalid tail bytes, got %v", err)
	}
}
