# LWT Resource Hub API 示例

所有接口相对插件子路径下的 `api/v1/`，鉴权由 LWT 宿主 `platform_session` 托管。

## 1. 查询类型与来源

```http
GET api/v1/types
GET api/v1/providers
```

## 2. 发起与轮询聚合搜索

```http
POST api/v1/search
Content-Type: application/json

{
  "keyword": "黄帝内经",
  "type": "ancient-book",
  "format": "txt",
  "language": "zh"
}
```

返回 `202 Accepted` 及 `id`，随后轮询：

```http
GET api/v1/search/{id}
DELETE api/v1/search/{id}
```

## 3. 预览与入队下载

```http
GET api/v1/resources/{urlEncodedResourceId}/preview?formatId=txt
```

```http
POST api/v1/downloads
Content-Type: application/json

{
  "resourceId": "daizhige::子藏/医家/黄帝内经素问.txt",
  "formatId": "txt",
  "options": {
    "exportUtf8": true,
    "keepOriginal": true
  },
  "idempotencyKey": "demo-huangdi-001"
}
```

> 安全约束：客户端仅允许提交 `resourceId`、`formatId`、`options` 与 `idempotencyKey`，禁止提交任意 URL。

## 4. 任务控制与本地成品下载

```http
GET api/v1/downloads
POST api/v1/downloads/{id}/pause
POST api/v1/downloads/{id}/resume
POST api/v1/downloads/{id}/retry
DELETE api/v1/downloads/{id}

GET api/v1/files
GET api/v1/files/{id}/content
```

## 5. 本地库全文检索与章节合并

```http
GET api/v1/library/search?q=上古天真
POST api/v1/files/merge
Content-Type: application/json

{
  "fileIds": ["file-001", "file-002"],
  "title": "黄帝内经合集"
}
```
