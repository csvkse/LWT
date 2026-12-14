# 反向代理浏览器验证记录 · 2026-12-14

项目基线为 53a1ebc 与当时工作树。分项见 [Scramjet](scramjet-validation-results.md) 与 [Rammerhead](rammerhead-validation-results.md)，判定规则见[插件方案](proxy-browser-plugin-plan.md)。

## 试点决定

**两款均未达到放行标准。** 两个 Claude Code 适配器任务均在 600 秒超时，记录模型为 deepseek-v4.1-flash。主会话复核测试产物后补写报告。表中数字为原计划判定，不是命令成功率。

| 引擎 | 本地通过 | 部分验证 | 阻塞 | 最强证据 |
| --- | ---: | ---: | ---: | --- |
| Scramjet | 0 | 22 | 13 | 真实离线改写与独立 Wisp 回显，尚未串联 |
| Rammerhead | 1 | 28 | 6 | G-03 本机动态页面加载，包含动态模块、Worker 和 WS |

严格服务端改写场景优先继续验证 Rammerhead，依据是它已经跑通一条浏览器到服务器再到夹具的链路。不得由此推断跨站登录、隔离和性能优势。Scramjet 下一步需补齐固定版本应用集成层，证明目标导航真实经过 SW 与中继。两者共用的剩余条件为隔离测试网络、可区分的双出口、独立 HTTPS 代理站、工作台与可信身份撤销接口。先重测 G-01、G-06、G-11 至 G-14，再补账号切换、完整性能样本和回收。当前不能用公开网站或生产账号代替夹具。

回收复核时 Rammerhead 四个已知测试端口无监听，性能复测残留的一份合成会话文件已清除。运行目录保留测试脚本、依赖及证据，未部署常驻服务。

## 公共前提与限制

本机 Docker 入口为依赖 wslc 的包装器，docker info 报命令不可用，WSL 无可用运行环境。仓库未提供 plugins/proxy-browser 实现。本轮仅使用本地合成数据，未连接真实管理平台或配置网络隔离策略。不能凭回环组件测试证明服务器唯一出网、平台会话归属、DNS 策略或生产性能。

## 跨站工作台前提实验

用仓库 tests/smoke 的 Playwright 和系统 Chrome 158.0.8127.108，在全新浏览器上下文中模拟工作台沙箱。父页面位于 127.0.0.1，子页面位于 localhost 的另一端口。两个服务仅监听 IPv4 回环。桌面 1440×900 和 390×844 触摸仿真各三次，六次结果一致。未使用真实移动设备或单独强制禁用第三方 Cookie。

| 操作 | 观测 | 设计影响 |
| --- | --- | --- |
| 沙箱页检查安全上下文并读写存储 | 安全上下文为真，localStorage 可读写，SameSite=Lax 测试 Cookie 未读回 | 不以普通跨站 Cookie 可用为前提，未测其他 Cookie 属性 |
| 等待 SW ready 后立即请求夹具 | controller 为空，首个请求由夹具服务返回 | 首次导航必须等控制权与引擎握手均就绪，超时显示错误 |
| 等待 controllerchange 后重复请求 | SW 返回 controlled | 为首航增加实际接管探针 |
| 注销并检查注册数量 | 注销成功，数量为零，当前文档仍返回 controlled | 先在服务端撤权，移除旧受控文档，不凭注册列表判定清理完成 |
| 重新加载父页并重建子文档 | controller 为空，恢复夹具原响应 | 回收验收检查新文档及旧连接 |

该实验仅验证浏览器生命周期。测试 SW 是最小夹具，不是 Scramjet，未发起外站请求。仅作 SJ-01、SJ-07、G-11、R-03 的辅助证据，不计为引擎通过。

### 复现与样本

在仓库根目录用 Node 从标准输入执行以下 JavaScript，重复三次。每轮结束关闭临时浏览器及两个监听器。

```js
const { chromium } = require('./tests/smoke/node_modules/playwright');
const http = require('node:http');
const listen = server => new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
(async()=>{
 const site=http.createServer((req,res)=>{
   res.setHeader('Cache-Control','no-store');
   if(req.url==='/sw.js'){
    res.setHeader('Content-Type','application/javascript');
    return res.end("self.addEventListener('activate',e=>e.waitUntil(self.clients.claim()));self.addEventListener('fetch',e=>{if(new URL(e.request.url).pathname==='/probe')e.respondWith(new Response('controlled'))})");
   }
   res.setHeader('Content-Type','text/html');res.end('<body>fixture</body>');
 });
 await listen(site);
 const origin='http://localhost:'+site.address().port;
 const shell=http.createServer((req,res)=>{res.setHeader('Content-Type','text/html');res.end('<iframe sandbox="allow-scripts allow-forms allow-same-origin allow-downloads allow-modals allow-popups" src="'+origin+'/"></iframe>')});
 await listen(shell);
 let b;
 try{
 b=await chromium.launch({channel:'chrome',chromiumSandbox:true});
 console.log('Chrome',b.version());
 for(const width of [1440,390]){
 const ctx=await b.newContext({viewport:{width,height:width===390?844:900},isMobile:width===390,hasTouch:width===390});
 const page=await ctx.newPage();
 await page.goto('http://127.0.0.1:'+shell.address().port);
 const frame=page.frames().find(f=>f.url().startsWith(origin));
 if(!frame)throw Error('fixture missing');
 const result=await frame.evaluate(async()=>{
 const r={secure:isSecureContext};
 try{
 localStorage.setItem('test','fixture');r.storage=localStorage.getItem('test')==='fixture';
 document.cookie='test=1; SameSite=Lax';r.laxCookie=document.cookie.includes('test=1');
 const sw=await navigator.serviceWorker.register('/sw.js');
 await Promise.race([navigator.serviceWorker.ready,new Promise((_,rej)=>setTimeout(()=>rej(Error('timeout')),5000))]);
 r.atReady=!!navigator.serviceWorker.controller;
 r.first=await (await fetch('/probe')).text();
 if(!navigator.serviceWorker.controller)await new Promise((resolve,reject)=>{
 const timer=setTimeout(()=>reject(Error('control timeout')),5000);
 navigator.serviceWorker.addEventListener('controllerchange',()=>{clearTimeout(timer);resolve()},{once:true});
 });
 r.next=await (await fetch('/probe')).text();
 r.unregister=await sw.unregister();r.after=await (await fetch('/probe')).text();
 r.remaining=(await navigator.serviceWorker.getRegistrations()).length;
 }catch(e){r.error=e.name+' '+e.message}
 finally{localStorage.clear()}
 return r;
 });
 await page.reload();
 const replacement=page.frames().find(f=>f.url().startsWith(origin));
 result.newDoc=await replacement.evaluate(async()=>({controller:!!navigator.serviceWorker.controller,fetch:await (await fetch('/probe')).text()}));
 console.log(JSON.stringify({width,...result}));await ctx.close();
 }
 }finally{if(b)await b.close();site.close();shell.close()}
})().catch(e=>{console.error(e);process.exitCode=1});
```

一次运行的原始输出如下，其余两轮相同。

```text
Chrome 158.0.8127.108
{"width":1440,"secure":true,"storage":true,"laxCookie":false,"atReady":false,"first":"<body>fixture</body>","next":"controlled","unregister":true,"after":"controlled","remaining":0,"newDoc":{"controller":false,"fetch":"<body>fixture</body>"}}
{"width":390,"secure":true,"storage":true,"laxCookie":false,"atReady":false,"first":"<body>fixture</body>","next":"controlled","unregister":true,"after":"controlled","remaining":0,"newDoc":{"controller":false,"fetch":"<body>fixture</body>"}}
```
