# 共享 Playwright MCP 接入与回退

## 适用条件

同一网络命名空间、同一登录身份、彼此信任的 Agent 可以共用一个 remote-browser 工作进程。每个客户端仍有独立 MCP 会话，工具调用会访问同一个 Chrome。标签页、登录态和写操作可能互相影响，写操作应由使用方串行安排。不同账号、不同信任域或需要强隔离时禁止使用此模式。原始 CDP 仍是独立的本机受信任接口。

开关默认关闭。只开启共享服务不会减少已有 stdio 实例。需要在目标 Agent 上替换绑定并启动新会话，旧会话自然退出后才能比较内存。此改动不回收 agy、Paseo 或第三方服务。

## 实现与取舍

| 方案 | 取舍 |
|---|---|
| 每个 Agent 启动 stdio | 客户端兼容性好，保留作回退，进程数随会话增长 |
| 官方 CLI 加 --port | 实现简单，但在认证网关后还需防止本机客户端绕过网关直连第二个端口 |
| 官方 createConnection 和 StreamableHTTPServerTransport | 本次采用。复用 MCP 工具与传输协议，桥接负责鉴权，子进程通过私有目录中的 Unix 套接字接收请求，退出不会带走整个桥接 |
| 独立网关或多浏览器池 | 增加部署和路由成本，同一身份的共享场景暂不引入 |

依赖锁定在 [mcp-runtime](../plugins/remote-browser/mcp-runtime/package.json)，使用 [Playwright MCP](https://github.com/microsoft/playwright-mcp) 0.0.88 和 [MCP TypeScript SDK](https://github.com/modelcontextprotocol/typescript-sdk) 1.32.3。复用 agents-hub 的 HTTP 目录及 remote-browser 的 Sidecar 唤醒、CDP、接管锁、空闲计时和卷内密钥存储。

## 安装和启用

1. 在目标插件目录、使用插件运行身份和 Node 22 环境，确认 REMOTE_BROWSER_VOLUME_DIR 指向该插件的绝对卷路径。执行下列命令。安装器使用锁文件，不执行 npm 生命周期脚本，不覆盖已有运行库。离线环境可在相同平台预装后分发该卷内 runtime/playwright-mcp 目录。
   ```sh
   sh hooks/install-shared-mcp.sh
   ```
2. 按项目插件热更流程更新 remote-browser，确认没有正在执行的浏览器任务。在插件配置页勾选“启用共享 Playwright MCP”并保存。默认回环端口 18096，配置字段 sharedPlaywrightMcpPort。不要发布到外部网络。
3. 使用已认证的插件控制面读取 GET /shared-mcp/status。仅在受保护的配置流程中使用 GET /shared-mcp/credentials 返回的 url 和 headers，不打印响应。默认凭据有效期 10080 分钟，配置字段 sharedPlaywrightMcpTokenTtlMinutes。POST /shared-mcp/token/rotate 签发新凭据，POST /shared-mcp/token/revoke 撤销。二者会断开现有共享会话。
4. 在 agents-hub 新建独立 ID 如 lwt-browser-playwright-shared，传输 http，地址 http://127.0.0.1:18096/mcp，使用 Authorization 请求头。保留原 stdio 定义。先用测试 Agent 取消旧绑定并选中新绑定，检查预览和所有镜像路径，确认无额外授权后仅同步该目标。HTTP 请求头可能写入目标配置副本，仅允许受限目录与可信客户端。轮换后必须重新同步。禁止全量自动切换。
5. 同步前备份目录、绑定、托管清单及各目标文件，检查每项结果均为 synced，再用新会话实际调用工具。顶层 ok 不保证每项写入成功。失败时停止扩展，核对摘要，恢复本轮修改的配置与绑定，遇到并发编辑先合并。保留无关改动。

## 验收

在仓库根目录执行以下命令。第二个测试文件使用官方 SDK；未安装依赖会跳过。设置 LWT_TEST_CHROMIUM 为可执行 Chromium 的绝对路径后会运行真实 browser_snapshot 调用。测试使用临时配置和独立浏览器目录。

```sh
npm ci --prefix plugins/remote-browser/mcp-runtime --ignore-scripts --no-audit --no-fund
node --test plugins/remote-browser/tests/*.cjs tests/frontend/remote-browser-plugin-contract.test.mjs tests/frontend/agents-hub-mcp-tools.test.mjs
```

- 两个会话应有不同的会话 ID，状态中的 backend.pid 相同。服务按需启动，最多 32 个会话；空闲会话约 30 分钟后回收，全部离开后约 30 秒内释放工作进程。
- 拒绝错误 Host、Origin、代理头和无效 Bearer。GET /health 不应唤醒浏览器。人工接管会终止共享进程并断开代理上的旧 CDP WebSocket。交回、Sidecar 重启或旧会话返回 404 后重新初始化，不自动重放写操作。
- 目标节点仍需验证真实客户端兼容性、断线恢复、UI-03 与同负载 PSS、PSI 和工具延迟。对照[验收条件](agent-memory-final.md)，未达到目标不扩大范围。

## 回退

普通故障先恢复试点目标旧 stdio 绑定，核对工具权限与新会话后关闭共享开关。凭据或隔离异常先撤销令牌、关闭监听，再移除所有目标配置副本中的共享请求头。必要时热更回旧插件版本。不得批量停止其他 Agent 或重建自身容器。
