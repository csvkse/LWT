module lwt/obsidian-vault

go 1.24.0

require (
	github.com/fsnotify/fsnotify v1.8.0
	github.com/yuin/goldmark v1.7.8
	go.abhg.dev/goldmark/wikilink v0.6.0
	gopkg.in/yaml.v3 v3.0.1
	lwt/shared/lwtkit v0.0.0
)

require golang.org/x/sys v0.13.0 // indirect

replace lwt/shared/lwtkit => ../_shared/lwtkit
