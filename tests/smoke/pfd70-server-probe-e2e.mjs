#!/usr/bin/env node
/**
 * pfd70 server-probe 6-Dimension Real-Browser E2E Acceptance Script
 *
 * Targets:
 *   - Primary direct plugin endpoint: http://127.0.0.1:18131 (override via SERVER_PROBE_URL)
 *   - Reverse proxy entry probe:      http://127.0.0.1:5270/plugins/server-probe/ (override via SERVER_PROBE_PROXY_URL)
 *
 * Security:
 *   - Zero plaintext credentials read, stored, or printed.
 *   - Reverse proxy probe validates unauthenticated fail-closed behavior (HTTP 401/403) without bypassing auth.
 */

import path from 'node:path';
import { runPluginE2EAcceptance } from './lib/plugin-e2e-runner.mjs';

const DIRECT_URL = process.env.SERVER_PROBE_URL || 'http://127.0.0.1:18131';
const PROXY_URL =
  process.env.SERVER_PROBE_PROXY_URL || 'http://127.0.0.1:5270/plugins/server-probe/';

const REQUIRE_NONZERO_METRICS = !['false', '0'].includes(
  String(process.env.SERVER_PROBE_REQUIRE_NONZERO_METRICS ?? 'true').toLowerCase(),
);
const REQUIRE_NONZERO_CPU = !['false', '0'].includes(
  String(process.env.SERVER_PROBE_REQUIRE_NONZERO_CPU ?? 'true').toLowerCase(),
);
const MAX_STALENESS_MS = Number(process.env.SERVER_PROBE_MAX_STALENESS_MS || 60_000);

const VALID_PLATFORMS = new Set(['linux', 'darwin', 'windows', 'freebsd']);
const VALID_ARCHS = new Set(['amd64', 'arm64', '386', 'arm', 'riscv64']);
const OFFLINE_STATES = new Set(['Unhealthy', 'CircuitOpen', 'Orphaned']);

function isFiniteInRange(value, min, max) {
  return typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max;
}

function validateNodesPayload(data) {
  if (!Array.isArray(data)) {
    return { valid: false, detail: 'Expected JSON array from /api/nodes' };
  }
  if (data.length === 0) {
    return { valid: false, detail: 'Expected at least 1 active probe node on pfd70' };
  }

  const requiredStringFields = ['hostId', 'name', 'platform', 'arch', 'mode', 'state', 'updatedAt'];
  const issues = [];
  const onlineCpuValues = [];
  let localNode = null;

  for (const node of data) {
    const id = node?.hostId || '<unknown>';
    for (const field of requiredStringFields) {
      if (typeof node?.[field] !== 'string' || node[field].trim().length === 0) {
        issues.push(`Node ${id} missing required string field "${field}"`);
      }
    }

    const updatedMs = Date.parse(node?.updatedAt);
    if (Number.isNaN(updatedMs)) {
      issues.push(`Node ${id} has invalid updatedAt "${node?.updatedAt}"`);
    }

    const isOffline = OFFLINE_STATES.has(node?.state);

    // Normalized platform & arch validation (forbid x86_64/aarch64 drift)
    if (typeof node?.platform === 'string' && node.platform.trim().length > 0) {
      const platformOk =
        VALID_PLATFORMS.has(node.platform) || (isOffline && node.platform === 'unknown');
      if (!platformOk) {
        issues.push(`Node ${id} has non-normalized platform "${node.platform}"`);
      }
    }

    if (typeof node?.arch === 'string' && node.arch.trim().length > 0) {
      const archOk = VALID_ARCHS.has(node.arch) || (isOffline && node.arch === 'unknown');
      if (!archOk) {
        issues.push(`Node ${id} has non-normalized arch "${node.arch}"`);
      }
    }

    // Basic metric range validation
    if (node?.cpuPercent !== null && node?.cpuPercent !== undefined) {
      if (!isFiniteInRange(node.cpuPercent, 0, 100)) {
        issues.push(`Node ${id} has out-of-range cpuPercent=${node.cpuPercent}`);
      } else if (!isOffline && node?.cpuSupported !== false) {
        onlineCpuValues.push({ id, cpu: node.cpuPercent });
      }
    }
    if (node?.memPercent !== null && node?.memPercent !== undefined) {
      if (!isFiniteInRange(node.memPercent, 0, 100)) {
        issues.push(`Node ${id} has out-of-range memPercent=${node.memPercent}`);
      }
    }
    if (node?.diskPercent !== null && node?.diskPercent !== undefined) {
      if (!isFiniteInRange(node.diskPercent, 0, 100)) {
        issues.push(`Node ${id} has out-of-range diskPercent=${node.diskPercent}`);
      }
    }
    if (node?.load1 !== null && node?.load1 !== undefined) {
      if (typeof node.load1 !== 'number' || !Number.isFinite(node.load1) || node.load1 < 0) {
        issues.push(`Node ${id} has invalid load1=${node.load1}`);
      }
    }

    // Detect SSH command misalignment signature on online agentless-ssh nodes
    if (
      REQUIRE_NONZERO_METRICS &&
      !isOffline &&
      node?.mode === 'agentless-ssh' &&
      node?.diskPercent === 0 &&
      node?.memPercent >= 99.9 &&
      node?.load1 > 50
    ) {
      issues.push(
        `Node ${id} exhibits SSH metric misalignment signature (load1=${node.load1}, mem=${node.memPercent}%, disk=${node.diskPercent}%)`,
      );
    }

    if (node?.hostId === 'local') {
      localNode = node;
    }
  }

  // Local node freshness & non-zero mem/disk assertions
  if (localNode) {
    const localUpdatedMs = Date.parse(localNode.updatedAt);
    if (!Number.isNaN(localUpdatedMs)) {
      const ageMs = Date.now() - localUpdatedMs;
      if (ageMs > MAX_STALENESS_MS) {
        issues.push(`Local node updatedAt is stale (${Math.round(ageMs / 1000)}s > ${MAX_STALENESS_MS / 1000}s)`);
      }
    }
    if (REQUIRE_NONZERO_METRICS) {
      if (!(typeof localNode.memPercent === 'number' && localNode.memPercent > 0)) {
        issues.push(`Local node memPercent must be > 0 (got ${localNode.memPercent})`);
      }
      if (!(typeof localNode.diskPercent === 'number' && localNode.diskPercent > 0)) {
        issues.push(`Local node diskPercent must be > 0 (got ${localNode.diskPercent})`);
      }
    }
  }

  // Cross-node all-zero CPU degradation check (configurable)
  if (
    REQUIRE_NONZERO_METRICS &&
    REQUIRE_NONZERO_CPU &&
    onlineCpuValues.length > 0 &&
    onlineCpuValues.every((item) => item.cpu === 0)
  ) {
    issues.push(
      `All ${onlineCpuValues.length} online node(s) reported cpuPercent === 0 (possible CPU collector regression)`,
    );
  }

  if (issues.length > 0) {
    return {
      valid: false,
      detail: issues.join('; '),
    };
  }

  return {
    valid: true,
    detail: `${data.length} node(s): ${data
      .map(
        (n) =>
          `${n.hostId}(${n.state}/${n.mode}/${n.platform}-${n.arch} cpu=${n.cpuPercent}% mem=${n.memPercent}% disk=${n.diskPercent}%)`,
      )
      .join(', ')}`,
  };
}

function validateLocalHistoryPayload(data) {
  if (!Array.isArray(data)) {
    return { valid: false, detail: 'Expected JSON array from /api/nodes/local/history' };
  }
  if (data.length === 0) {
    return { valid: false, detail: 'Expected at least 1 history point for local node' };
  }

  let prevTs = -Infinity;
  for (let i = 0; i < data.length; i += 1) {
    const pt = data[i];
    const rawTs = pt?.timestamp ?? pt?.Timestamp ?? pt?.ts ?? pt?.t;
    const ts = typeof rawTs === 'number' ? rawTs : Date.parse(rawTs);
    if (Number.isNaN(ts)) {
      return { valid: false, detail: `History point[${i}] has invalid timestamp` };
    }
    if (ts < prevTs) {
      return { valid: false, detail: `History timestamps not monotonic at index ${i}` };
    }
    prevTs = ts;
  }

  const latest = data[data.length - 1];
  const memVal = latest?.v2 ?? latest?.value2 ?? latest?.Value2;
  const diskVal = latest?.v3 ?? latest?.value3 ?? latest?.Value3;
  if (REQUIRE_NONZERO_METRICS) {
    if (!(typeof memVal === 'number' && Number.isFinite(memVal) && memVal > 0)) {
      return { valid: false, detail: `Latest local history mem value must be > 0 (got ${memVal})` };
    }
    if (!(typeof diskVal === 'number' && Number.isFinite(diskVal) && diskVal > 0)) {
      return { valid: false, detail: `Latest local history disk value must be > 0 (got ${diskVal})` };
    }
  }

  return {
    valid: true,
    detail: `${data.length} point(s), latest mem=${memVal}, disk=${diskVal}`,
  };
}

function validateHealthPayload(data) {
  const ok = data && data.plugin === 'server-probe' && data.status === 'ok';
  return {
    valid: Boolean(ok),
    detail: ok ? `plugin=${data.plugin}, status=${data.status}` : 'Unexpected /health payload',
  };
}

async function runServerProbeCoreInteractions({ page, screenshotDir, screenshots }) {
  const steps = [];

  // Wait for node cards to render
  await page.waitForSelector('.node-card', { timeout: 10000 });
  const initialCount = await page.locator('.node-card').count();
  steps.push({
    step: 'initial-cards',
    passed: initialCount >= 1,
    detail: `Rendered ${initialCount} node card(s)`,
  });

  // 1. Search filter + clear button (✕) restores full list
  const searchInput = page.locator('#searchInput');
  const clearBtn = page.locator('#clearSearchBtn');
  await searchInput.fill('__nonexistent_host_xyz__');
  await page.waitForTimeout(150);
  const emptyCount = await page.locator('.node-card').count();
  const clearVisible = await clearBtn.isVisible();
  await clearBtn.click();
  await page.waitForTimeout(150);
  const restoredCount = await page.locator('.node-card').count();
  steps.push({
    step: 'search-and-clear',
    passed: emptyCount === 0 && clearVisible && restoredCount === initialCount,
    detail: `emptyCount=${emptyCount}, clearVisible=${clearVisible}, restoredCount=${restoredCount}`,
  });

  // 2. KPI status filter cards
  const kpiHealthy = page.locator('.kpi-card[data-filter="healthy"]');
  const kpiDanger = page.locator('.kpi-card[data-filter="danger"]');
  const kpiAll = page.locator('.kpi-card[data-filter="all"]');

  await kpiHealthy.click();
  await page.waitForTimeout(120);
  const healthyPressed = await kpiHealthy.getAttribute('aria-pressed');
  const healthyCardCount = await page.locator('.node-card').count();

  await kpiDanger.click();
  await page.waitForTimeout(120);
  const dangerPressed = await kpiDanger.getAttribute('aria-pressed');

  await kpiAll.click();
  await page.waitForTimeout(120);
  const allPressed = await kpiAll.getAttribute('aria-pressed');
  const afterKpiCount = await page.locator('.node-card').count();

  steps.push({
    step: 'kpi-status-filter',
    passed:
      healthyPressed === 'true' &&
      dangerPressed === 'true' &&
      allPressed === 'true' &&
      afterKpiCount === initialCount,
    detail: `healthyCards=${healthyCardCount}, restored=${afterKpiCount}`,
  });

  // 3. Open Agent Wizard <dialog>, edit fields, verify command preview, close
  await page.locator('#openAgentWizardBtn').click();
  await page.waitForSelector('#agentDialog[open]', { timeout: 5000 });
  await page.locator('#agentIdInput').fill('pfd70-e2e-check');
  await page.locator('#agentIntervalInput').fill('30s');
  const previewCmd = (await page.locator('#agentCommandPreview').textContent()) || '';
  const dialogShot = path.join(screenshotDir, '03a-agent-dialog.png');
  await page.screenshot({ path: dialogShot, fullPage: false });
  screenshots.push({ name: 'agent-dialog', path: dialogShot });
  await page.locator('#closeAgentDialogBtn').click();
  await page.waitForTimeout(150);
  const dialogClosed = await page.evaluate(() => !document.getElementById('agentDialog')?.open);

  steps.push({
    step: 'agent-wizard-dialog',
    passed:
      previewCmd.includes('lwt-probe-agent') &&
      previewCmd.includes('api/agent/ingest') &&
      previewCmd.includes('--id pfd70-e2e-check') &&
      previewCmd.includes('--interval 30s') &&
      dialogClosed,
    detail: `previewLength=${previewCmd.length}, closed=${dialogClosed}`,
  });

  // 4. Node detail drill-down, history chart/API, diagnostic <details>, and return to list
  await page.locator('[data-action="open-detail"]').first().click();
  await page.waitForSelector('#appMain[data-mode="detail"]', { timeout: 5000 });
  await page.waitForTimeout(600);

  const detailTitle = ((await page.locator('#detailTitle').textContent()) || '').trim();
  const detailVisible = await page.locator('#detailView').isVisible();
  const rawJsonText = ((await page.locator('#detailRawJson').textContent()) || '').trim();
  const diagCollapsedByDefault = await page.evaluate(
    () => !document.getElementById('detailDiagDetails')?.open,
  );
  const detailShot = path.join(screenshotDir, '03b-node-detail.png');
  await page.screenshot({ path: detailShot, fullPage: false });
  screenshots.push({ name: 'node-detail', path: detailShot });

  await page.locator('#detailBackBtn').click();
  await page.waitForSelector('#appMain[data-mode="list"]', { timeout: 5000 });

  steps.push({
    step: 'node-detail-drilldown',
    passed:
      detailVisible &&
      detailTitle.length > 0 &&
      rawJsonText.startsWith('{') &&
      diagCollapsedByDefault,
    detail: `title="${detailTitle}", diagCollapsedByDefault=${diagCollapsedByDefault}`,
  });

  return {
    passed: steps.every((s) => s.passed),
    steps,
  };
}

async function main() {
  const report = await runPluginE2EAcceptance({
    pluginId: 'server-probe',
    baseUrl: DIRECT_URL,
    proxyUrl: PROXY_URL,
    themeStorageKey: 'lwt_theme',
    readySelector: '.node-card',
    apiChecks: [
      { name: 'health', path: 'health', validate: validateHealthPayload },
      { name: 'nodes', path: 'api/nodes', validate: validateNodesPayload },
      { name: 'local-history', path: 'api/nodes/local/history', validate: validateLocalHistoryPayload },
    ],
    layoutAuditOptions: {
      scrollContainerSelector: '.nodes-scroll-container',
      cardSelector: '.node-card',
      enforceTouchTargets: !['false', '0'].includes(
        String(process.env.SERVER_PROBE_ENFORCE_TOUCH_AUDIT ?? 'true').toLowerCase(),
      ),
      enforceFontInputs: !['false', '0'].includes(
        String(process.env.SERVER_PROBE_ENFORCE_FONT_AUDIT ?? 'true').toLowerCase(),
      ),
      enforceDoubleScroll: !['false', '0'].includes(
        String(process.env.SERVER_PROBE_ENFORCE_DOUBLE_SCROLL ?? 'true').toLowerCase(),
      ),
    },
    runCoreInteractions: runServerProbeCoreInteractions,
    embeddedOptions: {
      toastTriggerSelector: '#refreshBtn',
      mobileToastTrigger: async (frame) => {
        await frame.locator('#embeddedMoreBtn').click();
        await frame.waitForSelector('#moreDialog[open]', { timeout: 5000 });
        await frame.locator('#sheetRefreshBtn').click();
      },
      toastSelector: '#toast',
      focusInputSelector: '#searchInput',
      sseBadgeSelector: '#sseBadge',
      realtimeWaitMs: 2500,
    },
  });

  console.log(JSON.stringify(report, null, 2));
  if (!report.ok) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error('[pfd70-server-probe-e2e] Fatal error:', err?.message || err);
  process.exit(1);
});
