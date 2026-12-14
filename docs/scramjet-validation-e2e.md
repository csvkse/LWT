# Scramjet v2.1.0 端到端联调记录

> 本机最低链路通过。测试使用自建回环夹具，目标域隔离、平台接入和断线反馈待验证。
> 关联：[验证计划](scramjet-validation-plan.md)、[第二轮记录](scramjet-validation-round2.md)、[首轮结果](scramjet-validation-results.md)。

## 1. 本次联调范围

浏览器测试外壳 → 官方 Controller Worker → Scramjet 核心 → Epoxy transport → Wisp → 固定的本机 HTTP 夹具。测试外壳复用了上游示例的 Worker 加载方式。

- 通过判据为目标 DOM 可见、CSS 生效、Wisp 建立目标 TCP 流，且目标侧记录两条请求。
- 另测：断开中继后的新请求失败与存量连接清理。
- 仅回环网络；不访问公网目标、平台或内网；不读真实凭据；不改系统配置；不做 Git 写入。

## 2. 环境与包

Windows、Node 26.4.0、Chrome 158.0.8127.108、Scramjet 2.1.0、Controller 0.1.0、Epoxy 3.0.2 及 Wisp 0.5.4。沿用首轮校验的固定版本。Controller 发布包完整性声明以 npm 元数据为准。

## 3. 实际执行与证据

Claude Code 适配器派单在 460 秒超时，完成依赖准备和初稿。记录模型为 deepseek-v4.1-flash。主会话用保留的依赖、官方 Controller 发布物独立完成多轮实测。

上游示例通过 `controller.sw.js` 注册经典 Worker，窗口先加载核心脚本，再加载 `controller.api.js`，随后初始化控制器与传输。注册进入 activated，页面取得控制权。上轮手工将核心 ESM 直接导入模块型 Worker，触发了浏览器缺少 Blob URL API 的求值错误。本次按官方入口执行，未加载诊断占位函数。参见[官方 Worker 示例](https://github.com/MercuryWorkshop/scramjet/blob/v2.1.0/packages/demo/public/sw.js)及[示例初始化](https://github.com/MercuryWorkshop/scramjet/blob/v2.1.0/packages/demo/src/index.tsx)。

## 4. 用例结果

| 验证项 | 判定 | 证据 |
| --- | --- | --- |
| 官方 Worker 注册和接管 | 通过 | Chrome 观测到 activated 且 controller 存在 |
| 单次页面与 CSS 请求 | 通过 | iframe 显示 Wisp fixture，CSS 计算颜色为 rgb(12, 34, 56)。Wisp 建立一个目标 TCP 流。目标记录 /index 和 /app.css 各一次，浏览器请求拦截记录目标直连为 0 |
| 中继断开后导航 | 部分 | 手动关闭连接，拒绝重新握手。2.5 秒观测窗口内目标请求总数仍为 2、直连计数为 0、存量中继连接为 0。iframe 保留旧页面，未显示可读错误 |
| 测试回收 | 通过 | SW 注销返回 true，浏览器关闭，回环服务与升级连接关闭 |

复现脚本位于 `~/.agent-orchestration/runs/20261214T224157-56ecbc/scratch/run/independent-chain.cjs`。从仓库根目录执行。测试使用此前保留的依赖和系统 Chrome，创建临时端口并在 finally 中关闭。Wisp 配置仅放行夹具主机和当轮端口。

## 5. 结论与阻塞

Scramjet 的本机浏览器端到端链路已通过，可以用此入口继续做工作台原型。浏览器与代理使用同一回环主机，未测独立 HTTPS 代理域、真实工作台、身份撤销、跨站登录和完整客户端出网。断线需设计可见状态与超时反馈。
