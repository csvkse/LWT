# Rammerhead 验证报告（第二轮补测）

2026-12-14 · [原计划](rammerhead-validation-plan.md) · [首轮结果](rammerhead-validation-results.md)

**未达到试点门槛。** 按原计划复核共 35 项，本地通过 7、失败 1、部分 23、阻塞 4。RH-04 的测试日志出现合成口令参数，生产接入前须解决。详见[隔离网络与联合判定](proxy-browser-validation-round2.md)。

Windows 浏览器测试只使用回环合成站点。另在 WSL 独立网络中运行同一版本的代理和 HTTP 客户端。未使用真实平台账号或外部目标站。

## 1. 环境与快照

- 快照 `9d1bafa000e1b31de24379a7620389a3ecbfe1d9`；Rammerhead 1.3.1；testcafe-hammerhead 31.7.1。
- 源码归档 SHA256 `62a224a4ce3ec71d08271f5d1ad85bb7790f6260e2a746c4f1f16a75d9c2a190`；`package-lock.json` SHA256 `e41769319d6db51f3fd0bff74ba987fbde089bde357126502ff3a034c143bfd4`。
- Node v26.4.0（Windows）；系统 Chrome 158.0.8127.108，视口 1440×900；Playwright 1.56.1；16 逻辑核。
- 夹具：FIX-A 动态站（首屏/根相对与绝对子资源/动态 import/Worker/WS/CSP+XFO）、FIX-B 回显站、FIX-C 登录站（宽 Domain Cookie + localStorage + IndexedDB）、FIX-D 跳转站（跨站 302、`target=_blank`、跨源子资源）、G-14 两层 iframe 页、P-04 WS 延迟页。账号、密码、Cookie 值均为占位符合成值。

## 2. 第二轮新增实测

| ID | 判定 | 实测 |
| --- | --- | --- |
| G-04 | 通过 | 登录后 `/fixc/protected` 返回 `protected ok`；刷新后仍为 `protected ok`；退出后为 `denied`。代理会话 Cookie 名被重写为 `s｜<会话>｜sid｜…`，域仅 `localhost`。 |
| G-05 | 通过 | 跨站 302（FIX-A→localhost 夹具）最终仍在代理 `:18080`；`target=_blank` 新窗口落在代理跨域入口 `:18081`，内容为 `FIX-B cross origin`；浏览器直连目标请求 0。跨源图片元素加载状态 complete 但 `naturalWidth=0`（夹具为 1×1 GIF），跨源图片渲染结论不作强断言。 |
| G-07 | 部分 | 三个会话写入后分别读到自身的 localStorage、Cookie 和 IndexedDB 值。新会话先写后读，未证明写入前无残留，未覆盖双站与平台换号。 |
| G-08 | 部分 | 目标设置 IP 域 Cookie 后浏览器只见 localhost。IP 不能代表可注册父域，未接入平台。 |
| G-14 | 部分 | 见第 4 节。 |
| G-10 | 部分 | 停进程后新请求 `connection-refused`；浏览器内既有 WS 在 3 ms 内观测到关闭；停止后导航为 `net::ERR_CONNECTION_REFUSED` 显式失败。工作台可读错误页未覆盖。 |
| P-01 | 通过 | FIX-A 冷启动 30 次（每样本新会话和页面，复用浏览器上下文，计时不含创建会话，非冷进程）：失败 0，中位数 117 ms，第 29 个有序样本 128 ms；同会话热加载 30 次：失败 0，中位数 75 ms，第 29 个有序样本 97 ms。原始样本 `out/p01.csv`。 |
| P-02 | 部分 | 热加载页面 longtask 条目 0；单浏览器单页面采样，未做跨浏览器重复，不作为上限结论。 |
| P-03 | 部分 | 200 ms 固定采样代理 Node 进程：单会话 CPU 均值 0.5%（0.03 s/6.4 s），峰值 RSS 181.4 MB；3 并发均值 1.6%（0.14 s/8.6 s），峰值 RSS 184.5 MB；会话文件 40 个/21 120 字节。出口字节未插桩，仅有请求数。 |
| P-04 | 通过 | WS 同序列 28 条消息经代理：中位数 1 ms，最小 0 ms，最大 2 ms；服务端第 15 条后主动关闭触发重连 1 次，失败 0。原始数据 `out/p04.json`。 |
| R-03 | 通过 | 代理源 `clearDataForOrigin` 后未刷新读取：localStorage `["acct"]`→`[]`，IndexedDB `["g07-db"]`→`[]`，SW 0、Cache 0。服务端会话文件不受客户端清理影响（需 R-04）。 |
| R-04 | 通过 | 停进程后删除会话文件 43 个，目录复查为 0；重启代理成功；旧会话查询 `not found`，旧地址 HTTP 404；未构造真实崩溃残留。 |

## 3. 首轮遗留、无环境不能闭环

| ID | 判定 | 原因 |
| --- | --- | --- |
| RH-01 | 部分 | 匿名/错误口令创建删除均 403，合法创建 200；枚举入口与平台认证前置未全测。 |
| RH-02 | 部分 | 16 并发会话 ID 唯一且 32 位十六进制；会话为 bearer ID，源码无 owner 字段，未证明归属绑定。 |
| RH-03 | 部分 | 删除后 `sessionexists=not found`；TTL 20 分钟；未验证最小权限、到期销毁与崩溃清理。 |
| RH-04 | 失败 | 复核本轮 traffic 日志，48 行匹配合成口令参数名。违反凭据不得落日志的要求，未复制原始值。测试使用 HTTP，TLS 终点待验证。 |
| RH-05 | 部分 | 本轮实测：代理接受对回环夹具的建连并返回 200，建连处无内网/回环拒绝策略；按约束未访问元数据/真实内网。判据要求的生产出口策略未部署，故只判部分。 |
| RH-06 | 部分 | 动态 import=42、Worker=pong、WS=echo:hello；SRI 与全部域属性组合未覆盖。 |
| RH-07 | 部分 | 包声明 MIT，快照内无 LICENSE 文件；依赖许可未逐项复核；快照后提交数 0（GitHub API）。 |
| G-01 | 部分 | Windows 浏览器未见直连，WSL 独立 HTTP 客户端证明代理出口可区分。尚未把工作台、双目标与隔离出口接在同一轮。 |
| G-06 | 部分 | 停服后 Chrome 明确报错，目标零新增。WSL 独立 HTTP 客户端也验证了停服无响应，但未在同一隔离网运行浏览器和真实控制台。 |
| G-02 | 部分 | FIX-B 未见平台 Cookie/Authorization，Referer 不含平台信息；未接入真实平台头注入。 |
| G-09 / G-11 / G-12 / G-13 | 阻塞 | 无平台联动、无 CONSOLE 工作台、引擎无票据机制、无强制出口策略服务；按约束不访问平台与真实内网，不伪造。 |
| R-01 / R-02 | 部分 | 引擎无票据/撤销 API；停进程后入口不可达、旧会话不恢复为实测。平台侧主动撤销路径不适用。 |
| R-05 | 部分 | 未修改网络策略，故无策略恢复动作，也未回归其他插件。 |
| E-01…E-05 | 部分 | 已留请求日志、代理/夹具日志、前后存储快照、P-01/P-03/P-04 原始数据；未生成标准 HAR，浏览器证据与 WSL 出口对照分开采集。 |

## 4. G-14 状态

**G-14 部分验证。** 实测：外层页 `outer.html` 内嵌 `mid.html`，`mid` 内真实加载代理页（代理 iframe 地址 `http://localhost:18080/<session>/…`，页内标记 `FIX-A first paint`，子资源/动态 import/Worker/WS 结果齐全）。从非授权窗口共发送 10 条 `navigate`/`state`（含伪造 `session` 字段）消息：顶层地址保持 `http://127.0.0.1:18090/g14/outer.html`，代理 iframe 保持代理路径，帧内地址未变；`mid` 帧转发侧观测到 `{"type":"state","session":"forged"}`，证明消息确实可达但被代理页忽略（代理客户端无 `message` 监听，不执行导航）。限制：本环境无平台，**“平台凭据不得下发给代理页”这一分支未覆盖**，故 G-14 仅覆盖合成场景，不能外推为平台集成结论。

## 5. 证据与清理

- 证据目录：`~/.agent-orchestration/runs/20261214T222024-5af80f/scratch/`，含 `out/summary2.json`、`out/fixup.json`、`out/final.json`、`out/p01.csv`、`out/p03.csv`、`out/p04.json`、`evidence/proxy.log`、`evidence/fixture.log`。会话 ID 与 Cookie 值未复制进仓库；日志中 `pwd` 为占位符口令。
- 本轮结束状态：fixture 与代理进程全部退出，`18080/18081/18090/18091` 无 LISTEN（仅 TIME_WAIT）；`rh-sessions` 目录清空为 0 个文件；未触碰他人目录。
- 复现脚本：`scratch/round2.js`（主套件）、`scratch/fixup.js`（G-05/G-14/R-03 修正复测）、`scratch/fixture/server.js`（夹具）。

## 6. 与首轮的差异

累计本地通过 G-03、G-04、G-05、P-01、P-04、R-03、R-04。其余结果依第 2 至 4 节判定。浏览器直接打开代理页的结果不能替代工作台集成验证。
