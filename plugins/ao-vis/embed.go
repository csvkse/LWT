package aovis

import "embed"

// UIAssets 是零构建 Vanilla ESM 前端资源（index.html / style.css / app.js）。
//
//go:embed ui/*
var UIAssets embed.FS
