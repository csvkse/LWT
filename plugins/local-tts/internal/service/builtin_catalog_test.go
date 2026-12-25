package service

import (
	"testing"

	"linuxwebtool.local/local-tts/internal/model"
)

func TestBuiltinVerifiedCatalogs(t *testing.T) {
	stDir := t.TempDir()
	for _, engine := range []string{model.BackendPiper, model.BackendKokoro} {
		cat, path, err := LoadCatalog(stDir, engine)
		if err != nil {
			t.Fatalf("%s builtin catalog invalid: %v", engine, err)
		}
		if len(cat.Entries) == 0 {
			t.Fatalf("%s builtin catalog empty", engine)
		}
		if path != catalogPath(stDir, engine) {
			t.Fatalf("unexpected catalog path %q", path)
		}
		for _, e := range cat.Entries {
			if e.ID == "" || e.Version == "" || e.Source == "" || len(e.Files) == 0 {
				t.Fatalf("%s builtin entry incomplete: %+v", engine, e)
			}
			for _, f := range e.Files {
				if !isBuiltinTrustedFileURL(f.URL) {
					t.Fatalf("builtin url not trusted: %s", f.URL)
				}
				if len(f.SHA256) != 64 || f.Size <= 0 {
					t.Fatalf("builtin file missing verification data: %+v", f)
				}
			}
		}
	}
	if isBuiltinTrustedFileURL("https://example.com/model.onnx") {
		t.Fatalf("non-builtin url treated as trusted")
	}
	// Admin catalog file takes priority over the built-in default.
	admin := model.Catalog{
		Version: 1, Engine: model.BackendPiper,
		Entries: []model.CatalogEntry{{
			ID: "admin_voice", Version: "1", Source: "https://example.com/voices",
			Files: []model.ModelFileSpec{{
				Name: "admin_voice.onnx", URL: "https://example.com/admin_voice.onnx",
				SHA256: shaHex([]byte("x")), Size: 1,
			}},
		}},
	}
	writeTestCatalog(t, stDir, model.BackendPiper, admin)
	cat, _, err := LoadCatalog(stDir, model.BackendPiper)
	if err != nil || len(cat.Entries) != 1 || cat.Entries[0].ID != "admin_voice" {
		t.Fatalf("admin catalog did not override builtin: %+v err=%v", cat, err)
	}
}
