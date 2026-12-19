/**
 * 零依赖 Chromium CDP 布局与低高度交互冒烟脚本。
 * 覆盖：
 *   1. 桌面远程节点态 1024 / 1280 / 1440px：顶栏 <nav> 与 NodeSwitcher 零重叠（gapPx >= 8）、无横向溢出、RemoteNodeBanner 可见；
 *   2. 移动端低高度 375×667：顶栏/底栏隐藏、菜单抽屉节点芯片不被 Flex 裁切边框（clipped === false）；
 *   3. 零未捕获 Runtime.exceptionThrown。
 *
 * 用法（需本机或容器内已安装 Chromium 与 Node 22+）：
 *   LWT_TOKEN=<jwt> LWT_NODE_JSON='{"id":"...","name":"prodfordev71","endpoint":"...","mode":"full"}' \
 *     node scripts/verify-layout-smoke.mjs --base http://127.0.0.1:5272
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';

function parseArg(flag, fallback = '') {
  const idx = process.argv.indexOf(flag);
  return idx >= 0 && idx + 1 < process.argv.length ? process.argv[idx + 1] : fallback;
}

const baseUrl = parseArg('--base', process.env.LWT_BASE_URL || 'http://127.0.0.1:5272').replace(/\/$/, '');
const token = process.env.LWT_TOKEN || '';
const nodeJson = process.env.LWT_NODE_JSON || '';
const debugPort = Number(parseArg('--port', '9269'));
const chromiumBin = ['/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome']
  .find((p) => fs.existsSync(p));

if (!token) {
  console.error('缺少环境变量 LWT_TOKEN（管理员 JWT，请勿写入代码库或日志）');
  process.exit(2);
}
if (!chromiumBin) {
  console.error('未找到 Chromium 可执行文件（可在 lwt-remote-browser:local 容器内运行）');
  process.exit(2);
}

const userJson = JSON.stringify({ userName: 'admin', role: 'admin' });
const remoteNode = nodeJson ? JSON.parse(nodeJson) : null;
const chrome = spawn(
  chromiumBin,
  ['--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage', `--remote-debugging-port=${debugPort}`, 'about:blank'],
  { stdio: 'ignore' },
);

async function waitForCdp(dbg) {
  for (let i = 0; i < 40; i++) {
    try {
      const r = await fetch(`${dbg}/json/version`);
      if (r.ok) return;
    } catch { /* retry */ }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Chromium CDP 未在 ${dbg} 就绪`);
}

let ws;
const failures = [];
const pageErrors = [];
const report = { desktop: {}, lowHeight: null, pageErrors };

try {
  const dbg = `http://127.0.0.1:${debugPort}`;
  await waitForCdp(dbg);
  const target = await (await fetch(`${dbg}/json/new?${encodeURIComponent(`${baseUrl}/app/#/login`)}`, { method: 'PUT' })).json();
  ws = new WebSocket(target.webSocketDebuggerUrl);
  let seq = 0;
  const pending = new Map();
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) {
      const p = pending.get(m.id);
      pending.delete(m.id);
      if (m.error) p.reject(new Error(m.error.message));
      else p.resolve(m.result);
    } else if (m.method === 'Runtime.exceptionThrown') {
      pageErrors.push(m.params.exceptionDetails?.text || 'uncaught exception');
    }
  };
  await new Promise((resolve) => { ws.onopen = resolve; });

  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++seq;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
  const evalJs = async (expression) => {
    const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) {
      throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text || 'evaluate error');
    }
    return r.result?.value;
  };

  await send('Runtime.enable');
  await send('Network.enable');
  await send('Page.enable');
  const host = new URL(baseUrl).hostname;
  await send('Network.setCookie', { name: 'lwt_token', value: token, domain: host, path: '/' });
  await new Promise((r) => setTimeout(r, 400));
  await evalJs(
    `localStorage.setItem('lwt_token', ${JSON.stringify(token)});`
    + `localStorage.setItem('lwt_user', ${JSON.stringify(userJson)});`
    + (remoteNode ? `localStorage.setItem('lwt_active_node', ${JSON.stringify(JSON.stringify(remoteNode))});` : `localStorage.removeItem('lwt_active_node');`),
  );
  await send('Page.navigate', { url: `${baseUrl}/app/#/` });
  await new Promise((r) => setTimeout(r, 1500));

  for (const vw of [1024, 1280, 1440]) {
    await send('Emulation.setDeviceMetricsOverride', { width: vw, height: 800, deviceScaleFactor: 1, mobile: false });
    await new Promise((r) => setTimeout(r, 300));
    const metric = await evalJs(`(function(){
      var items = Array.from(document.querySelectorAll('header nav > *')).filter(function(el){ return el.getBoundingClientRect().width > 0; });
      var navRight = items.length ? Math.max.apply(null, items.map(function(el){ return el.getBoundingClientRect().right; })) : 0;
      var sw = document.querySelector('[data-testid="node-switcher"]');
      var swLeft = sw ? sw.getBoundingClientRect().left : 9999;
      return {
        navRight: Math.round(navRight),
        switcherLeft: Math.round(swLeft),
        gapPx: Math.round(swLeft - navRight),
        bannerVisible: !!document.querySelector('[data-testid="remote-node-banner"]'),
        overflowX: document.documentElement.scrollWidth > window.innerWidth + 1
      };
    })()`);
    report.desktop[`w${vw}`] = metric;
    if (metric.gapPx < 8) failures.push(`desktop ${vw}px 顶栏重叠或间距不足 (gapPx=${metric.gapPx})`);
    if (metric.overflowX) failures.push(`desktop ${vw}px 出现横向溢出`);
    if (remoteNode && !metric.bannerVisible) failures.push(`desktop ${vw}px 远程态未渲染 RemoteNodeBanner`);
  }

  await send('Emulation.setDeviceMetricsOverride', { width: 375, height: 667, deviceScaleFactor: 2, mobile: true });
  await new Promise((r) => setTimeout(r, 500));
  await evalJs('document.querySelector(".floating-dock-trigger")?.click()');
  await new Promise((r) => setTimeout(r, 300));
  await evalJs('document.querySelector("[data-floating-action=low-height-nav]")?.click()');
  await new Promise((r) => setTimeout(r, 600));
  const low = await evalJs(`(function(){
    var hdr = document.querySelector('.app-header');
    var bar = document.querySelector('[data-testid="drawer-node-switcher"]');
    var btn = bar ? bar.querySelector('button') : null;
    var barR = bar ? bar.getBoundingClientRect() : null;
    var btnR = btn ? btn.getBoundingClientRect() : null;
    return {
      headerHidden: hdr ? getComputedStyle(hdr).display === 'none' : true,
      hasDrawerBar: !!bar,
      clipped: (barR && btnR) ? (btnR.top < barR.top - 0.5 || btnR.bottom > barR.bottom + 0.5) : false,
      overflowX: document.documentElement.scrollWidth > window.innerWidth + 1
    };
  })()`);
  report.lowHeight = low;
  if (!low.headerHidden) failures.push('375x667 低高度模式未隐藏顶栏');
  if (!low.hasDrawerBar) failures.push('375x667 抽屉缺少节点切换条');
  if (low.clipped) failures.push('375x667 抽屉节点芯片上下边框被裁切');
  if (low.overflowX) failures.push('375x667 出现横向溢出');

  if (pageErrors.length > 0) failures.push(`页面存在 ${pageErrors.length} 条未捕获异常`);
  console.log(JSON.stringify({ ok: failures.length === 0, failures, report }, null, 2));
  if (failures.length > 0) process.exitCode = 1;
} finally {
  try { ws?.close(); } catch { /* ignore */ }
  chrome.kill();
}
