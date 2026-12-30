# LWT Resource Hub 资源搜索与下载中心实施方案

2026-12-30 · 方案基线。本文描述目标和验收条件，实际支持范围以测试记录及使用指南为准。

## 1. 用户路径和边界

从 LWT 插件页进入资源中心，选择古籍、电子书、诗词等类型，输入书名或作者，按来源、格式和语言筛选。来源独立显示等待、结果、空集、超时或失败。选择版本预览，勾选单项或批量入队。关闭页面后继续工作，重新进入可查看进度、错误与本地文件，支持保存到浏览器。默认优先 TXT，原文和转换产物分开保存。桌面表格和移动卡片共享状态，按钮展示忙碌与失败原因，过期请求不得覆盖新结果。

只接入允许使用的公开或已授权资源。区分检索、预览、跳转、下载、转换五种能力。权限不明时只给出处。记录版本、作者、许可和来源链接，禁用来源不删除历史文件。

## 2. 插件边界与目录

参考 plugins/daily-english/plugin.json 和 embed.go。新建 plugins/resource-hub，manifestVersion 3、Resident、native、package、container，二进制 resource-hub serve --listen 127.0.0.1:{port} --state-dir {stateDir}。宿主分配端口、platform_session 认证、subpath_proxy、stripPrefix。原生 ESM 使用相对路径并内嵌 UI。核对现有路由和存储权限，不改宿主，不新增裸露端口。未确认用户隔离前按单实例共享库设计，限制入口到有管理权限的用户，指南明确可见范围。

| 目录 | 职责 |
| --- | --- |
| cmd/resource-hub、embed.go、ui | 启停、静态资源、搜索、下载、本地库、收藏、来源和设置 |
| internal/domain、provider、sources/ | 统一契约、注册表、内置来源配置 |
| internal/search、download、processor | 聚合、调度、原文校验、转码和导出 |
| internal/api、storage、security | HTTP、迁移、网络与文件权限 |
| testdata、docs | 离线样本、扩展指南和接口实例 |

先核对宿主可复用的下载能力，缺口由插件的 Go HTTP 引擎实现。SQLite 优先选兼容项目静态构建的驱动，迁移版本化。数据仅写 stateDir，分离数据库、sources、indexes、partial、downloads、exports、cache。任务和文件持久化，缓存可重建。删除任务不连带删除成品。

## 3. 扩展契约

类型使用字符串 ID 注册。来源声明 id、schemaVersion、adapter、resourceTypes、capabilities、limits 和允许域名。Resource 包含内部 id、sourceId、externalId、type、title、authors、language、edition、detailUrl、formats、rightsStatus、metadata。格式含 formatId、MIME、编码、大小和可选可信摘要。以来源和外部 ID 唯一定位，标题、作者、卷次仅用于分组，保留各版本。文件按 SHA-256 检测重复。

Provider 提供 Info、Search(ctx, query, cursor)、Detail(ctx, id)、Resolve(ctx, id, formatId)、HealthCheck(ctx)。Resolve 只在服务端生成 DownloadPlan。DownloadEngine 按计划类型执行并回报进度，Processor 按输入输出格式转换。新增协议通过 Go 注册表编译接入，已有协议通过校验后的 JSON 配置接入，禁止执行脚本。示意配置如下，实施时用真实样本固定映射契约。

~~~json
{
  "schemaVersion": 1, "id": "gutendex", "adapter": "rest-json",
  "resourceTypes": ["ebook","ancient-book"],
  "baseUrl": "https://gutendex.com", "path": "/books/",
  "query": {"search":"{{keyword}}","page":"{{page}}"},
  "itemsPath": "$.results[*]",
  "mapping": {"externalId":"$.id","title":"$.title","author":"$.authors[0].name","formats":"$.formats"},
  "allowedHosts": ["gutendex.com","www.gutenberg.org","gutenberg.org"]
}
~~~

配置导入须校验版本、字段、域名、大小、冲突和映射，测试通过后原子替换，导出剔除凭据。模板变量仅可作为编码后的参数值。HTML 规则使用受限 CSS 选择器，站点变化以离线样本回归。

## 4. 搜索、索引与 API

殆知阁按 Git 树生成目录索引，检查截断，按提交或树 SHA 增量更新，成功后切换索引，正文按需取回。Gutenberg 经 Gutendex 查目录，按 MIME 优选 UTF-8 TXT。Chinese Poetry 按数据集版本解析作者、标题和段落，保留换行。仅索引授权本地目录。各来源独立游标、限流和取消，中文短词支持子串检索。默认每来源超时 12 秒、每秒 1 请求、搜索缓存 15 分钟，可按站点收紧。

以下均相对 api/v1/，失败返回稳定错误码、可读原因和是否可重试。异步创建返回任务 ID，轮询为基线，SSE 可选。

| 方法及路径 | 约定 |
| --- | --- |
| GET types、providers | 类型、能力、来源状态 |
| POST search、GET/DELETE search/{id} | keyword、type、sourceIds、format、cursor，按来源返回部分结果或取消 |
| GET resources/{id}、resources/{id}/preview | 版本、许可、限长纯文本 |
| POST downloads、downloads/batch | 仅提交 resourceId、formatId、转换选项和幂等键 |
| GET downloads、POST downloads/{id}/pause、resume、retry、DELETE downloads/{id} | 查询及控制，非法状态转换返回 409 |
| GET files、files/{id}/content | 只读已登记成品，附件下载 |
| POST providers、providers/import、providers/{id}/test、providers/{id}/sync | 管理员配置、测试、同步 |
| PUT/DELETE providers/{id} | 更新或移除自定义来源 |

## 5. 下载一致性和安全

Queued → Resolving → Downloading → Verifying → Processing → Completed。非终态允许取消，下载可暂停，失败或暂停可重新排队。事务抢占任务，按任务版本拒绝过期回调。全局并发 4、单站 2，临时故障最多重试 3 次，遵守 Retry-After。重启时核对中断任务、临时文件与成品，保持手动暂停。续传须验证 ETag 或 Last-Modified、206 和 Content-Range，否则从头下载。临时文件经大小和摘要校验后同盘原子发布，冲突不得覆盖用户文件。

限制 HTTPS、端口和域名，连接时校验并绑定解析出的公网 IP，每跳重定向复核，拒绝回环、私网、链路本地和元数据地址。拒绝任意目标 URL、任意路径、符号链接逃逸。限制响应、解压、单文件与总容量，检查剩余空间。日志脱敏，凭据只存引用，写操作校验来源和权限，网页内容只作文本展示。编码优先 BOM 和明确声明，支持 UTF-8、UTF-16、GB18030/GBK、Big5，不确定时提示预览，禁止静默丢字。

## 6. 交付顺序与验收

1. P0 交付独立插件、四类来源（Git 目录、REST、JSON 数据集、本地）、搜索预览、单项与批量下载、任务恢复、原文与 UTF-8 导出、本地库。用离线样本验证黄帝内经、诗词换行、多站部分失败、重复任务、重启和非法路径。真实网络另行标注。
2. P1 增加来源编辑与导入导出、HTML、MediaWiki、OPDS、收藏历史、续传及健康检查。验收新增配置无需编译，错误配置不替换有效版本，断点文件一致。
3. P2 增加章节合并、简繁转换、EPUB/XML/PDF 文本层、全文索引、WebDAV/S3 和可选 aria2。逐项验证授权、样本与故障恢复，不自动安装外部服务。
4. P3 在核实接口与权限后按需接入 ReferenceRAG、磁盘浏览、TTS、通知、MCP 和进程外适配器。未授权的外部写入保持关闭。

每阶段先跑最小行为测试，再核对桌面、窄屏、宿主子路径和会话失效。按 AGENTS.md 远端优先构建，禁止擅自本地构建、部署或 Git 写操作。使用指南按 docs/feature-guides/TEMPLATE.md 记录实测范围，列出未验证项和回退方式。停用插件应保留状态目录及原始文件。
