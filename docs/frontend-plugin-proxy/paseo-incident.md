# Paseo 子路径工作台故障复盘

问题出现在 ProdForDev 的 5272 实例，涉及 Paseo `0.21.3`。工作台入口为 `/app/#/workbench/paseo`，内层 Web UI 位于 `/plugins/paseo/web/`。

| 现象 | 已确认原因 | 修复与验证 |
| --- | --- | --- |
| `Unmatched Route` | Expo Router 读取浏览器地址，把挂载前缀当成内部路由。 | 匹配时剥离前缀，生成链接时保留前缀。浏览器重开工作台成功进入 Paseo。 |
| 自动连接失败 | 守护进程向浏览器发布容器内 loopback 地址，浏览器尝试连接自身的 localhost。 | 将匹配已配置守护进程端口的 loopback WebSocket 映射到插件入口。浏览器完成握手并进入工作区。 |
| 手动直连失败 | 请求到达代理，守护进程拒绝收到的 Origin，返回 `403 Origin not allowed`。 | 检查浏览器来源后，使用守护进程接受的 Origin 转发。实测已登录同源返回 `101`，跨站返回 `403`，无会话返回 `401`。手动直连进入工作区。 |
| 工作台短暂空屏 | 外层创建 iframe 后提前撤掉加载提示，Paseo 仍在下载并初始化。一次冷启动中主脚本解码后约 18.8 MB，加载约 3.4 秒。 | 等待 Paseo 渲染出内容再收起提示，超时可重试。浏览器观察到 iframe 空白期间提示保留，工作区出现后提示消失。 |
| 切换中文仍显示英文 | Metro 从站点根路径请求中文包，收到 `404`。懒加载的附件存储模块也受同类问题影响。 | 给 Expo 动态资源表加上插件前缀。浏览器实测中文包从插件路径返回 `200`，欢迎语和会话文案切换为中文。上游仍有个别英文文案。 |
| 无法完整验证链接配对 | 目标守护进程关闭 Relay，生成链接返回 `RELAY_DISABLED`。 | 已确认配对弹窗正常打开，端到端配对仍待验证。 |

部署采用 Paseo 插件热更新和主站前端静态热更新，均指向 5272。浏览器验收覆盖工作台入口、自动及手动直连、加载提示和简体中文。主脚本加载数据只代表一次现场观测。

实现与回归见 [Paseo 代理](../../plugins/paseo/lib/web-proxy.js)、[工作台视图](../../src/LinuxWebTool.WebHost/wwwroot/app/views/WorkbenchView.js)、[Paseo 转发契约测试](../../tests/frontend/paseo-plugin-contract.test.mjs)和[工作台加载测试](../../tests/frontend/workbench-iframe-loading.test.mjs)。
