#!/usr/bin/env node
/**
 * Real-device E2E acceptance script for Obsidian Binding + External API/MCP Auth on pfd71.
 *
 * Covers:
 *   1. API & MCP live integration on pfd71 (base URL from env/.env.prodfordev.71 WEB_BASE_URL):
 *      - Admin login (/api/Auth/Login) using credentials from env/.env.prodfordev.71
 *      - Probe /api/v1/obsidian-binding/spec on signal-watch, resource-hub, story-studio
 *      - Probe /api/v1/bindings & /api/v1/api-keys/presets on obsidian-vault
 *      - Create temporary readonly_assistant & editor_agent tokens (auto-cleaned in finally)
 *      - Verify external token GET /plugins/obsidian-vault/api/ext/v1/vaults succeeds with no host path leak
 *      - Verify external token calling admin GET /plugins/obsidian-vault/api/v1/api-keys is forbidden (403)
 *      - Verify MCP tools/list dynamic pruning: readonly excludes write/delete tools, editor includes them
 *      - Verify GET /plugins/obsidian-vault/api/v1/audit contains records and zero plaintext secrets
 *      - Delete temporary tokens and verify cleanup
 *   2. Playwright real Chromium browser UI acceptance:
 *      - Login via /app/#/login
 *      - Verify obsidian-vault topbar buttons ("API & MCP 密钥", "插件绑定"), open drawers/modals, 0 pageerror
 *      - Verify signal-watch, resource-hub, story-studio "绑定到 Obsidian" button & modal popup, 0 pageerror
 *
 * Security:
 *   - Reads credentials from env/.env.prodfordev.71 (never prints plaintext password or full tokens).
 *
 * Usage:
 *   node scripts/accept-obsidian-binding-and-api-e2e.mjs
 */

import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';

const ENV_PATH = process.env.LWT_ENV_PATH || path.resolve('env/.env.prodfordev.71');
const HTTP_TIMEOUT_MS = 20000;
const NAV_TIMEOUT_MS = 30000;

const results = [];
const secretsToRedact = [];

function registerSecret(secret) {
  if (typeof secret === 'string' && secret.length >= 6) {
    secretsToRedact.push(secret);
  }
}

function redact(input) {
  let text = typeof input === 'string' ? input : JSON.stringify(input);
  for (const s of secretsToRedact) {
    if (!s) continue;
    text = text.split(s).join('[REDACTED]');
  }
  // Redact any obsidian token-like strings (lwt_obs_...)
  text = text.replace(/\blwt_obs_[A-Za-z0-9_-]{8,}\b/g, (m) => `${m.slice(0, 12)}***`);
  return text;
}

function loadEnv(filePath) {
  if (!fs.existsSync(filePath)) {
    throw new Error(`Env file not found: ${filePath}`);
  }
  const out = {};
  for (const raw of fs.readFileSync(filePath, 'utf8').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#') || !line.includes('=')) continue;
    const idx = line.indexOf('=');
    const key = line.slice(0, idx).trim();
    const val = line.slice(idx + 1).trim().replace(/^["']|["']$/g, '');
    out[key] = val;
  }
  return out;
}

function resolveBaseUrl(env) {
  const raw = (process.env.LWT_BASE_URL || env.WEB_BASE_URL || '').trim();
  if (!raw) throw new Error(`Missing base URL: set LWT_BASE_URL or WEB_BASE_URL in ${ENV_PATH}`);
  return raw.replace(/\/+$/, '');
}

async function runCheck(id, title, fn, { continueOnError = false } = {}) {
  const start = Date.now();
  try {
    const detail = await fn();
    const durationMs = Date.now() - start;
    results.push({ id, title, status: 'PASS', durationMs, detail: detail ?? {} });
    console.log(`[PASS] ${id} - ${title} (${durationMs}ms)`);
  } catch (err) {
    const durationMs = Date.now() - start;
    const message = redact(err instanceof Error ? err.message : String(err));
    results.push({ id, title, status: 'FAIL', durationMs, error: message });
    console.error(`[FAIL] ${id} - ${title} (${durationMs}ms): ${message}`);
    if (!continueOnError) throw err;
  }
}

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

async function httpJson(url, options = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs || HTTP_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      ...options,
      signal: controller.signal,
    });
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      // non-JSON response
    }
    return { status: res.status, ok: res.ok, headers: res.headers, text, json };
  } finally {
    clearTimeout(timer);
  }
}

function extractCookieHeader(headers) {
  let setCookies = [];
  if (typeof headers.getSetCookie === 'function') {
    setCookies = headers.getSetCookie();
  } else {
    const single = headers.get('set-cookie');
    if (single) setCookies = [single];
  }
  return setCookies
    .map((c) => c.split(';')[0].trim())
    .filter(Boolean)
    .join('; ');
}

function loadPlaywright() {
  const req = createRequire(import.meta.url);
  const candidates = [
    'playwright',
    'playwright-core',
    '/tmp/pw/node_modules/playwright',
    '/tmp/pw/node_modules/playwright-core',
    '/tmp/pwtest/node_modules/playwright',
    '/tmp/pwtest/node_modules/playwright-core',
  ];
  for (const modPath of candidates) {
    try {
      const mod = req(modPath);
      if (mod?.chromium) {
        return { chromium: mod.chromium, resolvedFrom: modPath };
      }
    } catch {
      // try next
    }
  }
  throw new Error('Playwright not found in standard or /tmp/pw* paths');
}

function maskTokenPrefix(rec) {
  if (!rec) return '<unknown>';
  if (rec.keyPrefix) return `${rec.keyPrefix}***`;
  return rec.id ? `id:${rec.id}` : '<masked>';
}

async function main() {
  const startedAt = new Date().toISOString();
  const env = loadEnv(ENV_PATH);
  const baseUrl = resolveBaseUrl(env);
  const username = env.WEB_ADMIN_USER || 'admin';
  const password = env.WEB_ADMIN_PASSWORD || '';
  assert(password, `WEB_ADMIN_PASSWORD missing in ${ENV_PATH}`);
  registerSecret(password);

  let adminCookie = '';
  const createdTokenIds = [];
  let readonlyToken = null;
  let editorToken = null;
  let browser = null;
  let fatalError = null;

  try {
    // =========================================================================
    // Phase 1: API & MCP Live Integration
    // =========================================================================
    await runCheck('API-01', 'Admin login (/api/Auth/Login)', async () => {
      const res = await httpJson(`${baseUrl}/api/Auth/Login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, password }),
      });
      assert(res.ok, `Login failed with HTTP ${res.status}`);
      adminCookie = extractCookieHeader(res.headers);
      assert(adminCookie.length > 0, 'Login succeeded but no Set-Cookie returned');
      return { httpStatus: res.status, cookieCount: adminCookie.split(';').length };
    });

    const adminHeaders = () => ({
      Cookie: adminCookie,
      'Content-Type': 'application/json',
    });

    await runCheck('API-02', 'Probe 4 plugins binding specs, bindings list & presets', async () => {
      const specPlugins = ['signal-watch', 'resource-hub', 'story-studio'];
      const specSummary = {};
      for (const pluginId of specPlugins) {
        const res = await httpJson(`${baseUrl}/plugins/${pluginId}/api/v1/obsidian-binding/spec`, {
          headers: { Cookie: adminCookie },
        });
        assert(res.status === 200, `${pluginId} spec returned HTTP ${res.status}`);
        assert(res.json && typeof res.json === 'object', `${pluginId} spec did not return JSON`);
        const slots = Array.isArray(res.json.slots) ? res.json.slots.length : (res.json.spec?.slots?.length ?? 0);
        specSummary[pluginId] = { status: res.status, slots };
      }

      const bindingsRes = await httpJson(`${baseUrl}/plugins/obsidian-vault/api/v1/bindings`, {
        headers: { Cookie: adminCookie },
      });
      assert(bindingsRes.status === 200, `obsidian-vault bindings returned HTTP ${bindingsRes.status}`);
      assert(Array.isArray(bindingsRes.json?.bindings), 'bindings response missing bindings array');

      const presetsRes = await httpJson(`${baseUrl}/plugins/obsidian-vault/api/v1/api-keys/presets`, {
        headers: { Cookie: adminCookie },
      });
      assert(presetsRes.status === 200, `obsidian-vault presets returned HTTP ${presetsRes.status}`);
      assert(presetsRes.json?.presets?.readonly_assistant, 'presets missing readonly_assistant');
      assert(presetsRes.json?.presets?.editor_agent, 'presets missing editor_agent');

      return {
        specs: specSummary,
        existingBindingsCount: bindingsRes.json.bindings.length,
        presetKeys: Object.keys(presetsRes.json.presets),
      };
    });

    await runCheck('API-03', 'Create temporary readonly_assistant & editor_agent tokens', async () => {
      const suffix = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;

      const roRes = await httpJson(`${baseUrl}/plugins/obsidian-vault/api/v1/api-keys`, {
        method: 'POST',
        headers: adminHeaders(),
        body: JSON.stringify({
          name: `e2e-readonly-${suffix}`,
          preset: 'readonly_assistant',
          channels: ['rest', 'mcp'],
          allowAllVaults: true,
        }),
      });
      assert(roRes.status === 201, `Create readonly token failed: HTTP ${roRes.status} ${roRes.text}`);
      assert(roRes.json?.key?.id && roRes.json?.rawKey, 'Create readonly token response missing id/rawKey');
      createdTokenIds.push(roRes.json.key.id);
      registerSecret(roRes.json.rawKey);
      readonlyToken = { id: roRes.json.key.id, rawKey: roRes.json.rawKey, keyPrefix: roRes.json.key.keyPrefix };

      const edRes = await httpJson(`${baseUrl}/plugins/obsidian-vault/api/v1/api-keys`, {
        method: 'POST',
        headers: adminHeaders(),
        body: JSON.stringify({
          name: `e2e-editor-${suffix}`,
          preset: 'editor_agent',
          channels: ['rest', 'mcp'],
          allowAllVaults: true,
        }),
      });
      assert(edRes.status === 201, `Create editor token failed: HTTP ${edRes.status} ${edRes.text}`);
      assert(edRes.json?.key?.id && edRes.json?.rawKey, 'Create editor token response missing id/rawKey');
      createdTokenIds.push(edRes.json.key.id);
      registerSecret(edRes.json.rawKey);
      editorToken = { id: edRes.json.key.id, rawKey: edRes.json.rawKey, keyPrefix: edRes.json.key.keyPrefix };

      return {
        readonly: { id: readonlyToken.id, prefix: maskTokenPrefix(readonlyToken) },
        editor: { id: editorToken.id, prefix: maskTokenPrefix(editorToken) },
      };
    });

    await runCheck('API-04', 'External token GET /api/ext/v1/vaults succeeds without host path leak', async () => {
      const res = await httpJson(`${baseUrl}/plugins/obsidian-vault/api/ext/v1/vaults`, {
        headers: {
          Authorization: `Bearer ${readonlyToken.rawKey}`,
        },
      });
      assert(res.status === 200, `ext/v1/vaults returned HTTP ${res.status}: ${res.text}`);
      assert(Array.isArray(res.json?.vaults), 'ext/v1/vaults missing vaults array');
      for (const v of res.json.vaults) {
        assert(!v.rootPath, `Host path leaked in vault "${v.name || v.id}": rootPath present`);
      }
      const forbiddenHostPathPatterns = [/\/data\//i, /\/app\/data\//i, /\/root\//i, /[A-Za-z]:\\\\/];
      for (const pat of forbiddenHostPathPatterns) {
        assert(!pat.test(res.text), `Host path pattern ${pat} leaked in ext/v1/vaults response`);
      }
      return {
        httpStatus: res.status,
        vaultCount: res.json.vaults.length,
        hostPathLeaked: false,
      };
    });

    await runCheck('API-05', 'External token rejected with 403 on admin GET /api/v1/api-keys', async () => {
      // 1) Pure external token (no admin cookie) must be rejected by gateway/plugin (401 or 403)
      const pureExtRes = await httpJson(`${baseUrl}/plugins/obsidian-vault/api/v1/api-keys`, {
        headers: {
          Authorization: `Bearer ${readonlyToken.rawKey}`,
        },
      });
      assert(
        pureExtRes.status === 401 || pureExtRes.status === 403,
        `Pure external token on admin endpoint expected 401/403, got HTTP ${pureExtRes.status}`,
      );

      // 2) With session cookie + X-Obsidian-Api-Key header, request reaches obsidian-vault requireAdminSession and MUST return 403
      const pluginGuardRes = await httpJson(`${baseUrl}/plugins/obsidian-vault/api/v1/api-keys`, {
        headers: {
          Cookie: adminCookie,
          'X-Obsidian-Api-Key': readonlyToken.rawKey,
        },
      });
      assert(
        pluginGuardRes.status === 403,
        `External X-Obsidian-Api-Key on admin endpoint expected HTTP 403, got HTTP ${pluginGuardRes.status}`,
      );

      return {
        pureExternalBearerStatus: pureExtRes.status,
        pluginAdminGuardStatus: pluginGuardRes.status,
      };
    });

    await runCheck('API-06', 'MCP tools/list dynamic pruning (readonly vs editor)', async () => {
      const rpcBody = JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/list',
        params: {},
      });

      const roMcp = await httpJson(`${baseUrl}/plugins/obsidian-vault/mcp`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${readonlyToken.rawKey}`,
        },
        body: rpcBody,
      });
      assert(roMcp.status === 200, `MCP readonly tools/list HTTP ${roMcp.status}: ${roMcp.text}`);
      assert(!roMcp.json?.error, `MCP readonly RPC error: ${JSON.stringify(roMcp.json?.error)}`);
      const roTools = (roMcp.json?.result?.tools || []).map((t) => t.name);
      assert(roTools.length > 0, 'MCP readonly tools/list returned empty tools');

      const forbiddenWriteDeleteTools = [
        'obsidian_create_note',
        'obsidian_patch_note',
        'obsidian_delete_note',
        'obsidian_write_note',
        'obsidian_update_note',
        'obsidian_move_note',
      ];
      for (const toolName of forbiddenWriteDeleteTools) {
        assert(!roTools.includes(toolName), `Readonly token unexpectedly exposes write/delete tool: ${toolName}`);
      }

      const edMcp = await httpJson(`${baseUrl}/plugins/obsidian-vault/mcp`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${editorToken.rawKey}`,
        },
        body: rpcBody,
      });
      assert(edMcp.status === 200, `MCP editor tools/list HTTP ${edMcp.status}: ${edMcp.text}`);
      assert(!edMcp.json?.error, `MCP editor RPC error: ${JSON.stringify(edMcp.json?.error)}`);
      const edTools = (edMcp.json?.result?.tools || []).map((t) => t.name);
      assert(edTools.length > roTools.length, `Expected editor tool count (${edTools.length}) > readonly (${roTools.length})`);
      assert(edTools.includes('obsidian_create_note'), 'Editor token missing obsidian_create_note');
      assert(edTools.includes('obsidian_patch_note'), 'Editor token missing obsidian_patch_note');
      assert(!edTools.includes('obsidian_delete_note'), 'Editor token should not include obsidian_delete_note');

      return {
        readonlyToolCount: roTools.length,
        editorToolCount: edTools.length,
        readonlyHasWriteTools: false,
        editorHasCreateAndPatch: true,
      };
    });

    await runCheck('API-07', 'Audit log records activity with zero plaintext secrets', async () => {
      const res = await httpJson(`${baseUrl}/plugins/obsidian-vault/api/v1/audit?limit=100`, {
        headers: { Cookie: adminCookie },
      });
      assert(res.status === 200, `GET /api/v1/audit returned HTTP ${res.status}`);
      assert(Array.isArray(res.json?.entries), 'Audit response missing entries array');
      assert(res.json.entries.length > 0, 'Audit entries unexpectedly empty');

      const hasOurTokens = res.json.entries.some(
        (e) => e.tokenId === readonlyToken.id || e.tokenId === editorToken.id,
      );
      assert(hasOurTokens, 'Audit entries do not include recent temporary test token activity');

      assert(!res.text.includes(readonlyToken.rawKey), 'Plaintext readonly token leaked in audit log!');
      assert(!res.text.includes(editorToken.rawKey), 'Plaintext editor token leaked in audit log!');
      assert(!res.text.includes(password), 'Plaintext admin password leaked in audit log!');

      return {
        entryCount: res.json.entries.length,
        containsTestTokenActivity: hasOurTokens,
        plaintextSecretLeaked: false,
      };
    });

    // =========================================================================
    // Phase 2: Playwright Real Browser UI Acceptance
    // =========================================================================
    const { chromium, resolvedFrom } = loadPlaywright();
    browser = await chromium.launch({ headless: true });
    const context = await browser.newContext({ viewport: { width: 1366, height: 850 } });
    const page = await context.newPage();

    await runCheck('UI-01', 'Playwright login via /app/#/login', async () => {
      const pageErrors = [];
      const onErr = (err) => pageErrors.push(err.message || String(err));
      page.on('pageerror', onErr);
      try {
        await page.goto(`${baseUrl}/app/#/login`, { waitUntil: 'domcontentloaded', timeout: NAV_TIMEOUT_MS });
        const userInput = page.locator('input[autocomplete="username"]');
        const passInput = page.locator('input[autocomplete="current-password"]');
        const submitBtn = page.locator('button[type="submit"]');

        await userInput.waitFor({ state: 'visible', timeout: 15000 });
        await userInput.fill(username);
        await passInput.fill(password);
        await submitBtn.click();

        await page.waitForFunction(
          () => !window.location.hash.includes('/login'),
          null,
          { timeout: 15000 },
        );
        assert(pageErrors.length === 0, `Login page had pageerror: ${pageErrors.join('; ')}`);
        return { playwrightResolvedFrom: resolvedFrom, finalHash: await page.evaluate(() => window.location.hash), pageErrors: 0 };
      } finally {
        page.off('pageerror', onErr);
      }
    });

    await runCheck('UI-02', 'obsidian-vault topbar buttons & API Keys / Bindings drawers', async () => {
      const pageErrors = [];
      const onErr = (err) => pageErrors.push(err.message || String(err));
      page.on('pageerror', onErr);
      try {
        await page.goto(`${baseUrl}/plugins/obsidian-vault/`, { waitUntil: 'domcontentloaded', timeout: NAV_TIMEOUT_MS });

        const btnApiKeys = page.locator('#btn-api-keys');
        const btnBindings = page.locator('#btn-bindings');
        await btnApiKeys.waitFor({ state: 'visible', timeout: 15000 });
        await btnBindings.waitFor({ state: 'visible', timeout: 15000 });

        const apiKeysBtnText = (await btnApiKeys.innerText()).trim();
        const bindingsBtnText = (await btnBindings.innerText()).trim();
        assert(apiKeysBtnText.includes('API') && apiKeysBtnText.includes('密钥'), `Unexpected API keys button text: ${apiKeysBtnText}`);
        assert(bindingsBtnText.includes('插件绑定'), `Unexpected bindings button text: ${bindingsBtnText}`);

        // Open API & MCP Keys drawer/modal
        await btnApiKeys.click();
        const modalApiKeys = page.locator('#modal-api-keys');
        await modalApiKeys.waitFor({ state: 'visible', timeout: 10000 });
        await page.waitForFunction(
          () => {
            const el = document.getElementById('modal-api-keys');
            return el && !el.classList.contains('hidden') && el.innerText.trim().length > 20;
          },
          null,
          { timeout: 10000 },
        );
        const apiKeysModalTextLen = await modalApiKeys.evaluate((el) => el.innerText.trim().length);
        await page.keyboard.press('Escape');
        // Fallback close button if Escape does not dismiss
        if (await modalApiKeys.isVisible()) {
          const closeBtn = modalApiKeys.locator('[data-close], .icon-btn').first();
          if (await closeBtn.isVisible()) await closeBtn.click();
        }
        await modalApiKeys.waitFor({ state: 'hidden', timeout: 5000 }).catch(async () => {
          await page.evaluate(() => document.getElementById('modal-api-keys')?.classList.add('hidden'));
        });

        // Open Bindings drawer/modal
        await btnBindings.click();
        const modalBindings = page.locator('#modal-bindings');
        await modalBindings.waitFor({ state: 'visible', timeout: 10000 });
        await page.waitForFunction(
          () => {
            const el = document.getElementById('modal-bindings');
            return el && !el.classList.contains('hidden') && el.innerText.trim().length > 15;
          },
          null,
          { timeout: 10000 },
        );
        const bindingsModalTextLen = await modalBindings.evaluate((el) => el.innerText.trim().length);

        assert(pageErrors.length === 0, `obsidian-vault pageerror: ${pageErrors.join('; ')}`);
        return {
          apiKeysBtnText,
          bindingsBtnText,
          apiKeysModalTextLen,
          bindingsModalTextLen,
          pageErrors: 0,
        };
      } finally {
        page.off('pageerror', onErr);
      }
    }, { continueOnError: true });

    const sourcePlugins = ['signal-watch', 'resource-hub', 'story-studio'];
    for (let i = 0; i < sourcePlugins.length; i++) {
      const pluginId = sourcePlugins[i];
      await runCheck(`UI-0${3 + i}`, `${pluginId} "绑定到 Obsidian" button & binding modal`, async () => {
        const pageErrors = [];
        const onErr = (err) => pageErrors.push(err.message || String(err));
        page.on('pageerror', onErr);
        try {
          await page.goto(`${baseUrl}/plugins/${pluginId}/`, { waitUntil: 'domcontentloaded', timeout: NAV_TIMEOUT_MS });
          const trigger = page.locator('.lwt-obw-trigger').first();
          await trigger.waitFor({ state: 'visible', timeout: 15000 });
          const triggerText = (await trigger.innerText()).trim();
          assert(triggerText.includes('绑定到 Obsidian'), `${pluginId} trigger text mismatch: ${triggerText}`);

          await trigger.click();
          const modal = page.locator('.lwt-obw-modal').first();
          await modal.waitFor({ state: 'visible', timeout: 10000 });
          const modalTitle = (await modal.locator('#lwt-obw-modal-title').innerText()).trim();
          assert(modalTitle.includes('Obsidian'), `${pluginId} modal title mismatch: ${modalTitle}`);

          await page.waitForFunction(
            () => {
              const m = document.querySelector('.lwt-obw-modal');
              return m && m.innerText.trim().length > 30;
            },
            null,
            { timeout: 10000 },
          );
          const modalTextLen = await modal.evaluate((el) => el.innerText.trim().length);
          assert(pageErrors.length === 0, `${pluginId} pageerror: ${pageErrors.join('; ')}`);
          return {
            pluginId,
            triggerText,
            modalTitle,
            modalTextLen,
            pageErrors: 0,
          };
        } finally {
          page.off('pageerror', onErr);
        }
      }, { continueOnError: true });
    }
  } catch (err) {
    fatalError = err;
  } finally {
    if (browser) {
      await browser.close().catch(() => {});
    }

    // Always cleanup temporary test tokens
    if (adminCookie && createdTokenIds.length > 0) {
      let cleaned = 0;
      const failedCleanup = [];
      for (const id of createdTokenIds) {
        try {
          const del = await httpJson(`${baseUrl}/plugins/obsidian-vault/api/v1/api-keys/${encodeURIComponent(id)}`, {
            method: 'DELETE',
            headers: { Cookie: adminCookie },
          });
          if (del.status === 200 || del.status === 404) {
            cleaned++;
          } else {
            failedCleanup.push(`${id}:HTTP_${del.status}`);
          }
        } catch (e) {
          failedCleanup.push(`${id}:${e.message}`);
        }
      }
      const cleanupOk = failedCleanup.length === 0;
      results.push({
        id: 'CLEANUP-01',
        title: 'Cleanup temporary API tokens',
        status: cleanupOk ? 'PASS' : 'FAIL',
        durationMs: 0,
        detail: { requested: createdTokenIds.length, cleaned, failedCleanup },
      });
      if (cleanupOk) {
        console.log(`[PASS] CLEANUP-01 - Cleaned ${cleaned}/${createdTokenIds.length} temporary API tokens`);
      } else {
        console.error(`[FAIL] CLEANUP-01 - Cleanup issues: ${failedCleanup.join(', ')}`);
        if (!fatalError) fatalError = new Error(`Token cleanup failed: ${failedCleanup.join(', ')}`);
      }
    }
  }

  const passed = results.filter((r) => r.status === 'PASS').length;
  const failed = results.filter((r) => r.status === 'FAIL').length;
  const report = {
    suite: 'accept-obsidian-binding-and-api-e2e',
    target: baseUrl,
    startedAt,
    finishedAt: new Date().toISOString(),
    summary: { total: results.length, passed, failed, ok: !fatalError && failed === 0 },
    checks: results,
  };

  console.log('\n=== SANITIZED ACCEPTANCE REPORT ===');
  console.log(redact(JSON.stringify(report, null, 2)));

  if (fatalError || failed > 0) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('Unhandled error:', redact(err instanceof Error ? err.message : String(err)));
  process.exit(1);
});
