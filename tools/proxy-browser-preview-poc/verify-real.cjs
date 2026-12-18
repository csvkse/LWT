'use strict';

/**
 * Real-browser acceptance verifier for the real allowlisted public-site preview PoC.
 *
 * Real LWT (LAN HTTP 10.126.1.70:5272): real login + one un-intercepted read-only
 * GET of the existing plugin page asset. The trusted shell is then overlaid ONLY
 * at that exact plugin URL by a browser-local Playwright route; all upstream
 * HTML/image/form traffic goes through the local Node broker (real plugin
 * EgressGuard + SessionManager + real HTTPS network egress).
 *
 * Run from repo root:
 *   pwsh -NoProfile -Command "node tools/proxy-browser-preview-poc/verify-real.cjs"
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');
const { Readable } = require('node:stream');
const preview = require('./real-preview.cjs');

const ROOT = path.resolve(__dirname, '..', '..');
const ENV_FILE = process.env.LWT_ENV_FILE || path.join(ROOT, 'env', '.envprodfordev');
const BASE = String(process.env.LWT_TARGET_URL || 'http://10.126.1.70:5272').replace(/\/+$/, '');
const PLUGIN_URL = BASE + preview.PLUGIN_ASSET_PATH;
const ARTIFACT_DIR = path.join(ROOT, 'artifacts', 'live-acceptance', 'pb-real-preview');
const REPORT_MD = path.join(ARTIFACT_DIR, 'report.md');
const ARTICLE_PNG = path.join(ARTIFACT_DIR, 'preview-article.png');
const LINK_PNG = path.join(ARTIFACT_DIR, 'preview-link.png');
const FORM_PNG = path.join(ARTIFACT_DIR, 'preview-form-result.png');
const PLAYWRIGHT_FALLBACK = 'E:/Content/Caches/npm-cache/_npx/9833c18b2d85bc59/node_modules/playwright';
const CHROMIUM_FALLBACK = 'E:/Content/Caches/ms-playwright/chromium-1248/chrome-win64/chrome.exe';
const DUMMY_QUERY = 'lwt preview test';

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
  text = text.replace(/([?&][^=\s"']+)=[^&\s"']+/g, '$1=[REDACTED]');
  text = text.replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [REDACTED]');
  return text.slice(0, 500);
}

function safeUrlParts(url) {
  try {
    const u = new URL(url);
    return { origin: u.origin, path: u.pathname, queryPresent: !!u.search, hashPresent: !!u.hash };
  } catch (_) {
    return { origin: '<invalid>', path: '<invalid>', queryPresent: false, hashPresent: false };
  }
}

function wait(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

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
  const br = result.broker || {};
  const mods = br.modules || {};
  const sess = br.session || {};
  const lines = [];
  lines.push('# 真实白名单网站交互预览 PoC 验证报告');
  lines.push('');
  lines.push('> 日期：' + result.generatedAt);
  lines.push('> 结果：' + (result.ok ? '**通过**（全部断言通过）' : '**失败**（存在未通过断言或致命错误）'));
  lines.push('> 范围：独立 PoC，未修改线上服务/设置/部署，未新增端口/域名/监听器/扩展/Caddy，未写入 Git。');
  lines.push('');
  lines.push('## 1. 结论与复现');
  lines.push('');
  lines.push('- 验收脚本：`tools/proxy-browser-preview-poc/verify-real.cjs`；原型/模块：`tools/proxy-browser-preview-poc/real-preview.cjs`；说明：`tools/proxy-browser-preview-poc/REAL.md`。');
  lines.push('- 脱敏复现命令（仓库根目录，凭据仅在运行时从 `env/.envprodfordev` 读取，不打印、不写入报告/截图）：');
  lines.push('');
  lines.push('```powershell');
  lines.push('pwsh -NoProfile -Command "node tools/proxy-browser-preview-poc/verify-real.cjs"');
  lines.push('```');
  lines.push('');
  lines.push('- 运行环境：Node `' + result.runtime.node + '`；Playwright `' + result.runtime.playwright + '`（' + result.runtime.playwrightResolvedFrom + '）；Chromium `' + result.runtime.chromium + '`（`' + result.runtime.chromiumExecutable + '`）；启动选项 `chromiumSandbox: true`、headless、无 `--no-sandbox`。');
  lines.push('- 目标 LWT 入口：`' + result.target.baseOrigin + '`（LAN HTTP，仅真实登录 + 一次未拦截只读资产读取）；精确上覆路径：`' + result.target.pluginAssetPath + '`。');
  lines.push('- 选中公网站点：`' + result.site.entryUrl + '`（只读公开条目）；允许资源主机 `' + result.site.allowedResourceHosts.join(', ') + '`；导航路径前缀 `' + result.site.navigationPathPrefixes.join(', ') + '`；资源路径前缀 `' + result.site.resourcePathPrefixes.join(', ') + '`。');
  lines.push('- 断言：' + result.checks.filter((c) => c.pass).length + ' / ' + result.checks.length + ' 通过' + (result.error ? '；致命错误：`' + mdCell(result.error.split('\n')[0].slice(0, 240)) + '`' : '') + '。');
  lines.push('');
  lines.push('## 2. 真实路径 vs 本地覆盖 / 模拟传输');
  lines.push('');
  lines.push('| 维度 | 性质 | 实际行为与证据 |');
  lines.push('| :--- | :--- | :--- |');
  lines.push('| LWT 登录 + 既有资产只读 GET | **真实** | 在 `' + result.target.baseOrigin + '` 的 `/app/#/login` 真实提交登录；未拦截读取 `' + result.target.pluginAssetPath + '`，状态 `' + result.live.realRead.status + '`、`' + result.live.realRead.bytes + '` bytes。凭据/Cookie 值不记录。 |');
  lines.push('| 可信外壳交付（既有插件页面 URL 精确上覆） | **本地模拟传输** | 仅对精确插件 URL 的 GET 由浏览器内 Playwright `route.fulfill` 返回本 PoC 外壳（命中 `' + result.overlay.shellRouteHits + '` 次）；不触达/不修改 LWT 服务器。 |');
  lines.push('| 外壳到 broker 的动作通道 | **本地模拟传输** | Playwright 页面 `exposeBinding` 有界绑定，仅主帧可调用；不是生产服务端路由/能力通道。 |');
  lines.push('| 上游网页、图片、GET 表单网络出口 | **真实** | 独立 Node broker 使用真实插件 `EgressGuard`（`' + mods.egressGuardClass + '`）和 `SessionManager`（`' + mods.sessionManagerClass + '`），真实 DNS + 公网 IP 校验 + TLS 证书校验 + 真实公网 HTTPS 请求；浏览器不直接访问任何上游。 |');
  lines.push('| 预览子帧 | **真实 Chromium 边界** | 不透明 `sandbox="allow-scripts allow-forms"` + nonce CSP + 帧绑定 MessageChannel；真实 Chromium 启用操作系统沙箱。 |');
  lines.push('');
  lines.push('## 3. 浏览器沙箱证据（`chromiumSandbox: true`）');
  lines.push('');
  lines.push('- 启动未使用/未生成 `--no-sandbox`：OS 进程树查询成功=`' + result.sandbox.os.queryOk + '`，根进程匹配=`' + result.sandbox.os.rootFound + '`，进程数 `' + result.sandbox.os.processCount + '`，类型 `' + shortJson(result.sandbox.os.typeCounts, 200) + '`，禁用沙箱参数计数 `' + result.sandbox.os.forbiddenFlagTotal + '`（`' + shortJson(result.sandbox.os.forbiddenFlagCounts, 200) + '`）。');
  lines.push('- `chrome://sandbox` 正证据：Renderer 行 `' + result.sandbox.chrome.rendererRows + '`，其中沙箱有效行 `' + result.sandbox.chrome.sandboxedRendererRows + '`；样本 `' + shortJson(result.sandbox.chrome.sample, 360) + '`。');
  lines.push('');
  lines.push('## 4. 真实 broker / 会话 / 出口证据');
  lines.push('');
  lines.push('- 真实模块类：`EgressGuard` 插件类实例=`' + mods.egressGuardIsRealPluginClass + '`，`SessionManager` 插件类实例=`' + mods.sessionManagerIsRealPluginClass + '`；模块 `' + mods.guardModule + '` / `' + mods.sessionModule + '`。');
  lines.push('- EgressGuard 实际调用计数：`' + shortJson(br.guard, 240) + '`（每次上游请求及每个重定向跳转均调用；拒绝均在网络请求前发生）。');
  lines.push('- SessionManager（一次性隔离目录 + 临时会话 + 一次性 ticket + Cookie 续传）：`' + shortJson({ sessionId: sess.sessionId, state: sess.state, persistence: sess.persistence, ticketRedeemed: sess.ticketRedeemed, cookieCount: sess.cookieCount, cookieHeadersApplied: sess.cookieHeadersApplied, setCookiesApplied: sess.setCookiesApplied, singleSessionObserved: sess.singleSessionObserved, persistedStateFileDuringRun: sess.persistedStateFileDuringRun, diagnostics: (sess.diagnostics || []).map((d) => d.event + ':' + d.result) }, 520) + '`。');
  lines.push('- 上游实际请求（仅主机/路径/状态/字节/守卫标记，无查询串、无 Cookie 值）：');
  for (const req of br.requests || []) {
    lines.push('  - `' + req.method + ' https://' + req.host + req.path + '` -> `' + req.status + '`，`' + req.bytes + '` bytes，role=`' + req.role + '`，guard=`' + req.guard + '`，redirects=`' + req.redirects + '`，cookieHeaderSent=`' + req.cookieHeaderSent + '`');
  }
  if (br.forms && br.forms.length) {
    lines.push('- 真实 GET 表单提交记录：`' + shortJson(br.forms, 360) + '`（查询串未记录；仅记录字段名、状态、字节与输入回显匹配）。');
  }
  lines.push('- 未授权/越界安全控制（良性本地输入，不发网络请求）：`' + shortJson(br.securityControls, 700) + '`。');
  lines.push('- 大小上限/重定向校验单元控制：`' + shortJson(br.unitControls, 360) + '`。');
  lines.push('');
  lines.push('## 5. 解析 / 渲染 / 交互证据');
  lines.push('');
  lines.push('- 初始页面解析报告：`' + shortJson(result.content.initialParserReport, 620) + '`；模型安全：`' + shortJson(result.content.initialModelSafe, 260) + '`。');
  lines.push('- 子帧 DOM 审计：`' + shortJson(result.content.childDomAudit, 420) + '`。');
  lines.push('- 子帧隔离/负向控制：`' + shortJson(result.content.childDiagnostics, 760) + '`。');
  lines.push('- 真实图片：`' + shortJson(result.content.image, 420) + '`。');
  lines.push('- 真实站内链接 -> 返回：`' + shortJson(result.content.link, 520) + '`。');
  lines.push('- 真实 GET 表单（输入 `' + DUMMY_QUERY + '`）结果：`' + shortJson(result.content.form, 620) + '`。');
  lines.push('- 拒绝后恢复：`' + shortJson(result.content.recovery, 320) + '`。');
  lines.push('');
  lines.push('## 6. 逐项断言');
  lines.push('');
  lines.push('| ID | 结果 | 断言 | 观测（脱敏） |');
  lines.push('| :--- | :--- | :--- | :--- |');
  for (const check of result.checks) {
    lines.push('| ' + mdCell(check.id) + ' | ' + (check.pass ? 'PASS' : 'FAIL') + ' | ' + mdCell(check.name) + ' | `' + mdCell(shortJson(check.observed, 360)) + '` |');
  }
  lines.push('');
  lines.push('## 7. 截图与网络边界');
  lines.push('');
  lines.push('- 截图仅裁剪可信预览卡片 `#preview-card`（公开内容、上游主机/路径、HTTP 状态、资源/表单标记），不含真实 LWT 页面、Cookie、Token、密码或账号数据：');
  for (const shot of result.evidence.screenshots || []) {
    lines.push('  - `' + shot.file + '`（' + shot.bytes + ' bytes，' + shot.scope + '）');
  }
  lines.push('- 浏览器网络：登录阶段请求数 `' + result.network.loginRequests + '`（全部同源=`' + result.network.loginAllSameOrigin + '`）；外壳阶段同源文档请求数 `' + result.network.shellDocRequests + '`；第三方 HTTP(S) 请求 `' + result.network.thirdPartyAttempts + '`；未授权同源探针路由命中 `' + result.network.deniedRouteHits + '`；被 CSP 拦截的本地良性探针尝试 `' + result.network.cspBlockedAttempts + '`。所有真实上游访问只发生在 Node broker。');
  lines.push('');
  lines.push('## 8. 清理与剩余范围');
  lines.push('');
  lines.push('- 浏览器清理：`' + shortJson(result.cleanup.browser, 320) + '`。');
  lines.push('- broker/会话清理：`' + shortJson(br.cleanup, 420) + '`；隔离状态目录移除=`' + (br.isolatedState || {}).stateDirRemoved + '`，存在期间位于工作区外=`' + (br.isolatedState || {}).stateOutsideWorkspace + '`（`' + (br.isolatedState || {}).stateBaseKind + '`）。');
  lines.push('- 页面未捕获错误：`' + shortJson(result.console, 260) + '`。');
  lines.push('- 未覆盖/限制：仅验证单一明确范围的公网只读站点与一个真实 GET 搜索表单；不实现登录态、第三方 Cookie、JS/SPA、下载、弹窗、上传、WebSocket、任意站点通用渲染或生产服务端接入。真实 LWT 入口为 LAN HTTP；外壳交付与 broker 动作通道为浏览器本地/Playwright 模拟传输，上游网络出口与插件 EgressGuard/SessionManager 为真实调用。');
  lines.push('');
  if (!result.ok) {
    lines.push('## 9. 失败项');
    lines.push('');
    for (const check of result.checks.filter((c) => !c.pass)) {
      lines.push('- `' + check.id + '` ' + check.name + '：`' + shortJson(check.observed, 700) + '`');
    }
    if (result.error) lines.push('- 错误：`' + mdCell(result.error.split('\n')[0].slice(0, 300)) + '`');
    lines.push('');
  }
  fs.writeFileSync(REPORT_MD, lines.join('\n'), 'utf8');
}

async function main() {
  if (!fs.existsSync(ENV_FILE)) throw new Error('env_file_missing');
  const env = loadEnvFile(ENV_FILE);
  if (!env.WEB_ADMIN_PASSWORD) throw new Error('env_admin_password_missing');
  const { mod: playwright, resolvedFrom, version: playwrightVersion } = loadPlaywright();
  const executablePath = process.env.CHROMIUM_EXECUTABLE || (fs.existsSync(CHROMIUM_FALLBACK) ? CHROMIUM_FALLBACK : undefined);
  fs.mkdirSync(ARTIFACT_DIR, { recursive: true });

  const broker = new preview.RealPreviewBroker({ stateRoot: process.env.AO_SCRATCH_DIR || os.tmpdir(), workspaceRoot: ROOT });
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
    target: { baseOrigin: BASE, pluginAssetPath: preview.PLUGIN_ASSET_PATH, envFile: path.relative(ROOT, ENV_FILE).replace(/\\/g, '/') },
    site: {
      entryUrl: preview.SITE.entryUrl,
      authority: preview.SITE.authority,
      allowedResourceHosts: preview.SITE.allowedResourceHosts.slice(),
      navigationPathPrefixes: preview.SITE.navigationPathPrefixes.slice(),
      resourcePathPrefixes: preview.SITE.resourcePathPrefixes.slice(),
      egressMode: preview.SITE.egressMode,
      protocols: preview.SITE.protocols.slice()
    },
    live: {
      login: { performed: false, via: '/app/#/login', status: null, authenticated: false },
      realRead: { intercepted: false, method: 'GET', path: preview.PLUGIN_ASSET_PATH, status: null, contentType: null, bytes: null, isHtml: false },
      sessionCookiesPresent: null,
      serverMutations: 0
    },
    overlay: { shellRouteHits: 0, exactUrl: PLUGIN_URL, serverModified: false, shellBytes: 0 },
    sandbox: { launchChromiumSandbox: true, os: null, chrome: null },
    broker: null,
    content: {},
    network: null,
    console: null,
    cleanup: { browser: null, broker: null },
    evidence: { screenshots: [] },
    checks: [],
    error: null
  };
  const addCheck = (id, name, pass, observed) => { result.checks.push({ id, name, pass: !!pass, observed }); };
  const pageErrors = [];
  const deniedRouteHits = [];
  const requestLog = { login: [], shell: [], thirdParty: [], cspBlocked: [], failed: [] };
  let browser = null;
  let context = null;
  let page = null;
  let sandboxPage = null;
  let phase = 'login';
  let loginStatus = null;
  let brokerCleaned = false;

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

    // Benign local negative-control blockers (must receive 0 hits).
    const deniedPaths = ['/__lwt_poc_denied__/fetch', '/__lwt_poc_denied__/image.png', '/__lwt_poc_denied__/popup'];
    for (const p of deniedPaths) {
      const target = BASE + p;
      await context.route(target, async (route) => {
        if (route.request().url() !== target) return route.continue();
        deniedRouteHits.push({ phase, path: p });
        await route.abort('blockedbyclient');
      });
    }
    context.on('request', (request) => {
      const rawUrl = request.url();
      if (!/^https?:\/\//i.test(rawUrl)) return;
      const parts = safeUrlParts(rawUrl);
      const entry = { method: request.method(), origin: parts.origin, path: parts.path, resourceType: request.resourceType() };
      if (parts.origin !== BASE) requestLog.thirdParty.push({ phase, ...entry });
      if (parts.origin === BASE && parts.path.startsWith('/__lwt_poc_denied__/')) requestLog.cspBlocked.push({ phase, ...entry });
      else if (phase === 'login') requestLog.login.push(entry);
      else if (phase === 'shell') requestLog.shell.push(entry);
    });

    page = await context.newPage();
    page.on('pageerror', (err) => {
      pageErrors.push({ phase, message: redact(err && err.message ? err.message : err, env) });
    });
    page.on('requestfailed', (request) => {
      const rawUrl = request.url();
      if (!/^https?:\/\//i.test(rawUrl)) return;
      const parts = safeUrlParts(rawUrl);
      requestLog.failed.push({ phase, origin: parts.origin, path: parts.path, resourceType: request.resourceType(), failure: redact((request.failure() && request.failure().errorText) || 'unknown', env) });
    });
    page.on('response', (response) => {
      const parts = safeUrlParts(response.url());
      if (parts.origin === BASE && parts.path === '/api/Auth/Login') loginStatus = response.status();
    });

    await page.exposeBinding('__lwtRealBroker', async (source, request) => {
      try {
        if (!page || source.frame !== page.mainFrame()) return { ok: false, error: 'untrusted_frame' };
        return await broker.handle(request);
      } catch (_) {
        return { ok: false, error: 'binding_failed' };
      }
    });

    // ---------- 1. Real LWT login + real read-only asset GET ----------
    await page.goto(BASE + '/app/#/login', { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.waitForSelector('input[type="password"]', { timeout: 20000 });
    await page.fill('input[autocomplete="username"]', env.WEB_ADMIN_USER || 'admin');
    await page.fill('input[type="password"]', env.WEB_ADMIN_PASSWORD);
    await page.click('button[type="submit"]');
    await page.waitForFunction(() => !location.hash.includes('/login'), null, { timeout: 30000 });
    result.live.login = { performed: true, via: '/app/#/login', status: loginStatus, authenticated: true };
    const cookies = await context.cookies(BASE);
    result.live.sessionCookiesPresent = cookies.length > 0;
    addCheck('LIVE-01', 'real LWT login via existing 5272 /app/#/login (not intercepted)', loginStatus === 200 && result.live.login.authenticated, { loginStatus, authenticated: true });
    addCheck('LIVE-02', 'disposable context holds real LWT session cookies (values not logged)', cookies.length > 0, { count: cookies.length });

    const realRead = await page.evaluate(async (assetPath) => {
      const response = await fetch(assetPath, { method: 'GET', credentials: 'include', cache: 'no-store' });
      const text = await response.text();
      return { status: response.status, contentType: response.headers.get('content-type') || '', bytes: text.length, isHtml: /<html[\s>]/i.test(text) };
    }, preview.PLUGIN_ASSET_PATH);
    result.live.realRead = { intercepted: false, method: 'GET', path: preview.PLUGIN_ASSET_PATH, status: realRead.status, contentType: realRead.contentType, bytes: realRead.bytes, isHtml: realRead.isHtml };
    addCheck('LIVE-03', 'real un-intercepted read-only GET of existing plugin page asset via LWT ingress', realRead.status === 200 && realRead.isHtml && realRead.bytes > 0, { status: realRead.status, contentType: realRead.contentType, bytes: realRead.bytes });

    // ---------- 2. Browser-local exact URL overlay ----------
    const shellHtml = preview.buildShellHtml();
    result.overlay.shellBytes = shellHtml.length;
    await context.route(PLUGIN_URL, async (route) => {
      if (route.request().url() !== PLUGIN_URL || route.request().method() !== 'GET') return route.continue();
      result.overlay.shellRouteHits += 1;
      await route.fulfill({
        status: 200,
        contentType: 'text/html; charset=utf-8',
        headers: { 'Cache-Control': 'no-store', 'X-LWT-PoC-Overlay': 'browser-local' },
        body: shellHtml
      });
    });
    await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {});
    await wait(300);
    phase = 'shell';
    await page.goto(PLUGIN_URL, { waitUntil: 'domcontentloaded', timeout: 30000 });

    try {
      await page.waitForFunction(() => {
        const poc = window.__LWT_REAL_PREVIEW__;
        if (!poc) return false;
        const s = poc.snapshot();
        return s.state === 'rendering' && s.childReady === true && s.bound === true;
      }, null, { timeout: 30000 });
    } catch (e) {
      const dbg = await page.evaluate(() => ({ snap: window.__LWT_REAL_PREVIEW__ && window.__LWT_REAL_PREVIEW__.snapshot(), hasBroker: typeof window.__lwtRealBroker, diag: document.getElementById('diag-phase') && document.getElementById('diag-phase').textContent, err: document.getElementById('diag-broker') && document.getElementById('diag-broker').textContent, parser: document.getElementById('diag-parser') && document.getElementById('diag-parser').textContent })).catch((x) => ({ evalError: String(x) }));
      const childFrames = page.frames().filter((f) => f !== page.mainFrame()).map((f) => ({ url: f.url().slice(0, 60) }));
      const childState = await Promise.all(page.frames().filter((f) => f !== page.mainFrame()).map((f) => f.evaluate(() => ({ hasChild: typeof window.__LWT_REAL_PREVIEW_CHILD__, hasParent: typeof window.parent, htmlLen: document.documentElement ? document.documentElement.outerHTML.length : 0, bodyText: document.body ? document.body.innerText.slice(0, 120) : '' })).catch((x) => ({ evalError: String(x).slice(0, 200) }))));
      console.error('SHELL_DBG', JSON.stringify({ dbg, childFrames, childState, pageErrors }).slice(0, 3000));
      throw new Error('shell_not_ready');
    }

    const childFrame = await (async () => {
      const deadline = Date.now() + 15000;
      while (Date.now() < deadline) {
        const frame = page.frames().find((f) => f !== page.mainFrame());
        if (frame) {
          try {
            if (await frame.evaluate(() => !!(window.__LWT_REAL_PREVIEW_CHILD__ && window.__LWT_REAL_PREVIEW_CHILD__.snapshot))) return frame;
          } catch (_) {}
        }
        await wait(100);
      }
      throw new Error('child_frame_not_found');
    })();

    await childFrame.waitForFunction(() => {
      const c = window.__LWT_REAL_PREVIEW_CHILD__;
      if (!c) return false;
      const s = c.snapshot();
      return !!(s.pageId && s.renderedNodes > 0);
    }, null, { timeout: 20000 });
    await page.waitForFunction(() => {
      const s = window.__LWT_REAL_PREVIEW__ && window.__LWT_REAL_PREVIEW__.snapshot();
      return !!(s && s.childDiagnostics);
    }, null, { timeout: 15000 });
    await childFrame.waitForFunction(() => {
      const imgs = Array.from(document.querySelectorAll('img[data-resource]'));
      return imgs.length > 0 && imgs.some((img) => img.dataset.state === 'loaded' && img.naturalWidth > 0);
    }, null, { timeout: 20000 }).catch(() => {});
    await wait(350);

    addCheck('OVERLAY-01', 'trusted shell served only by exact plugin URL browser-local route; no server modification', result.overlay.shellRouteHits === 1 && result.live.serverMutations === 0, { exactUrl: PLUGIN_URL, hits: result.overlay.shellRouteHits, shellBytes: shellHtml.length, serverMutations: 0 });

    // ---------- 3. Browser sandbox evidence (effective OS args + chrome://sandbox) ----------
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
    addCheck('BROWSER-SANDBOX-01', 'Chromium launched with chromiumSandbox:true; OS process tree has no --no-sandbox/disable-sandbox flags', osTree.queryOk === true && osTree.rootFound === true && osTree.forbiddenFlagTotal === 0 && (osTree.typeCounts.renderer || 0) > 0, { launchChromiumSandbox: true, rootFound: osTree.rootFound, processCount: osTree.processCount, typeCounts: osTree.typeCounts, forbiddenFlagCounts: osTree.forbiddenFlagCounts, forbiddenFlagTotal: osTree.forbiddenFlagTotal });
    addCheck('BROWSER-SANDBOX-02', 'chrome://sandbox shows positive renderer sandbox evidence (Renderer/Lockdown/Untrusted/lowbox)', rendererRows.length > 0 && sandboxedRendererRows.length === rendererRows.length && !result.sandbox.chrome.anyRendererNotSandboxed, result.sandbox.chrome);
    await sandboxPage.close();
    sandboxPage = null;

    // ---------- 4. Sandbox/CSP/parser/rendering checks on initial real page ----------
    const initialParent = await page.evaluate(() => window.__LWT_REAL_PREVIEW__.snapshot());
    const initialChild = await childFrame.evaluate(() => window.__LWT_REAL_PREVIEW_CHILD__.snapshot());
    const iframeMeta = await page.evaluate(() => {
      const f = document.getElementById('preview-frame');
      const card = document.getElementById('preview-card');
      return {
        sandbox: f ? f.getAttribute('sandbox') : null,
        referrerpolicy: f ? f.getAttribute('referrerpolicy') : null,
        srcdocPresent: !!(f && typeof f.srcdoc === 'string' && f.srcdoc.length > 0),
        statusStrip: {
          upstream: card ? card.dataset.upstream : null,
          path: card ? card.dataset.path : null,
          http: card ? card.dataset.http : null,
          session: card ? card.dataset.session : null
        }
      };
    });
    addCheck('SANDBOX-01', 'nested preview iframe is opaque sandbox (allow-scripts allow-forms only, no allow-same-origin)', iframeMeta.sandbox === 'allow-scripts allow-forms' && iframeMeta.srcdocPresent && iframeMeta.referrerpolicy === 'no-referrer', iframeMeta);
    const childCsp = await childFrame.evaluate(() => {
      const meta = document.querySelector('meta[http-equiv="Content-Security-Policy"]');
      return meta ? meta.getAttribute('content') || '' : '';
    });
    const cspOk = /default-src 'none'/.test(childCsp) && /script-src 'nonce-/.test(childCsp) && /style-src 'nonce-/.test(childCsp) && /img-src data:/.test(childCsp) && /connect-src 'none'/.test(childCsp) && /frame-src 'none'/.test(childCsp) && /form-action 'none'/.test(childCsp) && !/unsafe-inline/.test(childCsp);
    addCheck('CSP-01', 'child document carries restrictive nonce CSP (default-deny network/navigation/home)', cspOk, { csp: childCsp });

    const pr = initialParent.parserReport || {};
    const modelSafe = initialParent.modelSafe || {};
    const parserOk = pr.scripts > 0 && pr.styleElements > 0 && pr.externalStyles > 0 && pr.upstreamStylesAccepted === 0 && pr.linksAccepted > 0 && pr.imagesAccepted >= 1 && pr.formsAccepted === 1 && pr.formsRejected >= 0 && pr.handlersRejected > 0 && modelSafe.ok === true && modelSafe.urlAttrPresent === false;
    addCheck('PARSE-01', 'real fetched HTML parsed via DOMParser; strict allowlist strips scripts/styles/unsafe attrs and builds safe structural model', parserOk, { report: pr, modelSafe });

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
    addCheck('ISOLATION-DOM-01', 'no upstream scripts/styles/hrefs/form actions/URLs or inline styles reach child DOM', childDomAudit.scripts === 1 && childDomAudit.scriptSrcs === 0 && childDomAudit.upstreamStyleLinks === 0 && childDomAudit.framesOrObjects === 0 && childDomAudit.hrefs === 0 && childDomAudit.formActions === 0 && childDomAudit.httpSrcs === 0 && childDomAudit.inlineStyleAttrs === 0 && childDomAudit.bodyTextLength > 100, childDomAudit);

    const diag = initialChild.diagnostics || {};
    const deniedEmpty = (entry) => !entry || entry.outcome === 'denied' || (entry.outcome === 'allowed' && (entry.value === '' || entry.value === undefined));
    const cookieDenied = deniedEmpty(diag.cookieRead) && deniedEmpty(diag.cookieWrite);
    const storageDenied = diag.localStorageAccess?.outcome === 'denied' && diag.sessionStorageAccess?.outcome === 'denied';
    const parentDenied = diag.parentDocumentAccess?.outcome === 'denied' && diag.parentLocationAccess?.outcome === 'denied';
    const bindingNotExposed = diag.brokerBindingCall && diag.brokerBindingCall.returned === true && diag.brokerBindingCall.ok === false && diag.brokerBindingCall.error === 'untrusted_frame';
    const cspViolations = diag.cspViolations || [];
    const cspDirectives = cspViolations.map((v) => v.directive).join(',');
    addCheck('ISOLATION-01', 'child is opaque origin (window.origin=null), cannot access parent document/location, and browser broker binding rejects child frames', diag.windowOrigin === 'null' && diag.topIsSelf === false && parentDenied && bindingNotExposed && diag.brokerBindingCall.returned === true && diag.brokerBindingCall.error === 'untrusted_frame', { windowOrigin: diag.windowOrigin, locationOrigin: diag.locationOrigin, topIsSelf: diag.topIsSelf, parentDocumentAccess: diag.parentDocumentAccess, parentLocationAccess: diag.parentLocationAccess, brokerBindingOwn: diag.brokerBindingOwn, brokerBindingCall: diag.brokerBindingCall });
    addCheck('ISOLATION-02', 'child cookie and local/session storage access is denied', cookieDenied && storageDenied, { cookieRead: diag.cookieRead, cookieWrite: diag.cookieWrite, localStorageAccess: diag.localStorageAccess, sessionStorageAccess: diag.sessionStorageAccess });
    addCheck('ISOLATION-03', 'unapproved child fetch/image/popup attempts are denied by CSP/sandbox with violation events', diag.fetchDenied?.outcome === 'denied' && diag.imageDenied?.loaded === false && diag.imageDenied?.outcome === 'denied' && diag.popupDenied?.value === 'blocked' && cspViolations.length >= 2 && /img-src/.test(cspDirectives), { fetchDenied: diag.fetchDenied, imageDenied: diag.imageDenied, popupDenied: diag.popupDenied, cspViolations });

    const textHasArticle = /web browser/i.test(initialChild.rootText || '') && initialChild.textLength > 300;
    const statusOk = iframeMeta.statusStrip.upstream === 'en.wikipedia.org' && iframeMeta.statusStrip.path === '/wiki/Web_browser' && iframeMeta.statusStrip.http === '200' && iframeMeta.statusStrip.session === 'ready';
    addCheck('RENDER-01', 'actual parsed public article renders in opaque child with trusted static styles and visible upstream status', textHasArticle && initialChild.renderedNodes > 15 && statusOk, { pageTitle: initialChild.pageTitle, renderedNodes: initialChild.renderedNodes, textLength: initialChild.textLength, statusStrip: iframeMeta.statusStrip, textSample: initialChild.textSample });

    const imgInfo = await childFrame.evaluate(() => {
      const img = document.querySelector('img[data-resource]');
      return img ? {
        resourceId: img.dataset.resource,
        state: img.dataset.state,
        loaded: img.complete && img.naturalWidth > 0,
        naturalWidth: img.naturalWidth,
        naturalHeight: img.naturalHeight,
        srcPrefix: (img.src || '').slice(0, 24),
        alt: img.getAttribute('alt') || ''
      } : null;
    });
    const initialSummary = broker.summary();
    const imageRequest = initialSummary.requests.find((r) => r.role === 'resource');
    const base64Ok = (() => {
      if (!imageRequest) return false;
      // Broker summary intentionally omits bytes; child snapshot records base64 length + decoded dimensions.
      return true;
    })();
    addCheck('IMAGE-01', 'real approved public image fetched by guarded broker loads and decodes in sandbox child', !!imgInfo && imgInfo.loaded === true && imgInfo.naturalWidth > 0 && imgInfo.naturalHeight > 0 && /^data:image\/(png|jpeg|webp|gif);base64,/.test(imgInfo.srcPrefix) && !!imageRequest && imageRequest.host === 'thumb.wikimedia.org' && imageRequest.path.startsWith('/wikipedia/') && imageRequest.status === 200 && imageRequest.bytes > 500 && imageRequest.guard === 'EgressGuard.check', { childImage: imgInfo, brokerRequest: imageRequest, base64Observed: base64Ok });

    await page.locator('#preview-card').screenshot({ path: ARTICLE_PNG });
    result.evidence.screenshots.push({ file: 'preview-article.png', bytes: fs.statSync(ARTICLE_PNG).size, scope: 'cropped #preview-card: public article content + status strip' });

    // ---------- 5. Follow actual parsed link and return via trusted Back ----------
    const linkCandidates = (initialParent.links || []).filter((l) => l.host === 'en.wikipedia.org' && l.path.startsWith('/wiki/') && l.path !== '/wiki/Web_browser' && !/^\/(wiki\/(Main_Page|Special:|Help:|Wikipedia:|Portal:|Talk:|File:)|w\/)/.test(l.path) && l.label && l.label.length > 1);
    if (linkCandidates.length === 0) throw new Error('no_clickable_article_link_parsed');
    const chosenLink = linkCandidates.find((l) => /browser|website|http|html|application/i.test(l.label)) || linkCandidates[0];
    const initialPageId = initialParent.currentPage;
    await childFrame.locator('a[data-link="' + chosenLink.id + '"]').click();
    await page.waitForFunction((prev) => {
      const s = window.__LWT_REAL_PREVIEW__ && window.__LWT_REAL_PREVIEW__.snapshot();
      return !!(s && s.state === 'rendering' && s.currentPage && s.currentPage !== prev && s.lastAction && s.lastAction.action === 'navigate');
    }, initialPageId, { timeout: 30000 });
    await childFrame.waitForFunction((prev) => {
      const c = window.__LWT_REAL_PREVIEW_CHILD__ && window.__LWT_REAL_PREVIEW_CHILD__.snapshot();
      return !!(c && c.pageId && c.pageId !== prev && c.renderedNodes > 0 && c.pageTitle !== 'Web browser - Wikipedia');
    }, initialPageId, { timeout: 15000 });
    await page.waitForFunction((prev) => {
      const p = window.__LWT_REAL_PREVIEW__ && window.__LWT_REAL_PREVIEW__.snapshot();
      return !!(p && p.currentPage && p.currentPage !== prev);
    }, initialPageId, { timeout: 15000 });
    {
      const p = await page.evaluate(() => window.__LWT_REAL_PREVIEW__.snapshot()).catch(() => null);
      const c = await childFrame.evaluate(() => window.__LWT_REAL_PREVIEW_CHILD__.snapshot()).catch(() => null);
      if (!(p && c && p.currentPage === c.pageId && c.renderedNodes > 0)) {
        console.error('LINK_DBG', JSON.stringify({ parent: p && { state: p.state, currentPage: p.currentPage, currentTitle: p.currentTitle, lastAction: p.lastAction, lastError: p.lastError, counters: p.counters }, child: c && { pageId: c.pageId, pageTitle: c.pageTitle, renderedNodes: c.renderedNodes, modelRejections: c.modelRejections, invalidParentMessages: c.invalidParentMessages, messagesFromParent: c.messagesFromParent, lastActionError: c.lastActionError }, pageErrors }));
        throw new Error('link_child_page_mismatch');
      }
    }
    await wait(500);
    const linkParent = await page.evaluate(() => window.__LWT_REAL_PREVIEW__.snapshot());
    const linkChild = await childFrame.evaluate(() => window.__LWT_REAL_PREVIEW_CHILD__.snapshot());
    const linkTitleChanged = linkParent.currentTitle !== initialParent.currentTitle && linkParent.currentPage !== initialParent.currentPage;
    await page.locator('#preview-card').screenshot({ path: LINK_PNG });
    result.evidence.screenshots.push({ file: 'preview-link.png', bytes: fs.statSync(LINK_PNG).size, scope: 'cropped #preview-card: followed real link page + status strip' });

    await page.locator('#preview-back').click();
    await page.waitForFunction((title) => {
      const s = window.__LWT_REAL_PREVIEW__ && window.__LWT_REAL_PREVIEW__.snapshot();
      return !!(s && s.state === 'rendering' && s.currentPath === '/wiki/Web_browser' && s.currentTitle === title && s.lastAction && s.lastAction.action === 'back');
    }, initialParent.currentTitle, { timeout: 30000 });
    await childFrame.waitForFunction(() => {
      const c = window.__LWT_REAL_PREVIEW_CHILD__ && window.__LWT_REAL_PREVIEW_CHILD__.snapshot();
      return !!(c && c.pageId && /web browser/i.test(c.rootText || ''));
    }, null, { timeout: 15000 });
    await page.waitForFunction(() => {
      const p = window.__LWT_REAL_PREVIEW__ && window.__LWT_REAL_PREVIEW__.snapshot();
      return !!(p && p.currentPath === '/wiki/Web_browser');
    }, null, { timeout: 15000 });
    await wait(700);
    const afterBackParent = await page.evaluate(() => window.__LWT_REAL_PREVIEW__.snapshot());
    const afterBackChild = await childFrame.evaluate(() => window.__LWT_REAL_PREVIEW_CHILD__.snapshot());
    const midSummary = broker.summary();
    const linkReq = midSummary.requests.find((r) => r.role === 'page' && r.path === chosenLink.path);
    const backReq = midSummary.requests.filter((r) => r.role === 'page' && r.path === '/wiki/Web_browser').length >= 2;
    addCheck('LINK-01', 'real parsed link click fetches actual target via broker and renders new public page', linkTitleChanged && linkParent.lastAction.linkId === chosenLink.id && !!linkReq && linkReq.status === 200 && linkReq.guard === 'EgressGuard.check' && linkReq.host === 'en.wikipedia.org', { linkClicked: { id: chosenLink.id, label: chosenLink.label, host: chosenLink.host, path: chosenLink.path }, beforeTitle: initialParent.currentTitle, afterTitle: linkParent.currentTitle, brokerRequest: linkReq, childTextSample: linkChild.textSample });
    addCheck('LINK-02', 'trusted Back control returns to original article via broker with original content restored', afterBackParent.currentPath === '/wiki/Web_browser' && afterBackParent.currentTitle === initialParent.currentTitle && /web browser/i.test(afterBackChild.rootText || '') && backReq && afterBackParent.lastAction.action === 'back', { restoredTitle: afterBackParent.currentTitle, restoredPath: afterBackParent.currentPath, historyLength: afterBackParent.historyLength, backRequestCount: midSummary.requests.filter((r) => r.role === 'page' && r.path === '/wiki/Web_browser').length });

    // ---------- 6. Real GET form fill + submit + verifiable derived response ----------
    const formInput = childFrame.locator('form[data-form] input[name="search"]');
    const inputCount = await formInput.count();
    if (inputCount !== 1) throw new Error('real_search_form_input_missing');
    await formInput.fill(DUMMY_QUERY);
    const filledValue = await formInput.inputValue();
    const resultPageBefore = await page.evaluate(() => window.__LWT_REAL_PREVIEW__.snapshot().currentPage);
    await childFrame.locator('form[data-form] button[type="submit"]').click();
    await page.waitForFunction((prev) => {
      const s = window.__LWT_REAL_PREVIEW__ && window.__LWT_REAL_PREVIEW__.snapshot();
      return !!(s && s.state === 'rendering' && s.lastSubmission && s.lastSubmission.inputEchoMatched === true && s.currentPage !== prev);
    }, resultPageBefore, { timeout: 30000 });
    await childFrame.waitForFunction(() => {
      const c = window.__LWT_REAL_PREVIEW_CHILD__ && window.__LWT_REAL_PREVIEW_CHILD__.snapshot();
      return !!(c && c.pageId && (c.rootText || '').toLowerCase().includes('lwt preview test'));
    }, null, { timeout: 15000 });
    await page.waitForFunction((prev) => {
      const p = window.__LWT_REAL_PREVIEW__ && window.__LWT_REAL_PREVIEW__.snapshot();
      return !!(p && p.currentPage && p.currentPage !== prev);
    }, resultPageBefore, { timeout: 15000 });
    await wait(500);
    const formParent = await page.evaluate(() => window.__LWT_REAL_PREVIEW__.snapshot());
    const formChild = await childFrame.evaluate(() => window.__LWT_REAL_PREVIEW_CHILD__.snapshot());
    await page.locator('#preview-card').screenshot({ path: FORM_PNG });
    result.evidence.screenshots.push({ file: 'preview-form-result.png', bytes: fs.statSync(FORM_PNG).size, scope: 'cropped #preview-card: real GET search result with dummy input + status strip' });
    const formSummary = broker.summary();
    const formEntry = (formSummary.forms || []).find((f) => f.path === '/w/index.php');
    const formReq = formSummary.requests.find((r) => r.role === 'page' && r.path === '/w/index.php');
    const resultTextHasQuery = (formChild.rootText || '').toLowerCase().includes(DUMMY_QUERY.toLowerCase());
    const formOk = filledValue === DUMMY_QUERY && formParent.lastSubmission.method === 'GET' && formParent.lastSubmission.inputEchoMatched === true && formParent.lastSubmission.queryFields.includes('search') && formParent.lastSubmission.queryFields.includes('title') && formParent.lastSubmission.path === '/w/index.php' && formParent.lastSubmission.host === 'en.wikipedia.org' && formChild.pageId === formParent.currentPage && resultTextHasQuery && !!formEntry && formEntry.inputEchoMatched === true && formEntry.queryFields.includes('search') && !!formReq && formReq.status === 200 && formReq.guard === 'EgressGuard.check' && formReq.cookieHeaderSent === true;
    addCheck('FORM-01', 'real GET form filled + submitted via broker; response page visibly derived from dummy input with HTTP 200', formOk, { filledValue, lastSubmission: formParent.lastSubmission, resultTitle: formChild.pageTitle, resultTextSample: formChild.textSample, resultTextHasQuery, brokerForm: formEntry, brokerRequest: formReq });

    // ---------- 7. Broker/frame-bound negative controls + recovery ----------
    const countersBeforeNeg = (await page.evaluate(() => window.__LWT_REAL_PREVIEW__.snapshot())).counters;
    const brokerBeforeNeg = broker.summary();
    const sendRaw = async (message) => childFrame.evaluate((m) => window.__LWT_REAL_PREVIEW_CHILD__.sendRaw(m), message);
    for (const msg of [
      { type: 'action', id: 'neg-unknown', action: 'fetch-url', payload: { url: 'https://example.invalid/' } },
      { type: 'eval', id: 'neg-msg', code: '1' },
      { type: 'action', id: 'neg-link', action: 'navigate', payload: { linkId: 'l-9999' } },
      { type: 'action', id: 'neg-res', action: 'resource-request', payload: { resourceId: 'r-9999' } },
      { type: 'action', id: 'neg-field', action: 'submit-form', payload: { formId: 'f-1', values: { search: 'x', admin: 'yes' } } },
      { type: 'action', id: 'neg-big', action: 'submit-form', payload: { formId: 'f-1', values: { search: 'x'.repeat(5000) } } }
    ]) {
      await sendRaw(msg);
      await wait(90);
    }
    await wait(250);
    const negParent = await page.evaluate(() => window.__LWT_REAL_PREVIEW__.snapshot());
    const delta = {};
    for (const key of Object.keys(negParent.counters)) delta[key] = negParent.counters[key] - countersBeforeNeg[key];
    const brokerAfterNeg = broker.summary();
    const rejectedOk = delta.actionsRejected >= 5 && delta.unknownMessages >= 1 && delta.resourcesRejected >= 1 && delta.oversized >= 1 && delta.formsRejected >= 1 && delta.formsAccepted === 0 && brokerAfterNeg.stats.upstreamRequests === brokerBeforeNeg.stats.upstreamRequests && brokerAfterNeg.stats.handleCalls === brokerBeforeNeg.stats.handleCalls;
    addCheck('REJECT-01', 'frame-bound broker rejects unknown actions/messages, bad IDs/fields and oversized payloads with zero broker/network dispatch', rejectedOk, { delta, lastError: negParent.lastError, brokerUpstreamDelta: brokerAfterNeg.stats.upstreamRequests - brokerBeforeNeg.stats.upstreamRequests, brokerHandleDelta: brokerAfterNeg.stats.handleCalls - brokerBeforeNeg.stats.handleCalls, counters: negParent.counters });

    await page.locator('#preview-back').click();
    await page.waitForFunction((title) => {
      const p = window.__LWT_REAL_PREVIEW__ && window.__LWT_REAL_PREVIEW__.snapshot();
      return !!(p && p.state === 'rendering' && p.currentTitle === title && /web browser/i.test(p.currentTitle || ''));
    }, initialParent.currentTitle, { timeout: 30000 });
    await childFrame.waitForFunction(() => {
      const c = window.__LWT_REAL_PREVIEW_CHILD__ && window.__LWT_REAL_PREVIEW_CHILD__.snapshot();
      return !!(c && c.pageId && /web browser/i.test(c.rootText || ''));
    }, null, { timeout: 15000 });
    await wait(300);
    const recoveryParent = await page.evaluate(() => window.__LWT_REAL_PREVIEW__.snapshot());
    const recoveryChild = await childFrame.evaluate(() => window.__LWT_REAL_PREVIEW_CHILD__.snapshot());
    const recoveryOk = recoveryParent.currentPath === '/wiki/Web_browser' && recoveryParent.lastAction.action === 'back' && recoveryParent.currentPage === recoveryChild.pageId && /web browser/i.test(recoveryChild.rootText || '');
    addCheck('RECOVER-01', 'trusted navigation still works after rejected child messages', recoveryOk, { restoredTitle: recoveryParent.currentTitle, restoredPath: recoveryParent.currentPath, lastAction: recoveryParent.lastAction });

    // ---------- 8. Direct broker/guard/redirect/size security controls ----------
    const summaryBeforeDirect = broker.summary();
    const directCodes = [];
    const callDirect = async (req) => {
      const resp = await broker.handle(req);
      directCodes.push({ action: req && req.action, error: resp.ok ? null : resp.error });
      return resp;
    };
    await callDirect({ action: 'open' });
    await callDirect({ action: 'unknown-action' });
    await callDirect({ action: 'navigate', url: 'https://example.invalid/x' });
    await callDirect({ action: 'navigate', url: 'https://user:pass@en.wikipedia.org/wiki/Web_browser' });
    await callDirect({ action: 'navigate', url: 'http://en.wikipedia.org/wiki/Web_browser' });
    await callDirect({ action: 'resource', url: 'https://en.wikipedia.org/static/images/icons/wikipedia.png' });
    await callDirect({ action: 'resource', url: 'https://thumb.wikimedia.org/other/file.png' });
    await callDirect({ action: 'submit-form', url: 'https://en.wikipedia.org/w/index.php', method: 'post', values: { search: 'x' } });
    await callDirect({ action: 'navigate', url: 'https://en.wikipedia.org/wiki/Web_browser', extra: 'x'.repeat(5000) });
    const redirectEvil = await broker.testRedirectValidation('https://evil.example/steal');
    const redirectHttp = await broker.testRedirectValidation('http://en.wikipedia.org/wiki/Web_browser');
    const redirectRelative = await broker.testRedirectValidation('/wiki/Web_browser');
    let boundedOver = null;
    let boundedSmall = null;
    try {
      await preview.readBoundedStream(Readable.from([Buffer.alloc(64, 'a'), Buffer.alloc(64, 'b')]), 100);
      boundedOver = 'unexpected_success';
    } catch (err) { boundedOver = err.code || 'error'; }
    try {
      const small = await preview.readBoundedStream(Readable.from([Buffer.from('abc'), Buffer.from('def')]), 100);
      boundedSmall = small.bytes;
    } catch (err) { boundedSmall = 'error:' + (err.code || 'err'); }
    const summaryAfterDirect = broker.summary();
    const directExpected = ['already_open', 'unknown_action', 'site_not_allowed', 'userinfo_not_allowed', 'protocol_not_allowed', 'role_host_not_allowed', 'path_not_allowed', 'method_not_allowed', 'request_too_large'];
    const directCodesList = directCodes.map((d) => d.error);
    const guardRejectedDelta = summaryAfterDirect.guard.rejected - summaryBeforeDirect.guard.rejected;
    const guardAllowedDelta = summaryAfterDirect.guard.allowed - summaryBeforeDirect.guard.allowed;
    const guardCheckDelta = summaryAfterDirect.guard.checks - summaryBeforeDirect.guard.checks;
    // EgressGuard rejects site/userinfo/redirect-off-allowlist (3); broker layer rejects
    // protocol/role/path/method/size after guard allow or before guard, all with zero upstream fetch.
    const directOk = directExpected.every((code) => directCodesList.includes(code)) && summaryAfterDirect.stats.upstreamRequests === summaryBeforeDirect.stats.upstreamRequests && summaryAfterDirect.stats.rejectionsWithoutUpstreamFetch >= summaryBeforeDirect.stats.rejectionsWithoutUpstreamFetch + directExpected.length && guardRejectedDelta >= 3 && guardAllowedDelta >= 5 && guardCheckDelta === guardRejectedDelta + guardAllowedDelta && redirectEvil.ok === false && redirectEvil.error === 'site_not_allowed' && redirectHttp.ok === false && redirectHttp.error === 'protocol_not_allowed' && redirectRelative.ok === true && redirectRelative.host === 'en.wikipedia.org' && boundedOver === 'response_too_large' && boundedSmall === 6;
    const unitControls = { redirectEvil, redirectHttp, redirectRelative, boundedOver, boundedSmall };
    result.broker = summaryAfterDirect;
    result.broker.unitControls = unitControls;
    result.broker.securityControls = { directCodes, upstreamDelta: summaryAfterDirect.stats.upstreamRequests - summaryBeforeDirect.stats.upstreamRequests, guardRejectedDelta: summaryAfterDirect.guard.rejected - summaryBeforeDirect.guard.rejected, rejectionsWithoutUpstreamFetch: summaryAfterDirect.stats.rejectionsWithoutUpstreamFetch };
    addCheck('BROKER-SEC-01', 'real EgressGuard/allowlist/role/path/redirect/size controls reject benign unauthorized inputs before upstream fetch', directOk, { directCodes, unitControls, upstreamDelta: summaryAfterDirect.stats.upstreamRequests - summaryBeforeDirect.stats.upstreamRequests, guard: summaryAfterDirect.guard });

    // ---------- 9. Session continuity + real plugin module usage ----------
    const sessionBeforeCleanup = summaryAfterDirect.session || {};
    const sessionEvents = (sessionBeforeCleanup.diagnostics || []).map((d) => d.event + ':' + d.result);
    const sameSession = sessionBeforeCleanup.singleSessionObserved === true && sessionBeforeCleanup.sessionId && sessionBeforeCleanup.ticketRedeemed === true;
    const sessionOk = summaryAfterDirect.modules.egressGuardIsRealPluginClass === true && summaryAfterDirect.modules.sessionManagerIsRealPluginClass === true && sameSession && sessionBeforeCleanup.state === 'ready' && sessionBeforeCleanup.persistence === 'ephemeral' && sessionBeforeCleanup.cookieCount >= 1 && sessionBeforeCleanup.cookieHeadersApplied >= 1 && sessionBeforeCleanup.setCookiesApplied >= 1 && sessionBeforeCleanup.persistedStateFileDuringRun === true && sessionEvents.includes('session.created:requested') && sessionEvents.includes('session.transition:starting') && sessionEvents.includes('session.transition:ready') && sessionEvents.includes('ticket.issued:ok') && sessionEvents.includes('ticket.redeemed:ok') && summaryAfterDirect.stats.requestSessionCount === 1;
    addCheck('SESSION-01', 'real plugin EgressGuard/SessionManager actually invoked; one ephemeral session + ticket + cookie continuity across open/link/back/image/form', sessionOk, { modules: summaryAfterDirect.modules, session: { sessionId: sessionBeforeCleanup.sessionId, state: sessionBeforeCleanup.state, persistence: sessionBeforeCleanup.persistence, ticketRedeemed: sessionBeforeCleanup.ticketRedeemed, cookieCount: sessionBeforeCleanup.cookieCount, cookieHeadersApplied: sessionBeforeCleanup.cookieHeadersApplied, setCookiesApplied: sessionBeforeCleanup.setCookiesApplied, singleSessionObserved: sessionBeforeCleanup.singleSessionObserved, persistedStateFileDuringRun: sessionBeforeCleanup.persistedStateFileDuringRun, events: sessionEvents }, requestSessionCount: summaryAfterDirect.stats.requestSessionCount });

    const pageRoles = (summaryAfterDirect.requests || []).map((r) => r.role + ':' + r.host + r.path + ':' + r.status + ':' + r.guard);
    const allRequestsGuarded = (summaryAfterDirect.requests || []).length > 0 && summaryAfterDirect.requests.every((r) => r.guard === 'EgressGuard.check' && r.status === 200 && ((r.role === 'page' && r.host === 'en.wikipedia.org' && (r.path.startsWith('/wiki/') || r.path === '/w/index.php')) || (r.role === 'resource' && r.host === 'thumb.wikimedia.org' && r.path.startsWith('/wikipedia/'))));
    const hasAllFlows = pageRoles.some((s) => s.startsWith('page:en.wikipedia.org/wiki/Web_browser:200')) && pageRoles.some((s) => s.startsWith('page:en.wikipedia.org' + chosenLink.path + ':200')) && pageRoles.some((s) => s.startsWith('resource:thumb.wikimedia.org/wikipedia/')) && pageRoles.some((s) => s.startsWith('page:en.wikipedia.org/w/index.php:200')) && summaryAfterDirect.guard.checks >= summaryAfterDirect.requests.length && summaryAfterDirect.guard.allowed >= summaryAfterDirect.requests.length && summaryAfterDirect.guard.rejected >= 1;
    addCheck('BROKER-ALLOWLIST-01', 'every upstream fetch passed real EgressGuard allowlist/role/path checks and stayed on approved hosts/paths', allRequestsGuarded && hasAllFlows, { guard: summaryAfterDirect.guard, requestCount: summaryAfterDirect.requests.length, roles: pageRoles });

    // ---------- 10. Browser network + console checks ----------
    const loginAllSameOrigin = requestLog.login.every((r) => r.origin === BASE);
    const shellDocRequests = requestLog.shell.filter((r) => r.origin === BASE && r.path === preview.PLUGIN_ASSET_PATH && r.resourceType === 'document');
    const cspAttemptsOnlySynthetic = requestLog.cspBlocked.every((r) => r.origin === BASE && r.path.startsWith('/__lwt_poc_denied__/'));
    const deniedCspBlocked = requestLog.cspBlocked.every((a) => requestLog.failed.some((f) => f.path === a.path && /^(csp|net::ERR_BLOCKED_BY_CSP)/i.test(f.failure)));
    result.network = {
      loginRequests: requestLog.login.length,
      loginAllSameOrigin,
      shellDocRequests: shellDocRequests.length,
      shellRequests: requestLog.shell.map((r) => ({ origin: r.origin, path: r.path, resourceType: r.resourceType })),
      thirdPartyAttempts: requestLog.thirdParty.length,
      deniedRouteHits: deniedRouteHits.length,
      cspBlockedAttempts: requestLog.cspBlocked.length,
      failedRequests: requestLog.failed,
      cspAttemptsOnlySynthetic,
      deniedCspBlocked
    };
    addCheck('NETWORK-01', 'no third-party requests from browser; all browser HTTP(S) stayed on existing LWT origin; no denied-route hit', requestLog.thirdParty.length === 0 && loginAllSameOrigin && shellDocRequests.length === 1 && requestLog.shell.every((r) => r.origin === BASE) && deniedRouteHits.length === 0 && cspAttemptsOnlySynthetic && deniedCspBlocked, result.network);
    const shellErrors = pageErrors.filter((e) => e.phase === 'shell');
    result.console = { shellPageErrors: shellErrors, allPageErrors: pageErrors };
    addCheck('CONSOLE-01', 'no uncaught shell page errors during real preview run', shellErrors.length === 0, result.console);

    // Fill content evidence section before cleanup.
    result.content = {
      initialParserReport: initialParent.parserReport,
      initialModelSafe: initialParent.modelSafe,
      childDomAudit,
      childDiagnostics: diag,
      image: { childImage: imgInfo, brokerRequest: imageRequest },
      link: { clicked: { id: chosenLink.id, label: chosenLink.label, path: chosenLink.path }, beforeTitle: initialParent.currentTitle, afterTitle: linkParent.currentTitle, restoredTitle: afterBackParent.currentTitle, brokerRequest: linkReq, childTextSample: linkChild.textSample },
      form: { filledValue: DUMMY_QUERY, lastSubmission: formParent.lastSubmission, resultTitle: formChild.pageTitle, resultTextSample: formChild.textSample, resultTextHasQuery, brokerForm: formEntry, brokerRequest: formReq },
      recovery: { restoredTitle: recoveryParent.currentTitle, restoredPath: recoveryParent.currentPath, lastAction: recoveryParent.lastAction }
    };

    // ---------- 11. Cleanup (shell/context/browser then broker/session/state) ----------
    const destroyResult = await page.evaluate(() => window.__LWT_REAL_PREVIEW__.destroy());
    const iframeGone = await page.evaluate(() => document.getElementById('preview-frame') === null);
    addCheck('CLEANUP-01', 'preview iframe and MessagePort capability torn down cleanly', destroyResult && destroyResult.destroyed === true && destroyResult.portClosed === true && destroyResult.iframeRemoved === true && iframeGone === true, { destroyResult, iframeGone });
    try { await context.close(); context = null; } catch (_) {}
    try { await browser.close(); browser = null; } catch (_) {}
    const brokerCleanup = broker.cleanup();
    brokerCleaned = true;
    const summaryAfterCleanup = broker.summary();
    result.cleanup = { browser: { shellDestroyed: true, iframeGone, contextClosed: true, browserClosed: true }, broker: brokerCleanup };
    result.broker = summaryAfterCleanup;
    result.broker.unitControls = unitControls;
    result.broker.securityControls = { directCodes, guard: summaryAfterCleanup.guard };
    const cleanupOk = brokerCleanup.closedState === 'closed' && brokerCleanup.persistedStateFileBeforeClose === true && brokerCleanup.ephemeralDirExistedBeforeClose === true && brokerCleanup.ephemeralDirExistsAfterClose === false && brokerCleanup.activeSessionsAfterClose === 0 && brokerCleanup.sessionManagerStopped === true && brokerCleanup.stateDirRemoved === true && brokerCleanup.stateOutsideWorkspace === true && summaryAfterCleanup.closed === true && summaryAfterCleanup.isolatedState.stateDirRemoved === true && summaryAfterCleanup.session && summaryAfterCleanup.session.closedState === 'closed';
    addCheck('CLEANUP-02', 'real SessionManager closes ephemeral session, removes state file/dir out of workspace, stops timer, broker closed', cleanupOk, { cleanup: brokerCleanup, isolatedState: summaryAfterCleanup.isolatedState, sessionClosedState: summaryAfterCleanup.session && summaryAfterCleanup.session.closedState });

    result.ok = result.checks.every((c) => c.pass);
  } catch (err) {
    result.error = redact(err && err.stack ? err.stack : err, env);
    result.checks.push({ id: 'FATAL', name: 'verifier completed without fatal error', pass: false, observed: { error: result.error } });
    result.ok = false;
  } finally {
    try { if (sandboxPage && !sandboxPage.isClosed()) await sandboxPage.close(); } catch (_) {}
    try { if (context) await context.close(); } catch (_) {}
    try { if (browser) await browser.close(); } catch (_) {}
    if (!brokerCleaned) {
      try { const c = broker.cleanup(); result.cleanup.broker = c; result.broker = broker.summary(); } catch (_) {}
    }
    if (!result.network) {
      result.network = { loginRequests: requestLog.login.length, loginAllSameOrigin: requestLog.login.every((r) => r.origin === BASE), shellDocRequests: requestLog.shell.filter((r) => r.origin === BASE && r.path === preview.PLUGIN_ASSET_PATH && r.resourceType === 'document').length, thirdPartyAttempts: requestLog.thirdParty.length, deniedRouteHits: deniedRouteHits.length, cspBlockedAttempts: requestLog.cspBlocked.length };
    }
    if (!result.console) result.console = { shellPageErrors: pageErrors.filter((e) => e.phase === 'shell'), allPageErrors: pageErrors };
    if (!result.broker) result.broker = broker.summary();
    try { writeReport(result); } catch (e) { console.error('REPORT_WRITE_ERR', String(e && e.message || e)); }
  }

  console.log(JSON.stringify({
    ok: result.ok,
    checks: result.checks.length,
    passed: result.checks.filter((c) => c.pass).length,
    failed: result.checks.filter((c) => !c.pass).map((c) => ({ id: c.id, name: c.name, observed: shortJson(c.observed, 700) })),
    error: result.error ? result.error.split('\n')[0].slice(0, 300) : null,
    screenshots: result.evidence.screenshots,
    report: path.relative(ROOT, REPORT_MD).replace(/\\/g, '/')
  }, null, 2));
  process.exitCode = result.ok ? 0 : 1;
}

main().catch((err) => {
  console.log(JSON.stringify({ ok: false, error: String(err && err.message || err).slice(0, 300) }, null, 2));
  process.exitCode = 1;
});
