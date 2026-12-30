/**
 * Reusable Generic Browser E2E Acceptance Runner for LWT Plugins
 *
 * Implements the 6-dimension real-browser acceptance matrix:
 *   1. Routing & Network (zero 404/5xx, valid API 200 OK & schema, optional reverse-proxy probe)
 *   2. Console Zero Errors (zero console.error & zero uncaught pageerror)
 *   3. Dual Theme Switch (dark & light switching, color change, WCAG contrast verification)
 *   4. Responsive Desktop (1280x800) & Mobile (390x844) (scrollWidth <= clientWidth, touch/font audit)
 *   5. Core Interactions & Detail Drill-down (search, KPI filter, dialog, detail view)
 *   6. Embedded Mode & Realtime Stability (iframe .is-embedded, Toast FAB-safe zone, SSE/polling focus stability, screenshots)
 *
 * Security: Zero plaintext credentials; all logs and artifacts are sanitized.
 */

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const SECRET_PATTERNS = [
  /(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi,
  /(X-Api-Key["']?\s*[:=]\s*["']?)[^\s"',;]+/gi,
  /(password["']?\s*[:=]\s*["']?)[^\s"',;]+/gi,
  /(cookie["']?\s*[:=]\s*["']?)[^\r\n"']+/gi,
  /(token["']?\s*[:=]\s*["']?)[A-Za-z0-9._~+/=-]{8,}/gi,
];

export function sanitizeText(input) {
  let text = String(input ?? '');
  for (const pattern of SECRET_PATTERNS) {
    text = text.replace(pattern, '$1[REDACTED]');
  }
  return text;
}

export async function loadPlaywright() {
  const candidates = [
    process.env.PLAYWRIGHT_MODULE_PATH,
    path.resolve('tests/smoke/node_modules/@playwright/test/index.mjs'),
    path.resolve('tests/smoke/node_modules/playwright/index.mjs'),
    '/tmp/pw/node_modules/playwright/index.mjs',
    '/tmp/pwtest/node_modules/playwright/index.mjs',
  ].filter(Boolean);

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      const mod = await import(pathToFileURL(candidate).href);
      if (mod?.chromium) {
        return { chromium: mod.chromium, source: candidate };
      }
    }
  }

  for (const bare of ['playwright', '@playwright/test']) {
    try {
      const mod = await import(bare);
      if (mod?.chromium) {
        return { chromium: mod.chromium, source: bare };
      }
    } catch {
      // Try next candidate
    }
  }

  throw new Error(
    'Unable to locate Playwright module. Install @playwright/test in tests/smoke or set PLAYWRIGHT_MODULE_PATH.',
  );
}

export function resolveChromiumExecutable(chromium) {
  const envPath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || process.env.CHROMIUM_PATH;
  if (envPath && fs.existsSync(envPath)) {
    return envPath;
  }

  try {
    const defaultPath = chromium.executablePath();
    if (defaultPath && fs.existsSync(defaultPath)) {
      return defaultPath;
    }
  } catch {
    // Fallback to well-known paths
  }

  const fallbacks = [
    '/tmp/chromium',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/google-chrome',
  ];
  for (const bin of fallbacks) {
    if (fs.existsSync(bin)) {
      return bin;
    }
  }
  return undefined;
}

export function resolveScreenshotDir(pluginId, customDir) {
  if (customDir) return path.resolve(customDir);
  if (process.env.E2E_SCREENSHOT_DIR) return path.resolve(process.env.E2E_SCREENSHOT_DIR);
  if (process.env.AO_SCRATCH_DIR) {
    return path.join(path.resolve(process.env.AO_SCRATCH_DIR), 'screenshots', pluginId);
  }
  return path.resolve('tests/smoke/test-results', pluginId);
}

function parseRgb(cssColor) {
  const m = String(cssColor || '').match(/rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)/i);
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

function relativeLuminance([r, g, b]) {
  const toLinear = (c) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * toLinear(r) + 0.7152 * toLinear(g) + 0.0722 * toLinear(b);
}

function contrastRatio(rgb1, rgb2) {
  if (!rgb1 || !rgb2) return null;
  const l1 = relativeLuminance(rgb1);
  const l2 = relativeLuminance(rgb2);
  const hi = Math.max(l1, l2);
  const lo = Math.min(l1, l2);
  return Number(((hi + 0.05) / (lo + 0.05)).toFixed(2));
}

function rectsOverlap(a, b) {
  if (!a || !b) return false;
  return a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
}

async function probeUrlStatus(url, timeoutMs = 8000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: 'GET',
      redirect: 'manual',
      signal: controller.signal,
    });
    const contentType = res.headers.get('content-type') || '';
    const bodyText = sanitizeText((await res.text()).slice(0, 240));
    return {
      url,
      reachable: true,
      status: res.status,
      contentType,
      bodyPreview: bodyText,
    };
  } catch (err) {
    return {
      url,
      reachable: false,
      status: 0,
      error: sanitizeText(err?.message || String(err)),
    };
  } finally {
    clearTimeout(timer);
  }
}

function attachNetworkAndConsoleTrackers(page, state) {
  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      state.consoleErrors.push(sanitizeText(msg.text()));
    }
  });
  page.on('pageerror', (err) => {
    state.pageErrors.push(sanitizeText(err?.message || String(err)));
  });
  page.on('response', (res) => {
    const status = res.status();
    const url = sanitizeText(res.url());
    const entry = { url, status, method: res.request().method() };
    state.responses.push(entry);
    if (status >= 400) {
      state.httpErrors.push(entry);
    }
  });
  page.on('requestfailed', (req) => {
    const failure = sanitizeText(req.failure()?.errorText || 'unknown');
    const url = sanitizeText(req.url());
    // EventSource (SSE) connections naturally abort on navigation/teardown.
    if (failure.includes('ERR_ABORTED') && (url.includes('/sse') || req.resourceType() === 'eventsource')) {
      return;
    }
    state.failedRequests.push({ url, method: req.request?.()?.method?.() || req.method(), failure });
  });
}

async function readThemeMetrics(page) {
  return page.evaluate(() => {
    const root = document.documentElement;
    const bodyStyle = getComputedStyle(document.body);
    const titleEl = document.querySelector('h1, .topbar-title');
    const titleStyle = titleEl ? getComputedStyle(titleEl) : bodyStyle;
    return {
      dataTheme: root.getAttribute('data-theme'),
      colorScheme: getComputedStyle(root).colorScheme,
      bodyBg: bodyStyle.backgroundColor,
      bodyColor: bodyStyle.color,
      titleColor: titleStyle.color,
    };
  });
}

async function auditViewportLayout(page, label, options = {}) {
  const {
    scrollContainerSelector = '.nodes-scroll-container, [data-scroll-container]',
    cardSelector = '.node-card, [data-e2e-card]',
    enforceTouchTargets = true,
    enforceFontInputs = true,
    enforceDoubleScroll = true,
  } = options;

  return page.evaluate(
    ({
      vpLabel,
      containerSel,
      itemSel,
      checkTouchTargets,
      checkFontInputs,
      checkDoubleScroll,
    }) => {
      const docEl = document.documentElement;
      const scrollWidth = docEl.scrollWidth;
      const clientWidth = docEl.clientWidth;
      const overflowPx = scrollWidth - clientWidth;
      const noHorizontalOverflow = scrollWidth <= clientWidth;

      const smallTouchTargets = [];
      const smallFontInputs = [];
      if (vpLabel === 'mobile') {
        const interactive = document.querySelectorAll(
          'button, a[href], input:not([type="hidden"]), select, summary',
        );
        for (const el of interactive) {
          const style = getComputedStyle(el);
          if (style.display === 'none' || style.visibility === 'hidden') continue;
          const rect = el.getBoundingClientRect();
          if (rect.width === 0 || rect.height === 0) continue;
          if (rect.height < 40) {
            smallTouchTargets.push({
              tag: el.tagName.toLowerCase(),
              id: el.id || '',
              className: String(el.className || '').slice(0, 60),
              height: Number(rect.height.toFixed(1)),
            });
          }
        }

        const inputs = document.querySelectorAll('input:not([type="hidden"]), select, textarea');
        for (const el of inputs) {
          const style = getComputedStyle(el);
          if (style.display === 'none' || style.visibility === 'hidden') continue;
          const rect = el.getBoundingClientRect();
          if (rect.width === 0 || rect.height === 0) continue;
          const fontSize = parseFloat(style.fontSize || '0');
          if (fontSize > 0 && fontSize < 16) {
            smallFontInputs.push({
              tag: el.tagName.toLowerCase(),
              id: el.id || '',
              fontSize: Number(fontSize.toFixed(1)),
            });
          }
        }
      }

      // QA-01: Scroll container bounding-box clipping & double vertical scrollbar audit
      const toRect = (r) => ({
        top: Number(r.top.toFixed(1)),
        bottom: Number(r.bottom.toFixed(1)),
        left: Number(r.left.toFixed(1)),
        right: Number(r.right.toFixed(1)),
        width: Number(r.width.toFixed(1)),
        height: Number(r.height.toFixed(1)),
      });

      const container = containerSel ? document.querySelector(containerSel) : null;
      let scrollContainerAudit = {
        found: false,
        containerSelector: containerSel,
        cardSelector: itemSel,
        cardCount: 0,
        isScrollable: false,
        containerRect: null,
        firstCardRect: null,
        topDeltaPx: null,
        topClipped: false,
        viewportTopClipped: false,
        bottomClipped: false,
        doubleVerticalScroll: false,
        passed: true,
      };

      if (container) {
        const containerStyle = getComputedStyle(container);
        const visibleCards = itemSel
          ? Array.from(container.querySelectorAll(itemSel)).filter((el) => {
              const s = getComputedStyle(el);
              const r = el.getBoundingClientRect();
              return s.display !== 'none' && s.visibility !== 'hidden' && r.width > 0 && r.height > 0;
            })
          : [];

        if (visibleCards.length > 0) {
          const prevScrollTop = container.scrollTop;
          container.scrollTop = 0;

          const containerRect = container.getBoundingClientRect();
          const firstCardRect = visibleCards[0].getBoundingClientRect();
          const topDeltaPx = Number((firstCardRect.top - containerRect.top).toFixed(1));
          const topClipped = firstCardRect.top < containerRect.top - 1;
          const viewportTopClipped = firstCardRect.top < 0;

          const overflowY = containerStyle.overflowY;
          const isScrollable =
            (overflowY === 'auto' || overflowY === 'scroll') &&
            container.scrollHeight > container.clientHeight + 1;

          let bottomClipped = false;
          if (isScrollable) {
            container.scrollTop = container.scrollHeight - container.clientHeight;
            const containerRectAfter = container.getBoundingClientRect();
            const lastCardRect = visibleCards[visibleCards.length - 1].getBoundingClientRect();
            bottomClipped = lastCardRect.bottom > containerRectAfter.bottom + 1;
          }
          container.scrollTop = prevScrollTop;

          const doubleVerticalScroll =
            isScrollable &&
            (containerRect.bottom > window.innerHeight + 2 ||
              docEl.scrollHeight > window.innerHeight + 2);

          scrollContainerAudit = {
            found: true,
            containerSelector: containerSel,
            cardSelector: itemSel,
            cardCount: visibleCards.length,
            isScrollable,
            containerRect: toRect(containerRect),
            firstCardRect: toRect(firstCardRect),
            topDeltaPx,
            topClipped,
            viewportTopClipped,
            bottomClipped,
            doubleVerticalScroll,
            passed:
              !topClipped &&
              !viewportTopClipped &&
              !bottomClipped &&
              (!checkDoubleScroll || !doubleVerticalScroll),
          };
        }
      }

      // QA-03: [hidden] elements must remain invisible (display: none & zero bounding box)
      const hiddenEls = Array.from(document.querySelectorAll('[hidden]'));
      const hiddenViolations = [];
      for (const el of hiddenEls) {
        const style = getComputedStyle(el);
        const rect = el.getBoundingClientRect();
        if (style.display !== 'none' || rect.height > 0 || rect.width > 0) {
          hiddenViolations.push({
            tag: el.tagName.toLowerCase(),
            id: el.id || '',
            className: String(el.className || '').slice(0, 60),
            display: style.display,
            width: Number(rect.width.toFixed(1)),
            height: Number(rect.height.toFixed(1)),
          });
        }
      }
      const hiddenAudit = {
        totalHidden: hiddenEls.length,
        violations: hiddenViolations,
        passed: hiddenViolations.length === 0,
      };

      // QA-04: Combine horizontal overflow, clipping, [hidden] invisibility, and mobile touch/font gates
      const touchOk = vpLabel !== 'mobile' || !checkTouchTargets || smallTouchTargets.length === 0;
      const fontOk = vpLabel !== 'mobile' || !checkFontInputs || smallFontInputs.length === 0;
      const passed =
        noHorizontalOverflow &&
        scrollContainerAudit.passed &&
        hiddenAudit.passed &&
        touchOk &&
        fontOk;

      return {
        viewport: { width: window.innerWidth, height: window.innerHeight },
        scrollWidth,
        clientWidth,
        overflowPx,
        noHorizontalOverflow,
        smallTouchTargets,
        smallFontInputs,
        scrollContainerAudit,
        hiddenAudit,
        passed,
      };
    },
    {
      vpLabel: label,
      containerSel: scrollContainerSelector,
      itemSel: cardSelector,
      checkTouchTargets: enforceTouchTargets,
      checkFontInputs: enforceFontInputs,
      checkDoubleScroll: enforceDoubleScroll,
    },
  );
}

/**
 * Execute the 6-dimension live browser E2E acceptance suite for an LWT plugin.
 */
export async function runPluginE2EAcceptance(config) {
  const {
    pluginId,
    baseUrl,
    proxyUrl = null,
    themeStorageKey = 'lwt_theme',
    apiChecks = [],
    readySelector = 'body',
    runCoreInteractions,
    layoutAuditOptions = {},
    embeddedOptions = {},
    screenshotDir: customScreenshotDir,
    timeoutMs = 20000,
  } = config;

  if (!pluginId || !baseUrl) {
    throw new Error('runPluginE2EAcceptance requires pluginId and baseUrl');
  }

  const startedAt = new Date().toISOString();
  const startedMs = Date.now();
  const screenshotDir = resolveScreenshotDir(pluginId, customScreenshotDir);
  fs.mkdirSync(screenshotDir, { recursive: true });

  const { chromium, source: playwrightSource } = await loadPlaywright();
  const executablePath = resolveChromiumExecutable(chromium);

  const launchOptions = {
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'],
  };
  if (executablePath) {
    launchOptions.executablePath = executablePath;
  }

  const browser = await chromium.launch(launchOptions);
  const browserVersion = browser.version();

  const tracker = {
    consoleErrors: [],
    pageErrors: [],
    httpErrors: [],
    failedRequests: [],
    responses: [],
  };
  const screenshots = [];
  const checks = {};

  const normalizedBase = baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`;

  try {
    // -----------------------------------------------------------------------
    // Context 1: Primary Desktop (1280x800) — Checks 1, 3, 4(desktop), 5
    // -----------------------------------------------------------------------
    const desktopCtx = await browser.newContext({
      viewport: { width: 1280, height: 800 },
    });
    const page = await desktopCtx.newPage();
    page.setDefaultTimeout(timeoutMs);
    attachNetworkAndConsoleTrackers(page, tracker);

    await page.goto(normalizedBase, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector(readySelector, { timeout: timeoutMs });
    await page.waitForTimeout(1000);

    // Check 1: Routing & Network + API Schema + Optional Reverse Proxy Probe
    const apiResults = [];
    for (const api of apiChecks) {
      const apiUrl = new URL(api.path, normalizedBase).toString();
      const res = await fetch(apiUrl);
      const text = await res.text();
      let parsed = null;
      let parseError = null;
      try {
        parsed = JSON.parse(text);
      } catch (err) {
        parseError = err.message;
      }
      const schemaResult =
        res.status === 200 && !parseError && typeof api.validate === 'function'
          ? api.validate(parsed)
          : { valid: res.status === 200 && !parseError, detail: parseError || `HTTP ${res.status}` };

      apiResults.push({
        name: api.name || api.path,
        url: apiUrl,
        status: res.status,
        valid: Boolean(schemaResult?.valid),
        detail: sanitizeText(schemaResult?.detail || ''),
      });
    }

    const proxyProbe = proxyUrl ? await probeUrlStatus(proxyUrl) : null;
    // Reverse proxy without credentials should fail-closed (401/403) or return 200 if sessionless; never 404/5xx.
    const proxyOk =
      !proxyProbe ||
      (proxyProbe.reachable && [200, 302, 401, 403].includes(proxyProbe.status));

    const desktopShot = path.join(screenshotDir, '01-desktop-dark.png');
    await page.screenshot({ path: desktopShot, fullPage: false });
    screenshots.push({ name: 'desktop-dark', path: desktopShot });

    // Check 3: Dual Theme Switch (dark <-> light)
    await page.evaluate((key) => {
      window.localStorage.setItem(key, 'dark');
      document.documentElement.setAttribute('data-theme', 'dark');
    }, themeStorageKey);
    await page.waitForTimeout(150);
    const darkMetrics = await readThemeMetrics(page);

    await page.evaluate((key) => {
      window.localStorage.setItem(key, 'light');
      window.dispatchEvent(new StorageEvent('storage', { key, newValue: 'light' }));
    }, themeStorageKey);
    await page.waitForTimeout(200);
    const lightMetrics = await readThemeMetrics(page);

    const lightShot = path.join(screenshotDir, '02-desktop-light.png');
    await page.screenshot({ path: lightShot, fullPage: false });
    screenshots.push({ name: 'desktop-light', path: lightShot });

    // Restore dark theme
    await page.evaluate((key) => {
      window.localStorage.setItem(key, 'dark');
      window.dispatchEvent(new StorageEvent('storage', { key, newValue: 'dark' }));
    }, themeStorageKey);
    await page.waitForTimeout(150);

    const darkContrast = contrastRatio(parseRgb(darkMetrics.bodyColor), parseRgb(darkMetrics.bodyBg));
    const lightContrast = contrastRatio(parseRgb(lightMetrics.bodyColor), parseRgb(lightMetrics.bodyBg));
    const themePass =
      darkMetrics.dataTheme === 'dark' &&
      lightMetrics.dataTheme === 'light' &&
      darkMetrics.bodyBg !== lightMetrics.bodyBg &&
      darkMetrics.bodyColor !== lightMetrics.bodyColor &&
      (darkContrast === null || darkContrast >= 4.5) &&
      (lightContrast === null || lightContrast >= 4.5);

    checks.dualThemeSwitch = {
      id: 3,
      name: '暗/亮双主题切换',
      passed: themePass,
      details: {
        dark: { ...darkMetrics, contrastRatio: darkContrast },
        light: { ...lightMetrics, contrastRatio: lightContrast },
      },
    };

    // Check 4 (Desktop part)
    const desktopLayout = await auditViewportLayout(page, 'desktop', layoutAuditOptions);

    // Check 5: Core Interactions & Detail Drill-down
    let interactionResult = { passed: true, steps: [] };
    if (typeof runCoreInteractions === 'function') {
      interactionResult = await runCoreInteractions({
        page,
        screenshotDir,
        screenshots,
        baseUrl: normalizedBase,
      });
    }
    checks.coreInteractions = {
      id: 5,
      name: '核心交互与详情钻取',
      passed: Boolean(interactionResult?.passed),
      details: interactionResult,
    };

    await desktopCtx.close();

    // -----------------------------------------------------------------------
    // Context 2: Mobile Standalone (390x844) — Check 4(mobile)
    // -----------------------------------------------------------------------
    const mobileCtx = await browser.newContext({
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
    });
    const mobilePage = await mobileCtx.newPage();
    mobilePage.setDefaultTimeout(timeoutMs);
    attachNetworkAndConsoleTrackers(mobilePage, tracker);

    await mobilePage.goto(normalizedBase, { waitUntil: 'domcontentloaded' });
    await mobilePage.waitForSelector(readySelector, { timeout: timeoutMs });
    await mobilePage.waitForTimeout(800);

    const mobileLayout = await auditViewportLayout(mobilePage, 'mobile', layoutAuditOptions);
    const mobileShot = path.join(screenshotDir, '04-mobile-390x844.png');
    await mobilePage.screenshot({ path: mobileShot, fullPage: false });
    screenshots.push({ name: 'mobile-390x844', path: mobileShot });

    checks.responsiveLayout = {
      id: 4,
      name: '桌面 + 移动端 390x844 响应式',
      passed: desktopLayout.passed && mobileLayout.passed,
      details: {
        desktop: desktopLayout,
        mobile: mobileLayout,
      },
    };

    await mobileCtx.close();

    // -----------------------------------------------------------------------
    // Context 3: Embedded iframe Mode + Realtime Stability — Check 6
    // -----------------------------------------------------------------------
    const {
      toastTriggerSelector = '#refreshBtn',
      mobileToastTrigger = null,
      toastSelector = '#toast',
      focusInputSelector = '#searchInput',
      sseBadgeSelector = '#sseBadge',
      realtimeWaitMs = 2500,
    } = embeddedOptions;

    const runEmbeddedScenario = async (vp, label) => {
      const ctx = await browser.newContext({
        viewport: vp,
        isMobile: label === 'mobile',
        hasTouch: label === 'mobile',
      });
      const hostPage = await ctx.newPage();
      hostPage.setDefaultTimeout(timeoutMs);
      attachNetworkAndConsoleTrackers(hostPage, tracker);

      await hostPage.setContent(
        `<!doctype html><html lang="zh-CN" data-theme="dark"><head><meta charset="utf-8" /><meta name="viewport" content="width=device-width,initial-scale=1" /><style>html,body{margin:0;padding:0;width:100%;height:100%;overflow:hidden;background:#070b11;}iframe{width:100vw;height:100vh;border:0;display:block;}</style></head><body><iframe id="pluginFrame" src="${normalizedBase}"></iframe></body></html>`,
        { waitUntil: 'domcontentloaded' },
      );

      const frameHandle = await hostPage.locator('#pluginFrame').elementHandle();
      const frame = await frameHandle.contentFrame();
      if (!frame) {
        throw new Error(`Embedded iframe (${label}) failed to attach contentFrame`);
      }

      await frame.waitForSelector(readySelector, { timeout: timeoutMs });
      await hostPage.waitForTimeout(1000);

      const embeddedClassActive = await frame.evaluate(() =>
        document.documentElement.classList.contains('is-embedded'),
      );

      const topbarState = await frame.evaluate(() => {
        const topbar = document.querySelector('.topbar');
        const moreBtn = document.querySelector('.embedded-more-btn');
        return {
          topbarDisplay: topbar ? getComputedStyle(topbar).display : 'missing',
          moreBtnDisplay: moreBtn ? getComputedStyle(moreBtn).display : 'missing',
        };
      });

      const layoutAudit = await auditViewportLayout(frame, label, layoutAuditOptions);

      // Trigger Toast and check FAB 64x64 bottom-right hotspot avoidance
      if (label === 'mobile' && typeof mobileToastTrigger === 'function') {
        await mobileToastTrigger(frame);
      } else {
        await frame.locator(toastTriggerSelector).click();
      }
      await frame.waitForSelector(`${toastSelector}:not([hidden])`, { timeout: 6000 });
      await hostPage.waitForTimeout(150);

      const toastAudit = await frame.evaluate((sel) => {
        const el = document.querySelector(sel);
        if (!el || el.hidden) return { visible: false };
        const r = el.getBoundingClientRect();
        const vw = window.innerWidth;
        const vh = window.innerHeight;
        return {
          visible: true,
          text: el.textContent?.trim() || '',
          rect: {
            left: Number(r.left.toFixed(1)),
            top: Number(r.top.toFixed(1)),
            right: Number(r.right.toFixed(1)),
            bottom: Number(r.bottom.toFixed(1)),
          },
          viewport: { width: vw, height: vh },
          fabHotspot: { left: vw - 64, top: vh - 64, right: vw, bottom: vh },
        };
      }, toastSelector);

      const toastOverlapsFab = toastAudit.visible
        ? rectsOverlap(toastAudit.rect, toastAudit.fabHotspot)
        : true;

      const embeddedShot = path.join(screenshotDir, `05-embedded-${label}.png`);
      await hostPage.screenshot({ path: embeddedShot, fullPage: false });
      screenshots.push({ name: `embedded-${label}`, path: embeddedShot });

      // Focus stability across SSE/polling window (run on desktop embedded)
      let focusAudit = null;
      if (label === 'desktop') {
        const focusInput = frame.locator(focusInputSelector);
        await focusInput.click();
        await focusInput.fill('local');
        const sseBefore = await frame.evaluate((sel) => {
          const el = document.querySelector(sel);
          return el ? { className: el.className, text: el.textContent?.trim() } : null;
        }, sseBadgeSelector);

        await hostPage.waitForTimeout(realtimeWaitMs);

        const afterState = await frame.evaluate(
          ({ inputSel, badgeSel }) => {
            const input = document.querySelector(inputSel);
            const badge = document.querySelector(badgeSel);
            return {
              activeId: document.activeElement?.id || '',
              expectedId: input?.id || '',
              valuePreserved: input ? input.value === 'local' : false,
              sseAfter: badge ? { className: badge.className, text: badge.textContent?.trim() } : null,
            };
          },
          { inputSel: focusInputSelector, badgeSel: sseBadgeSelector },
        );

        focusAudit = {
          focusRetained: afterState.activeId === afterState.expectedId && afterState.valuePreserved,
          activeId: afterState.activeId,
          valuePreserved: afterState.valuePreserved,
          sseBefore,
          sseAfter: afterState.sseAfter,
          waitedMs: realtimeWaitMs,
        };
      }

      const overflowAudit = await frame.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        clientWidth: document.documentElement.clientWidth,
        noHorizontalOverflow:
          document.documentElement.scrollWidth <= document.documentElement.clientWidth,
      }));

      await ctx.close();
      return {
        label,
        embeddedClassActive,
        topbarState,
        layoutAudit,
        toastAudit: { ...toastAudit, overlapsFab: toastOverlapsFab },
        overflowAudit,
        focusAudit,
      };
    };

    const embeddedDesktop = await runEmbeddedScenario({ width: 1280, height: 800 }, 'desktop');
    const embeddedMobile = await runEmbeddedScenario({ width: 390, height: 844 }, 'mobile');

    const embeddedPass =
      embeddedDesktop.embeddedClassActive &&
      embeddedMobile.embeddedClassActive &&
      !embeddedDesktop.toastAudit.overlapsFab &&
      !embeddedMobile.toastAudit.overlapsFab &&
      embeddedMobile.topbarState.topbarDisplay === 'none' &&
      embeddedDesktop.overflowAudit.noHorizontalOverflow &&
      embeddedMobile.overflowAudit.noHorizontalOverflow &&
      embeddedDesktop.layoutAudit.passed &&
      embeddedMobile.layoutAudit.passed &&
      Boolean(embeddedDesktop.focusAudit?.focusRetained);

    checks.embeddedAndRealtime = {
      id: 6,
      name: '嵌入态与实时流稳定',
      passed: embeddedPass,
      details: {
        desktop: embeddedDesktop,
        mobile: embeddedMobile,
      },
    };

    // Finalize Check 1 (Routing & Network) & Check 2 (Console Zero Errors) after full lifecycle
    const allApisValid = apiResults.every((a) => a.status === 200 && a.valid);
    const networkPass =
      tracker.httpErrors.length === 0 &&
      tracker.failedRequests.length === 0 &&
      allApisValid &&
      proxyOk;

    checks.routingAndNetwork = {
      id: 1,
      name: '路由与网络零 404/5xx',
      passed: networkPass,
      details: {
        totalResponses: tracker.responses.length,
        httpErrors: tracker.httpErrors,
        failedRequests: tracker.failedRequests,
        apiResults,
        proxyProbe,
      },
    };

    checks.consoleZeroErrors = {
      id: 2,
      name: '控制台零异常',
      passed: tracker.consoleErrors.length === 0 && tracker.pageErrors.length === 0,
      details: {
        consoleErrorCount: tracker.consoleErrors.length,
        pageErrorCount: tracker.pageErrors.length,
        consoleErrors: tracker.consoleErrors,
        pageErrors: tracker.pageErrors,
      },
    };
  } finally {
    await browser.close();
  }

  const orderedChecks = [
    checks.routingAndNetwork,
    checks.consoleZeroErrors,
    checks.dualThemeSwitch,
    checks.responsiveLayout,
    checks.coreInteractions,
    checks.embeddedAndRealtime,
  ].filter(Boolean);

  const passedCount = orderedChecks.filter((c) => c.passed).length;
  const ok = orderedChecks.length === 6 && passedCount === 6;

  return {
    ok,
    pluginId,
    startedAt,
    finishedAt: new Date().toISOString(),
    durationMs: Date.now() - startedMs,
    environment: {
      nodeVersion: process.version,
      playwrightSource,
      chromiumExecutable: executablePath || 'playwright-default',
      browserVersion,
    },
    targets: {
      baseUrl: normalizedBase,
      proxyUrl,
    },
    summary: {
      total: orderedChecks.length,
      passed: passedCount,
      failed: orderedChecks.length - passedCount,
    },
    checks: orderedChecks,
    screenshots,
  };
}
