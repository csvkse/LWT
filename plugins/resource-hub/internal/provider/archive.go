package provider

import (
	"archive/zip"
	"crypto/sha1"
	"fmt"
	"io"
	"os"
	"path/filepath"
)

// The optional local mirror never supplies the manifest. Only blobs matching
// the independently fetched Git tree are eligible. Never extract archive paths.
func (p *JSONDatasetProvider) officialArchive() *zip.ReadCloser {
	if p.cfg.ID != "chinese-poetry" || !p.cfg.Builtin || p.rc.Layout.Indexes == "" {
		return nil
	}
	name := filepath.Join(p.rc.Layout.Indexes, "chinese-poetry.zip")
	info, err := os.Lstat(name)
	if err != nil || !info.Mode().IsRegular() || info.Size() > 256<<20 {
		return nil
	}
	z, err := zip.OpenReader(name)
	if err != nil {
		return nil
	}
	return z
}

func verifiedShard(z *zip.Reader, sh discoveredShard, limit int64) []byte {
	f, err := z.Open("chinese-poetry-master/" + sh.Path)
	if err != nil {
		return nil
	}
	defer f.Close()
	data, err := io.ReadAll(io.LimitReader(f, limit+1))
	if err != nil || int64(len(data)) > limit {
		return nil
	}
	// Git blob object identifier, including the type and byte length.
	h := sha1.New()
	fmt.Fprintf(h, "blob %d\x00", len(data))
	h.Write(data)
	if fmt.Sprintf("%x", h.Sum(nil)) != sh.SHA {
		return nil
	}
	return data
}
