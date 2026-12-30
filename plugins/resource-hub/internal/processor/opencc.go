package processor

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"

	"github.com/longbridgeapp/opencc"

	"linuxwebtool.local/resource-hub/internal/domain"
	"linuxwebtool.local/resource-hub/internal/security"
)

var allowedScriptModes = map[string]bool{
	"s2t":  true,
	"t2s":  true,
	"s2tw": true,
	"tw2s": true,
	"s2hk": true,
	"hk2s": true,
}

var (
	openccMu    sync.Mutex
	openccCache = make(map[string]*opencc.OpenCC)
)

// ValidateScriptMode reports whether mode is empty or a supported OpenCC conversion profile.
func ValidateScriptMode(mode string) bool {
	m := strings.ToLower(strings.TrimSpace(mode))
	return m == "" || allowedScriptModes[m]
}

// ConvertScript converts Chinese text between Simplified and Traditional scripts using pure-Go OpenCC.
func ConvertScript(text, mode string) (string, error) {
	m := strings.ToLower(strings.TrimSpace(mode))
	if m == "" {
		return text, nil
	}
	if !allowedScriptModes[m] {
		return "", domain.ErrBadRequest("INVALID_SCRIPT_MODE",
			fmt.Sprintf("不支持的简繁转换模式 %q（支持: s2t, t2s, s2tw, tw2s, s2hk, hk2s）", mode))
	}
	openccMu.Lock()
	cc, ok := openccCache[m]
	if !ok {
		var err error
		cc, err = opencc.New(m)
		if err != nil {
			openccMu.Unlock()
			return "", domain.NewError("OPENCC_INIT_FAILED", 500, false, "初始化简繁转换词库失败", err)
		}
		openccCache[m] = cc
	}
	openccMu.Unlock()

	out, err := cc.Convert(text)
	if err != nil {
		return "", domain.NewError("OPENCC_CONVERT_FAILED", 500, false, "简繁转换失败", err)
	}
	return out, nil
}

// ConvertFileScript reads a registered text file, applies OpenCC script conversion,
// and writes a new UTF-8 artifact inside exportsDir without modifying the original file.
func ConvertFileScript(ctx context.Context, file domain.StoredFile, stateRoot, exportsDir, mode string) (ExportOutput, error) {
	m := strings.ToLower(strings.TrimSpace(mode))
	if m == "" || !allowedScriptModes[m] {
		return ExportOutput{}, domain.ErrBadRequest("INVALID_SCRIPT_MODE",
			fmt.Sprintf("不支持的简繁转换模式 %q", mode))
	}
	absPath, err := security.SafeJoin(stateRoot, filepath.FromSlash(file.RelativePath))
	if err != nil {
		return ExportOutput{}, err
	}
	info, err := os.Stat(absPath)
	if err != nil {
		return ExportOutput{}, domain.ErrNotFound("FILE_MISSING_ON_DISK", "磁盘上的源文件不存在")
	}
	if info.Size() > 50*1024*1024 {
		return ExportOutput{}, domain.ErrBadRequest("FILE_TOO_LARGE", "源文件超过 50 MiB 简繁转换上限")
	}
	raw, err := os.ReadFile(absPath)
	if err != nil {
		return ExportOutput{}, err
	}
	dec := DecodeToUTF8(ctx, raw, file.Encoding)
	if dec.NeedsConfirm {
		return ExportOutput{}, domain.ErrBadRequest("ENCODING_UNCERTAIN", "源文件编码不确定，拒绝静默丢字转换")
	}
	converted, err := ConvertScript(dec.Text, m)
	if err != nil {
		return ExportOutput{}, err
	}

	stem := strings.TrimSuffix(security.SanitizeFilename(file.Filename), filepath.Ext(file.Filename))
	if stem == "" {
		stem = "converted"
	}
	targetName, outAbs, err := AllocateUniquePath(exportsDir, fmt.Sprintf("%s.%s.txt", stem, m))
	if err != nil {
		return ExportOutput{}, err
	}
	data := []byte(converted)
	tmp := outAbs + ".tmp"
	if err := os.WriteFile(tmp, data, 0o640); err != nil {
		return ExportOutput{}, err
	}
	if err := os.Rename(tmp, outAbs); err != nil {
		_ = os.Remove(tmp)
		return ExportOutput{}, err
	}
	sum := sha256.Sum256(data)
	relPath, _ := filepath.Rel(stateRoot, outAbs)
	return ExportOutput{
		Filename:         targetName,
		RelativePath:     filepath.ToSlash(relPath),
		AbsPath:          outAbs,
		Size:             int64(len(data)),
		SHA256:           hex.EncodeToString(sum[:]),
		DetectedEncoding: "utf-8",
	}, nil
}
