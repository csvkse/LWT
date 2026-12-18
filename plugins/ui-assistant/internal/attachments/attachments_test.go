package attachments

import (
	"archive/zip"
	"bytes"
	"encoding/base64"
	"strings"
	"testing"
	"time"
)

func tinyPNG() []byte {
	// PNG signature + IHDR chunk header with 32x16 dimensions.
	b := []byte{0x89, 'P', 'N', 'G', 0x0D, 0x0A, 0x1A, 0x0A, 0, 0, 0, 13, 'I', 'H', 'D', 'R',
		0, 0, 0, 32, 0, 0, 0, 16}
	return append(b, make([]byte, 16)...)
}

func tinyJPEG() []byte { return []byte{0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, 'J', 'F', 'I', 'F'} }
func tinyWebP() []byte {
	b := make([]byte, 30)
	copy(b[0:4], "RIFF")
	copy(b[8:12], "WEBP")
	copy(b[12:16], "VP8X")
	b[24], b[25], b[26] = 0x3F, 0x00, 0x00
	b[27], b[28], b[29] = 0x1F, 0x00, 0x00
	return b
}
func tinyGIF() []byte {
	return []byte{'G', 'I', 'F', '8', '9', 'a', 0x0A, 0x00, 0x08, 0x00, 0, 0, 0, 0}
}

func TestImageMagicValidation(t *testing.T) {
	cases := []struct {
		name string
		data []byte
		want string
	}{
		{"a.png", tinyPNG(), "image/png"},
		{"a.jpg", tinyJPEG(), "image/jpeg"},
		{"a.webp", tinyWebP(), "image/webp"},
		{"a.gif", tinyGIF(), "image/gif"},
	}
	for _, tc := range cases {
		mime, err := ValidateImage(tc.name, tc.want, tc.data)
		if err != nil || mime != tc.want {
			t.Fatalf("%s: mime=%q err=%v", tc.name, mime, err)
		}
	}
	if w, h := ImageDimensions("image/png", tinyPNG()); w != 32 || h != 16 {
		t.Fatalf("png dims = %dx%d", w, h)
	}
	// PNG magic + declared jpeg must be rejected.
	if _, err := ValidateImage("a.jpg", "image/jpeg", tinyPNG()); err == nil {
		t.Fatal("expected magic mismatch for PNG bytes declared as JPEG")
	}
	if _, err := ValidateImage("a.png", "image/jpeg", tinyPNG()); err == nil {
		t.Fatal("expected ext mime mismatch rejection")
	}
	// SVG and unknown binaries are rejected.
	svg := []byte(`<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>`)
	if _, err := ValidateImage("x.svg", "image/svg+xml", svg); err == nil {
		t.Fatal("expected SVG rejection")
	}
	if _, err := ValidateImage("x.svg", "", svg); err == nil {
		t.Fatal("expected SVG rejection without mime")
	}
	if _, err := ValidateImage("x.svg", "image/png", svg); err == nil {
		t.Fatal("expected SVG disguised as png rejection")
	}
	if _, err := ValidateImage("x.png", "image/png", []byte{1, 2, 3, 4, 5, 6, 7, 8}); err == nil {
		t.Fatal("expected unknown binary rejection")
	}
}

func TestParseDataURLStrict(t *testing.T) {
	png := tinyPNG()
	good := "data:image/png;base64," + base64.StdEncoding.EncodeToString(png)
	mime, data, err := ParseDataURL(good)
	if err != nil || mime != "image/png" || !bytes.Equal(data, png) {
		t.Fatalf("good data url: mime=%q err=%v", mime, err)
	}
	bad := []string{
		"http://example.com/a.png",
		"https://example.com/a.png",
		"file:///etc/passwd",
		"/relative/path.png",
		"data:image/svg+xml;base64," + base64.StdEncoding.EncodeToString([]byte("<svg/>")),
		"data:image/png;base64,!!!not-base64!!!",
		"data:image/jpeg;base64," + base64.StdEncoding.EncodeToString(png),
		"data:text/plain;base64,aGk=",
	}
	for _, raw := range bad {
		if _, _, err := ParseDataURL(raw); err == nil {
			t.Fatalf("expected rejection for %q", raw)
		}
	}
}

func TestRedactTextBlocksSecrets(t *testing.T) {
	key := "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END RSA PRIVATE KEY-----"
	in := "Authorization: Bearer abcdefghijklmnop\n" + key + "\nAKIAABCDEFGHIJKLMNOP\npassword=hunter2\n"
	out := RedactText(in)
	for _, secret := range []string{"MIIEowIBAAKCAQEA", "abcdefghijklmnop", "AKIAABCDEFGHIJKLMNOP", "hunter2"} {
		if strings.Contains(out, secret) {
			t.Fatalf("secret %q leaked in %q", secret, out)
		}
	}
	if !strings.Contains(out, "[REDACTED PRIVATE KEY]") {
		t.Fatalf("missing private key placeholder: %q", out)
	}
	// Unclosed private key marker must redact the remainder.
	out = RedactText("x\n-----BEGIN OPENSSH PRIVATE KEY-----\nAAAAB3NzaC1yc2E")
	if strings.Contains(out, "AAAAB3NzaC1yc2E") {
		t.Fatalf("unclosed private key leaked: %q", out)
	}
}

func TestProcessTextTruncatesAndRejectsBinary(t *testing.T) {
	long := strings.Repeat("a", MaxModelTextBytes*2)
	out, truncated, err := ProcessTextInput([]byte(long), false)
	if err != nil || !truncated || len(out) > MaxModelTextBytes {
		t.Fatalf("truncate: len=%d truncated=%v err=%v", len(out), truncated, err)
	}
	if _, _, err := ProcessTextInput([]byte("bin\x00ary"), false); err == nil {
		t.Fatal("expected NUL byte rejection")
	}
	if _, _, err := ProcessTextInput(bytes.Repeat([]byte{0xFF}, 100), false); err == nil {
		t.Fatal("expected invalid UTF-8 rejection")
	}
}

func TestDocxExtractionZeroDependency(t *testing.T) {
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	w, err := zw.Create("word/document.xml")
	if err != nil {
		t.Fatal(err)
	}
	_, _ = w.Write([]byte(`<?xml version="1.0" encoding="UTF-8"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>
<w:p><w:r><w:t>Hello </w:t></w:r><w:r><w:t>LWT</w:t></w:r></w:p>
<w:p><w:r><w:t>error: token=supersecretvalue</w:t></w:r></w:p>
</w:body></w:document>`))
	if err := zw.Close(); err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	st := NewStore(dir, time.Hour)
	meta, err := st.Put("s_test", "report.docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document", buf.Bytes())
	if err != nil {
		t.Fatalf("Put docx: %v", err)
	}
	if meta.Kind != "text" || !meta.Truncated && meta.Mime == "" {
		t.Fatalf("meta = %+v", meta)
	}
	_, data, err := st.Get("s_test", meta.ID)
	if err != nil {
		t.Fatalf("Get: %v", err)
	}
	text := string(data)
	if !strings.Contains(text, "Hello LWT") {
		t.Fatalf("docx text missing body: %q", text)
	}
	if strings.Contains(text, "supersecretvalue") {
		t.Fatalf("docx secret leaked: %q", text)
	}
}

func TestPDFFallbackExtraction(t *testing.T) {
	dir := t.TempDir()
	st := NewStore(dir, time.Hour)
	pdf := []byte("%PDF-1.4\n1 0 obj\n<<>>\nendobj\n")
	meta, err := st.Put("s_test", "doc.pdf", "application/pdf", pdf)
	if err != nil {
		t.Fatalf("Put pdf: %v", err)
	}
	_, data, err := st.Get("s_test", meta.ID)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(data), "PDF 附件") {
		t.Fatalf("expected safe PDF fallback note, got %q", data)
	}
}

func TestStoreLifecycleTTLAndPaths(t *testing.T) {
	st := NewStore(t.TempDir(), time.Hour)
	now := time.Now().UTC()
	st.SetClock(func() time.Time { return now })

	meta, err := st.Put("s_abc", "../../evil.log", "text/plain", []byte("hello Bearer secretvalue123"))
	if err != nil {
		t.Fatalf("Put text: %v", err)
	}
	if !ValidateAttID(meta.ID) || meta.PreviewURL == "" || meta.Kind != "text" {
		t.Fatalf("meta = %+v", meta)
	}
	if meta.Name != "evil.log" {
		t.Fatalf("sanitized name = %q", meta.Name)
	}
	_, data, err := st.Get("s_abc", meta.ID)
	if err != nil {
		t.Fatalf("Get: %v", err)
	}
	if strings.Contains(string(data), "secretvalue123") {
		t.Fatalf("stored text not redacted: %q", data)
	}
	// Cross-session access must not resolve.
	if _, _, err := st.Get("s_other", meta.ID); err == nil {
		t.Fatal("expected cross-session attachment lookup to fail")
	}
	// Path traversal is rejected.
	if _, _, err := st.Get("s_abc", "../../etc/passwd"); err == nil {
		t.Fatal("expected traversal rejection")
	}
	if _, err := st.Put("../outside", "a.log", "text/plain", []byte("x")); err == nil {
		t.Fatal("expected invalid session id rejection")
	}
	// TTL expiry removes the attachment.
	st.SetClock(func() time.Time { return now.Add(2 * time.Hour) })
	if _, _, err := st.Get("s_abc", meta.ID); err == nil {
		t.Fatal("expected expired attachment to be unavailable")
	}
	// Reap removes expired files and empty session dirs.
	meta2, err := st.Put("s_reap", "a.log", "text/plain", []byte("data"))
	if err != nil {
		t.Fatal(err)
	}
	if removed := st.ReapExpired(now.Add(3 * time.Hour)); removed != 1 {
		t.Fatalf("reaped = %d, want 1", removed)
	}
	if _, _, err := st.Get("s_reap", meta2.ID); err == nil {
		t.Fatal("expected reaped attachment to be gone")
	}
	// PurgeSession clears a whole session directory.
	meta3, err := st.Put("s_purge", "a.log", "text/plain", []byte("data"))
	if err != nil {
		t.Fatal(err)
	}
	if err := st.PurgeSession("s_purge"); err != nil {
		t.Fatal(err)
	}
	if _, _, err := st.Get("s_purge", meta3.ID); err == nil {
		t.Fatal("expected purged attachments to be gone")
	}
	// Image upload: magic checked and raw bytes preserved.
	img, err := st.Put("s_img", "shot.png", "image/png", tinyPNG())
	if err != nil {
		t.Fatalf("Put image: %v", err)
	}
	if img.Kind != "image" || img.Mime != "image/png" || img.Width != 32 || img.Height != 16 {
		t.Fatalf("image meta = %+v", img)
	}
	_, raw, err := st.Get("s_img", img.ID)
	if err != nil || !bytes.Equal(raw, tinyPNG()) {
		t.Fatalf("image bytes mismatch: err=%v", err)
	}
	// Delete is idempotent.
	if err := st.Delete("s_img", img.ID); err != nil {
		t.Fatal(err)
	}
	if err := st.Delete("s_img", img.ID); err != nil {
		t.Fatal(err)
	}
}

func TestStoreRejectsUnsupportedAndOversized(t *testing.T) {
	st := NewStore(t.TempDir(), time.Hour)
	if _, err := st.Put("s_a", "x.exe", "application/octet-stream", []byte("MZ...")); err == nil {
		t.Fatal("expected unsupported extension rejection")
	}
	if _, err := st.Put("s_a", "x.png", "image/png", []byte{1, 2, 3}); err == nil {
		t.Fatal("expected unknown binary rejection")
	}
	big := make([]byte, MaxUploadBytes+1)
	if _, err := st.Put("s_a", "big.log", "text/plain", big); err == nil {
		t.Fatal("expected oversized rejection")
	}
}
