// Package attachments implements zero-dependency attachment validation, text
// extraction, secret redaction and per-session disk storage with TTL.
//
// Security invariants:
//   - Images are accepted only when their magic bytes match PNG/JPEG/WebP/GIF.
//     SVG and unknown binaries are always rejected; remote URLs are never fetched.
//   - Text attachments always pass policy.RedactString plus private-key/cloud-key
//     block redaction and are truncated to 32 KiB before reaching the model.
//   - Stored file names use high-entropy IDs validated against a strict pattern,
//     preventing path traversal; directories are 0700 and files 0600.
package attachments

import (
	"archive/zip"
	"bytes"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"encoding/xml"
	"errors"
	"io"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"

	"linuxwebtool.local/ui-assistant/internal/policy"
)

const (
	// MaxUploadBytes is the per-file hard limit (8 MiB).
	MaxUploadBytes = 8 << 20
	// MaxPerMessage bounds attachments accepted in one user message.
	MaxPerMessage = 4
	// MaxSessionBytes bounds total stored bytes per session (50 MiB).
	MaxSessionBytes = 50 << 20
	// MaxModelTextBytes bounds a single text attachment sent to the model (32 KiB).
	MaxModelTextBytes = 32 * 1024
	// MaxRawTextBytes bounds raw text inspected before redaction (256 KiB).
	MaxRawTextBytes = 256 * 1024
	// DefaultTTL is the default attachment lifetime (24h).
	DefaultTTL = 24 * time.Hour
	// ImageTokenBudget is the fixed token estimate per image attachment.
	ImageTokenBudget = 1000

	CodeUnsupported   = "ATTACHMENT_UNSUPPORTED"
	CodeTooLarge      = "ATTACHMENT_TOO_LARGE"
	CodeLimit         = "ATTACHMENT_LIMIT"
	CodeMagicMismatch = "ATTACHMENT_MAGIC_MISMATCH"
	CodeForbidden     = "ATTACHMENT_FORBIDDEN"
	CodeNotFound      = "ATTACHMENT_NOT_FOUND"
	CodeInvalidID     = "ATTACHMENT_INVALID_ID"
)

// Error is a coded attachment failure with its HTTP status.
type Error struct {
	Status  int
	Code    string
	Message string
}

func (e *Error) Error() string { return e.Code + ": " + e.Message }

func errf(status int, code, msg string) *Error {
	return &Error{Status: status, Code: code, Message: msg}
}

// ErrNotFound is returned for missing, expired or cross-session attachments.
var ErrNotFound = errf(404, CodeNotFound, "attachment not found or expired")

// Meta is the persisted attachment metadata (never contains raw content).
type Meta struct {
	ID              string `json:"id"`
	Kind            string `json:"kind"`
	Name            string `json:"name"`
	Mime            string `json:"mime"`
	Size            int    `json:"size"`
	Width           int    `json:"width,omitempty"`
	Height          int    `json:"height,omitempty"`
	SHA256          string `json:"sha256,omitempty"`
	CreatedAt       string `json:"createdAt"`
	ExpiresAt       string `json:"expiresAt"`
	PreviewURL      string `json:"previewUrl,omitempty"`
	Truncated       bool   `json:"truncated,omitempty"`
	StoredExtracted bool   `json:"-"`
}

var (
	attIDPattern     = regexp.MustCompile(`^att_[a-f0-9]{16,64}$`)
	sessionIDPattern = regexp.MustCompile(`^[A-Za-z0-9_-]{1,100}$`)

	imageExts = map[string]string{
		".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
		".webp": "image/webp", ".gif": "image/gif",
	}
	allowedImageMimes = map[string]bool{
		"image/png": true, "image/jpeg": true, "image/webp": true, "image/gif": true,
	}
	textExts = map[string]bool{
		".txt": true, ".log": true, ".md": true, ".json": true, ".yaml": true, ".yml": true,
		".toml": true, ".ini": true, ".conf": true, ".sh": true, ".ps1": true, ".js": true,
		".ts": true, ".cs": true, ".go": true, ".py": true, ".css": true, ".html": true,
		".csv": true, ".xml": true,
	}
)

// DetectImageMime returns the MIME type derived from magic bytes, or "".
func DetectImageMime(data []byte) string {
	switch {
	case len(data) >= 8 && bytes.Equal(data[:8], []byte{0x89, 'P', 'N', 'G', 0x0D, 0x0A, 0x1A, 0x0A}):
		return "image/png"
	case len(data) >= 3 && data[0] == 0xFF && data[1] == 0xD8 && data[2] == 0xFF:
		return "image/jpeg"
	case len(data) >= 12 && bytes.Equal(data[:4], []byte("RIFF")) && bytes.Equal(data[8:12], []byte("WEBP")):
		return "image/webp"
	case len(data) >= 6 && (bytes.Equal(data[:6], []byte("GIF87a")) || bytes.Equal(data[:6], []byte("GIF89a"))):
		return "image/gif"
	default:
		return ""
	}
}

func looksLikeSVG(data []byte) bool {
	head := bytes.TrimSpace(data)
	if len(head) > 4096 {
		head = head[:4096]
	}
	low := strings.ToLower(string(head))
	return strings.Contains(low, "<svg") || (strings.Contains(low, "<?xml") && strings.Contains(low, "<svg"))
}

// ImageDimensions extracts width/height for whitelisted formats (best effort).
func ImageDimensions(mime string, data []byte) (int, int) {
	switch mime {
	case "image/png":
		if len(data) >= 24 && bytes.Equal(data[12:16], []byte("IHDR")) {
			return int(binary.BigEndian.Uint32(data[16:20])), int(binary.BigEndian.Uint32(data[20:24]))
		}
	case "image/gif":
		if len(data) >= 10 {
			return int(binary.LittleEndian.Uint16(data[6:8])), int(binary.LittleEndian.Uint16(data[8:10]))
		}
	case "image/jpeg":
		i := 2
		for i+9 < len(data) {
			if data[i] != 0xFF {
				i++
				continue
			}
			marker := data[i+1]
			if marker == 0xFF {
				i++
				continue
			}
			if marker == 0xD8 || marker == 0xD9 || (marker >= 0xD0 && marker <= 0xD7) {
				i += 2
				continue
			}
			if i+3 >= len(data) {
				break
			}
			segLen := int(binary.BigEndian.Uint16(data[i+2 : i+4]))
			if segLen < 2 {
				break
			}
			if (marker >= 0xC0 && marker <= 0xC3) || (marker >= 0xC5 && marker <= 0xC7) || (marker >= 0xC9 && marker <= 0xCB) || (marker >= 0xCD && marker <= 0xCF) {
				if i+8 < len(data) {
					h := int(binary.BigEndian.Uint16(data[i+5 : i+7]))
					w := int(binary.BigEndian.Uint16(data[i+7 : i+9]))
					return w, h
				}
			}
			i += 2 + segLen
		}
	case "image/webp":
		if len(data) >= 30 && bytes.Equal(data[12:16], []byte("VP8X")) {
			w := 1 + int(data[24]) | int(data[25])<<8 | int(data[26])<<16
			h := 1 + int(data[27]) | int(data[28])<<8 | int(data[29])<<16
			return w, h
		}
		if len(data) >= 30 && bytes.Equal(data[12:16], []byte("VP8 ")) {
			w := int(binary.LittleEndian.Uint16(data[26:28])) & 0x3FFF
			h := int(binary.LittleEndian.Uint16(data[28:30])) & 0x3FFF
			return w, h
		}
	}
	return 0, 0
}

// ParseDataURL strictly parses a base64 image data URL. Remote URLs, file URLs,
// relative URLs, SVG and any non-whitelisted MIME are rejected.
func ParseDataURL(raw string) (mime string, data []byte, err error) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return "", nil, errf(400, CodeUnsupported, "empty image data")
	}
	if !strings.HasPrefix(s, "data:") {
		return "", nil, errf(400, CodeForbidden, "only base64 data URLs are accepted; remote URLs are forbidden")
	}
	comma := strings.IndexByte(s, ',')
	if comma < 0 {
		return "", nil, errf(400, CodeUnsupported, "malformed data URL")
	}
	header := strings.ToLower(s[5:comma])
	payload := strings.TrimSpace(s[comma+1:])
	if !strings.HasSuffix(header, ";base64") {
		return "", nil, errf(400, CodeForbidden, "data URL must be base64 encoded")
	}
	declared := strings.TrimSuffix(header, ";base64")
	if strings.Contains(declared, "svg") || declared == "image/svg+xml" {
		return "", nil, errf(400, CodeForbidden, "SVG images are forbidden")
	}
	if !allowedImageMimes[declared] {
		return "", nil, errf(400, CodeUnsupported, "unsupported image MIME type")
	}
	if len(payload) > base64.StdEncoding.EncodedLen(MaxUploadBytes)+4 {
		return "", nil, errf(413, CodeTooLarge, "image exceeds 8 MiB limit")
	}
	decoded, derr := base64.StdEncoding.DecodeString(payload)
	if derr != nil {
		return "", nil, errf(400, CodeMagicMismatch, "invalid base64 image data")
	}
	if len(decoded) > MaxUploadBytes {
		return "", nil, errf(413, CodeTooLarge, "image exceeds 8 MiB limit")
	}
	detected := DetectImageMime(decoded)
	if detected == "" {
		if looksLikeSVG(decoded) {
			return "", nil, errf(400, CodeForbidden, "SVG images are forbidden")
		}
		return "", nil, errf(400, CodeMagicMismatch, "image magic bytes are not an allowed format")
	}
	if detected != declared {
		return "", nil, errf(400, CodeMagicMismatch, "declared image MIME does not match magic bytes")
	}
	return detected, decoded, nil
}

// ValidateImage checks a raw image upload against declared MIME and extension.
func ValidateImage(name, declaredMime string, data []byte) (string, error) {
	declared := strings.ToLower(strings.TrimSpace(declaredMime))
	if idx := strings.IndexByte(declared, ';'); idx >= 0 {
		declared = strings.TrimSpace(declared[:idx])
	}
	if strings.Contains(declared, "svg") {
		return "", errf(400, CodeForbidden, "SVG images are forbidden")
	}
	if len(data) == 0 {
		return "", errf(400, CodeUnsupported, "attachment is empty")
	}
	if len(data) > MaxUploadBytes {
		return "", errf(413, CodeTooLarge, "attachment exceeds 8 MiB limit")
	}
	detected := DetectImageMime(data)
	if detected == "" {
		if looksLikeSVG(data) {
			return "", errf(400, CodeForbidden, "SVG images are forbidden")
		}
		return "", errf(400, CodeMagicMismatch, "image magic bytes are not an allowed format")
	}
	if declared != "" && declared != "application/octet-stream" && declared != detected {
		return "", errf(400, CodeMagicMismatch, "declared image MIME does not match magic bytes")
	}
	ext := strings.ToLower(path.Ext(sanitizeName(name)))
	if ext != "" {
		if extMime, ok := imageExts[ext]; ok && extMime != detected {
			return "", errf(400, CodeMagicMismatch, "file extension does not match image magic bytes")
		}
	}
	return detected, nil
}

var (
	rePrivateKeyBlock = regexp.MustCompile(`(?s)-----BEGIN [A-Z0-9 ]*PRIVATE KEY[ A-Z0-9]*-----.*?(?:-----END [A-Z0-9 ]*PRIVATE KEY[ A-Z0-9]*-----|$)`)
	reCloudKey        = regexp.MustCompile(`\b(?:AKIA[0-9A-Z]{16}|gh[pousr]_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{10,})\b`)
)

// RedactText forcibly redacts private key blocks, cloud keys and policy secrets.
func RedactText(s string) string {
	if s == "" {
		return s
	}
	s = rePrivateKeyBlock.ReplaceAllString(s, "[REDACTED PRIVATE KEY]")
	s = policy.RedactString(s)
	s = reCloudKey.ReplaceAllString(s, "[REDACTED]")
	return s
}

// ProcessTextInput validates raw text-like bytes and returns redacted, bounded
// text plus whether truncation occurred.
func ProcessTextInput(raw []byte, truncatedIn bool) (string, bool, error) {
	if len(raw) == 0 {
		return "", truncatedIn, nil
	}
	if len(raw) > MaxRawTextBytes {
		raw = raw[:MaxRawTextBytes]
		truncatedIn = true
	}
	if bytes.IndexByte(raw, 0) >= 0 {
		return "", false, errf(400, CodeUnsupported, "text attachment contains NUL bytes")
	}
	invalid, control := 0, 0
	for i := 0; i < len(raw); {
		r, size := utf8.DecodeRune(raw[i:])
		if r == utf8.RuneError && size == 1 {
			invalid++
			i++
			continue
		}
		if r < 0x20 && r != '\n' && r != '\r' && r != '\t' {
			control++
		}
		i += size
	}
	if invalid*10 > len(raw) || control*20 > len(raw) {
		return "", false, errf(400, CodeUnsupported, "text attachment looks binary")
	}
	safe := RedactText(string(raw))
	clipped, truncated := policy.TruncateString(safe, MaxModelTextBytes)
	return clipped, truncatedIn || truncated, nil
}

func sanitizeName(name string) string {
	s := strings.ReplaceAll(strings.TrimSpace(name), "\\", "/")
	s = path.Base(s)
	if s == "." || s == "/" || s == "" {
		return "attachment"
	}
	var b strings.Builder
	for _, r := range s {
		if r < 0x20 || r == 0x7f || r == '/' || r == '\\' {
			continue
		}
		b.WriteRune(r)
	}
	out := b.String()
	if out == "" {
		return "attachment"
	}
	if len(out) > 200 {
		out = out[:200]
	}
	return out
}

// ExtractText returns redacted, bounded text for a text attachment.
func ExtractText(meta Meta, data []byte) (string, bool, error) {
	if meta.StoredExtracted {
		// Stored text attachments are already redacted and extracted; re-apply
		// redaction defensively so direct callers stay safe.
		return processExtracted(string(data))
	}
	ext := strings.ToLower(path.Ext(sanitizeName(meta.Name)))
	if bytes.HasPrefix(data, []byte("%PDF-")) || ext == ".pdf" {
		return processExtracted(extractPDFText(meta, data))
	}
	if ext == ".docx" || meta.Mime == "application/vnd.openxmlformats-officedocument.wordprocessingml.document" {
		if !bytes.HasPrefix(data, []byte("PK")) {
			return "", false, errf(400, CodeMagicMismatch, "docx magic bytes are invalid")
		}
		text, err := extractDOCXText(data)
		if err != nil {
			return "", false, errf(400, CodeUnsupported, "invalid docx document")
		}
		return processExtracted(text)
	}
	return ProcessTextInput(data, false)
}

func processExtracted(s string) (string, bool, error) {
	raw := []byte(s)
	truncatedIn := false
	if len(raw) > MaxRawTextBytes {
		raw = raw[:MaxRawTextBytes]
		truncatedIn = true
	}
	safe := RedactText(string(raw))
	clipped, truncated := policy.TruncateString(safe, MaxModelTextBytes)
	return clipped, truncatedIn || truncated, nil
}

func extractDOCXText(data []byte) (string, error) {
	zr, err := zip.NewReader(bytes.NewReader(data), int64(len(data)))
	if err != nil {
		return "", err
	}
	var doc *zip.File
	for _, f := range zr.File {
		if strings.EqualFold(f.Name, "word/document.xml") {
			doc = f
			break
		}
	}
	if doc == nil {
		return "", errors.New("word/document.xml missing")
	}
	rc, err := doc.Open()
	if err != nil {
		return "", err
	}
	defer rc.Close()
	dec := xml.NewDecoder(io.LimitReader(rc, 16<<20))
	var sb strings.Builder
	inText := false
	for {
		tok, err := dec.Token()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return "", err
		}
		switch t := tok.(type) {
		case xml.StartElement:
			switch t.Name.Local {
			case "t":
				inText = true
			case "tab":
				sb.WriteByte('\t')
			case "br", "cr":
				sb.WriteByte('\n')
			}
		case xml.CharData:
			if inText {
				sb.Write([]byte(t))
			}
		case xml.EndElement:
			switch t.Name.Local {
			case "t":
				inText = false
			case "p":
				sb.WriteByte('\n')
			}
		}
	}
	return sb.String(), nil
}

// extractPDFText performs a lightweight best-effort text literal scan; when no
// meaningful text is found it returns a safe placeholder note.
func extractPDFText(meta Meta, data []byte) string {
	var parts []string
	depth := 0
	var cur strings.Builder
	for i := 0; i < len(data); i++ {
		c := data[i]
		if c == '(' {
			if depth == 0 {
				cur.Reset()
			} else {
				cur.WriteByte(c)
			}
			depth++
			continue
		}
		if c == ')' && depth > 0 {
			depth--
			if depth == 0 {
				s := strings.TrimSpace(cur.String())
				if len(s) >= 2 {
					parts = append(parts, s)
				}
				if len(parts) >= 2000 {
					break
				}
			} else {
				cur.WriteByte(c)
			}
			continue
		}
		if depth > 0 {
			if c == '\\' && i+1 < len(data) {
				i++
				switch data[i] {
				case 'n':
					cur.WriteByte('\n')
				case 'r':
					cur.WriteByte('\r')
				case 't':
					cur.WriteByte('\t')
				default:
					cur.WriteByte(data[i])
				}
				continue
			}
			if c >= 0x20 || c == '\n' || c == '\t' {
				cur.WriteByte(c)
			}
		}
	}
	joined := strings.TrimSpace(strings.Join(parts, " "))
	printable := 0
	for _, r := range joined {
		if r >= 0x20 || r == '\n' || r == '\t' {
			printable++
		}
	}
	if len(joined) < 16 || printable*10 < utf8.RuneCountInString(joined)*8 {
		return "[PDF 附件: " + meta.Name + ", " + itoa(len(data)) + " bytes; 服务端未解析压缩/二进制 PDF 内容，请提供页面截图或粘贴关键文本]"
	}
	return joined
}

func itoa(n int) string {
	if n == 0 {
		return "0"
	}
	var buf [20]byte
	i := len(buf)
	for n > 0 {
		i--
		buf[i] = byte('0' + n%10)
		n /= 10
	}
	return string(buf[i:])
}

// Store persists attachments under {stateDir}/attachments/{sessionId}/.
type Store struct {
	root string
	ttl  time.Duration
	now  func() time.Time
}

// NewStore creates a store rooted at stateDir/attachments. ttl<=0 uses 24h.
func NewStore(stateDir string, ttl time.Duration) *Store {
	if ttl <= 0 {
		ttl = DefaultTTL
	}
	return &Store{root: filepath.Join(stateDir, "attachments"), ttl: ttl, now: time.Now}
}

// SetClock overrides the clock (tests).
func (s *Store) SetClock(fn func() time.Time) {
	if fn != nil {
		s.now = fn
	}
}

// Root returns the attachments root directory.
func (s *Store) Root() string { return s.root }

func newID() (string, error) {
	b := make([]byte, 12)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	return "att_" + hex.EncodeToString(b), nil
}

func validSessionID(sessionID string) bool {
	return sessionIDPattern.MatchString(sessionID)
}

// ValidateAttID reports whether an attachment ID is syntactically safe.
func ValidateAttID(attID string) bool { return attIDPattern.MatchString(attID) }

func (s *Store) sessionDir(sessionID string) (string, error) {
	if !validSessionID(sessionID) {
		return "", errf(400, CodeInvalidID, "invalid session id")
	}
	return filepath.Join(s.root, sessionID), nil
}

func (s *Store) pathFor(sessionID, attID, suffix string) (string, error) {
	if !ValidateAttID(attID) {
		return "", errf(400, CodeInvalidID, "invalid attachment id")
	}
	dir, err := s.sessionDir(sessionID)
	if err != nil {
		return "", err
	}
	return filepath.Join(dir, attID+suffix), nil
}

func previewURL(sessionID, attID string) string {
	return "/plugins/ui-assistant/api/sessions/" + sessionID + "/attachments/" + attID
}

// Put validates and stores one attachment, returning metadata.
func (s *Store) Put(sessionID, filename, declaredMime string, data []byte) (Meta, error) {
	if !validSessionID(sessionID) {
		return Meta{}, errf(400, CodeInvalidID, "invalid session id")
	}
	if len(data) == 0 {
		return Meta{}, errf(400, CodeUnsupported, "attachment is empty")
	}
	if len(data) > MaxUploadBytes {
		return Meta{}, errf(413, CodeTooLarge, "attachment exceeds 8 MiB limit")
	}
	name := sanitizeName(filename)
	ext := strings.ToLower(path.Ext(name))
	declared := strings.ToLower(strings.TrimSpace(declaredMime))
	if idx := strings.IndexByte(declared, ';'); idx >= 0 {
		declared = strings.TrimSpace(declared[:idx])
	}
	if strings.Contains(declared, "svg") {
		return Meta{}, errf(400, CodeForbidden, "SVG images are forbidden")
	}

	meta := Meta{ID: "", Kind: "", Name: name, Size: len(data)}
	var stored []byte
	imageLike := strings.HasPrefix(declared, "image/") || imageExts[ext] != "" || ext == ".svg"
	switch {
	case imageLike:
		mime, err := ValidateImage(name, declared, data)
		if err != nil {
			return Meta{}, err
		}
		meta.Kind = "image"
		meta.Mime = mime
		w, h := ImageDimensions(mime, data)
		meta.Width, meta.Height = w, h
		stored = data
	case ext == ".docx":
		if !bytes.HasPrefix(data, []byte("PK")) {
			return Meta{}, errf(400, CodeMagicMismatch, "docx magic bytes are invalid")
		}
		text, err := extractDOCXText(data)
		if err != nil {
			return Meta{}, errf(400, CodeUnsupported, "invalid docx document")
		}
		safe, truncated, perr := processExtracted(text)
		if perr != nil {
			return Meta{}, perr
		}
		meta.Kind = "text"
		meta.Mime = "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
		meta.Truncated = truncated
		meta.StoredExtracted = true
		stored = []byte(safe)
	case ext == ".pdf":
		if !bytes.HasPrefix(data, []byte("%PDF-")) {
			return Meta{}, errf(400, CodeMagicMismatch, "pdf magic bytes are invalid")
		}
		text := extractPDFText(meta, data)
		safe, truncated, perr := processExtracted(text)
		if perr != nil {
			return Meta{}, perr
		}
		meta.Kind = "text"
		meta.Mime = "application/pdf"
		meta.Truncated = truncated
		meta.StoredExtracted = true
		stored = []byte(safe)
	case textExts[ext] || (ext == "" && strings.HasPrefix(declared, "text/")):
		safe, truncated, perr := ProcessTextInput(data, false)
		if perr != nil {
			return Meta{}, perr
		}
		meta.Kind = "text"
		if strings.HasPrefix(declared, "text/") {
			meta.Mime = declared
		} else {
			meta.Mime = "text/plain"
		}
		meta.Truncated = truncated
		meta.StoredExtracted = true
		stored = []byte(safe)
	default:
		return Meta{}, errf(400, CodeUnsupported, "attachment type is not supported")
	}

	id, err := newID()
	if err != nil {
		return Meta{}, errf(500, "ATTACHMENT_STORAGE_ERROR", "failed to allocate attachment id")
	}
	meta.ID = id
	now := s.now().UTC()
	meta.CreatedAt = now.Format(time.RFC3339)
	meta.ExpiresAt = now.Add(s.ttl).Format(time.RFC3339)
	meta.PreviewURL = previewURL(sessionID, id)
	sum := sha256.Sum256(data)
	meta.SHA256 = hex.EncodeToString(sum[:])

	dir, err := s.sessionDir(sessionID)
	if err != nil {
		return Meta{}, err
	}
	if err := s.checkQuota(dir, len(stored)); err != nil {
		return Meta{}, err
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return Meta{}, errf(500, "ATTACHMENT_STORAGE_ERROR", "failed to create attachment directory")
	}
	_ = os.Chmod(dir, 0o700)
	binPath := filepath.Join(dir, id+".bin")
	metaPath := filepath.Join(dir, id+".json")
	metaJSON, err := json.Marshal(meta)
	if err != nil {
		return Meta{}, errf(500, "ATTACHMENT_STORAGE_ERROR", "failed to encode metadata")
	}
	if err := writeFile0600(binPath, stored); err != nil {
		return Meta{}, errf(500, "ATTACHMENT_STORAGE_ERROR", "failed to store attachment")
	}
	if err := writeFile0600(metaPath, metaJSON); err != nil {
		_ = os.Remove(binPath)
		return Meta{}, errf(500, "ATTACHMENT_STORAGE_ERROR", "failed to store attachment metadata")
	}
	return meta, nil
}

func writeFile0600(path string, data []byte) error {
	f, err := os.OpenFile(path, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
	if err != nil {
		return err
	}
	if _, err := f.Write(data); err != nil {
		f.Close()
		return err
	}
	if err := f.Close(); err != nil {
		return err
	}
	return os.Chmod(path, 0o600)
}

func (s *Store) checkQuota(dir string, add int) error {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return nil
	}
	total := 0
	for _, e := range entries {
		if info, ierr := e.Info(); ierr == nil {
			total += int(info.Size())
		}
	}
	if total+add > MaxSessionBytes {
		return errf(429, CodeLimit, "session attachment quota exceeded")
	}
	return nil
}

func (s *Store) readMeta(sessionID, attID string) (Meta, error) {
	metaPath, err := s.pathFor(sessionID, attID, ".json")
	if err != nil {
		return Meta{}, err
	}
	raw, err := os.ReadFile(metaPath)
	if err != nil {
		return Meta{}, ErrNotFound
	}
	var meta Meta
	if jerr := json.Unmarshal(raw, &meta); jerr != nil {
		return Meta{}, ErrNotFound
	}
	if exp, perr := time.Parse(time.RFC3339, meta.ExpiresAt); perr == nil && !s.now().UTC().Before(exp) {
		_ = s.Delete(sessionID, attID)
		return Meta{}, ErrNotFound
	}
	meta.StoredExtracted = meta.Kind == "text"
	return meta, nil
}

// Meta returns stored metadata for an attachment.
func (s *Store) Meta(sessionID, attID string) (Meta, error) {
	return s.readMeta(sessionID, attID)
}

// Get returns metadata and stored bytes (raw image bytes or redacted text bytes).
func (s *Store) Get(sessionID, attID string) (Meta, []byte, error) {
	meta, err := s.readMeta(sessionID, attID)
	if err != nil {
		return Meta{}, nil, err
	}
	binPath, err := s.pathFor(sessionID, attID, ".bin")
	if err != nil {
		return Meta{}, nil, err
	}
	data, err := os.ReadFile(binPath)
	if err != nil {
		return Meta{}, nil, ErrNotFound
	}
	return meta, data, nil
}

// Delete removes an attachment idempotently.
func (s *Store) Delete(sessionID, attID string) error {
	binPath, err := s.pathFor(sessionID, attID, ".bin")
	if err != nil {
		return err
	}
	metaPath, _ := s.pathFor(sessionID, attID, ".json")
	_ = os.Remove(binPath)
	_ = os.Remove(metaPath)
	return nil
}

// PurgeSession removes every attachment of a session.
func (s *Store) PurgeSession(sessionID string) error {
	dir, err := s.sessionDir(sessionID)
	if err != nil {
		return err
	}
	return os.RemoveAll(dir)
}

// ReapExpired deletes expired attachments and returns how many were removed.
func (s *Store) ReapExpired(now time.Time) int {
	entries, err := os.ReadDir(s.root)
	if err != nil {
		return 0
	}
	removed := 0
	for _, se := range entries {
		if !se.IsDir() || !validSessionID(se.Name()) {
			continue
		}
		dir := filepath.Join(s.root, se.Name())
		files, ferr := os.ReadDir(dir)
		if ferr != nil {
			continue
		}
		remaining := 0
		for _, fe := range files {
			name := fe.Name()
			if !strings.HasSuffix(name, ".json") {
				continue
			}
			attID := strings.TrimSuffix(name, ".json")
			if !ValidateAttID(attID) {
				continue
			}
			raw, rerr := os.ReadFile(filepath.Join(dir, name))
			if rerr != nil {
				continue
			}
			var meta Meta
			if json.Unmarshal(raw, &meta) != nil {
				continue
			}
			exp, perr := time.Parse(time.RFC3339, meta.ExpiresAt)
			if perr == nil && !now.Before(exp) {
				_ = os.Remove(filepath.Join(dir, attID+".bin"))
				_ = os.Remove(filepath.Join(dir, name))
				removed++
			} else {
				remaining++
			}
		}
		if remaining == 0 {
			_ = os.Remove(dir)
		}
	}
	return removed
}

// BuildPreviewURL exposes the canonical preview URL for a stored attachment.
func BuildPreviewURL(sessionID, attID string) string { return previewURL(sessionID, attID) }
