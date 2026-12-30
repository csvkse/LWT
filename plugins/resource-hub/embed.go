package resourcehub

import "embed"

// UIAssets embeds the static console UI so the compiled binary is self-contained.
//
//go:embed all:ui
var UIAssets embed.FS
