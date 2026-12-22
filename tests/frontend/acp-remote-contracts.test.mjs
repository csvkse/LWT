import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  REPO_ROOT,
  checkEphemeralEnvParity,
  checkIngressAuthContracts,
  checkRedactionContracts,
  runAllChecks,
} from '../../scripts/check-acp-ingress-contracts.mjs';

const CONTRACT_FILES = [
  'src/LinuxWebTool.WebHost/Shared/Middleware/ApiKeyMiddleware.cs',
  'src/LinuxWebTool.WebHost/Features/Plugins/Auth/PluginAuthGatewayEvaluator.cs',
  'src/LinuxWebTool.WebHost/Features/Plugins/Ingress/IngressAuthStrategies.cs',
  'src/LinuxWebTool.WebHost/Features/Plugins/Gateway/PluginOutboundHeaderPolicy.cs',
  'plugins/acp-http/plugin.json',
  'plugins/agents-hub/internal/provider/provider.go',
  'plugins/acp-http/internal/backend/ephemeral.go',
  'plugins/acp-http/internal/mask/mask.go',
];

async function createFixtureRoot(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'acp-contracts-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const rel of CONTRACT_FILES) {
    const dest = path.join(root, rel);
    await mkdir(path.dirname(dest), { recursive: true });
    await cp(path.join(REPO_ROOT, rel), dest, { recursive: true });
  }
  return root;
}

async function replaceInFile(root, rel, search, replacement) {
  const file = path.join(root, rel);
  const content = await readFile(file, 'utf8');
  assert.ok(content.includes(search), `fixture missing expected snippet in ${rel}`);
  await writeFile(file, content.replace(search, replacement), 'utf8');
}

test('正常仓库通过全部 ACP 契约门禁', async () => {
  const results = await runAllChecks(REPO_ROOT);
  for (const r of results) {
    assert.equal(r.ok, true, `${r.name}: ${r.errors.join('; ')}`);
  }
  assert.equal(results.length, 4);

  const ingress = await checkIngressAuthContracts(REPO_ROOT);
  assert.equal(ingress.ok, true);
  const parity = await checkEphemeralEnvParity(REPO_ROOT);
  assert.equal(parity.ok, true);
  const redaction = await checkRedactionContracts(REPO_ROOT);
  assert.equal(redaction.ok, true);
});

test('过宽 lwt_ 前缀回退被抓', async (t) => {
  const root = await createFixtureRoot(t);
  await replaceInFile(
    root,
    'src/LinuxWebTool.WebHost/Shared/Middleware/ApiKeyMiddleware.cs',
    'Bearer lwt_live_',
    'Bearer lwt_',
  );
  const result = await checkIngressAuthContracts(root);
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((e) => /ApiKeyMiddleware\.cs/.test(e) && /lwt_/.test(e)));

  const root2 = await createFixtureRoot(t);
  await replaceInFile(
    root2,
    'src/LinuxWebTool.WebHost/Features/Plugins/Auth/PluginAuthGatewayEvaluator.cs',
    'token.StartsWith("lwt_live_"',
    'token.StartsWith("lwt_"',
  );
  const result2 = await checkIngressAuthContracts(root2);
  assert.equal(result2.ok, false);
  assert.ok(result2.errors.some((e) => /PluginAuthGatewayEvaluator\.cs/.test(e)));
});

test('plugin_bearer 缺少内部密钥阻断被抓', async (t) => {
  const root = await createFixtureRoot(t);
  await replaceInFile(
    root,
    'src/LinuxWebTool.WebHost/Features/Plugins/Gateway/PluginOutboundHeaderPolicy.cs',
    `|| string.Equals(normalizedMode, "plugin_bearer", StringComparison.OrdinalIgnoreCase))`,
    ')',
  );
  const result = await checkIngressAuthContracts(root);
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((e) => /ResolveInternalSecretForIngress/.test(e)));
});

test('ClaudeManagedEnvKeys 漂移被抓', async (t) => {
  const root = await createFixtureRoot(t);
  await replaceInFile(
    root,
    'plugins/acp-http/internal/backend/ephemeral.go',
    '	"CLAUDE_CODE_CONTEXT_WINDOW":    {},\n',
    '',
  );
  const result = await checkEphemeralEnvParity(root);
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((e) => /CLAUDE_CODE_CONTEXT_WINDOW/.test(e)));
});

test('脱敏与内部密钥剔除契约被抓', async (t) => {
  const root = await createFixtureRoot(t);
  const maskPath = path.join(root, 'plugins/acp-http/internal/mask/mask.go');
  const mask = await readFile(maskPath, 'utf8');
  await writeFile(maskPath, mask.replace('lwt_acp_', 'lwt_other_'), 'utf8');
  const result = await checkRedactionContracts(root);
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((e) => /lwt_acp_/.test(e)));

  const ephemeralPath = path.join(root, 'plugins/acp-http/internal/backend/ephemeral.go');
  const ephemeral = await readFile(ephemeralPath, 'utf8');
  await writeFile(ephemeralPath, ephemeral.replace('"LWT_STATE_DIR":', '"LWT_OTHER":'), 'utf8');
  const result2 = await checkRedactionContracts(root);
  assert.equal(result2.ok, false);
  assert.ok(result2.errors.some((e) => /LWT_STATE_DIR/.test(e)));

  assert.ok(existsSync(path.join(root, 'plugins/acp-http/plugin.json')));
  assert.equal(path.basename(fileURLToPath(import.meta.url)), 'acp-remote-contracts.test.mjs');
});
