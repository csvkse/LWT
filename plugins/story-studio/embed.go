package storystudio

import "embed"

// UIAssets embeds the static console UI into the binary.
//
//go:embed all:ui
var UIAssets embed.FS

// PresetAssets embeds downloaded SillyTavern official presets.
//
//go:embed all:presets
var PresetAssets embed.FS
