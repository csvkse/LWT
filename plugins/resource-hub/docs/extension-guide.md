# LWT Resource Hub 扩展与来源接入指南

## 1. 接入方式分类

- **声明式 JSON 配置接入（免编译）**：适用于已内置协议适配器（`git-tree`、`rest-json`、`json-dataset`、`local-dir`、`html-css`、`mediawiki`、`opds`）。通过 UI「来源管理」或 `POST api/v1/providers/import` 校验、测试后原子生效，禁止执行任意脚本。
- **新协议 Go 适配器接入（编译接入）**：在 `internal/provider/` 实现 `Provider`（可选实现 `Syncer`），并在 `NewRegistry` 中通过 `RegisterAdapter(name, factory)` 注册。

## 2. 声明式配置安全约束

1. `schemaVersion` 必须为 `1`。
2. `baseUrl` 与 `allowedHosts` 严禁包含 `{{...}}` 模板变量；模板变量仅允许作为 `query` 的参数值（运行时统一 URL 编码）。
3. 除 `local-dir` 外，所有网络来源必须显式声明 `allowedHosts`，仅允许 HTTPS（端口 443），连接时校验并绑定公网 IP，每跳重定向复核。
4. 禁止在 `headers` 中写入 `Authorization` / `Cookie` 明文凭据；导出配置时自动剔除凭据引用与敏感头。
5. 导入测试失败或校验失败时，原有效配置保持不变。

## 3. REST JSON 来源示例

```json
{
  "schemaVersion": 1,
  "id": "open-books-demo",
  "name": "公开书目示例",
  "adapter": "rest-json",
  "enabled": true,
  "resourceTypes": ["ebook"],
  "capabilities": ["search", "preview", "jump", "download", "convert"],
  "rightsStatus": "public-domain",
  "license": "Public Domain",
  "allowedHosts": ["api.example.com", "files.example.com"],
  "baseUrl": "https://api.example.com",
  "path": "/v1/books",
  "query": {
    "search": "{{keyword}}",
    "page": "{{page}}"
  },
  "itemsPath": "$.results[*]",
  "mapping": {
    "externalId": "$.id",
    "title": "$.title",
    "author": "$.authors[0].name",
    "language": "$.languages[0]",
    "formats": "$.formats"
  }
}
```
