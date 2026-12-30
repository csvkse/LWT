package sources

import "embed"

// BuiltinConfigs embeds the default declarative source definitions.
//
//go:embed *.json
var BuiltinConfigs embed.FS
