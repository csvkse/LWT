package provider

import (
	"archive/zip"
	"bytes"
	"testing"
)

func TestOfficialArchive(t *testing.T) {
	var buf bytes.Buffer
	w := zip.NewWriter(&buf)
	f, _ := w.Create("chinese-poetry-master/全唐诗/poet.tang.0.json")
	f.Write([]byte("hello\n"))
	w.Close()
	r, err := zip.NewReader(bytes.NewReader(buf.Bytes()), int64(buf.Len()))
	if err != nil {
		t.Fatal(err)
	}
	sh := discoveredShard{Path: "全唐诗/poet.tang.0.json", SHA: "ce013625030ba8dba906f756967f9e9ca394464a"}
	if string(verifiedShard(r, sh, 8)) != "hello\n" || verifiedShard(r, sh, 4) != nil {
		t.Fatal("size check")
	}
	sh.SHA = "invalid"
	if verifiedShard(r, sh, 8) != nil {
		t.Fatal("unverified blob")
	}
}
