package uiassistant

import "embed"

// UIAssets holds the embedded management UI files.
//
//go:embed ui/index.html
var UIAssets embed.FS
