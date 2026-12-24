package hub

import (
	"archive/tar"
	"bufio"
	"bytes"
	"encoding/binary"
	"compress/gzip"
	"crypto/ed25519"
	"crypto/sha256"
	"crypto/x509"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"strings"
)

const (
	aitoolProduct        = "aitoolcli-agent"
	aitoolManifestFile   = "manifest.json"
	aitoolCLIEntry       = "aitoolcli"
	aitoolServiceEntry   = "service/AITool.ServiceHost"
	aitoolWebEntry       = "service/wwwroot/index.html"
	aitoolMaxEntries     = 20000
	aitoolMaxExtractSize = int64(2 * 1024 * 1024 * 1024)
)

// admin-preconfigured Ed25519 SPKI PEM trust root. Production builds replace
// this constant with the release signing public key. Release assets can never
// supply or replace the trust root; tests may point
// LWT_AITOOLCLI_TRUST_PUBKEY_FILE at an administrator-staged PEM file.
var aitoolcliEmbeddedTrustPEM = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAM+NM9d/FdJZP861mabb7xkesnA4jdrcwV3Ph7vfBUKM=
-----END PUBLIC KEY-----
`

var (
	aitoolVersionRe   = regexp.MustCompile(`^[0-9]+\.[0-9]+\.[0-9]+(?:[-+][0-9A-Za-z.-]+)?$`)
	aitoolRIDPatterns = map[string]struct {
		interpreter *regexp.Regexp
	}{
		"linux-x64":      {regexp.MustCompile(`ld-linux-x86-64\.so\.\d+$`)},
		"linux-musl-x64": {regexp.MustCompile(`ld-musl-x86_64\.so\.\d+$`)},
	}
)

type aitoolManifestEntry struct {
	Path   string `json:"path"`
	Size   int64  `json:"size"`
	SHA256 string `json:"sha256"`
	Mode   string `json:"mode"`
}

type aitoolManifest struct {
	SchemaVersion int    `json:"schemaVersion"`
	Product       string `json:"product"`
	Version       string `json:"version"`
	RID           string `json:"rid"`
	Entries       struct {
		CLI         string `json:"cli"`
		ServiceHost string `json:"serviceHost"`
		Web         string `json:"web"`
	} `json:"entries"`
	Components struct {
		CLI         string `json:"cli"`
		ServiceHost string `json:"serviceHost"`
		Web         string `json:"web"`
		Plugins     []struct {
			ID      string `json:"id"`
			Version string `json:"version"`
		} `json:"plugins"`
	} `json:"components"`
	TotalSize int64                 `json:"totalSize"`
	Files     []aitoolManifestEntry `json:"files"`
}

func aitoolTrustedPublicKey() (ed25519.PublicKey, error) {
	pemText := strings.TrimSpace(aitoolcliEmbeddedTrustPEM)
	if override := strings.TrimSpace(os.Getenv("LWT_AITOOLCLI_TRUST_PUBKEY_FILE")); override != "" {
		raw, err := os.ReadFile(override)
		if err != nil {
			return nil, fmt.Errorf("trust_root_read_failed: %w", err)
		}
		pemText = string(raw)
	}
	if pemText == "" {
		return nil, errors.New("trust_root_not_configured")
	}
	block, _ := pem.Decode([]byte(strings.TrimSpace(pemText)))
	if block == nil {
		return nil, errors.New("trust_root_invalid")
	}
	key, err := x509.ParsePKIXPublicKey(block.Bytes)
	if err != nil {
		return nil, errors.New("trust_root_invalid")
	}
	ed, ok := key.(ed25519.PublicKey)
	if !ok || len(ed) != ed25519.PublicKeySize {
		return nil, errors.New("trust_root_invalid")
	}
	return ed, nil
}

func verifyAitoolSha256Sums(sums, signature []byte) (map[string]string, error) {
	pub, err := aitoolTrustedPublicKey()
	if err != nil {
		return nil, err
	}
	if len(signature) != ed25519.SignatureSize || !ed25519.Verify(pub, sums, signature) {
		return nil, errors.New("signature_invalid")
	}
	result := map[string]string{}
	scanner := bufio.NewScanner(bytes.NewReader(sums))
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" {
			continue
		}
		fields := strings.Fields(line)
		if len(fields) != 2 || len(fields[0]) != 64 {
			return nil, errors.New("sha256sums_invalid")
		}
		if _, err := hex.DecodeString(fields[0]); err != nil {
			return nil, errors.New("sha256sums_invalid")
		}
		name := strings.TrimLeft(fields[1], "*")
		if name == "" || strings.ContainsAny(name, "/\\") {
			return nil, errors.New("sha256sums_invalid")
		}
		if _, dup := result[name]; dup {
			return nil, errors.New("sha256sums_invalid")
		}
		result[name] = strings.ToLower(fields[0])
	}
	if err := scanner.Err(); err != nil || len(result) == 0 {
		return nil, errors.New("sha256sums_invalid")
	}
	return result, nil
}

func aitoolForbiddenPath(rel string) bool {
	if rel == "" || strings.Contains(rel, "\\") || strings.ContainsRune(rel, 0) || strings.HasPrefix(rel, "/") || strings.Contains(rel, ":") {
		return true
	}
	segments := strings.Split(rel, "/")
	for _, seg := range segments {
		if seg == "" || seg == "." || seg == ".." || seg == ".aitool" || seg == "secrets" {
			return true
		}
	}
	base := segments[len(segments)-1]
	if base == "aitool.db" || base == "host.lock" || strings.HasSuffix(base, ".pfx") ||
		strings.HasSuffix(base, ".envdev") || strings.HasSuffix(base, ".db-shm") ||
		strings.HasSuffix(base, ".db-wal") || strings.HasSuffix(base, ".pdb") || strings.HasSuffix(base, ".dbg") {
		return true
	}
	return false
}

func validateAitoolPackagePath(rel string) error {
	if aitoolForbiddenPath(rel) {
		if strings.Contains(rel, ".aitool") || strings.Contains(rel, "secrets") {
			return errors.New("manifest_runtime_data_forbidden")
		}
		return errors.New("package_path_invalid")
	}
	return nil
}

type aitoolTarEntry struct {
	path string
	typ  byte
	mode int64
	size int64
}

func scanAitoolArchive(r io.Reader) ([]aitoolTarEntry, error) {
	gz, err := gzip.NewReader(r)
	if err != nil {
		return nil, errors.New("archive_gzip_invalid")
	}
	defer gz.Close()
	tr := tar.NewReader(gz)
	seen := map[string]bool{}
	var entries []aitoolTarEntry
	var total int64
	for {
		hdr, err := tr.Next()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return nil, errors.New("archive_tar_invalid")
		}
		name := strings.TrimPrefix(hdr.Name, "./")
		if name == "" {
			continue
		}
		if strings.Contains(name, "\\") {
			return nil, errors.New("archive_entry_backslash")
		}
		if strings.HasPrefix(name, "/") || strings.Contains(name, ":") {
			return nil, errors.New("archive_entry_absolute_path")
		}
		for _, seg := range strings.Split(name, "/") {
			if seg == "" || seg == "." || seg == ".." {
				return nil, errors.New("archive_entry_traversal")
			}
		}
		typ := hdr.Typeflag
		if typ == 0 {
			typ = tar.TypeReg
		}
		if typ != tar.TypeReg && typ != tar.TypeDir {
			return nil, errors.New("archive_entry_type_rejected")
		}
		if typ == tar.TypeDir {
			clean := strings.TrimSuffix(name, "/")
			if clean != "" && !seen[clean] {
				seen[clean] = true
			}
			continue
		}
		if seen[name] {
			return nil, errors.New("archive_entry_duplicate")
		}
		seen[name] = true
		if strings.HasPrefix(name, ".aitool/") || strings.Contains(name, "/.aitool/") {
			return nil, errors.New("manifest_runtime_data_forbidden")
		}
		base := path.Base(name)
		if base == "aitool.db" || base == "host.lock" || strings.HasSuffix(base, ".pfx") || strings.HasSuffix(base, ".envdev") {
			return nil, errors.New("manifest_runtime_data_forbidden")
		}
		if hdr.Size < 0 {
			return nil, errors.New("archive_entry_size_invalid")
		}
		total += hdr.Size
		if total > aitoolMaxExtractSize {
			return nil, errors.New("archive_size_exceeded")
		}
		entries = append(entries, aitoolTarEntry{path: name, typ: typ, mode: hdr.Mode & 0o7777, size: hdr.Size})
		if len(entries) > aitoolMaxEntries {
			return nil, errors.New("archive_entry_count_exceeded")
		}
	}
	return entries, nil
}

// extractAitoolArchive validates and extracts an archive into dest (which must
// be empty/new), enforcing the same limits as the P0 verifier.
func extractAitoolArchive(archivePath, dest string) error {
	f, err := os.Open(archivePath)
	if err != nil {
		return err
	}
	defer f.Close()
	if _, err := scanAitoolArchive(f); err != nil {
		return err
	}
	if _, err := f.Seek(0, io.SeekStart); err != nil {
		return err
	}
	gz, err := gzip.NewReader(f)
	if err != nil {
		return errors.New("archive_gzip_invalid")
	}
	defer gz.Close()
	tr := tar.NewReader(gz)
	root, err := filepath.Abs(dest)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(root, 0o755); err != nil {
		return err
	}
	for {
		hdr, err := tr.Next()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return errors.New("archive_tar_invalid")
		}
		name := strings.TrimPrefix(hdr.Name, "./")
		if name == "" {
			continue
		}
		target := filepath.Join(root, filepath.FromSlash(name))
		if target != root && !strings.HasPrefix(target, root+string(os.PathSeparator)) {
			return errors.New("archive_entry_traversal")
		}
		if hdr.Typeflag == tar.TypeDir {
			if err := os.MkdirAll(target, 0o755); err != nil {
				return err
			}
			continue
		}
		if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
			return err
		}
		out, err := os.OpenFile(target, os.O_CREATE|os.O_EXCL|os.O_WRONLY, os.FileMode(hdr.Mode&0o755))
		if err != nil {
			return err
		}
		if _, err := io.Copy(out, io.LimitReader(tr, hdr.Size+1)); err != nil {
			out.Close()
			return err
		}
		if err := out.Chmod(os.FileMode(hdr.Mode & 0o755)); err != nil {
			out.Close()
			return err
		}
		if err := out.Close(); err != nil {
			return err
		}
	}
	return nil
}

func sha256FileHex(filePath string) (string, int64, error) {
	f, err := os.Open(filePath)
	if err != nil {
		return "", 0, err
	}
	defer f.Close()
	h := sha256.New()
	n, err := io.Copy(h, f)
	if err != nil {
		return "", 0, err
	}
	return hex.EncodeToString(h.Sum(nil)), n, nil
}

// validateAitoolELF checks x86-64 little-endian executable headers and the
// PT_INTERP libc marker so a wrong-libc binary is rejected before execution.
// Static Native AOT musl binaries have no PT_INTERP and are accepted only for
// linux-musl-x64; glibc binaries must always carry the glibc dynamic loader.
func validateAitoolELF(buf []byte, rid string) error {
	spec, ok := aitoolRIDPatterns[rid]
	if !ok {
		return errors.New("rid_unsupported")
	}
	if len(buf) < 64 || buf[0] != 0x7f || buf[1] != 'E' || buf[2] != 'L' || buf[3] != 'F' {
		return errors.New("elf_header_invalid")
	}
	if buf[4] != 2 || buf[5] != 1 {
		return errors.New("elf_architecture_mismatch")
	}
	le16 := func(off int) uint16 { return uint16(buf[off]) | uint16(buf[off+1])<<8 }
	le64 := func(off int) uint64 {
		return uint64(buf[off]) | uint64(buf[off+1])<<8 | uint64(buf[off+2])<<16 | uint64(buf[off+3])<<24 |
			uint64(buf[off+4])<<32 | uint64(buf[off+5])<<40 | uint64(buf[off+6])<<48 | uint64(buf[off+7])<<56
	}
	// Only directly executable images (ET_EXEC / PIE ET_DYN).
	if eType := le16(16); eType != 2 && eType != 3 {
		return errors.New("elf_type_invalid")
	}
	if machine := le16(18); machine != 62 {
		return errors.New("elf_architecture_mismatch")
	}
	phoff := le64(32)
	phentsize := int(le16(54))
	phnum := int(le16(56))
	if phnum <= 0 || phentsize < 56 {
		return errors.New("elf_header_invalid")
	}
	if phoff > uint64(len(buf)) || uint64(phnum) > (uint64(len(buf))-phoff)/uint64(phentsize) {
		return errors.New("elf_header_invalid")
	}
	interp := ""
	for i := 0; i < phnum; i++ {
		ph := int(phoff) + i*phentsize
		if binary.LittleEndian.Uint32(buf[ph:ph+4]) != 3 {
			continue
		}
		off := le64(ph + 8)
		size := le64(ph + 32)
		if size == 0 || off > uint64(len(buf)) || size > uint64(len(buf))-off {
			return errors.New("elf_interpreter_invalid")
		}
		interp = strings.TrimRight(string(buf[off:off+size]), "\x00")
		if interp == "" {
			return errors.New("elf_interpreter_invalid")
		}
		break
	}
	if interp == "" {
		if rid == "linux-musl-x64" {
			return nil
		}
		return errors.New("elf_interpreter_missing")
	}
	if !spec.interpreter.MatchString(interp) {
		return errors.New("elf_libc_mismatch")
	}
	return nil
}

// verifyAitoolPackageDirectory validates manifest.json against every file on
// disk. No extra files, wrong modes, symlinks, runtime data or bad ELF headers
// are accepted.
func verifyAitoolPackageDirectory(dir, version, rid string) (*aitoolManifest, error) {
	raw, err := os.ReadFile(filepath.Join(dir, aitoolManifestFile))
	if err != nil {
		return nil, errors.New("manifest_invalid")
	}
	var m aitoolManifest
	if err := json.Unmarshal(raw, &m); err != nil {
		return nil, errors.New("manifest_invalid")
	}
	if m.SchemaVersion != 1 {
		return nil, errors.New("manifest_schema_unsupported")
	}
	if m.Product != aitoolProduct {
		return nil, errors.New("manifest_product_invalid")
	}
	if version != "" && m.Version != version {
		return nil, errors.New("manifest_version_mismatch")
	}
	if rid != "" && m.RID != rid {
		return nil, errors.New("manifest_rid_mismatch")
	}
	if _, ok := aitoolRIDPatterns[m.RID]; !ok {
		return nil, errors.New("rid_unsupported")
	}
	if !aitoolVersionRe.MatchString(m.Version) {
		return nil, errors.New("manifest_version_invalid")
	}
	if m.Entries.CLI != aitoolCLIEntry || m.Entries.ServiceHost != aitoolServiceEntry || m.Entries.Web != aitoolWebEntry {
		return nil, errors.New("manifest_entries_invalid")
	}
	if m.Components.CLI != m.Version || m.Components.ServiceHost != m.Version || m.Components.Web != m.Version {
		return nil, errors.New("manifest_components_invalid")
	}
	if len(m.Files) == 0 {
		return nil, errors.New("manifest_files_missing")
	}
	declared := map[string]aitoolManifestEntry{}
	var total int64
	for _, f := range m.Files {
		if err := validateAitoolPackagePath(f.Path); err != nil {
			return nil, err
		}
		if _, dup := declared[f.Path]; dup {
			return nil, errors.New("manifest_duplicate_file")
		}
		if len(f.SHA256) != 64 {
			return nil, errors.New("manifest_digest_invalid")
		}
		if _, err := hex.DecodeString(f.SHA256); err != nil {
			return nil, errors.New("manifest_digest_invalid")
		}
		if f.Size < 0 {
			return nil, errors.New("manifest_size_invalid")
		}
		if f.Mode != "0644" && f.Mode != "0755" {
			return nil, errors.New("manifest_mode_invalid")
		}
		declared[f.Path] = f
		total += f.Size
		if total > aitoolMaxExtractSize {
			return nil, errors.New("archive_size_exceeded")
		}
	}
	for _, required := range []string{aitoolCLIEntry, aitoolServiceEntry, aitoolWebEntry} {
		if _, ok := declared[required]; !ok {
			return nil, errors.New("manifest_required_component_missing")
		}
	}
	for _, entry := range []string{aitoolCLIEntry, aitoolServiceEntry} {
		if declared[entry].Mode != "0755" {
			return nil, errors.New("manifest_entry_not_executable")
		}
	}
	actual := map[string]string{}
	err = filepath.Walk(dir, func(p string, info os.FileInfo, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if p == dir {
			return nil
		}
		rel, relErr := filepath.Rel(dir, p)
		if relErr != nil {
			return relErr
		}
		rel = filepath.ToSlash(rel)
		if info.Mode()&os.ModeSymlink != 0 {
			return errors.New("package_symlink_rejected")
		}
		if info.IsDir() {
			return nil
		}
		if !info.Mode().IsRegular() {
			return errors.New("package_file_type_rejected")
		}
		if rel == aitoolManifestFile {
			return nil
		}
		if err := validateAitoolPackagePath(rel); err != nil {
			return err
		}
		if strings.HasSuffix(rel, ".pdb") || strings.HasSuffix(rel, ".dbg") {
			return errors.New("package_debug_symbols_forbidden")
		}
		sum, size, hashErr := sha256FileHex(p)
		if hashErr != nil {
			return hashErr
		}
		actual[rel] = fmt.Sprintf("%s:%d:%s", sum, size, fmt.Sprintf("%04o", info.Mode().Perm()))
		return nil
	})
	if err != nil {
		return nil, err
	}
	for rel, f := range declared {
		got, ok := actual[rel]
		if !ok {
			return nil, errors.New("manifest_file_missing")
		}
		want := fmt.Sprintf("%s:%d:%s", f.SHA256, f.Size, f.Mode)
		if got != want {
			if !strings.HasPrefix(got, f.SHA256+":") {
				return nil, errors.New("manifest_digest_mismatch")
			}
			return nil, errors.New("manifest_mode_mismatch")
		}
	}
	for rel := range actual {
		if _, ok := declared[rel]; !ok {
			return nil, errors.New("package_unexpected_file")
		}
	}
	for _, entry := range []string{aitoolCLIEntry, aitoolServiceEntry} {
		info, err := os.Lstat(filepath.Join(dir, filepath.FromSlash(entry)))
		if err != nil {
			return nil, errors.New("manifest_file_missing")
		}
		if info.Mode().Perm()&0o111 == 0 {
			return nil, errors.New("manifest_entry_not_executable")
		}
		raw, err := os.ReadFile(filepath.Join(dir, filepath.FromSlash(entry)))
		if err != nil {
			return nil, err
		}
		if err := validateAitoolELF(raw, m.RID); err != nil {
			return nil, err
		}
	}
	return &m, nil
}

// verifyAitoolArchive verifies the signed SHA256SUMS, archive digest, extracts
// into extractDir and validates the manifest, files and ELF entries.
func verifyAitoolArchive(archivePath string, archiveBytes []byte, sums, signature []byte, version, rid, extractDir string) (*aitoolManifest, error) {
	if _, ok := aitoolRIDPatterns[rid]; !ok {
		return nil, errors.New("rid_unsupported")
	}
	archiveName := "aitoolcli-" + rid + ".tar.gz"
	parsed, err := verifyAitoolSha256Sums(sums, signature)
	if err != nil {
		return nil, err
	}
	expected, ok := parsed[archiveName]
	if !ok {
		return nil, errors.New("sha256sums_entry_missing")
	}
	h := sha256.Sum256(archiveBytes)
	if hex.EncodeToString(h[:]) != expected {
		return nil, errors.New("archive_digest_mismatch")
	}
	if err := os.MkdirAll(extractDir, 0o755); err != nil {
		return nil, err
	}
	if err := extractAitoolArchive(archivePath, extractDir); err != nil {
		return nil, err
	}
	return verifyAitoolPackageDirectory(extractDir, version, rid)
}
