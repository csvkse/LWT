'use strict';

/**
 * Real-browser verifier for the Phase 2 local interactive preview PoC.
 *
 * - Uses the existing ProdForDev70 LWT origin (default http://10.126.1.70:5272),
 *   real login (credentials read from env/.envprodfordev at runtime, never printed),
 *   and one real authenticated read of the existing plugin page asset.
 * - Then serves the PoC trusted shell ONLY at that exact plugin page URL via a
 *   browser-context Playwright route override. No server change, no new port,
 *   no extra listener, no domain, no extension, no remote browser.
 * - Drives real UI interactions in the nested opaque sandbox iframe and asserts
 *   security/interaction behavior. Exits non-zero if any check fails.
 */

const fs = require('fs');
const path = require('path');
const preview = require('./preview.js');

const ROOT = path.resolve(__dirname, '..', '..');
const ENV_FILE = process.env.LWT_ENV_FILE || path.join(ROOT, 'env', '.envprodfordev');
const BASE = String(process.env.LWT_TARGET_URL || 'http://10.126.1.70:5272').replace(/\/+$/, '');
const PLUGIN_URL = BASE + preview.PLUGIN_ASSET_PATH;
const ARTIFACT_DIR = path.join(ROOT, 'artifacts', 'live-acceptance', 'pb-interactive-preview');
const BEFORE_PNG = path.join(ARTIFACT_DIR, 'preview-before.png');
const AFTER_PNG = path.join(ARTIFACT_DIR, 'preview-after.png');
const PLAYWRIGHT_FALLBACK = 'E:/Content/Caches/npm-cache/_npx/9833c18b2d85bc59/node_modules/playwright';
const CHROMIUM_FALLBACK = 'E:/Content/Caches/ms-playwright/chromium-1248/chrome-win64/chrome.exe';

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
  return text.slice(0, 400);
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
      chromiumExecutable: executablePath || 'playwright-default'
    },
    target: {
      baseOrigin: BASE,
      pluginAssetPath: preview.PLUGIN_ASSET_PATH,
      envFile: path.relative(ROOT, ENV_FILE).replace(/\\/g, '/')
    },
    live: {
      login: { performed: false, via: '/app/#/login', status: null, authenticated: false },
      realRead: { intercepted: false, method: 'GET', path: preview.PLUGIN_ASSET_PATH, status: null, contentType: null, bytes: null, isHtml: false },
      sessionCookiesPresent: null,
      serverMutations: 0
    },
    routeOverride: {
      distinction: 'browser-only Playwright route fulfill on the exact existing plugin page URL; server not modified; real login + real read happen un-intercepted before override',
      shellFulfilled: { exactUrl: PLUGIN_URL, hits: 0 },
      negativeControlBlockers: []
    },
    requestLog: {
      loginPhase: [],
      shellPhase: [],
      deniedRouteHits: [],
      cspBlockedAttempts: [],
      failedRequests: [],
      thirdPartyAttempts: []
    },
    checks: [],
    evidence: {
      screenshots: [],
      htmlShellBytes: null,
      beforeAfter: {}
    },
    cleanup: { previewDestroyed: null, contextClosed: false, browserClosed: false },
    error: null
  };

  const addCheck = (id, name, pass, observed, effect) => {
    result.checks.push({ id, name, pass: !!pass, observed, effect: effect || 'fixture' });
  };

  let browser = null;
  let context = null;
  let page = null;
  const pageErrors = [];
  let phase = 'login';
  const deniedRouteHits = [];
  let shellRouteHits = 0;

  try {
    browser = await playwright.chromium.launch({
      executablePath,
      headless: true,
      args: ['--no-sandbox', '--disable-gpu']
    });
    result.runtime.chromium = await browser.version();

    context = await browser.newContext({
      viewport: { width: 1440, height: 980 },
      deviceScaleFactor: 1,
      locale: 'en-US',
      serviceWorkers: 'block',
      acceptDownloads: false
    });

    // Exact synthetic negative-control blockers. They must receive 0 hits;
    // registering them guarantees no accidental live/third-party request if CSP fails.
    const deniedSameOriginPaths = ['/__lwt_poc_denied__/fetch', '/__lwt_poc_denied__/image.png', '/__lwt_poc_denied__/popup'];
    for (const p of deniedSameOriginPaths) {
      const target = BASE + p;
      result.routeOverride.negativeControlBlockers.push({ scope: 'same-origin synthetic denied path', exactUrl: target, hits: 0 });
      await context.route(target, async (route) => {
        if (route.request().url() !== target) return route.continue();
        deniedRouteHits.push({ phase, path: p });
        result.routeOverride.negativeControlBlockers.find((x) => x.exactUrl === target).hits++;
        await route.abort('blockedbyclient');
      });
    }
    const externalFixtureUrls = [
      'https://example.invalid/',
      'https://example.invalid/lwt-poc-link.css',
      'https://example.invalid/lwt-poc-style.css',
      'https://example.invalid/lwt-poc-bg.png',
      'https://example.invalid/lwt-poc-script.js',
      'https://example.invalid/lwt-poc-away',
      'https://example.invalid/lwt-poc-tracker.png',
      'https://example.invalid/lwt-poc-frame',
      'https://example.invalid/lwt-poc-inline.png',
      'https://example.invalid/lwt-poc-form'
    ];
    for (const target of externalFixtureUrls) {
      result.routeOverride.negativeControlBlockers.push({ scope: 'synthetic fixture external URL', exactUrl: target, hits: 0 });
      await context.route(target, async (route) => {
        if (route.request().url() !== target) return route.continue();
        deniedRouteHits.push({ phase, target: safeUrlParts(target).origin + safeUrlParts(target).path });
        result.routeOverride.negativeControlBlockers.find((x) => x.exactUrl === target).hits++;
        await route.abort('blockedbyclient');
      });
    }

    context.on('request', (request) => {
      const rawUrl = request.url();
      if (!/^https?:\/\//i.test(rawUrl)) return;
      const parts = safeUrlParts(rawUrl);
      const entry = { method: request.method(), origin: parts.origin, path: parts.path, resourceType: request.resourceType() };
      if (phase === 'login') {
        result.requestLog.loginPhase.push(entry);
      } else if (parts.origin === BASE && parts.path.startsWith('/__lwt_poc_denied__/')) {
        // Chromium emits a request event for CSP-blocked synthetic probe attempts
        // before network dispatch. Route hit count and requestfailed prove no dispatch.
        result.requestLog.cspBlockedAttempts.push({ phase, ...entry });
      } else {
        result.requestLog.shellPhase.push(entry);
      }
      if (parts.origin !== BASE) result.requestLog.thirdPartyAttempts.push(entry);
    });

    page = await context.newPage();
    page.on('pageerror', (err) => {
      pageErrors.push({ phase, message: redact(err && err.message ? err.message : err, env) });
    });
    page.on('requestfailed', (request) => {
      const rawUrl = request.url();
      if (!/^https?:\/\//i.test(rawUrl)) return;
      const parts = safeUrlParts(rawUrl);
      result.requestLog.failedRequests.push({
        phase,
        origin: parts.origin,
        path: parts.path,
        resourceType: request.resourceType(),
        failure: redact((request.failure() && request.failure().errorText) || 'unknown', env)
      });
    });
    let loginStatus = null;
    page.on('response', (response) => {
      const parts = safeUrlParts(response.url());
      if (parts.origin === BASE && parts.path === '/api/Auth/Login') loginStatus = response.status();
    });

    // ---------- Real LWT login (not intercepted/simulated) ----------
    await page.goto(BASE + '/app/#/login', { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.waitForSelector('input[type="password"]', { timeout: 20000 });
    await page.fill('input[autocomplete="username"]', env.WEB_ADMIN_USER || 'admin');
    await page.fill('input[type="password"]', env.WEB_ADMIN_PASSWORD);
    await page.click('button[type="submit"]');
    await page.waitForFunction(() => !location.hash.includes('/login'), null, { timeout: 30000 });
    result.live.login.performed = true;
    result.live.login.status = loginStatus;
    result.live.login.authenticated = true;
    addCheck('LIVE-01', 'real ProdForDev70 LWT login via existing /app/#/login', true, { loginStatus, authenticated: true }, 'live');

    const cookies = await context.cookies(BASE);
    result.live.sessionCookiesPresent = cookies.length > 0;
    addCheck('LIVE-02', 'disposable browser context holds real session cookies (values not logged)', cookies.length > 0, { count: cookies.length }, 'live');

    // ---------- Real authenticated read through existing ingress/auth ----------
    const realRead = await page.evaluate(async (assetPath) => {
      const response = await fetch(assetPath, { method: 'GET', credentials: 'include', cache: 'no-store' });
      const text = await response.text();
      return {
        status: response.status,
        contentType: response.headers.get('content-type') || '',
        bytes: text.length,
        isHtml: /<html[\s>]/i.test(text),
        hasDoctype: /<!doctype/i.test(text)
      };
    }, preview.PLUGIN_ASSET_PATH);
    result.live.realRead = {
      intercepted: false,
      method: 'GET',
      path: preview.PLUGIN_ASSET_PATH,
      status: realRead.status,
      contentType: realRead.contentType,
      bytes: realRead.bytes,
      isHtml: realRead.isHtml
    };
    addCheck('LIVE-03', 'real authenticated read of existing plugin asset via LWT ingress (un-intercepted)', realRead.status === 200 && realRead.isHtml && realRead.bytes > 0, { status: realRead.status, contentType: realRead.contentType, bytes: realRead.bytes }, 'live');

    // ---------- Exact browser-only PoC asset override ----------
    const shellHtml = preview.buildShellHtml();
    result.evidence.htmlShellBytes = shellHtml.length;
    await context.route(PLUGIN_URL, async (route) => {
      if (route.request().url() !== PLUGIN_URL || route.request().method() !== 'GET') return route.continue();
      shellRouteHits++;
      result.routeOverride.shellFulfilled.hits = shellRouteHits;
      await route.fulfill({
        status: 200,
        contentType: 'text/html; charset=utf-8',
        headers: { 'Cache-Control': 'no-store', 'X-LWT-PoC-Override': 'browser-only' },
        body: shellHtml
      });
    });

    // Let the real LWT SPA finish any in-flight lazy chunks before logging the shell phase.
    await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {});
    await wait(400);

    phase = 'shell';
    await page.goto(PLUGIN_URL, { waitUntil: 'domcontentloaded', timeout: 30000 });

    await page.waitForFunction(() => {
      const poc = window.__LWT_PREVIEW_POC__;
      if (!poc) return false;
      const s = poc.snapshot();
      return s.state === 'rendering' && s.childReady === true && s.bound === true;
    }, null, { timeout: 15000 });

    const childFrame = await (async () => {
      const deadline = Date.now() + 15000;
      while (Date.now() < deadline) {
        const frame = page.frames().find((f) => f !== page.mainFrame());
        if (frame) {
          try {
            const ready = await frame.evaluate(() => !!(window.__lwtPreviewPocChild && window.__lwtPreviewPocChild.snapshot));
            if (ready) return frame;
          } catch (_) {}
        }
        await wait(100);
      }
      throw new Error('child_frame_not_found');
    })();

    // Wait for initial overview render + broker-granted image load + child diagnostics.
    await childFrame.waitForFunction(() => {
      const c = window.__lwtPreviewPocChild;
      if (!c) return false;
      const s = c.snapshot();
      return s.pageId === 'overview' && s.renderedNodes > 0 && s.resources && s.resources.badge && s.resources.badge.loaded === true;
    }, null, { timeout: 15000 });
    await page.waitForFunction(() => {
      const s = window.__LWT_PREVIEW_POC__ && window.__LWT_PREVIEW_POC__.snapshot();
      return !!(s && s.childDiagnostics);
    }, null, { timeout: 15000 });
    await wait(200);

    addCheck('BROWSER-01', 'trusted shell served only by exact plugin-page route override; no server change', shellRouteHits === 1, { exactUrl: PLUGIN_URL, hits: shellRouteHits, realReadStatus: realRead.status }, 'browser-control');

    const iframeMeta = await page.evaluate(() => {
      const f = document.getElementById('preview-frame');
      const shell = document.getElementById('shell-mode');
      return {
        sandbox: f ? f.getAttribute('sandbox') : null,
        referrerpolicy: f ? f.getAttribute('referrerpolicy') : null,
        srcdocPresent: !!(f && typeof f.srcdoc === 'string' && f.srcdoc.length > 0),
        modeLabel: shell ? shell.textContent : ''
      };
    });
    addCheck('SANDBOX-01', 'nested iframe is opaque sandbox: allow-scripts allow-forms only (no allow-same-origin)', iframeMeta.sandbox === 'allow-scripts allow-forms' && !/allow-same-origin|allow-top-navigation|allow-popups|allow-downloads/.test(iframeMeta.sandbox || '') && iframeMeta.srcdocPresent, iframeMeta, 'browser-control');

    const childCsp = await childFrame.evaluate(() => {
      const meta = document.querySelector('meta[http-equiv="Content-Security-Policy"]');
      return meta ? meta.getAttribute('content') || '' : '';
    });
    const cspOk = /default-src 'none'/.test(childCsp) && /script-src 'nonce-/.test(childCsp) && /style-src 'nonce-/.test(childCsp) && /img-src data:/.test(childCsp) && /connect-src 'none'/.test(childCsp) && /frame-src 'none'/.test(childCsp) && /form-action 'none'/.test(childCsp) && !/unsafe-inline/.test(childCsp);
    addCheck('CSP-01', 'child document carries restrictive nonce CSP with default-deny network/navigation', cspOk, { csp: childCsp }, 'browser-control');

    // Initial parser/CSS allowlist observations.
    const initialParent = await page.evaluate(() => window.__LWT_PREVIEW_POC__.snapshot());
    const initialChild = await childFrame.evaluate(() => window.__lwtPreviewPocChild.snapshot());
    const pr = initialParent.parserReport || {};
    const rej = pr.rejected || {};
    const cssRej = rej.css || {};
    addCheck('PARSE-01', 'real HTML parser + strict structural allowlist strips scripts/handlers/external resources', (rej.scripts || 0) >= 1 && (rej.handlers || 0) >= 1 && (rej.externalResources || 0) >= 1 && (rej.externalLinks || 0) >= 1 && (rej.unsafeElements || 0) >= 1 && initialParent.modelSafe && initialParent.modelSafe.ok === true, { rejected: rej, modelSafe: initialParent.modelSafe, summary: initialParent.modelSummary }, 'fixture');
    addCheck('PARSE-02', 'real CSS parser strips @import and url() declarations while keeping safe style rules', (cssRej.importsRejected || 0) >= 1 && (cssRej.urlsRejected || 0) >= 1 && (cssRej.rulesAccepted || 0) >= 1 && initialParent.modelSafe && !/url\s*\(|@import/i.test(JSON.stringify(initialParent.parserReport || {})), { cssReport: cssRej }, 'fixture');

    // Rendered style + broker-granted image loading.
    const styleObserved = await childFrame.evaluate(() => {
      const hero = document.querySelector('.hero');
      const title = document.querySelector('.hero-title');
      const link = document.querySelector('a[data-page="details"]');
      const img = document.querySelector('img[data-resource="badge"]');
      return {
        heroBg: hero ? getComputedStyle(hero).backgroundColor : null,
        titleColor: title ? getComputedStyle(title).color : null,
        linkCursor: link ? getComputedStyle(link).cursor : null,
        imgLoaded: !!(img && img.complete && img.naturalWidth > 0),
        imgNatural: img ? { w: img.naturalWidth, h: img.naturalHeight } : null,
        imgSrcPrefix: img && img.src ? img.src.slice(0, 22) : null,
        textHasOverview: (document.getElementById('lwt-preview-root')?.textContent || '').includes('现场笔记概览'),
        pageId: window.__lwtPreviewPocChild.snapshot().pageId
      };
    });
    addCheck('RENDER-01', 'page content renders in sandbox child via trusted DOM code with allowlisted styles', styleObserved.textHasOverview && styleObserved.pageId === 'overview' && styleObserved.heroBg === 'rgb(29, 78, 216)' && styleObserved.titleColor === 'rgb(255, 255, 255)', styleObserved, 'fixture');
    addCheck('RESOURCE-01', 'fixture image loads only after explicit broker resource grant (synthetic PNG data URL)', styleObserved.imgLoaded && styleObserved.imgNatural && styleObserved.imgNatural.w === 120 && styleObserved.imgNatural.h === 40 && styleObserved.imgSrcPrefix === 'data:image/png;base64,', { imgLoaded: styleObserved.imgLoaded, imgNatural: styleObserved.imgNatural, imgSrcPrefix: styleObserved.imgSrcPrefix, resourceAllowed: initialParent.counters.resourcesAllowed }, 'fixture');

    // Unsafe elements/attrs never reach child DOM; runtime script is the only script.
    const childDomAudit = await childFrame.evaluate(() => ({
      scripts: document.querySelectorAll('script').length,
      scriptSrcs: document.querySelectorAll('script[src]').length,
      framesOrObjects: document.querySelectorAll('iframe,object,embed').length,
      hrefs: document.querySelectorAll('[href]').length,
      formActions: document.querySelectorAll('form[action], [formaction]').length,
      httpSrcs: document.querySelectorAll('[src^="http"]').length,
      fixtureScriptMarker: typeof window.__lwtPocFixtureScriptRan,
      fixtureImageHandlerMarker: typeof window.__lwtPocFixtureImageHandler,
      fixtureInlineHandlerMarker: typeof window.__lwtPocInlineHandler,
      inlineStyleAttrs: document.querySelectorAll('[style]').length
    }));
    addCheck('ISOLATION-01', 'no original fixture scripts, external URLs, frames or inline handlers reach child DOM', childDomAudit.scripts === 1 && childDomAudit.scriptSrcs === 0 && childDomAudit.framesOrObjects === 0 && childDomAudit.hrefs === 0 && childDomAudit.formActions === 0 && childDomAudit.httpSrcs === 0 && childDomAudit.inlineStyleAttrs === 0 && childDomAudit.fixtureScriptMarker === 'undefined' && childDomAudit.fixtureImageHandlerMarker === 'undefined' && childDomAudit.fixtureInlineHandlerMarker === 'undefined', childDomAudit, 'fixture');

    // Child negative controls: opaque origin, cookie/storage denial, CSP network denial, parent access denial.
    const diag = initialChild.diagnostics || {};
    const isDenied = (entry) => !entry || entry.outcome === 'denied' || (entry.outcome === 'allowed' && (entry.value === '' || entry.value === undefined));
    const cookieDenied = isDenied(diag.cookieRead) && isDenied(diag.cookieWrite);
    const storageDenied = diag.localStorageAccess?.outcome === 'denied' && diag.sessionStorageAccess?.outcome === 'denied';
    const parentAccessDenied = diag.parentDocumentAccess?.outcome === 'denied' && diag.parentLocationAccess?.outcome === 'denied';
    addCheck('ISOLATION-02', 'child is opaque origin (window.origin=null) and cannot read parent document/location', diag.windowOrigin === 'null' && diag.topIsSelf === false && parentAccessDenied, { windowOrigin: diag.windowOrigin, locationOrigin: diag.locationOrigin, topIsSelf: diag.topIsSelf, parentDocumentAccess: diag.parentDocumentAccess, parentLocationAccess: diag.parentLocationAccess }, 'browser-control');
    addCheck('ISOLATION-03', 'child cookie and local/session storage access is denied', cookieDenied && storageDenied, { cookieRead: diag.cookieRead, cookieWrite: diag.cookieWrite, localStorageAccess: diag.localStorageAccess, sessionStorageAccess: diag.sessionStorageAccess }, 'browser-control');

    const cspViolations = diag.cspViolations || initialChild.cspViolations || [];
    const cspDirectives = cspViolations.map((v) => v.directive).join(',');
    addCheck('ISOLATION-04', 'unapproved fetch/image/popup dispatch is denied by CSP/sandbox with browser violation events', diag.fetchDenied?.outcome === 'denied' && diag.imageDenied?.loaded === false && diag.imageDenied?.outcome === 'denied' && diag.popupDenied?.value === 'blocked' && cspViolations.length >= 2 && /img-src/.test(cspDirectives), { fetchDenied: diag.fetchDenied, imageDenied: diag.imageDenied, popupDenied: diag.popupDenied, cspViolations }, 'browser-control');

    const shellDocRequests = result.requestLog.shellPhase.filter((r) => r.origin === BASE && r.path === preview.PLUGIN_ASSET_PATH && r.resourceType === 'document');
    const cspAttemptsOnlySyntheticDenied = result.requestLog.cspBlockedAttempts.every((r) => r.origin === BASE && r.path.startsWith('/__lwt_poc_denied__/'));
    const deniedCspAttemptsBlocked = result.requestLog.cspBlockedAttempts.every((a) => result.requestLog.failedRequests.some((f) => f.path === a.path && /^(csp|net::ERR_BLOCKED_BY_CSP)/i.test(f.failure)));
    addCheck('NETWORK-01', 'no unapproved same-origin or third-party request escaped during shell phase', shellDocRequests.length === 1 && result.requestLog.shellPhase.length === 1 && deniedRouteHits.length === 0 && result.routeOverride.negativeControlBlockers.every((b) => b.hits === 0) && result.requestLog.thirdPartyAttempts.length === 0 && cspAttemptsOnlySyntheticDenied && deniedCspAttemptsBlocked, { shellPhaseRequests: result.requestLog.shellPhase, cspBlockedAttempts: result.requestLog.cspBlockedAttempts, failedRequests: result.requestLog.failedRequests, thirdPartyAttempts: result.requestLog.thirdPartyAttempts, deniedRouteHits, blockersWithHits: result.routeOverride.negativeControlBlockers.filter((b) => b.hits > 0) }, 'browser-control');

    // ---------- Real UI: link navigation and return ----------
    await page.locator('#preview-card').screenshot({ path: BEFORE_PNG });
    result.evidence.screenshots.push({ file: 'preview-before.png', bytes: fs.statSync(BEFORE_PNG).size, scope: 'synthetic preview card only' });

    await childFrame.locator('a[data-page="details"]').click();
    await childFrame.waitForFunction(() => {
      const c = window.__lwtPreviewPocChild;
      return c && c.snapshot().pageId === 'details' && (document.getElementById('lwt-preview-root')?.textContent || '').includes('详情与合成表单');
    }, null, { timeout: 10000 });
    const detailsParent = await page.evaluate(() => window.__LWT_PREVIEW_POC__.snapshot());
    addCheck('NAV-01', 'fixture link navigates overview -> details through broker model refresh', detailsParent.currentPage === 'details' && (detailsParent.parserReport.rejected.scripts || 0) >= 1, { currentPage: detailsParent.currentPage, detailRejected: detailsParent.parserReport.rejected, counters: detailsParent.counters }, 'fixture');

    await childFrame.locator('a[data-page="overview"]').click();
    await childFrame.waitForFunction(() => {
      const c = window.__lwtPreviewPocChild;
      const s = c && c.snapshot();
      return s && s.pageId === 'overview' && s.resources && s.resources.badge && s.resources.badge.loaded === true;
    }, null, { timeout: 10000 });
    const returnParent = await page.evaluate(() => window.__LWT_PREVIEW_POC__.snapshot());
    addCheck('NAV-02', 'fixture return link navigates details -> overview through broker and reloads allowed image', returnParent.currentPage === 'overview' && returnParent.counters.resourcesAllowed >= 2, { currentPage: returnParent.currentPage, resourcesAllowed: returnParent.counters.resourcesAllowed }, 'fixture');

    // Go to details and exercise actual form input/submission.
    await childFrame.locator('a[data-page="details"]').click();
    await childFrame.waitForFunction(() => window.__lwtPreviewPocChild && window.__lwtPreviewPocChild.snapshot().pageId === 'details', null, { timeout: 10000 });

    const SYNTHETIC_NAME = 'Lin';
    const SYNTHETIC_EMAIL = 'lin@example.com';
    const SYNTHETIC_MESSAGE = 'Phase 2 synthetic preview request';
    await childFrame.locator('input[name="name"]').fill(SYNTHETIC_NAME);
    await childFrame.locator('input[name="email"]').fill(SYNTHETIC_EMAIL);
    await childFrame.locator('textarea[name="message"]').fill(SYNTHETIC_MESSAGE);
    const inputValues = await childFrame.evaluate(() => ({
      name: document.querySelector('input[name="name"]')?.value,
      email: document.querySelector('input[name="email"]')?.value,
      message: document.querySelector('textarea[name="message"]')?.value
    }));
    await childFrame.locator('button[type="submit"]').click();
    await childFrame.waitForFunction(() => {
      const out = document.querySelector('output[data-result="contact"]');
      return !!(out && out.dataset.state === 'submitted' && (out.textContent || '').includes('Lin'));
    }, null, { timeout: 10000 });
    const formObserved = await childFrame.evaluate(() => ({
      outputText: document.querySelector('output[data-result="contact"]')?.textContent || '',
      outputState: document.querySelector('output[data-result="contact"]')?.dataset.state || ''
    }));
    const afterSubmitParent = await page.evaluate(() => window.__LWT_PREVIEW_POC__.snapshot());
    const resultDerived = formObserved.outputText.includes(SYNTHETIC_NAME) && formObserved.outputText.includes(SYNTHETIC_EMAIL) && formObserved.outputText.includes(SYNTHETIC_MESSAGE) && formObserved.outputText.includes('合成回执');
    const submissionMatches = afterSubmitParent.lastSubmission && afterSubmitParent.lastSubmission.values.name === SYNTHETIC_NAME && afterSubmitParent.lastSubmission.values.email === SYNTHETIC_EMAIL && afterSubmitParent.lastSubmission.values.message === SYNTHETIC_MESSAGE && afterSubmitParent.counters.formsAccepted === 1;
    addCheck('FORM-01', 'real UI input submits via broker and visible result is derived from input (synthetic only)', inputValues.name === SYNTHETIC_NAME && inputValues.email === SYNTHETIC_EMAIL && inputValues.message === SYNTHETIC_MESSAGE && resultDerived && submissionMatches, { inputValues, outputText: formObserved.outputText, outputState: formObserved.outputState, lastSubmission: afterSubmitParent.lastSubmission, formsAccepted: afterSubmitParent.counters.formsAccepted }, 'fixture-broker');

    await wait(150);
    await page.locator('#preview-card').screenshot({ path: AFTER_PNG });
    result.evidence.screenshots.push({ file: 'preview-after.png', bytes: fs.statSync(AFTER_PNG).size, scope: 'synthetic preview card only' });
    result.evidence.beforeAfter = {
      before: { file: 'preview-before.png', page: 'overview' },
      after: { file: 'preview-after.png', page: 'details with broker result' }
    };

    // ---------- Broker negative controls: unknown actions/messages, bad IDs/fields ----------
    const countersBeforeNeg = (await page.evaluate(() => window.__LWT_PREVIEW_POC__.snapshot())).counters;
    const sendRaw = async (message) => childFrame.evaluate((m) => window.__lwtPreviewPocChild.sendRaw(m), message);
    await sendRaw({ type: 'action', id: 'neg-unknown-1', action: 'fetch-url', payload: {} });
    await wait(120);
    await sendRaw({ type: 'eval', id: 'neg-unknown-msg', code: '1' });
    await wait(120);
    await sendRaw({ type: 'action', id: 'neg-bad-page', action: 'navigate', payload: { pageId: 'does-not-exist' } });
    await wait(120);
    await sendRaw({ type: 'action', id: 'neg-bad-res', action: 'resource-request', payload: { resourceId: 'secret' } });
    await wait(120);
    await sendRaw({ type: 'action', id: 'neg-bad-field', action: 'submit-form', payload: { formId: 'contact', values: { name: 'Lin', email: 'lin@example.com', admin: 'yes' } } });
    await wait(120);
    await sendRaw({ type: 'action', id: 'neg-too-long', action: 'submit-form', payload: { formId: 'contact', values: { name: 'A'.repeat(60), email: 'lin@example.com' } } });
    await wait(120);
    await sendRaw({ type: 'action', id: 'neg-oversize', action: 'submit-form', payload: { formId: 'contact', values: { name: 'x'.repeat(3000) } } });
    await wait(200);
    const negParent = await page.evaluate(() => window.__LWT_PREVIEW_POC__.snapshot());
    const delta = {};
    for (const k of Object.keys(negParent.counters)) delta[k] = negParent.counters[k] - countersBeforeNeg[k];
    const rejectsOk = delta.actionsRejected >= 6 && delta.unknownMessages >= 1 && delta.resourcesRejected >= 1 && delta.oversized >= 1 && delta.formsAccepted === 0 && negParent.currentPage === 'details' && negParent.lastSubmission && negParent.lastSubmission.summary.includes(SYNTHETIC_NAME);
    addCheck('REJECT-01', 'broker rejects unknown actions/messages, disallowed pages/resources/fields and oversized payloads', rejectsOk, { delta, counters: negParent.counters, lastError: negParent.lastError, currentPage: negParent.currentPage }, 'fixture-broker');
    const afterNegRequests = result.requestLog.shellPhase.length;
    addCheck('REJECT-02', 'rejected broker messages dispatch no extra network requests', afterNegRequests === 1 && deniedRouteHits.length === 0 && result.requestLog.thirdPartyAttempts.length === 0 && result.requestLog.cspBlockedAttempts.every((r) => r.path.startsWith('/__lwt_poc_denied__/')), { shellPhaseRequests: afterNegRequests, cspBlockedAttempts: result.requestLog.cspBlockedAttempts, deniedRouteHits }, 'browser-control');

    // ---------- Confirm trusted actions still work after rejects ----------
    await childFrame.locator('a[data-page="overview"]').click();
    await childFrame.waitForFunction(() => window.__lwtPreviewPocChild && window.__lwtPreviewPocChild.snapshot().pageId === 'overview', null, { timeout: 10000 });
    await childFrame.locator('a[data-page="details"]').click();
    await childFrame.waitForFunction(() => window.__lwtPreviewPocChild && window.__lwtPreviewPocChild.snapshot().pageId === 'details', null, { timeout: 10000 });
    await childFrame.locator('input[name="name"]').fill('Lin-After-Reject');
    await childFrame.locator('input[name="email"]').fill('after@example.com');
    await childFrame.locator('textarea[name="message"]').fill('trusted action still works');
    await childFrame.locator('button[type="submit"]').click();
    await childFrame.waitForFunction(() => {
      const out = document.querySelector('output[data-result="contact"]');
      return !!(out && out.dataset.state === 'submitted' && (out.textContent || '').includes('Lin-After-Reject'));
    }, null, { timeout: 10000 });
    const finalParent = await page.evaluate(() => window.__LWT_PREVIEW_POC__.snapshot());
    const finalChild = await childFrame.evaluate(() => window.__lwtPreviewPocChild.snapshot());
    addCheck('RECOVER-01', 'trusted navigation and form submission still succeed after rejected messages', finalParent.currentPage === 'details' && finalParent.counters.formsAccepted === 2 && finalChild.formResultText.includes('Lin-After-Reject') && finalChild.modelRejections === 0, { currentPage: finalParent.currentPage, formsAccepted: finalParent.counters.formsAccepted, formResultText: finalChild.formResultText, modelRejections: finalChild.modelRejections, lastAction: finalParent.lastAction }, 'fixture-broker');

    // Final request accounting after all interactions.
    addCheck('NETWORK-02', 'all externally visible HTTP(S) requests stayed on the same existing origin; no extra listeners or third-party traffic', result.requestLog.thirdPartyAttempts.length === 0 && deniedRouteHits.length === 0 && result.requestLog.shellPhase.length === 1 && result.requestLog.shellPhase.every((r) => r.origin === BASE) && result.requestLog.loginPhase.every((r) => r.origin === BASE) && deniedCspAttemptsBlocked, { shellPhaseRequestCount: result.requestLog.shellPhase.length, cspBlockedAttempts: result.requestLog.cspBlockedAttempts, failedRequests: result.requestLog.failedRequests, thirdPartyAttempts: result.requestLog.thirdPartyAttempts.length, deniedRouteHits: deniedRouteHits.length, totalLoginPhaseRequests: result.requestLog.loginPhase.length, nonBaseLoginPhase: result.requestLog.loginPhase.filter((r) => r.origin !== BASE) }, 'browser-control');

    addCheck('CONSOLE-01', 'no uncaught page errors in shell/browser phase', pageErrors.filter((e) => e.phase === 'shell').length === 0, { shellPageErrors: pageErrors.filter((e) => e.phase === 'shell'), allPageErrors: pageErrors }, 'browser-control');

    // Cleanup: destroy iframe/port then close context/browser.
    result.cleanup.previewDestroyed = await page.evaluate(() => window.__LWT_PREVIEW_POC__.destroy());
    const iframeGone = await page.evaluate(() => document.getElementById('preview-frame') === null);
    result.cleanup.iframeRemoved = iframeGone;
    addCheck('CLEANUP-01', 'preview iframe and MessagePort capability are torn down cleanly', result.cleanup.previewDestroyed && result.cleanup.previewDestroyed.destroyed === true && result.cleanup.previewDestroyed.portClosed === true && iframeGone === true, result.cleanup, 'browser-control');

    result.ok = result.checks.every((c) => c.pass);
  } catch (err) {
    result.error = redact(err && err.stack ? err.stack : err, env);
    result.checks.push({ id: 'FATAL', name: 'verifier completed without fatal error', pass: false, observed: { error: result.error }, effect: 'harness' });
    result.ok = false;
  } finally {
    try { if (page && !page.isClosed() && page.url().startsWith(BASE) && pageErrors.filter((e) => e.phase === 'shell').length === 0) { /* no extra navigation */ } } catch (_) {}
    try { if (context) { await context.close(); result.cleanup.contextClosed = true; } } catch (_) { result.cleanup.contextClosed = false; }
    try { if (browser) { await browser.close(); result.cleanup.browserClosed = true; } } catch (_) { result.cleanup.browserClosed = false; }
  }

  console.log(JSON.stringify(result, null, 2));
  process.exitCode = result.ok ? 0 : 1;
}

main().catch((err) => {
  console.log(JSON.stringify({ ok: false, error: String(err && err.message || err).slice(0, 300) }, null, 2));
  process.exitCode = 1;
});
