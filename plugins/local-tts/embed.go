package localtts

import "embed"

// UIAssets embeds the static console UI. The same files are also embedded by
// cmd/local-tts so the binary is fully self-contained.
//
//go:embed all:ui
var UIAssets embed.FS
