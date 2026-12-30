#!/usr/bin/env node
/**
 * pfd70 service-manager 6-Dimension Real-Browser E2E Acceptance Script
 *
 * Reuses shared primitives from tests/smoke/lib/plugin-e2e-runner.mjs
 * (Playwright dynamic loader, Chromium resolver, screenshot directory resolver,
 * and credential sanitizer) to verify the 6-dimension real-browser matrix:
 *   1. Routing & Network (zero 404/5xx, /health & /api/services schema, reverse-proxy Fail-Closed)
 *   2. Console Zero Errors (zero console.error & zero uncaught pageerror)
 *   3. Dual Theme Switch (dark/light switching & WCAG >= 4.5:1 contrast)
 *   4. Responsive Desktop (1280x800) & Mobile (390x844) (zero horizontal overflow,
 *      first-card anti-clipping, [hidden] invisibility, touch/font audit)
 *   5. Core Interactions & Detail Drill-down (search/clear, KPI filter, protocol filter,
 *      native <dialog> add/delete CRUD, detail view & collapsed raw JSON <details>)
 *   6. Embedded iframe Mode & Realtime Stability (.is-embedded, deduplicated topbar,
 *      Toast 64x64 FAB hotspot avoidance on desktop & mobile, SSE focus stability)
 *
 * Targets:
 *   - Primary direct plugin endpoint: http://127.0.0.1:18133 (override via SERVICE_MANAGER_URL)
 *   - Reverse proxy entry probe:      http://127.0.0.1:5270/plugins/service-manager/ (override via SERVICE_MANAGER_PROXY_URL)
 *
 * Security:
 *   - Zero plaintext credentials read, stored, or printed.
 *   - Reverse proxy probe validates unauthenticated fail-closed behavior (HTTP 401/403) without bypassing auth.
 */

import fs from 'node:fs';
import path from 'node:path';
import {
  loadPlaywright,
  resolveChromiumExecutable,
  resolveScreenshotDir,
  sanitizeText,
} from './lib/plugin-e2e-runner.mjs';

const DIRECT_URL = process.env.SERVICE_MANAGER_URL || 'http://127.0.0.1:18133';
const PROXY_URL =
  process.env.SERVICE_MANAGER_PROXY_URL || 'http://127.0.0.1:5270/plugins/service-manager/';

const SEED_TEMP_SERVICE = !['false', '0'].includes(
  String(process.env.SERVICE_MANAGER_SEED_TEMP_SERVICE ?? 'true').toLowerCase(),
);
const ENFORCE_TOUCH_AUDIT = !['false', '0'].includes(
  String(process.env.SERVICE_MANAGER_ENFORCE_TOUCH_AUDIT ?? 'true').toLowerCase(),
);
const ENFORCE_FONT_AUDIT = !['false', '0'].includes(
  String(process.env.SERVICE_MANAGER_ENFORCE_FONT_AUDIT ?? 'true').toLowerCase(),
);
const ENFORCE_DOUBLE_SCROLL = !['false', '0'].includes(
  String(process.env.SERVICE_MANAGER_ENFORCE_DOUBLE_SCROLL ?? 'true').toLowerCase(),
);
const TIMEOUT_MS = Number(process.env.SERVICE_MANAGER_E2E_TIMEOUT_MS || 20000);
const REALTIME_WAIT_MS = Number(process.env.SERVICE_MANAGER_REALTIME_WAIT_MS || 2500);

const VALID_TYPES = new Set([
  'http',
  'https-tls',
  'tcp',
  'dns',
  'postgres',
  'mysql',
  'redis',
  'systemd',
  'docker',
]);

const VALID_FSM_STATES = new Set([
  'Initializing',
  'Healthy',
  'Suspect',
  'Degraded',
  'Unhealthy',
  'CircuitOpen',
  'Recovering',
  'HalfOpen',
  'Maintenance',
  'Orphaned',
]);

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
    const bodyPreview = sanitizeText((await res.text()).slice(0, 240));
    return {
      url,
      reachable: true,
      status: res.status,
      contentType,
      bodyPreview,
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
    if (failure.includes('ERR_ABORTED') && (url.includes('/sse') || req.resourceType() === 'eventsource')) {
      return;
    }
    state.failedRequests.push({
      url,
      method: req.request?.()?.method?.() || req.method(),
      failure,
    });
  });
}

function validateHealthPayload(data) {
  const ok = data && data.plugin === 'service-manager' && data.status === 'ok';
  return {
    valid: Boolean(ok),
    detail: ok ? `plugin=${data.plugin}, status=${data.status}` : 'Unexpected /health payload',
  };
}

function validateServicesPayload(data) {
  if (!Array.isArray(data)) {
    return { valid: false, detail: 'Expected JSON array from /api/services' };
  }

  const requiredStringFields = ['id', 'name', 'type', 'endpoint', 'state'];
  const issues = [];

  for (const svc of data) {
    const id = svc?.id || '<unknown>';
    for (const field of requiredStringFields) {
      if (typeof svc?.[field] !== 'string' || svc[field].trim().length === 0) {
        issues.push(`Service ${id} missing required string field "${field}"`);
      }
    }
    if (typeof svc?.type === 'string' && !VALID_TYPES.has(svc.type)) {
      issues.push(`Service ${id} has unsupported type "${svc.type}"`);
    }
    if (typeof svc?.state === 'string' && !VALID_FSM_STATES.has(svc.state)) {
      issues.push(`Service ${id} has invalid FSM state "${svc.state}"`);
    }
    if (
      svc?.latencyMs !== undefined &&
      (typeof svc.latencyMs !== 'number' || !Number.isFinite(svc.latencyMs) || svc.latencyMs < 0)
    ) {
      issues.push(`Service ${id} has invalid latencyMs=${svc.latencyMs}`);
    }
  }

  if (issues.length > 0) {
    return { valid: false, detail: issues.join('; ') };
  }

  return {
    valid: true,
    detail: `${data.length} service(s): ${data
      .map((s) => `${s.id}(${s.type}/${s.state}/${s.latencyMs ?? 0}ms)`)
      .join(', ')}`,
  };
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

async function auditViewportLayout(page, label) {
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
        passed: false,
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
      containerSel: '.services-scroll-container',
      itemSel: '.service-card',
      checkTouchTargets: ENFORCE_TOUCH_AUDIT,
      checkFontInputs: ENFORCE_FONT_AUDIT,
      checkDoubleScroll: ENFORCE_DOUBLE_SCROLL,
    },
  );
}

async function seedTempServiceIfNeeded(normalizedBase) {
  if (!SEED_TEMP_SERVICE) return null;
  const listRes = await fetch(new URL('api/services', normalizedBase));
  if (!listRes.ok) return null;
  const existing = await listRes.json();
  if (Array.isArray(existing) && existing.length > 0) {
    return null;
  }

  const seedId = `e2e-seed-${Date.now()}`;
  const payload = {
    id: seedId,
    name: 'E2E 自检探活目标',
    type: 'http',
    endpoint: new URL('health', normalizedBase).toString(),
  };

  const createRes = await fetch(new URL('api/services', normalizedBase), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  if (!createRes.ok) {
    throw new Error(`Failed to seed temporary E2E service: HTTP ${createRes.status}`);
  }

  // Run one synchronous probe so the seeded target transitions to Healthy
  await fetch(new URL('api/services/probe-now', normalizedBase), { method: 'POST' });
  return seedId;
}

async function cleanupServiceById(normalizedBase, serviceId) {
  if (!serviceId) return;
  try {
    await fetch(new URL(`api/services/${encodeURIComponent(serviceId)}`, normalizedBase), {
      method: 'DELETE',
    });
  } catch {
    // Best-effort cleanup
  }
}

async function runServiceManagerCoreInteractions({ page, screenshotDir, screenshots, baseUrl }) {
  const steps = [];
  let createdServiceId = null;

  try {
    // 0. Wait for initial service card(s)
    await page.waitForSelector('.service-card', { timeout: 10000 });
    const initialCount = await page.locator('.service-card').count();
    steps.push({
      step: 'initial-cards',
      passed: initialCount >= 1,
      detail: `Rendered ${initialCount} service card(s)`,
    });

    // 1. Search filter + clear button (✕) restores full list and hides clear button
    const searchInput = page.locator('#searchInput');
    const clearBtn = page.locator('#clearSearchBtn');
    await searchInput.fill('__nonexistent_service_xyz__');
    await page.waitForTimeout(150);
    const emptyCount = await page.locator('.service-card').count();
    const clearVisible = await clearBtn.isVisible();
    await clearBtn.click();
    await page.waitForTimeout(150);
    const restoredCount = await page.locator('.service-card').count();
    const clearHiddenAfter = await clearBtn.isHidden();
    steps.push({
      step: 'search-and-clear',
      passed:
        emptyCount === 0 && clearVisible && restoredCount === initialCount && clearHiddenAfter,
      detail: `emptyCount=${emptyCount}, clearVisible=${clearVisible}, restoredCount=${restoredCount}, clearHiddenAfter=${clearHiddenAfter}`,
    });

    // 2. KPI status filter cards
    const kpiHealthy = page.locator('.kpi-card[data-filter="healthy"]');
    const kpiDanger = page.locator('.kpi-card[data-filter="danger"]');
    const kpiAll = page.locator('.kpi-card[data-filter="all"]');

    await kpiHealthy.click();
    await page.waitForTimeout(120);
    const healthyPressed = await kpiHealthy.getAttribute('aria-pressed');
    const healthyCardCount = await page.locator('.service-card').count();

    await kpiDanger.click();
    await page.waitForTimeout(120);
    const dangerPressed = await kpiDanger.getAttribute('aria-pressed');

    await kpiAll.click();
    await page.waitForTimeout(120);
    const allPressed = await kpiAll.getAttribute('aria-pressed');
    const afterKpiCount = await page.locator('.service-card').count();

    steps.push({
      step: 'kpi-status-filter',
      passed:
        healthyPressed === 'true' &&
        dangerPressed === 'true' &&
        allPressed === 'true' &&
        afterKpiCount === initialCount,
      detail: `healthyCards=${healthyCardCount}, restored=${afterKpiCount}`,
    });

    // 3. Protocol type filter
    await page.locator('#typeFilter').selectOption('http');
    await page.waitForTimeout(120);
    const httpCount = await page.locator('.service-card').count();
    await page.locator('#typeFilter').selectOption('all');
    await page.waitForTimeout(120);
    const allTypeCount = await page.locator('.service-card').count();
    steps.push({
      step: 'protocol-type-filter',
      passed: httpCount >= 1 && allTypeCount === initialCount,
      detail: `httpCount=${httpCount}, restored=${allTypeCount}`,
    });

    // 4. Add Service via native <dialog>
    const tempName = `E2E 临时探活-${Date.now()}`;
    await page.locator('#openAddDialogBtn').click();
    await page.waitForSelector('#addServiceDialog[open]', { timeout: 5000 });
    await page.locator('#svcNameInput').fill(tempName);
    await page.locator('#svcTypeSelect').selectOption('http');
    await page.locator('#svcEndpointInput').fill(new URL('health', baseUrl).toString());

    const addDialogShot = path.join(screenshotDir, '03a-add-service-dialog.png');
    await page.screenshot({ path: addDialogShot, fullPage: false });
    screenshots.push({ name: 'add-service-dialog', path: addDialogShot });

    await page.locator('#submitAddServiceBtn').click();
    await page.waitForFunction(
      (expected) => document.querySelectorAll('.service-card').length === expected,
      initialCount + 1,
      { timeout: 8000 },
    );
    const dialogClosed = await page.evaluate(() => !document.getElementById('addServiceDialog')?.open);

    createdServiceId = await page.evaluate((targetName) => {
      for (const card of document.querySelectorAll('.service-card')) {
        const title = card.querySelector('.service-title')?.textContent?.trim();
        if (title === targetName) {
          return card.dataset.serviceId || null;
        }
      }
      return null;
    }, tempName);

    steps.push({
      step: 'add-service-dialog',
      passed: Boolean(createdServiceId) && dialogClosed,
      detail: `createdId=${createdServiceId}, dialogClosed=${dialogClosed}`,
    });

    // 5. Detail drill-down, collapsed raw JSON <details>, and return to list
    const targetCard = page.locator(`.service-card[data-service-id="${createdServiceId}"]`);
    await targetCard.locator('[data-action="open-detail"]').first().click();
    await page.waitForSelector('#appMain[data-mode="detail"]', { timeout: 5000 });
    await page.waitForTimeout(300);

    const detailTitle = ((await page.locator('#detailTitle').textContent()) || '').trim();
    const detailVisible = await page.locator('#detailView').isVisible();
    const rawJsonText = ((await page.locator('#detailRawJson').textContent()) || '').trim();
    const diagCollapsedByDefault = await page.evaluate(
      () => !document.getElementById('detailDiagDetails')?.open,
    );

    const detailShot = path.join(screenshotDir, '03b-service-detail.png');
    await page.screenshot({ path: detailShot, fullPage: false });
    screenshots.push({ name: 'service-detail', path: detailShot });

    await page.locator('#detailBackBtn').click();
    await page.waitForSelector('#appMain[data-mode="list"]', { timeout: 5000 });
    const detailHiddenAfterBack = await page.locator('#detailView').isHidden();

    steps.push({
      step: 'service-detail-drilldown',
      passed:
        detailVisible &&
        detailTitle === tempName &&
        rawJsonText.startsWith('{') &&
        diagCollapsedByDefault &&
        detailHiddenAfterBack,
      detail: `title="${detailTitle}", diagCollapsedByDefault=${diagCollapsedByDefault}, hiddenAfterBack=${detailHiddenAfterBack}`,
    });

    // 6. Delete temporary service via native confirm <dialog>
    await targetCard.locator('[data-action="delete"]').click();
    await page.waitForSelector('#confirmDialog[open]', { timeout: 5000 });
    await page.locator('#executeConfirmBtn').click();
    await page.waitForFunction(
      (expected) => document.querySelectorAll('.service-card').length === expected,
      initialCount,
      { timeout: 8000 },
    );
    const confirmClosed = await page.evaluate(() => !document.getElementById('confirmDialog')?.open);
    createdServiceId = null;

    steps.push({
      step: 'delete-service-confirm-dialog',
      passed: confirmClosed,
      detail: `restoredCount=${initialCount}, confirmClosed=${confirmClosed}`,
    });
  } finally {
    if (createdServiceId) {
      await cleanupServiceById(baseUrl, createdServiceId);
    }
  }

  return {
    passed: steps.every((s) => s.passed),
    steps,
  };
}

async function main() {
  const startedAt = new Date().toISOString();
  const startedMs = Date.now();
  const pluginId = 'service-manager';
  const normalizedBase = DIRECT_URL.endsWith('/') ? DIRECT_URL : `${DIRECT_URL}/`;
  const screenshotDir = resolveScreenshotDir(pluginId);
  fs.mkdirSync(screenshotDir, { recursive: true });

  let seededServiceId = null;
  let browser = null;

  try {
    seededServiceId = await seedTempServiceIfNeeded(normalizedBase);

    const { chromium, source: playwrightSource } = await loadPlaywright();
    const executablePath = resolveChromiumExecutable(chromium);

    const launchOptions = {
      headless: true,
      args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'],
    };
    if (executablePath) {
      launchOptions.executablePath = executablePath;
    }

    browser = await chromium.launch(launchOptions);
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

    // -----------------------------------------------------------------------
    // Context 1: Primary Desktop (1280x800) — Checks 1, 3, 4(desktop), 5
    // -----------------------------------------------------------------------
    const desktopCtx = await browser.newContext({
      viewport: { width: 1280, height: 800 },
    });
    const page = await desktopCtx.newPage();
    page.setDefaultTimeout(TIMEOUT_MS);
    attachNetworkAndConsoleTrackers(page, tracker);

    await page.goto(normalizedBase, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.service-card', { timeout: TIMEOUT_MS });
    await page.waitForTimeout(800);

    // Check 1 API & Reverse Proxy Probes
    const apiSpecs = [
      { name: 'health', path: 'health', validate: validateHealthPayload },
      { name: 'services', path: 'api/services', validate: validateServicesPayload },
    ];
    const apiResults = [];
    for (const api of apiSpecs) {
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
        res.status === 200 && !parseError
          ? api.validate(parsed)
          : { valid: false, detail: parseError || `HTTP ${res.status}` };
      apiResults.push({
        name: api.name,
        url: apiUrl,
        status: res.status,
        valid: Boolean(schemaResult?.valid),
        detail: sanitizeText(schemaResult?.detail || ''),
      });
    }

    const proxyProbe = PROXY_URL ? await probeUrlStatus(PROXY_URL) : null;
    const proxyOk =
      !proxyProbe || (proxyProbe.reachable && [200, 302, 401, 403].includes(proxyProbe.status));

    const desktopShot = path.join(screenshotDir, '01-desktop-dark.png');
    await page.screenshot({ path: desktopShot, fullPage: false });
    screenshots.push({ name: 'desktop-dark', path: desktopShot });

    // Check 3: Dual Theme Switch (dark <-> light)
    const themeKey = 'lwt_theme';
    await page.evaluate((key) => {
      window.localStorage.setItem(key, 'dark');
      document.documentElement.setAttribute('data-theme', 'dark');
    }, themeKey);
    await page.waitForTimeout(150);
    const darkMetrics = await readThemeMetrics(page);

    await page.evaluate((key) => {
      window.localStorage.setItem(key, 'light');
      window.dispatchEvent(new StorageEvent('storage', { key, newValue: 'light' }));
    }, themeKey);
    await page.waitForTimeout(200);
    const lightMetrics = await readThemeMetrics(page);

    const lightShot = path.join(screenshotDir, '02-desktop-light.png');
    await page.screenshot({ path: lightShot, fullPage: false });
    screenshots.push({ name: 'desktop-light', path: lightShot });

    await page.evaluate((key) => {
      window.localStorage.setItem(key, 'dark');
      window.dispatchEvent(new StorageEvent('storage', { key, newValue: 'dark' }));
    }, themeKey);
    await page.waitForTimeout(150);

    const darkContrast = contrastRatio(parseRgb(darkMetrics.bodyColor), parseRgb(darkMetrics.bodyBg));
    const lightContrast = contrastRatio(
      parseRgb(lightMetrics.bodyColor),
      parseRgb(lightMetrics.bodyBg),
    );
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

    // Check 4 (Desktop)
    const desktopLayout = await auditViewportLayout(page, 'desktop');

    // Check 5: Core Interactions & Detail Drill-down
    const interactionResult = await runServiceManagerCoreInteractions({
      page,
      screenshotDir,
      screenshots,
      baseUrl: normalizedBase,
    });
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
    mobilePage.setDefaultTimeout(TIMEOUT_MS);
    attachNetworkAndConsoleTrackers(mobilePage, tracker);

    await mobilePage.goto(normalizedBase, { waitUntil: 'domcontentloaded' });
    await mobilePage.waitForSelector('.service-card', { timeout: TIMEOUT_MS });
    await mobilePage.waitForTimeout(800);

    const mobileLayout = await auditViewportLayout(mobilePage, 'mobile');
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
    const runEmbeddedScenario = async (vp, label) => {
      const ctx = await browser.newContext({
        viewport: vp,
        isMobile: label === 'mobile',
        hasTouch: label === 'mobile',
      });
      const hostPage = await ctx.newPage();
      hostPage.setDefaultTimeout(TIMEOUT_MS);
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

      await frame.waitForSelector('.service-card', { timeout: TIMEOUT_MS });
      await hostPage.waitForTimeout(800);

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

      const layoutAudit = await auditViewportLayout(frame, label);

      // In service-manager embedded mode, .topbar is deduplicated on both desktop & mobile;
      // trigger Toast via compact more menu -> sheetProbeNowBtn.
      await frame.locator('#embeddedMoreBtn').click();
      await frame.waitForSelector('#moreDialog[open]', { timeout: 5000 });
      await frame.locator('#sheetProbeNowBtn').click();
      await frame.waitForSelector('#toast:not([hidden])', { timeout: 6000 });
      await hostPage.waitForTimeout(150);

      const toastAudit = await frame.evaluate(() => {
        const el = document.querySelector('#toast');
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
      });

      const toastOverlapsFab = toastAudit.visible
        ? rectsOverlap(toastAudit.rect, toastAudit.fabHotspot)
        : true;

      const embeddedShot = path.join(screenshotDir, `05-embedded-${label}.png`);
      await hostPage.screenshot({ path: embeddedShot, fullPage: false });
      screenshots.push({ name: `embedded-${label}`, path: embeddedShot });

      let focusAudit = null;
      if (label === 'desktop') {
        const focusInput = frame.locator('#searchInput');
        await focusInput.click();
        await focusInput.fill('http');
        const sseBefore = await frame.evaluate(() => {
          const el = document.querySelector('#sseBadge');
          return el ? { className: el.className, text: el.textContent?.trim() } : null;
        });

        await hostPage.waitForTimeout(REALTIME_WAIT_MS);

        const afterState = await frame.evaluate(() => {
          const input = document.querySelector('#searchInput');
          const badge = document.querySelector('#sseBadge');
          return {
            activeId: document.activeElement?.id || '',
            expectedId: input?.id || '',
            valuePreserved: input ? input.value === 'http' : false,
            sseAfter: badge ? { className: badge.className, text: badge.textContent?.trim() } : null,
          };
        });

        focusAudit = {
          focusRetained: afterState.activeId === afterState.expectedId && afterState.valuePreserved,
          activeId: afterState.activeId,
          valuePreserved: afterState.valuePreserved,
          sseBefore,
          sseAfter: afterState.sseAfter,
          waitedMs: REALTIME_WAIT_MS,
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
      embeddedDesktop.topbarState.topbarDisplay === 'none' &&
      embeddedMobile.topbarState.topbarDisplay === 'none' &&
      !embeddedDesktop.toastAudit.overlapsFab &&
      !embeddedMobile.toastAudit.overlapsFab &&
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

    // Finalize Check 1 & Check 2 after full lifecycle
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

    const report = {
      ok,
      pluginId,
      startedAt,
      finishedAt: new Date().toISOString(),
      durationMs: Date.now() - startedMs,
      seededTempService: Boolean(seededServiceId),
      environment: {
        nodeVersion: process.version,
        playwrightSource,
        chromiumExecutable: executablePath || 'playwright-default',
        browserVersion,
      },
      targets: {
        baseUrl: normalizedBase,
        proxyUrl: PROXY_URL,
      },
      summary: {
        total: orderedChecks.length,
        passed: passedCount,
        failed: orderedChecks.length - passedCount,
      },
      checks: orderedChecks,
      screenshots,
    };

    console.log(JSON.stringify(report, null, 2));
    if (!report.ok) {
      process.exitCode = 1;
    }
  } finally {
    if (browser) {
      await browser.close();
    }
    if (seededServiceId) {
      await cleanupServiceById(normalizedBase, seededServiceId);
    }
  }
}

main().catch((err) => {
  console.error('[pfd70-service-manager-e2e] Fatal error:', sanitizeText(err?.message || err));
  process.exit(1);
});
