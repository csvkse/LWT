package service

import (
	"strings"

	"linuxwebtool.local/local-tts/internal/model"
)

// Built-in trusted catalogs. Every hash/size below was verified on 2026-12-25
// by downloading the official files into a private scratch directory and
// computing SHA256 + size locally (files were not executed and are not
// committed to the repository). Administrators can override these catalogs
// by placing {stateDir}/catalogs/<engine>.json, which always takes priority.
func builtinCatalog(engine string) model.Catalog {
	switch engine {
	case model.BackendPiper:
		return model.Catalog{
			Version: 1,
			Engine:  model.BackendPiper,
			Entries: []model.CatalogEntry{{
				ID:      "en_US-lessac-medium",
				Version: "main-6f75de4",
				Source:  "https://huggingface.co/rhasspy/piper-voices/tree/main/en/en_US/lessac/medium",
				License: "Blizzard 2013 Lessac (see MODEL_CARD)",
				Files: []model.ModelFileSpec{
					{
						Name:   "en_US-lessac-medium.onnx",
						URL:    "https://huggingface.co/rhasspy/piper-voices/resolve/main/en/en_US/lessac/medium/en_US-lessac-medium.onnx",
						SHA256: "5efe09e69902187827af646e1a6e9d269dee769f9877d17b16b1b46eeaaf019f",
						Size:   63201294,
					},
					{
						Name:   "en_US-lessac-medium.onnx.json",
						URL:    "https://huggingface.co/rhasspy/piper-voices/resolve/main/en/en_US/lessac/medium/en_US-lessac-medium.onnx.json",
						SHA256: "efe19c417bed055f2d69908248c6ba650fa135bc868b0e6abb3da181dab690a0",
						Size:   4885,
					},
				},
			}},
		}
	case model.BackendKokoro:
		return model.Catalog{
			Version: 1,
			Engine:  model.BackendKokoro,
			Entries: []model.CatalogEntry{{
				ID:      "v1.0-int8",
				Version: "model-files-v1.0",
				Source:  "https://github.com/thewh1teagle/kokoro-onnx/releases/tag/model-files-v1.0",
				License: "Apache-2.0 (weights)",
				Files: []model.ModelFileSpec{
					{
						Name:   "kokoro-v1.0.int8.onnx",
						URL:    "https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0/kokoro-v1.0.int8.onnx",
						SHA256: "6e742170d309016e5891a994e1ce1559c702a2ccd0075e67ef7157974f6406cb",
						Size:   92361271,
					},
					{
						Name:   "voices-v1.0.bin",
						URL:    "https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0/voices-v1.0.bin",
						SHA256: "bca610b8308e8d99f32e6fe4197e7ec01679264efed0cac9140fe9c29f1fbf7d",
						Size:   28214398,
					},
				},
			}},
		}
	}
	return model.Catalog{Version: 1, Engine: engine}
}

// isBuiltinTrustedFileURL reports whether rawURL exactly matches a file URL
// declared in the built-in verified catalogs. Only these URLs may follow the
// strict official CDN redirect allowlist; admin catalogs never gain redirects.
func isBuiltinTrustedFileURL(rawURL string) bool {
	rawURL = strings.TrimSpace(rawURL)
	for _, engine := range managedEngines() {
		for _, e := range builtinCatalog(engine).Entries {
			for _, f := range e.Files {
				if f.URL == rawURL {
					return true
				}
			}
		}
	}
	return false
}
