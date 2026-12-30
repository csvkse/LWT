package processor

import (
	"fmt"
	"io"
	"os"
	"strings"

	"github.com/dslipak/pdf"

	"linuxwebtool.local/resource-hub/internal/domain"
)

const (
	maxPDFInputBytes     int64 = 50 * 1024 * 1024 // 50 MiB
	maxPDFExtractedBytes int64 = 20 * 1024 * 1024 // 20 MiB
)

// ExtractPDFText extracts the embedded text layer from a PDF file with strict size limits
// and panic recovery so malformed PDFs cannot crash the service or exhaust memory.
func ExtractPDFText(pdfPath string) (text string, retErr error) {
	info, err := os.Stat(pdfPath)
	if err != nil {
		return "", err
	}
	if info.Size() > maxPDFInputBytes {
		return "", domain.ErrBadRequest("PDF_TOO_LARGE", "PDF 文件体积超过 50 MiB 解析上限")
	}

	defer func() {
		if r := recover(); r != nil {
			text = ""
			retErr = domain.ErrBadRequest("PDF_PARSE_FAILED", fmt.Sprintf("解析 PDF 文本层失败: %v", r))
		}
	}()

	f, err := os.Open(pdfPath)
	if err != nil {
		return "", domain.ErrBadRequest("PDF_OPEN_FAILED", fmt.Sprintf("无法打开 PDF 文件: %v", err))
	}
	defer f.Close()

	reader, err := pdf.NewReader(f, info.Size())
	if err != nil {
		return "", domain.ErrBadRequest("PDF_OPEN_FAILED", fmt.Sprintf("无法解析 PDF 文件: %v", err))
	}

	plainReader, err := reader.GetPlainText()
	if err != nil {
		return "", domain.ErrBadRequest("PDF_EXTRACT_FAILED", fmt.Sprintf("提取 PDF 文本层失败: %v", err))
	}
	raw, err := io.ReadAll(io.LimitReader(plainReader, maxPDFExtractedBytes+1))
	if err != nil {
		return "", domain.ErrBadRequest("PDF_READ_FAILED", fmt.Sprintf("读取 PDF 文本层失败: %v", err))
	}
	if int64(len(raw)) > maxPDFExtractedBytes {
		return "", domain.ErrBadRequest("PDF_TEXT_TOO_LARGE", "PDF 提取出的文本超过 20 MiB 上限")
	}
	out := strings.TrimSpace(string(raw))
	if out == "" {
		return "", domain.ErrBadRequest("PDF_NO_TEXT_LAYER", "PDF 未包含可提取文本层（可能为扫描图片版）")
	}
	return out + "\n", nil
}
