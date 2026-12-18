'use strict';

/**
 * Live acceptance verifier for the deployed Proxy Browser interactive preview.
 *
 * Drives the REAL deployed LWT UI on ProdForDev (default http://10.126.1.70:5272)
 * with Playwright purely as an external browser driver:
 *   - real login via existing env/.envprodfordev credentials (never logged)
 *   - UI Plugins -> proxy-browser console (existing ingress asset) -> 交互预览
 *   - task-owned unique qa-smoke site created via the console form, then deleted
 *   - real deployed /_control preview calls (no route fulfillment, no bindings,
 *     no injected app, no synthetic HTML, no network substitutes)
 *   - sandboxed Chromium (chromiumSandbox: true) + renderer sandbox evidence
 *   - iframe isolation and zero direct third-party browser requests
 *   - safe cropped screenshots of #preview-card only, cleanup verified in finally
 *
 * Run from repo root:
 *   node tools/proxy-browser-preview-poc/verify-live.cjs
 */

const fs = require('node:fs');
const path = require('node:path');
const cp = require('node:child_process');
const crypto = require('node:crypto');

const ROOT = path.resolve(__dirname, '..', '..');
const ENV_FILE = process.env.LWT_ENV_FILE || path.join(ROOT, 'env', '.envprodfordev');
const BASE = String(process.env.LWT_TARGET_URL || 'http://10.126.1.70:5272').replace(/\/+$/, '');
const TARGET_LABEL = 'LWT ProdForDev Node 70 (port 5272)';
const ARTIFACT_DIR = path.join(ROOT, 'artifacts', 'live-acceptance', 'pb-integration');
const REPORT_MD = path.join(ARTIFACT_DIR, 'report.md');
const PLAYWRIGHT_FALLBACK = 'E:/Content/Caches/npm-cache/_npx/9833c18b2d85bc59/node_modules/playwright';
const CHROMIUM_FALLBACK = 'E:/Content/Caches/ms-playwright/chromium-1248/chrome-win64/chrome.exe';
const ENTRY_URL = 'https://en.wikipedia.org/wiki/Web_browser';
const RESOURCE_HOST = 'thumb.wikimedia.org';
const UPSTREAM_HOSTS = ['en.wikipedia.org', 'thumb.wikimedia.org', 'wikimedia.org', 'wikipedia.org'];
const RUN_ID = crypto.randomBytes(3).toString('hex');
const SITE_ID = `qa-smoke-${RUN_ID}`;
const SITE_NAME = `QA smoke live ${RUN_ID}`;
const SEARCH_QUERY = `lwt live preview qa ${RUN_ID}`;
const CONTROL_BASE_PATH = '/plugins/proxy-browser/_control';
const CONSOLE_ASSET_PATH = '/api/Plugins/proxy-browser/Assets/index.html';

function loadPlaywright() {
  const candidates = [process.env.PLAYWRIGHT_MODULE, 'playwright', PLAYWRIGHT_FALLBACK].filter(Boolean);
  for (const candidate of candidates) {
    try {
      const mod = require(candidate);
      if (mod && mod.chromium) {
        let version = null;
        try {
          const pkgPath = require.resolve(candidate + '/package.json');
          version = JSON.parse(fs.readFileSync(pkgPath, 'utf8')).version;
        } catch (_) {}
        return { mod, resolvedFrom: candidate, version };
      }
    } catch (_) {}
  }
  throw new Error('playwright_not_found');
}

function loadEnvFile(file) {
  const out = {};
  const text = fs.readFileSync(file, 'utf8');
  for (const line of text.split(/\r?\n/)) {
    const match = /^([A-Za-z0-9_]+)=(.*)$/.exec(line);
    if (!match) continue;
    let value = match[2].trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
    out[match[1]] = value;
  }
  return out;
}

function redact(value, env) {
  let text = String(value == null ? '' : value);
  for (const key of Object.keys(env || {})) {
    if (!/PASS|SECRET|TOKEN|KEY/i.test(key)) continue;
    const secret = env[key];
    if (secret && secret.length >= 4) text = text.split(secret).join('[REDACTED]');
  }
  text = text.split(BASE).join('<LWT-TARGET>');
  text = text.replace(/([?&][^=\s"']+)=[^&\s"']+/g, '$1=[REDACTED]');
  text = text.replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [REDACTED]');
  return text.slice(0, 600);
}

function safeUrlParts(url) {
  try {
    const u = new URL(url);
    return { origin: u.origin, host: u.hostname.toLowerCase(), path: u.pathname, queryPresent: !!u.search, protocol: u.protocol };
  } catch (_) {
    return { origin: '<invalid>', host: '<invalid>', path: '<invalid>', queryPresent: false, protocol: '' };
  }
}

function wait(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

/* Discover the container's operator-configured egress proxy (normal site control
 * `upstreamProxyUrl`). Value is only typed into the console form, never logged. */
function discoverUpstreamProxy() {
  const fromEnv = String(process.env.PB_UPSTREAM_PROXY || '').trim();
  if (fromEnv) return fromEnv;
  try {
    const res = cp.spawnSync('pwsh', [
      '-NoProfile', '-File', path.join(ROOT, 'scripts', 'deploy-remote.ps1'),
      '-Mode', 'Official', '-ProdForDev', '-Node', '70',
      '-RemoteExec', 'docker exec linuxwebtool-prodfordev printenv HTTPS_PROXY'
    ], { encoding: 'utf8', timeout: 60000, windowsHide: true });
    if (res.status === 0 && res.stdout) {
      const matches = String(res.stdout).match(/^https?:\/\/\S+$/gm) || [];
      const value = matches.map((line) => line.trim()).pop();
      if (value) return value;
    }
  } catch (_) {}
  return '';
}

/* Reused selectively from verify-real.cjs: OS process tree sandbox evidence. */
function inspectChromeProcessTree(rootPid) {
  const script = "Get-CimInstance Win32_Process -Filter \"Name='chrome.exe'\" | Select-Object ProcessId,ParentProcessId,CommandLine | ConvertTo-Json -Compress";
  const out = cp.execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, windowsHide: true
  }).trim();
  if (!out) return { rootFound: false, processCount: 0, typeCounts: {}, forbiddenFlagCounts: {}, queryOk: false };
  const parsed = JSON.parse(out);
  const list = Array.isArray(parsed) ? parsed : [parsed];
  const ids = new Set([rootPid]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const proc of list) {
      if (ids.has(proc.ParentProcessId) && !ids.has(proc.ProcessId)) {
        ids.add(proc.ProcessId);
        changed = true;
      }
    }
  }
  const mine = list.filter((proc) => ids.has(proc.ProcessId));
  const typeCounts = {};
  const forbiddenFlagCounts = {
    '--no-sandbox': 0,
    '--disable-sandbox': 0,
    '--disable-gpu-sandbox': 0,
    '--disable-setuid-sandbox': 0
  };
  for (const proc of mine) {
    const args = String(proc.CommandLine || '');
    const typeMatch = /--type=([^\s]+)/.exec(args);
    const type = typeMatch ? typeMatch[1] : 'browser';
    typeCounts[type] = (typeCounts[type] || 0) + 1;
    for (const flag of Object.keys(forbiddenFlagCounts)) {
      if (new RegExp('(?:^|\\s)' + flag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(?:\\s|=|$)').test(args)) {
        forbiddenFlagCounts[flag] += 1;
      }
    }
  }
  return {
    queryOk: true,
    rootFound: mine.some((proc) => proc.ProcessId === rootPid),
    processCount: mine.length,
    typeCounts,
    forbiddenFlagCounts,
    forbiddenFlagTotal: Object.values(forbiddenFlagCounts).reduce((a, b) => a + b, 0)
  };
}

function shortJson(value, maxLen) {
  let text = '';
  try { text = JSON.stringify(value); } catch (_) { text = String(value); }
  if (text === undefined) text = String(value);
  const limit = maxLen || 420;
  return text.length > limit ? text.slice(0, limit - 3) + '...' : text;
}

function mdCell(value) {
  return String(value == null ? '' : value).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}

function writeReport(result) {
  const lines = [];
  const runtime = result.runtime || {};
  lines.push('# Proxy Browser 交互预览真机验收报告（ProdForDev70 独立部署）');
  lines.push('');
  lines.push('> 日期：' + result.generatedAt);
  lines.push('> 结果：' + (result.ok ? '**通过**（全部断言通过）' : '**失败**（存在未通过断言或清理未验证）'));
  lines.push('> 范围：仅 ProdForDev Node 70 上 hot-update `proxy-browser` 插件；唯一测试站点 `' + SITE_ID + '`（运行结束已删除）；无 Git 写入；无端口/DNS/Caddy/应用变更。');
  lines.push('');
  lines.push('## 1. 结果与复现');
  lines.push('');
  lines.push('- 脚本：`tools/proxy-browser-preview-poc/verify-live.cjs`（仅将 Playwright 作为外部浏览器驱动；无 route fulfill、无 binding、无注入应用、无合成 HTML/网络替代、无不安全参数）。');
  lines.push('- 复现（仓库根目录，凭据仅运行时读取 `env/.envprodfordev`，不打印/不落盘）：');
  lines.push('');
  lines.push('```powershell');
  lines.push('node tools/proxy-browser-preview-poc/verify-live.cjs');
  lines.push('```');
  lines.push('');
  lines.push('- 目标：' + TARGET_LABEL + '；登录页 `/app/#/login` 真实提交登录；经 UI `#/plugins` 打开 `proxy-browser` 控制台，再点击 `交互预览`。');
  lines.push('- 运行环境：Node `' + runtime.node + '`；Playwright `' + runtime.playwright + '`（' + runtime.playwrightResolvedFrom + '）；Chromium `' + runtime.chromium + '`（`' + runtime.chromiumExecutable + '`）；`chromiumSandbox: true`、headless、无 `--no-sandbox`。');
  lines.push('- 测试站点（任务专属唯一 qa-smoke，通过控制台表单创建并在 finally 删除）：id=`' + SITE_ID + '`；entry=`' + ENTRY_URL + '`；authority=`en.wikipedia.org`；channel=`proxy`；persistence=`ephemeral`；egressMode=`public-only`；allowedResourceHosts=`' + RESOURCE_HOST + '`。');
  lines.push('- 断言：' + result.checks.filter((c) => c.pass).length + ' / ' + result.checks.length + ' 通过' + (result.error ? '；致命错误：`' + mdCell(result.error.split('\n')[0].slice(0, 240)) + '`' : '') + '。');
  lines.push('');
  lines.push('## 2. 真实部署 /_control 预览请求证据');
  lines.push('');
  if (result.diagnostics) lines.push('- 诊断（错误时控制台状态，脱敏）：`' + shortJson(result.diagnostics, 620) + '`。');
  lines.push('- 控制面请求（路径已归一化，查询串/token 不记录）：');
  for (const req of result.control.requests || []) {
    lines.push('  - `' + req.method + ' ' + req.path + '` -> `' + req.status + '`' + (req.action ? ' action=`' + req.action + '`' : '') + (req.valueFields ? ' valueFields=`' + req.valueFields.join(',') + '`' : '') + ' (' + req.phase + ')');
  }
  lines.push('- 浏览器网络：同源请求 `' + result.network.sameOriginRequests + '`；第三方 HTTP(S) 请求 `' + result.network.thirdPartyRequests + '`（上游主机直连 `' + result.network.directUpstreamRequests + '`）；被 CSP 在浏览器内拦截、未发出网络的探针尝试 `' + shortJson(result.network.cspBlockedProbeAttempts, 260) + '`；未捕获页面错误 `' + result.errors.pageErrors + '`。');
  lines.push('- 隔离探针（子帧内良性本地输入；未产生浏览器网络请求）：`' + shortJson(result.content.isolation, 520) + '`。');
  lines.push('');
  lines.push('## 3. 浏览器沙箱证据（`chromiumSandbox: true`）');
  lines.push('');
  const sb = result.sandbox || {};
  if (sb.os) {
    lines.push('- OS 进程树：查询成功=`' + sb.os.queryOk + '`，根进程匹配=`' + sb.os.rootFound + '`，进程数 `' + sb.os.processCount + '`，类型 `' + shortJson(sb.os.typeCounts, 180) + '`，禁用沙箱参数计数 `' + sb.os.forbiddenFlagTotal + '`（`' + shortJson(sb.os.forbiddenFlagCounts, 180) + '`）。');
  }
  if (sb.chrome) {
    lines.push('- `chrome://sandbox` 正证据：Renderer 行 `' + sb.chrome.rendererRows + '`，沙箱有效行 `' + sb.chrome.sandboxedRendererRows + '`，未沙箱 Renderer=`' + sb.chrome.anyRendererNotSandboxed + '`；样本 `' + shortJson(sb.chrome.sample, 320) + '`。');
  }
  lines.push('');
  lines.push('## 4. 预览内容与交互证据');
  lines.push('');
  lines.push('- 初始页面：`' + shortJson(result.content.initial, 520) + '`。');
  lines.push('- 真实图片解码：`' + shortJson(result.content.image, 460) + '`。');
  lines.push('- 真实链接点击与返回：`' + shortJson(result.content.link, 560) + '`。');
  lines.push('- 真实 GET 搜索（输入 `' + SEARCH_QUERY + '`）：`' + shortJson(result.content.form, 620) + '`。');
  lines.push('- 子帧沙箱属性 / CSP / DOM 审计：`' + shortJson(result.content.frame, 600) + '`。');
  lines.push('');
  lines.push('## 5. 逐项断言');
  lines.push('');
  lines.push('| ID | 结果 | 断言 | 观测（脱敏） |');
  lines.push('| :--- | :--- | :--- | :--- |');
  for (const check of result.checks) {
    lines.push('| ' + mdCell(check.id) + ' | ' + (check.pass ? 'PASS' : 'FAIL') + ' | ' + mdCell(check.name) + ' | `' + mdCell(shortJson(check.observed, 340)) + '` |');
  }
  lines.push('');
  lines.push('## 6. 截图（仅裁剪可信预览卡片 `#preview-card`，公开内容 + 状态条，无凭据/Token/Cookie）');
  lines.push('');
  for (const shot of result.evidence.screenshots || []) {
    lines.push('- `' + shot.file + '`（' + shot.bytes + ' bytes，' + shot.scope + '）');
  }
  lines.push('');
  lines.push('## 7. 清理与保护既有配置');
  lines.push('');
  lines.push('- 清理：`' + shortJson(result.cleanup, 640) + '`。');
  lines.push('- 既有配置：运行前站点 `' + (result.baseline.siteIds || []).join(',') + '`，会话数 `' + result.baseline.sessionCount + '`；清理后站点 `' + ((result.cleanup && result.cleanup.sitesAfter) || []).join(',') + '`，会话数 `' + (result.cleanup && result.cleanup.sessionCountAfter) + '`；配置快照 `' + shortJson(result.baseline.config, 160) + '`。');
  lines.push('');
  lines.push('## 8. 下一步');
  lines.push('');
  lines.push(result.ok
    ? '- 无需修复；可继续保留本报告与截图作为 ProdForDev70 交互预览真机验收证据。'
    : '- 按上方失败断言修复（仅限已授权的 `plugins/proxy-browser/lib/preview.js` / `ui/index.html`），重跑插件测试、热更并重跑本脚本。');
  lines.push('');
  if (!result.ok && result.checks.some((c) => !c.pass)) {
    lines.push('## 9. 失败项');
    lines.push('');
    for (const check of result.checks.filter((c) => !c.pass)) {
      lines.push('- `' + check.id + '` ' + check.name + '：`' + shortJson(check.observed, 600) + '`');
    }
    if (result.error) lines.push('- 错误：`' + mdCell(result.error.split('\n')[0].slice(0, 300)) + '`');
    lines.push('');
  }
  fs.writeFileSync(REPORT_MD, lines.join('\n'), 'utf8');
}

function isConsoleFrame(frame, baseOrigin) {
  try {
    const u = safeUrlParts(frame.url());
    if (u.origin !== baseOrigin) return false;
    return u.path === CONSOLE_ASSET_PATH
      || u.path === '/api/Plugins/proxy-browser/Assets/ui/index.html'
      || u.path === '/plugins/proxy-browser/'
      || u.path === '/plugins/proxy-browser/ui/index.html';
  } catch (_) { return false; }
}

async function findConsoleFrame(page, baseOrigin) {
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    for (const frame of page.frames()) {
      if (!isConsoleFrame(frame, baseOrigin)) continue;
      try {
        const ready = await frame.evaluate(() => Boolean(
          document.getElementById('btn-new-site') && document.getElementById('site-cards') && document.getElementById('preview-card')
        ));
        if (ready) return frame;
      } catch (_) {}
    }
    await wait(150);
  }
  throw new Error('proxy_browser_console_frame_not_found');
}

async function findChildFrame(page, consoleFrame) {
  const deadline = Date.now() + 25000;
  while (Date.now() < deadline) {
    for (const frame of page.frames()) {
      if (frame === page.mainFrame() || frame === consoleFrame) continue;
      try {
        const hasChild = await frame.evaluate(() => Boolean(window.__LWT_PREVIEW_CHILD__ && window.__LWT_PREVIEW_CHILD__.snapshot));
        if (hasChild) return frame;
      } catch (_) {}
    }
    await wait(120);
  }
  throw new Error('opaque_preview_child_frame_not_found');
}

/* In-console API readback using the console's own same-origin session token
 * (read from the iframe URL inside the page; never returned or logged). */
async function frameApi(frame, method, apiPath, body) {
  return frame.evaluate(async ({ method: m, apiPath: p, body: b }) => {
    const token = new URL(location.href).searchParams.get('token') || '';
    const headers = {};
    if (token) headers.Authorization = 'Bearer ' + token;
    if (b !== undefined) headers['Content-Type'] = 'application/json';
    const res = await fetch(p, {
      method: m,
      headers,
      credentials: 'same-origin',
      cache: 'no-store',
      body: b === undefined ? undefined : JSON.stringify(b)
    });
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch (_) { data = null; }
    return { status: res.status, data };
  }, { method, apiPath: CONTROL_BASE_PATH + apiPath, body });
}

async function main() {
  if (!fs.existsSync(ENV_FILE)) throw new Error('env_file_missing');
  const env = loadEnvFile(ENV_FILE);
  if (!env.WEB_ADMIN_PASSWORD) throw new Error('env_admin_password_missing');
  const { mod: playwright, resolvedFrom, version: playwrightVersion } = loadPlaywright();
  const executablePath = process.env.CHROMIUM_EXECUTABLE || (fs.existsSync(CHROMIUM_FALLBACK) ? CHROMIUM_FALLBACK : undefined);
  fs.mkdirSync(ARTIFACT_DIR, { recursive: true });

  const result = {
    ok: false,
    generatedAt: new Date().toISOString(),
    runtime: {
      node: process.version,
      playwright: playwrightVersion,
      playwrightResolvedFrom: resolvedFrom,
      chromium: null,
      chromiumExecutable: executablePath || 'playwright-default',
      launchOptions: { headless: true, chromiumSandbox: true, args: ['--disable-gpu'] }
    },
    baseline: { siteIds: [], sessionCount: null, config: null },
    control: { requests: [] },
    network: { sameOriginRequests: 0, thirdPartyRequests: 0, directUpstreamRequests: 0, thirdPartySamples: [] },
    errors: { pageErrors: 0, samples: [] },
    sandbox: { os: null, chrome: null },
    content: {},
    cleanup: { verified: false, preview: null, site: null, sitesAfter: [], sessionCountAfter: null, configAfter: null, dialogs: [] },
    evidence: { screenshots: [] },
    checks: [],
    error: null
  };
  const addCheck = (id, name, pass, observed) => { result.checks.push({ id, name, pass: !!pass, observed }); };

  const pageErrors = [];
  const thirdPartyRaw = [];
  const cspBlockedAttempts = [];
  let cspBlockedUriSet = new Set();
  let sameOriginRequestCount = 0;
  const controlRequests = [];
  const dialogs = [];
  let phase = 'login';
  let browser = null;
  let context = null;
  let page = null;
  let consoleFrame = null;
  let childFrame = null;
  let loginStatus = null;
  let preSiteIds = null;
  let preSessionCount = null;
  let preConfigSnapshot = null;
  let createdSite = false;
  let previewCreated = false;
  let consoleReachable = false;
  let sandboxPage = null;

  try {
    browser = await playwright.chromium.launch({
      executablePath,
      headless: true,
      chromiumSandbox: true,
      args: ['--disable-gpu']
    });
    result.runtime.chromium = await browser.version();
    const cdp = await browser.newBrowserCDPSession();
    const processInfo = await cdp.send('SystemInfo.getProcessInfo');
    const browserRoot = processInfo.processInfo.find((p) => p.type === 'browser');
    const rootPid = browserRoot ? browserRoot.id : null;

    context = await browser.newContext({
      viewport: { width: 1440, height: 1000 },
      deviceScaleFactor: 1,
      locale: 'en-US',
      serviceWorkers: 'block',
      acceptDownloads: false
    });

    context.on('request', (request) => {
      const rawUrl = request.url();
      if (!/^https?:\/\//i.test(rawUrl)) return;
      const parts = safeUrlParts(rawUrl);
      if (parts.origin === BASE) {
        sameOriginRequestCount += 1;
        return;
      }
      thirdPartyRaw.push({ phase, origin: parts.origin, path: parts.path, url: rawUrl, resourceType: request.resourceType() });
    });
    if (typeof context.on === 'function') {
      context.on('weberror', (errEvent) => {
        const err = errEvent && errEvent.error ? errEvent.error : errEvent;
        pageErrors.push({ phase, message: redact(err && err.message ? err.message : err, env) });
      });
    }

    page = await context.newPage();
    page.on('dialog', async (dialog) => {
      const message = redact(dialog.message(), env);
      if (message.includes(SITE_ID)) {
        dialogs.push({ accepted: true, kind: 'delete-qa-smoke-site' });
        try { await dialog.accept(); } catch (_) {}
      } else {
        dialogs.push({ accepted: false, kind: 'unexpected' });
        try { await dialog.dismiss(); } catch (_) {}
      }
    });
    page.on('pageerror', (err) => {
      pageErrors.push({ phase, message: redact(err && err.message ? err.message : err, env) });
    });
    page.on('requestfailed', (request) => {
      const rawUrl = request.url();
      if (!/^https?:\/\//i.test(rawUrl)) return;
      const failure = (request.failure() && request.failure().errorText) || 'unknown';
      if (!/ERR_BLOCKED_BY_CSP/i.test(failure)) return;
      const parts = safeUrlParts(rawUrl);
      cspBlockedAttempts.push({ phase, origin: parts.origin, path: parts.path, url: rawUrl, resourceType: request.resourceType(), error: 'ERR_BLOCKED_BY_CSP' });
    });
    page.on('response', (response) => {
      const req = response.request();
      const u = safeUrlParts(response.url());
      if (u.origin === BASE && u.path === '/api/Auth/Login') loginStatus = response.status();
      if (u.origin !== BASE) return;
      if (!u.path.startsWith(CONTROL_BASE_PATH + '/')) return;
      const normalizedPath = u.path.replace(/\/previews\/[^/]+/, '/previews/<id>');
      const entry = { phase, method: req.method(), path: normalizedPath, status: response.status() };
      if (/\/previews\/<id>\/actions$/.test(normalizedPath)) {
        try {
          const parsed = JSON.parse(req.postData() || 'null');
          if (parsed && typeof parsed.action === 'string') entry.action = parsed.action;
          if (parsed && parsed.values && typeof parsed.values === 'object') entry.valueFields = Object.keys(parsed.values).sort();
        } catch (_) {}
      }
      controlRequests.push(entry);
    });

    // ---------- 1. Real login via existing confidential config ----------
    await page.goto(BASE + '/app/#/login', { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.waitForSelector('input[type="password"]', { timeout: 20000 });
    await page.fill('input[autocomplete="username"]', env.WEB_ADMIN_USER || 'admin');
    await page.fill('input[type="password"]', env.WEB_ADMIN_PASSWORD);
    await page.click('button[type="submit"]');
    await page.waitForFunction(() => !location.hash.includes('/login'), null, { timeout: 30000 });
    const cookies = await context.cookies(BASE);
    addCheck('LIVE-LOGIN-01', 'real LWT login on ProdForDev70 via /app/#/login using env config (not intercepted)', loginStatus === 200 && cookies.length > 0, { loginStatus, sessionCookiesPresent: cookies.length > 0 });

    // ---------- 2. UI Plugins -> proxy-browser console ----------
    phase = 'plugins';
    await page.goto(BASE + '/app/#/plugins', { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.waitForFunction(() => document.body.innerText.includes('白名单反代浏览器'), null, { timeout: 30000 });
    const openHandle = await page.evaluateHandle(() => {
      const labelRe = /^(打开视图|打开工作台|打开)$/;
      let best = null;
      let bestDepth = 99;
      for (const b of Array.from(document.querySelectorAll('button'))) {
        const txt = (b.textContent || '').replace(/\s+/g, ' ').trim();
        if (!labelRe.test(txt)) continue;
        let el = b.parentElement;
        let depth = 1;
        while (el && depth <= 10) {
          if ((el.textContent || '').includes('白名单反代浏览器')) {
            if (depth < bestDepth) { best = b; bestDepth = depth; }
            break;
          }
          el = el.parentElement;
          depth += 1;
        }
      }
      return best;
    });
    const openButton = openHandle.asElement();
    if (!openButton) throw new Error('proxy_browser_plugin_open_button_not_found');
    await openButton.scrollIntoViewIfNeeded();
    await openButton.click({ timeout: 8000 });
    consoleFrame = await findConsoleFrame(page, BASE);
    await consoleFrame.waitForSelector('button[data-preview-site]', { timeout: 25000 });
    consoleReachable = true;
    addCheck('UI-CONSOLE-01', 'UI Plugins lists proxy-browser and opens its deployed console (real ingress asset)', consoleReachable, { consolePath: CONSOLE_ASSET_PATH, opened: true });

    // Baseline readback via the console's own session.
    const preSitesRes = await frameApi(consoleFrame, 'GET', '/sites');
    if (preSitesRes.status !== 200 || !preSitesRes.data || !Array.isArray(preSitesRes.data.sites)) {
      throw new Error('console_sites_readback_failed:' + preSitesRes.status);
    }
    preSiteIds = preSitesRes.data.sites.map((s) => s.siteId).sort();
    const preSessionsRes = await frameApi(consoleFrame, 'GET', '/sessions');
    preSessionCount = preSessionsRes.data && Array.isArray(preSessionsRes.data.sessions) ? preSessionsRes.data.sessions.length : null;
    const preConfigRes = await frameApi(consoleFrame, 'GET', '/config');
    preConfigSnapshot = preConfigRes.data && preConfigRes.data.config ? {
      enabled: preConfigRes.data.config.enabled,
      riskNoticeAckVersion: preConfigRes.data.config.riskNoticeAckVersion,
      debugMode: preConfigRes.data.config.debugMode
    } : null;
    result.baseline = { siteIds: preSiteIds, sessionCount: preSessionCount, config: preConfigSnapshot };
    if (preSiteIds.includes(SITE_ID)) throw new Error('qa_smoke_site_already_exists');
    const upstreamProxy = discoverUpstreamProxy();

    // ---------- 3. Create task-owned qa-smoke site via normal UI controls ----------
    await consoleFrame.click('#btn-new-site');
    await consoleFrame.waitForSelector('#f-siteId', { state: 'visible', timeout: 8000 });
    await consoleFrame.fill('#f-siteId', SITE_ID);
    await consoleFrame.fill('#f-name', SITE_NAME);
    await consoleFrame.fill('#f-entryUrl', ENTRY_URL);
    await consoleFrame.fill('#f-authority', 'en.wikipedia.org');
    await consoleFrame.selectOption('#f-channel', 'proxy');
    await consoleFrame.selectOption('#f-persistence', 'ephemeral');
    await consoleFrame.selectOption('#f-egressMode', 'public-only');
    await consoleFrame.fill('#f-allowedResourceHosts', RESOURCE_HOST);
    if (upstreamProxy) await consoleFrame.fill('#f-upstreamProxyUrl', upstreamProxy);
    if (!(await consoleFrame.locator('#f-enabled').isChecked())) await consoleFrame.locator('#f-enabled').check();
    await consoleFrame.click('#btn-save-site');
    await consoleFrame.waitForSelector(`button[data-preview-site="${SITE_ID}"]`, { timeout: 25000 });
    createdSite = true;
    const afterCreateSites = await frameApi(consoleFrame, 'GET', '/sites');
    const createdSitesList = (afterCreateSites.data && afterCreateSites.data.sites) || [];
    const createdSiteObj = createdSitesList.find((s) => s.siteId === SITE_ID);
    const priorSiteStillPresent = preSiteIds.every((id) => createdSitesList.some((s) => s.siteId === id));
    const proxyOk = upstreamProxy ? Boolean(createdSiteObj && createdSiteObj.upstreamProxyUrl) : !(createdSiteObj && createdSiteObj.upstreamProxyUrl);
    addCheck('UI-SITE-01', 'qa-smoke site created via console form with approved controls; prior sites preserved', !!createdSiteObj && createdSiteObj.entryUrl === ENTRY_URL && createdSiteObj.authority === 'en.wikipedia.org' && createdSiteObj.channel === 'proxy' && createdSiteObj.persistence === 'ephemeral' && createdSiteObj.egressMode === 'public-only' && createdSiteObj.allowedResourceHosts.includes(RESOURCE_HOST) && proxyOk && priorSiteStillPresent, { siteId: SITE_ID, channel: createdSiteObj && createdSiteObj.channel, persistence: createdSiteObj && createdSiteObj.persistence, egressMode: createdSiteObj && createdSiteObj.egressMode, allowedResourceHosts: createdSiteObj && createdSiteObj.allowedResourceHosts, upstreamProxyConfigured: Boolean(createdSiteObj && createdSiteObj.upstreamProxyUrl), priorSiteIds: preSiteIds });

    // ---------- 4. Open interactive preview from the console UI ----------
    phase = 'preview';
    await consoleFrame.click(`button[data-preview-site="${SITE_ID}"]`);
    await consoleFrame.waitForFunction(() => {
      const card = document.getElementById('preview-card');
      const api = window.__LWT_PREVIEW__;
      if (!card || !api) return false;
      const s = api.snapshot();
      return card.style.display !== 'none' && s.state === 'rendering' && s.bound === true && !!s.pageId && s.currentPath === '/wiki/Web_browser';
    }, null, { timeout: 45000 });
    childFrame = await findChildFrame(page, consoleFrame);
    await childFrame.waitForFunction(() => {
      const c = window.__LWT_PREVIEW_CHILD__;
      if (!c) return false;
      const s = c.snapshot();
      return Boolean(s.pageId && s.renderedNodes > 5 && s.rootText && s.rootText.length > 300);
    }, null, { timeout: 25000 });
    await childFrame.waitForFunction(() => {
      const imgs = Array.from(document.querySelectorAll('img[data-resource]'));
      return imgs.length > 0 && imgs.some((img) => img.dataset.state === 'loaded' && img.naturalWidth > 0 && img.naturalHeight > 0);
    }, null, { timeout: 25000 }).catch(() => {});
    await wait(400);

    const initialConsole = await consoleFrame.evaluate(() => window.__LWT_PREVIEW__.snapshot());
    previewCreated = Boolean(initialConsole.previewId);
    const initialChild = await childFrame.evaluate(() => window.__LWT_PREVIEW_CHILD__.snapshot());
    const frameMeta = await consoleFrame.evaluate(() => {
      const f = document.getElementById('preview-frame');
      const card = document.getElementById('preview-card');
      return {
        sandbox: f ? f.getAttribute('sandbox') : null,
        referrerpolicy: f ? f.getAttribute('referrerpolicy') : null,
        srcdocPresent: Boolean(f && typeof f.srcdoc === 'string' && f.srcdoc.length > 0),
        statusStrip: card ? {
          upstream: card.dataset.upstream || null,
          path: card.dataset.path || null,
          http: card.dataset.http || null,
          session: card.dataset.session || null,
          resource: card.dataset.resource || null,
          form: card.dataset.form || null
        } : null
      };
    });
    const childCsp = await childFrame.evaluate(() => {
      const meta = document.querySelector('meta[http-equiv="Content-Security-Policy"]');
      return meta ? meta.getAttribute('content') || '' : '';
    });
    const childDomAudit = await childFrame.evaluate(() => ({
      scripts: document.querySelectorAll('script').length,
      scriptSrcs: document.querySelectorAll('script[src]').length,
      upstreamStyleLinks: document.querySelectorAll('link[rel~="stylesheet"]').length,
      framesOrObjects: document.querySelectorAll('iframe,object,embed').length,
      hrefs: document.querySelectorAll('[href]').length,
      formActions: document.querySelectorAll('form[action], [formaction]').length,
      httpSrcs: document.querySelectorAll('[src^="http"], [src^="//"]').length,
      inlineStyleAttrs: document.querySelectorAll('[style]').length,
      linksWithDataIds: document.querySelectorAll('a[role="link"][data-link]').length,
      imagesWithResourceIds: document.querySelectorAll('img[data-resource]').length,
      formCount: document.querySelectorAll('form[data-form]').length,
      bodyTextLength: (document.getElementById('lwt-preview-root')?.textContent || '').trim().length
    }));

    const openEntry = controlRequests.find((r) => r.method === 'POST' && /\/previews$/.test(r.path) && r.status === 201);
    const metaOk = frameMeta.statusStrip && frameMeta.statusStrip.upstream === 'en.wikipedia.org'
      && frameMeta.statusStrip.path === '/wiki/Web_browser'
      && frameMeta.statusStrip.http === '200'
      && frameMeta.statusStrip.session === 'ready';
    result.content.initial = {
      pageId: initialConsole.pageId,
      title: initialConsole.title,
      currentPath: initialConsole.currentPath,
      statusStrip: frameMeta.statusStrip,
      childPageId: initialChild.pageId,
      childTitle: initialChild.pageTitle,
      renderedNodes: initialChild.renderedNodes,
      textLength: initialChild.textLength,
      textSample: (initialChild.textSample || '').slice(0, 140)
    };
    addCheck('PREVIEW-OPEN-01', 'real deployed /_control POST /previews opens allowlisted site via console 交互预览; article text renders in opaque child', Boolean(openEntry) && initialConsole.state === 'rendering' && initialConsole.bound === true && metaOk && /web browser/i.test(initialChild.rootText || '') && initialChild.renderedNodes > 15 && initialChild.textLength > 300, result.content.initial);

    // ---------- 5. Real image decode via broker resource-request ----------
    const imgInfo = await childFrame.evaluate(() => {
      const imgs = Array.from(document.querySelectorAll('img[data-resource]'));
      const img = imgs.find((i) => i.dataset.state === 'loaded' && i.naturalWidth > 0) || imgs[0];
      return img ? {
        resourceId: img.dataset.resource,
        state: img.dataset.state,
        loaded: img.complete && img.naturalWidth > 0,
        naturalWidth: img.naturalWidth,
        naturalHeight: img.naturalHeight,
        srcPrefix: (img.src || '').slice(0, 32),
        alt: img.getAttribute('alt') || ''
      } : null;
    });
    const resourceEntry = controlRequests.find((r) => r.action === 'resource-request' && r.status === 200);
    const lastResource = initialConsole.lastResource || null;
    result.content.image = { childImage: imgInfo, lastResource, resourceActionObserved: Boolean(resourceEntry) };
    addCheck('PREVIEW-IMAGE-01', 'real approved public image fetched via /_control action resource-request and decodes in sandbox child', Boolean(imgInfo) && imgInfo.loaded === true && imgInfo.naturalWidth > 0 && imgInfo.naturalHeight > 0 && /^data:image\/(png|jpeg|webp|gif);base64,/.test(imgInfo.srcPrefix || '') && Boolean(lastResource) && lastResource.host === 'thumb.wikimedia.org' && String(lastResource.path || '').startsWith('/wikipedia/') && lastResource.status === 200 && lastResource.bytes > 500 && Boolean(resourceEntry) && String(frameMeta.statusStrip.resource || '').startsWith('granted:'), result.content.image);

    // ---------- 6. Opaque sandbox iframe / CSP / DOM isolation ----------
    const cspOk = /default-src 'none'/.test(childCsp) && /script-src 'nonce-/.test(childCsp) && /style-src 'nonce-/.test(childCsp)
      && /img-src data:/.test(childCsp) && /connect-src 'none'/.test(childCsp) && /frame-src 'none'/.test(childCsp)
      && /form-action 'none'/.test(childCsp) && !/unsafe-inline/.test(childCsp);
    const domOk = childDomAudit.scripts === 1 && childDomAudit.scriptSrcs === 0 && childDomAudit.upstreamStyleLinks === 0
      && childDomAudit.framesOrObjects === 0 && childDomAudit.hrefs === 0 && childDomAudit.formActions === 0
      && childDomAudit.httpSrcs === 0 && childDomAudit.inlineStyleAttrs === 0 && childDomAudit.bodyTextLength > 100;
    result.content.frame = { sandbox: frameMeta.sandbox, referrerpolicy: frameMeta.referrerpolicy, srcdocPresent: frameMeta.srcdocPresent, csp: childCsp, domAudit: childDomAudit };
    addCheck('PREVIEW-SANDBOX-01', 'nested preview iframe is opaque sandbox (allow-scripts allow-forms, no allow-same-origin) with restrictive nonce CSP and inert DOM', frameMeta.sandbox === 'allow-scripts allow-forms' && frameMeta.referrerpolicy === 'no-referrer' && frameMeta.srcdocPresent && cspOk && domOk, result.content.frame);

    // Isolation probes inside the opaque child (benign, no third-party request should leave the browser).
    const isolation = await childFrame.evaluate(async () => {
      const out = {};
      out.windowOrigin = String(window.origin);
      out.locationOrigin = String(location.origin);
      const denied = (fn) => {
        try {
          const v = fn();
          return { denied: false, type: typeof v };
        } catch (e) {
          return { denied: true, name: e && e.name ? String(e.name) : 'Error' };
        }
      };
      out.parentDocumentAccess = denied(() => window.parent.document.title);
      out.parentLocationAccess = denied(() => window.parent.location.href);
      out.cookieRead = denied(() => document.cookie);
      out.cookieWrite = denied(() => { document.cookie = 'qa_probe=1'; return document.cookie; });
      out.localStorageAccess = denied(() => window.localStorage.getItem('qa_probe'));
      out.sessionStorageAccess = denied(() => window.sessionStorage.getItem('qa_probe'));
      out.popupDenied = (() => {
        try {
          const w = window.open('about:blank');
          if (w) { try { w.close(); } catch (_) {} return false; }
          return true;
        } catch (_) { return true; }
      })();
      const violations = [];
      window.addEventListener('securitypolicyviolation', (e) => {
        violations.push({
          directive: String(e.violatedDirective || e.effectiveDirective || ''),
          blocked: String(e.blockedURI || '')
        });
      });
      out.fetchDenied = false;
      try { await fetch('https://csp-probe.invalid/probe', { mode: 'cors', credentials: 'omit' }); } catch (_) { out.fetchDenied = true; }
      out.imageLoaded = await new Promise((resolve) => {
        const img = document.createElement('img');
        img.onload = () => resolve(true);
        img.onerror = () => resolve(false);
        img.src = 'https://csp-probe.invalid/probe.png';
        setTimeout(() => resolve(img.complete && img.naturalWidth > 0), 800);
      });
      await new Promise((r) => setTimeout(r, 180));
      out.cspViolationDetails = violations.slice(0, 8);
      out.cspViolations = violations.slice(0, 8).map((v) => v.directive);
      return out;
    });
    const isolationOk = isolation.windowOrigin === 'null' && isolation.locationOrigin === 'null'
      && isolation.parentDocumentAccess.denied === true && isolation.parentLocationAccess.denied === true
      && isolation.cookieRead.denied === true && isolation.cookieWrite.denied === true
      && isolation.localStorageAccess.denied === true && isolation.sessionStorageAccess.denied === true
      && isolation.popupDenied === true && isolation.fetchDenied === true && isolation.imageLoaded === false
      && isolation.cspViolations.some((d) => /connect-src/.test(d)) && isolation.cspViolations.some((d) => /img-src/.test(d));
    result.content.isolation = isolation;
    addCheck('PREVIEW-ISOLATION-01', 'opaque child origin cannot access parent/cookies/storage; unapproved fetch/image/popup denied by CSP/sandbox', isolationOk, isolation);

    async function captureCard(fileName, scope) {
      try {
        const p = path.join(ARTIFACT_DIR, fileName);
        await consoleFrame.locator('#preview-card').screenshot({ path: p, animations: 'disabled', timeout: 15000 });
        const bytes = fs.statSync(p).size;
        result.evidence.screenshots.push({ file: fileName, bytes, scope });
        return true;
      } catch (err) {
        addCheck('SCREENSHOT-' + fileName, 'cropped #preview-card screenshot captured: ' + fileName, false, { error: redact(err && err.message ? err.message : err, env) });
        return false;
      }
    }
    const shotArticle = await captureCard('live-article.png', 'cropped #preview-card: real article text + status strip');
    addCheck('SCREENSHOT-01', 'safe cropped article screenshot captured in report directory', shotArticle, { file: 'live-article.png' });

    // ---------- 7. Visible link click -> navigate -> back ----------
    const anchors = await childFrame.evaluate(() => Array.from(document.querySelectorAll('a[role="link"][data-link]')).map((a) => ({
      linkId: a.dataset.link,
      label: (a.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 80)
    })).filter((x) => x.linkId && x.label));
    const linkPick = anchors.find((a) => /browser|application|website|http|html|software|internet/i.test(a.label) && !/edit|help|file:|special:|wikipedia|portal|talk|main page|isbn|doi|archived/i.test(a.label))
      || anchors.find((a) => a.label.length >= 2 && a.label.length <= 60 && !/^\[/.test(a.label))
      || anchors[0];
    if (!linkPick) throw new Error('no_visible_link_in_preview');
    const pageIdBeforeLink = initialConsole.pageId;
    const titleBeforeLink = initialConsole.title;
    await childFrame.locator(`a[data-link="${linkPick.linkId}"]`).first().click();
    await consoleFrame.waitForFunction((prev) => {
      const s = window.__LWT_PREVIEW__.snapshot();
      return s.state === 'rendering' && s.lastAction && s.lastAction.action === 'navigate'
        && !!s.pageId && s.pageId !== prev
        && s.lastPageMeta && s.lastPageMeta.path !== '/wiki/Web_browser';
    }, pageIdBeforeLink, { timeout: 45000 });
    await childFrame.waitForFunction((prev) => {
      const c = window.__LWT_PREVIEW_CHILD__.snapshot();
      return Boolean(c.pageId && c.pageId !== prev && c.renderedNodes > 5 && c.rootText && c.rootText.length > 100);
    }, pageIdBeforeLink, { timeout: 25000 });
    await wait(300);
    const linkConsole = await consoleFrame.evaluate(() => window.__LWT_PREVIEW__.snapshot());
    const linkChild = await childFrame.evaluate(() => window.__LWT_PREVIEW_CHILD__.snapshot());
    const navigateEntry = controlRequests.find((r) => r.action === 'navigate' && r.status === 200);
    const linkMeta = linkConsole.lastPageMeta || {};
    const linkChanged = linkConsole.pageId !== pageIdBeforeLink && linkConsole.title !== titleBeforeLink
      && linkMeta.host === 'en.wikipedia.org' && String(linkMeta.path || '').startsWith('/wiki/') && linkMeta.path !== '/wiki/Web_browser' && linkMeta.status === 200;
    result.content.link = {
      clickedLabel: linkPick.label,
      beforeTitle: titleBeforeLink,
      afterTitle: linkConsole.title,
      targetHost: linkMeta.host,
      targetPath: linkMeta.path,
      targetStatus: linkMeta.status,
      navigateActionObserved: Boolean(navigateEntry),
      childTextLength: linkChild.textLength
    };
    addCheck('PREVIEW-LINK-01', 'visible sandboxed link click triggers real /_control navigate action and renders new same-site page', linkChanged && Boolean(navigateEntry) && linkConsole.pageId === linkChild.pageId && linkChild.renderedNodes > 5, result.content.link);
    const shotLink = await captureCard('live-link.png', 'cropped #preview-card: followed real link page + status strip');
    addCheck('SCREENSHOT-02', 'safe cropped link screenshot captured in report directory', shotLink, { file: 'live-link.png' });

    const pageIdBeforeBack = linkConsole.pageId;
    await consoleFrame.click('#preview-back');
    await consoleFrame.waitForFunction((prev) => {
      const s = window.__LWT_PREVIEW__.snapshot();
      return s.state === 'rendering' && s.lastAction && s.lastAction.action === 'back'
        && !!s.pageId && s.pageId !== prev
        && s.lastPageMeta && s.lastPageMeta.path === '/wiki/Web_browser'
        && s.canGoBack === false;
    }, pageIdBeforeBack, { timeout: 45000 });
    await childFrame.waitForFunction(() => {
      const c = window.__LWT_PREVIEW_CHILD__.snapshot();
      return Boolean(c.pageId && /web browser/i.test(c.rootText || '') && c.renderedNodes > 5);
    }, null, { timeout: 25000 });
    await wait(300);
    const backConsole = await consoleFrame.evaluate(() => window.__LWT_PREVIEW__.snapshot());
    const backChild = await childFrame.evaluate(() => window.__LWT_PREVIEW_CHILD__.snapshot());
    const backEntry = controlRequests.find((r) => r.action === 'back' && r.status === 200);
    const backMeta = backConsole.lastPageMeta || {};
    const backOk = Boolean(backEntry) && backConsole.pageId === backChild.pageId
      && backMeta.path === '/wiki/Web_browser' && backMeta.status === 200
      && backConsole.title === titleBeforeLink && backConsole.canGoBack === false
      && /web browser/i.test(backChild.rootText || '');
    result.content.link.back = { path: backMeta.path, status: backMeta.status, title: backConsole.title, canGoBack: backConsole.canGoBack, backActionObserved: Boolean(backEntry), childPageIdMatches: backConsole.pageId === backChild.pageId };
    addCheck('PREVIEW-BACK-01', 'trusted Back returns via real /_control back action to original article content', backOk, result.content.link.back);

    // ---------- 8. GET search form with actual input-dependent response ----------
    const formInfo = await childFrame.evaluate(() => {
      const form = document.querySelector('form[data-form]');
      if (!form) return null;
      const field = form.querySelector('input[name], textarea[name]');
      const btn = form.querySelector('button[type="submit"], button');
      return {
        formId: form.dataset.form || null,
        fieldName: field ? field.getAttribute('name') : null,
        fieldTag: field ? field.tagName.toLowerCase() : null,
        fieldType: field ? (field.getAttribute('type') || 'text') : null,
        buttonText: btn ? (btn.textContent || '').trim().slice(0, 40) : null
      };
    });
    if (!formInfo || !formInfo.formId || !formInfo.fieldName) throw new Error('search_form_not_rendered');
    const fieldSelector = `form[data-form="${formInfo.formId}"] [name="${formInfo.fieldName}"]`;
    const submitSelector = `form[data-form="${formInfo.formId}"] button[type="submit"], form[data-form="${formInfo.formId}"] button`;
    await childFrame.fill(fieldSelector, SEARCH_QUERY);
    const filledValue = await childFrame.inputValue(fieldSelector);
    const pageIdBeforeForm = backConsole.pageId;
    await childFrame.locator(submitSelector).first().click();
    await consoleFrame.waitForFunction((prev) => {
      const s = window.__LWT_PREVIEW__.snapshot();
      return s.state === 'rendering' && s.lastAction && s.lastAction.action === 'submit-form'
        && s.lastSubmission && s.lastSubmission.inputEchoMatched === true
        && !!s.pageId && s.pageId !== prev;
    }, pageIdBeforeForm, { timeout: 45000 });
    await childFrame.waitForFunction((q) => {
      const c = window.__LWT_PREVIEW_CHILD__.snapshot();
      return Boolean(c.pageId && c.rootText && c.rootText.toLowerCase().includes(String(q).toLowerCase()));
    }, SEARCH_QUERY, { timeout: 25000 });
    await wait(350);
    const formConsole = await consoleFrame.evaluate(() => window.__LWT_PREVIEW__.snapshot());
    const formChild = await childFrame.evaluate(() => window.__LWT_PREVIEW_CHILD__.snapshot());
    const formCardMeta = await consoleFrame.evaluate(() => {
      const card = document.getElementById('preview-card');
      const statusForm = document.getElementById('status-form');
      return { datasetForm: card ? card.dataset.form : null, statusForm: statusForm ? statusForm.textContent : null, datasetPath: card ? card.dataset.path : null, datasetHttp: card ? card.dataset.http : null };
    });
    const submitEntry = controlRequests.find((r) => r.action === 'submit-form' && r.status === 200);
    const submission = formConsole.lastSubmission || {};
    const resultTextHasQuery = String(formChild.rootText || '').toLowerCase().includes(SEARCH_QUERY.toLowerCase());
    const formOk = filledValue === SEARCH_QUERY && submission.method === 'GET'
      && submission.inputEchoMatched === true
      && Array.isArray(submission.queryFields) && submission.queryFields.includes(formInfo.fieldName)
      && submission.host === 'en.wikipedia.org' && submission.path === '/w/index.php' && submission.status === 200
      && resultTextHasQuery && formConsole.pageId === formChild.pageId && formConsole.pageId !== pageIdBeforeForm
      && formCardMeta.datasetForm === 'submitted:echo=true' && /echo=matched/.test(formCardMeta.statusForm || '')
      && Boolean(submitEntry) && Array.isArray(submitEntry.valueFields) && submitEntry.valueFields.includes(formInfo.fieldName);
    result.content.form = {
      formId: formInfo.formId,
      fieldName: formInfo.fieldName,
      query: SEARCH_QUERY,
      filledValue,
      lastSubmission: submission,
      resultTitle: formChild.pageTitle,
      resultTextHasQuery,
      cardFormState: formCardMeta.datasetForm,
      resultPath: formCardMeta.datasetPath,
      resultHttp: formCardMeta.datasetHttp,
      submitActionObserved: Boolean(submitEntry),
      resultTextSample: (formChild.textSample || '').slice(0, 160)
    };
    addCheck('PREVIEW-FORM-01', 'GET search form submits via /_control submit-form with input-dependent response echoing qa query', formOk, result.content.form);
    const shotForm = await captureCard('live-form.png', 'cropped #preview-card: real GET search result with qa query + status strip');
    addCheck('SCREENSHOT-03', 'safe cropped form-result screenshot captured in report directory', shotForm, { file: 'live-form.png' });

    // ---------- 9. Browser sandbox evidence (chromiumSandbox: true) ----------
    sandboxPage = await context.newPage();
    await sandboxPage.goto('chrome://sandbox', { waitUntil: 'domcontentloaded', timeout: 15000 });
    await sandboxPage.waitForTimeout(600);
    const sandboxRows = await sandboxPage.evaluate(() => Array.from(document.querySelectorAll('tr')).map((tr) => Array.from(tr.querySelectorAll('th,td')).map((td) => td.innerText.trim())));
    const rendererRows = sandboxRows.filter((row) => row[1] === 'Renderer');
    const sandboxedRendererRows = rendererRows.filter((row) => row[3] === 'Renderer' && row[4] === 'Lockdown' && /Untrusted/.test(row[5]) && row.includes('00000001'));
    const osTree = inspectChromeProcessTree(rootPid);
    result.sandbox.os = osTree;
    result.sandbox.chrome = {
      rendererRows: rendererRows.length,
      sandboxedRendererRows: sandboxedRendererRows.length,
      anyRendererNotSandboxed: rendererRows.some((row) => /Not Sandboxed/i.test(row.join(' '))),
      sample: sandboxedRendererRows.slice(0, 2).map((row) => ({ type: row[1], sandbox: row[3], lockdown: row[4], integrity: row[5], lowboxPresent: row.includes('00000001') }))
    };
    await sandboxPage.close();
    sandboxPage = null;
    addCheck('BROWSER-SANDBOX-01', 'Chromium launched with chromiumSandbox:true; OS process tree has no --no-sandbox/disable-sandbox flags', osTree.queryOk === true && osTree.rootFound === true && osTree.forbiddenFlagTotal === 0 && (osTree.typeCounts.renderer || 0) > 0, { launchChromiumSandbox: true, rootFound: osTree.rootFound, processCount: osTree.processCount, typeCounts: osTree.typeCounts, forbiddenFlagCounts: osTree.forbiddenFlagCounts, forbiddenFlagTotal: osTree.forbiddenFlagTotal });
    addCheck('BROWSER-SANDBOX-02', 'chrome://sandbox shows positive renderer sandbox evidence (Renderer/Lockdown/Untrusted/lowbox)', rendererRows.length > 0 && sandboxedRendererRows.length === rendererRows.length && !result.sandbox.chrome.anyRendererNotSandboxed, result.sandbox.chrome);

    // ---------- 10. Network / control / error assertions ----------
    // Requests blocked by the child CSP never leave the browser: Chromium
    // reports them to the child's securitypolicyviolation handler (blockedURI)
    // and Playwright may still surface a request event, so classify by blockedURI.
    const cspBlockedUris = new Set((isolation.cspViolationDetails || []).map((v) => v.blocked).filter(Boolean));
    cspBlockedUriSet = cspBlockedUris;
    const probeAttempts = thirdPartyRaw.filter((r) => r.origin === 'https://csp-probe.invalid');
    const thirdPartyRequests = thirdPartyRaw.filter((r) => !cspBlockedUris.has(r.url));
    const directUpstream = thirdPartyRequests.filter((r) => UPSTREAM_HOSTS.some((h) => r.origin && new URL(r.origin).hostname.toLowerCase() === h));
    result.network = {
      sameOriginRequests: sameOriginRequestCount,
      thirdPartyRequests: thirdPartyRequests.length,
      directUpstreamRequests: directUpstream.length,
      thirdPartySamples: thirdPartyRequests.slice(0, 5).map((r) => ({ phase: r.phase, origin: r.origin, path: r.path })),
      cspBlockedProbeAttempts: probeAttempts.map((r) => ({ origin: r.origin, path: r.path, resourceType: r.resourceType, blockedByCsp: cspBlockedUris.has(r.url) })),
      cspViolationDetails: isolation.cspViolationDetails
    };
    const probeCspBlockedOk = probeAttempts.length >= 1
      && probeAttempts.every((r) => cspBlockedUris.has(r.url))
      && cspBlockedUris.has('https://csp-probe.invalid/probe')
      && cspBlockedUris.has('https://csp-probe.invalid/probe.png');
    addCheck('NETWORK-01', 'no direct third-party browser requests; all upstream fetches happen server-side via /_control; CSP-blocked probes never leave the browser', thirdPartyRequests.length === 0 && directUpstream.length === 0 && sameOriginRequestCount > 0 && probeCspBlockedOk, result.network);

    result.errors = { pageErrors: pageErrors.length, samples: pageErrors.slice(0, 5) };
    addCheck('ERRORS-01', 'no uncaught page errors across login, Plugins UI, console, preview and cleanup', pageErrors.length === 0 && Boolean(loginStatus === 200), result.errors);

    // Control plane evidence summary.
    const previewRequests = controlRequests.filter((r) => /\/previews/.test(r.path));
    const actionNames = controlRequests.filter((r) => r.action).map((r) => r.action);
    result.control.requests = controlRequests.filter((r) => /\/previews/.test(r.path) || r.method !== 'GET');
    addCheck('CONTROL-01', 'real deployed /_control preview endpoints exercised: open, resource, navigate, back, submit-form', Boolean(openEntry) && ['resource-request', 'navigate', 'back', 'submit-form'].every((a) => actionNames.includes(a)) && previewRequests.every((r) => r.status >= 200 && r.status < 300), { previewRequestCount: previewRequests.length, actions: actionNames, paths: [...new Set(previewRequests.map((r) => r.method + ' ' + r.path))] });
  } catch (err) {
    result.error = redact(err && err.stack ? err.stack.split('\n').slice(0, 4).join(' | ') : String(err), env);
    try {
      if (consoleFrame) {
        result.diagnostics = await consoleFrame.evaluate(() => {
          const api = window.__LWT_PREVIEW__;
          const toast = document.getElementById('toast');
          const card = document.getElementById('preview-card');
          return {
            snapshot: api ? api.snapshot() : null,
            toast: toast ? toast.textContent : null,
            cardDisplay: card ? card.style.display : null,
            cardDataset: card ? { upstream: card.dataset.upstream, path: card.dataset.path, http: card.dataset.http, session: card.dataset.session } : null,
            riskBannerDisplay: document.getElementById('risk-banner') ? document.getElementById('risk-banner').style.display : null,
            frameCount: document.querySelectorAll('#preview-host iframe').length,
            siteButtons: Array.from(document.querySelectorAll('button[data-preview-site]')).map((b) => b.dataset.previewSite)
          };
        });
      }
    } catch (_) {}
  } finally {
    // ---------- Cleanup: only this task's own preview session and qa-smoke site ----------
    phase = 'cleanup';
    try {
      if (consoleFrame) {
        try {
          const closedState = await frameApi(consoleFrame, 'GET', '/sessions');
          const preCloseSessions = closedState.data && Array.isArray(closedState.data.sessions) ? closedState.data.sessions : null;
          if (preCloseSessions && preCloseSessions.length > 0) {
            const stillOpen = preCloseSessions.find((s) => s.siteId === SITE_ID);
            if (stillOpen) {
              try {
                await consoleFrame.click('#preview-close', { timeout: 5000 });
                await consoleFrame.waitForFunction(() => {
                  const api = window.__LWT_PREVIEW__;
                  const s = api ? api.snapshot() : null;
                  return !s || s.state === 'closed';
                }, null, { timeout: 12000 });
              } catch (_) {
                await consoleFrame.evaluate(async () => {
                  try { if (window.__LWT_PREVIEW__ && window.__LWT_PREVIEW__.destroy) await window.__LWT_PREVIEW__.destroy(); } catch (_) {}
                });
              }
            }
          }
        } catch (_) {}
        try {
          const previewSnapshot = await consoleFrame.evaluate(() => {
            const api = window.__LWT_PREVIEW__;
            const s = api ? api.snapshot() : null;
            return s ? { state: s.state, previewIdPresent: Boolean(s.previewId) } : { state: 'closed', previewIdPresent: false };
          });
          result.cleanup.preview = previewSnapshot;
        } catch (_) { result.cleanup.preview = { state: 'unavailable' }; }

        if (createdSite) {
          try {
            const siteButton = consoleFrame.locator(`button[data-delete-site="${SITE_ID}"]`);
            if (await siteButton.count() > 0) {
              await siteButton.first().click({ timeout: 8000 });
              await consoleFrame.waitForFunction((id) => !document.querySelector(`button[data-delete-site="${id}"]`), SITE_ID, { timeout: 20000 });
              result.cleanup.site = { deletedVia: 'console-ui', siteId: SITE_ID };
            } else {
              const delRes = await frameApi(consoleFrame, 'DELETE', '/sites/' + encodeURIComponent(SITE_ID));
              result.cleanup.site = { deletedVia: 'api-fallback', status: delRes.status, siteId: SITE_ID };
            }
          } catch (err) {
            try {
              const delRes = await frameApi(consoleFrame, 'DELETE', '/sites/' + encodeURIComponent(SITE_ID));
              result.cleanup.site = { deletedVia: 'api-fallback', status: delRes.status, siteId: SITE_ID, uiError: redact(err && err.message ? err.message : err, env) };
            } catch (err2) {
              result.cleanup.site = { deletedVia: 'failed', siteId: SITE_ID, error: redact(err2 && err2.message ? err2.message : err2, env) };
            }
          }
        }
        result.cleanup.dialogs = dialogs;

        // Verify cleanup via readback API and confirm prior sites/config untouched.
        // closePreview() clears local state before its DELETE resolves, so poll
        // briefly until the preview DELETE is observed and sessions settle.
        try {
          const pollDeadline = Date.now() + 15000;
          let sitesRes = null;
          let sessionsRes = null;
          let configRes = null;
          for (;;) {
            sitesRes = await frameApi(consoleFrame, 'GET', '/sites');
            sessionsRes = await frameApi(consoleFrame, 'GET', '/sessions');
            const sessNow = sessionsRes.data && Array.isArray(sessionsRes.data.sessions) ? sessionsRes.data.sessions.length : null;
            const deleteSeen = controlRequests.some((r) => r.method === 'DELETE' && /\/previews\/<id>$/.test(r.path) && r.status === 200);
            const settled = deleteSeen && sessNow === preSessionCount;
            if (settled || Date.now() >= pollDeadline) break;
            await wait(250);
          }
          configRes = await frameApi(consoleFrame, 'GET', '/config');
          const sitesAfter = sitesRes.data && Array.isArray(sitesRes.data.sites) ? sitesRes.data.sites.map((s) => s.siteId).sort() : null;
          const sessionsAfter = sessionsRes.data && Array.isArray(sessionsRes.data.sessions) ? sessionsRes.data.sessions.length : null;
          const configAfter = configRes.data && configRes.data.config ? {
            enabled: configRes.data.config.enabled,
            riskNoticeAckVersion: configRes.data.config.riskNoticeAckVersion,
            debugMode: configRes.data.config.debugMode
          } : null;
          result.cleanup.sitesAfter = sitesAfter || [];
          result.cleanup.sessionCountAfter = sessionsAfter;
          result.cleanup.configAfter = configAfter;
          const sitesRestored = Array.isArray(sitesAfter) && Array.isArray(preSiteIds)
            && !sitesAfter.includes(SITE_ID) && JSON.stringify(sitesAfter) === JSON.stringify(preSiteIds);
          const sessionsRestored = sessionsAfter === preSessionCount
            || (sessionsAfter === 0 && preSessionCount === 0)
            || (preSessionCount === null && sessionsAfter === 0);
          const configRestored = preConfigSnapshot && configAfter && JSON.stringify(configAfter) === JSON.stringify(preConfigSnapshot);
          const deletePreviewObserved = controlRequests.some((r) => r.method === 'DELETE' && /\/previews\/<id>$/.test(r.path) && r.status === 200);
          const previewOpenObserved = controlRequests.some((r) => r.method === 'POST' && /\/previews$/.test(r.path) && r.status === 201);
          const previewWasCreated = Boolean(previewCreated || previewOpenObserved);
          const previewClosed = Boolean(result.cleanup.preview && !result.cleanup.preview.previewIdPresent && result.cleanup.preview.state === 'closed');
          const previewCleanupOk = previewWasCreated ? (deletePreviewObserved && previewClosed) : previewClosed;
          result.cleanup.previewWasCreated = previewWasCreated;
          result.cleanup.previewDeleteObserved = deletePreviewObserved;
          result.cleanup.verified = Boolean(sitesRestored && sessionsRestored && configRestored && previewCleanupOk && !dialogs.some((d) => d.accepted === false));
          addCheck('CLEANUP-01', 'task-owned preview session and qa-smoke site cleaned up; prior sites/sessions/config restored', result.cleanup.verified, {
            previewWasCreated,
            previewClosed,
            deletePreviewObserved,
            siteDeletedVia: result.cleanup.site && result.cleanup.site.deletedVia,
            sitesBefore: preSiteIds,
            sitesAfter,
            sessionsBefore: preSessionCount,
            sessionsAfter,
            configRestored,
            qaSiteId: SITE_ID
          });
        } catch (err) {
          result.cleanup.cleanupError = redact(err && err.message ? err.message : err, env);
          addCheck('CLEANUP-01', 'cleanup verification readback failed', false, { error: result.cleanup.cleanupError });
        }
      } else {
        addCheck('CLEANUP-01', 'cleanup could not be verified because console never opened', false, { consoleReachable });
      }
    } finally {
      try { if (sandboxPage) await sandboxPage.close(); } catch (_) {}
      try { if (context) await context.close(); } catch (_) {}
      try { if (browser) await browser.close(); } catch (_) {}
    }
  }

  result.ok = !result.error && result.checks.length > 0 && result.checks.every((c) => c.pass) && result.cleanup.verified === true;
  result.generatedAt = new Date().toISOString();
  const cspBlockedUrlsFinal = cspBlockedUriSet;
  const thirdPartyFinal = thirdPartyRaw.filter((r) => !cspBlockedUrlsFinal.has(r.url) && !cspBlockedAttempts.some((c) => c.url === r.url));
  const directUpstreamFinal = thirdPartyFinal.filter((r) => UPSTREAM_HOSTS.includes(r.origin ? new URL(r.origin).hostname.toLowerCase() : ''));
  result.network = {
    sameOriginRequests: sameOriginRequestCount,
    thirdPartyRequests: thirdPartyFinal.length,
    directUpstreamRequests: directUpstreamFinal.length,
    thirdPartySamples: thirdPartyFinal.slice(0, 5).map((r) => ({ phase: r.phase, origin: r.origin, path: r.path })),
    cspBlockedProbeAttempts: thirdPartyRaw.filter((r) => r.origin === 'https://csp-probe.invalid').map((r) => ({ origin: r.origin, path: r.path, resourceType: r.resourceType, blockedByCsp: cspBlockedUrlsFinal.has(r.url) }))
  };
  result.errors = { pageErrors: pageErrors.length, samples: pageErrors.slice(0, 5) };
  result.control.requests = controlRequests.filter((r) => /\/previews/.test(r.path) || r.method !== 'GET');
  writeReport(result);
  process.stdout.write(JSON.stringify({
    ok: result.ok,
    checks: result.checks.length,
    passed: result.checks.filter((c) => c.pass).length,
    failed: result.checks.filter((c) => !c.pass).map((c) => c.id),
    error: result.error ? result.error.slice(0, 220) : null,
    cleanupVerified: result.cleanup.verified,
    report: path.relative(ROOT, REPORT_MD).replace(/\\/g, '/')
  }) + '\n');
  process.exitCode = result.ok ? 0 : 1;
}

main().catch((err) => {
  process.stderr.write('FATAL: ' + String(err && err.message ? err.message : err).slice(0, 300) + '\n');
  process.exitCode = 1;
});
