#!/usr/bin/env node
// ACP remote-agent ingress / ephemeral env / redaction static contract gate.
// Pure Node ESM, zero external dependencies.

import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(SCRIPT_DIR, '..');

async function readText(root, relPath) {
  const full = path.join(root, relPath);
  return readFile(full, 'utf8');
}

function extractBlockAt(source, openIndex) {
  if (openIndex < 0) return null;
  let depth = 0;
  for (let i = openIndex; i < source.length; i += 1) {
    if (source[i] === '{') depth += 1;
    else if (source[i] === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(openIndex, i + 1);
    }
  }
  return null;
}

function hasBroadLwtPrefix(source) {
  const broadPatterns = [
    /Bearer\s+lwt_(?!live_)/i,
    /StartsWith\(\s*"lwt_"\s*(?:,|\))/,
  ];
  return broadPatterns.some((re) => re.test(source));
}

function parseGoStringSlice(source) {
  const items = [];
  const re = /"((?:[^"\\]|\\.)*)"/g;
  let m;
  while ((m = re.exec(source)) !== null) {
    items.push(m[1]);
  }
  return items;
}

function parseGoStringSet(source) {
  const keys = new Set();
  const re = /"((?:[^"\\]|\\.)*)"\s*:\s*\{\s*\}/g;
  let m;
  while ((m = re.exec(source)) !== null) {
    keys.add(m[1]);
  }
  return keys;
}

export async function checkIngressAuthContracts(root = REPO_ROOT) {
  const errors = [];

  const apiKeyRel = 'src/LinuxWebTool.WebHost/Shared/Middleware/ApiKeyMiddleware.cs';
  const evaluatorRel = 'src/LinuxWebTool.WebHost/Features/Plugins/Auth/PluginAuthGatewayEvaluator.cs';
  const strategiesRel = 'src/LinuxWebTool.WebHost/Features/Plugins/Ingress/IngressAuthStrategies.cs';
  const headerPolicyRel = 'src/LinuxWebTool.WebHost/Features/Plugins/Gateway/PluginOutboundHeaderPolicy.cs';
  const pluginJsonRel = 'plugins/acp-http/plugin.json';

  const apiKeySource = await readText(root, apiKeyRel);
  if (!apiKeySource.includes('lwt_live_')) {
    errors.push(`${apiKeyRel}: 缺少精确令牌前缀 lwt_live_`);
  }
  if (hasBroadLwtPrefix(apiKeySource)) {
    errors.push(`${apiKeyRel}: 存在过宽的 lwt_ 前缀回退匹配`);
  }

  const evaluatorSource = await readText(root, evaluatorRel);
  if (!/token\.StartsWith\(\s*"lwt_live_"/.test(evaluatorSource)) {
    errors.push(`${evaluatorRel}: 缺少 token.StartsWith("lwt_live_") 精确匹配`);
  }
  if (hasBroadLwtPrefix(evaluatorSource)) {
    errors.push(`${evaluatorRel}: 存在过宽的 lwt_ 前缀回退匹配`);
  }

  const strategiesSource = await readText(root, strategiesRel);
  const hasStrategyClass = /class\s+PluginBearerAuthStrategy\b/.test(strategiesSource);
  const handlesPluginBearer = /authMode\s*,\s*"plugin_bearer"/.test(strategiesSource);
  const registered = /new\s+PluginBearerAuthStrategy\s*\(/.test(strategiesSource);
  if (!hasStrategyClass || !handlesPluginBearer || !registered) {
    errors.push(`${strategiesRel}: 未正确注册 PluginBearerAuthStrategy (plugin_bearer)`);
  }

  const headerPolicySource = await readText(root, headerPolicyRel);
  const methodStart = headerPolicySource.indexOf('ResolveInternalSecretForIngress');
  if (methodStart < 0) {
    errors.push(`${headerPolicyRel}: 缺少 ResolveInternalSecretForIngress`);
  } else {
    const body = extractBlockAt(headerPolicySource, headerPolicySource.indexOf('{', methodStart)) ?? '';
    const blocksNone = /"none"/i.test(body);
    const blocksPluginBearer = /"plugin_bearer"/i.test(body);
    const rejectsByReturnNull = /return\s+null\s*;/.test(body);
    if (!blocksNone || !blocksPluginBearer || !rejectsByReturnNull) {
      errors.push(`${headerPolicyRel}: ResolveInternalSecretForIngress 未对 none 与 plugin_bearer 拒绝注入内部密钥`);
    }
  }

  const pluginJson = JSON.parse(await readText(root, pluginJsonRel));
  const routes = pluginJson?.ingress?.routes ?? [];
  const acpRoute = routes.find((r) => r?.match?.path === '/acp');
  if (!acpRoute) {
    errors.push(`${pluginJsonRel}: 缺少 /acp 路由`);
  } else if (String(acpRoute?.security?.auth ?? '').toLowerCase() !== 'plugin_bearer') {
    errors.push(`${pluginJsonRel}: /acp 路由 security.auth 必须为 plugin_bearer`);
  }

  return { name: 'ingress-auth-contracts', ok: errors.length === 0, errors };
}

export function extractClaudeManagedEnvKeys(providerSource) {
  const match = /ClaudeManagedEnvKeys\s*=\s*\[\]string\s*\{/.exec(providerSource);
  if (!match) return null;
  const openIndex = match.index + match[0].length - 1;
  const block = extractBlockAt(providerSource, openIndex);
  if (!block) return null;
  return parseGoStringSlice(block);
}

export function extractEphemeralEnvWhitelist(ephemeralSource) {
  const match = /EphemeralEnvWhitelist\s*=\s*map\[string\]struct\{\}\s*\{/.exec(ephemeralSource);
  if (!match) return null;
  const openIndex = match.index + match[0].length - 1;
  const block = extractBlockAt(ephemeralSource, openIndex);
  if (!block) return null;
  return parseGoStringSet(block);
}

export async function checkEphemeralEnvParity(root = REPO_ROOT) {
  const errors = [];
  const providerRel = 'plugins/agents-hub/internal/provider/provider.go';
  const ephemeralRel = 'plugins/acp-http/internal/backend/ephemeral.go';

  const providerSource = await readText(root, providerRel);
  const ephemeralSource = await readText(root, ephemeralRel);

  const managedKeys = extractClaudeManagedEnvKeys(providerSource);
  if (!managedKeys || managedKeys.length === 0) {
    errors.push(`${providerRel}: 无法解析 ClaudeManagedEnvKeys 数组`);
  }
  const whitelist = extractEphemeralEnvWhitelist(ephemeralSource);
  if (!whitelist || whitelist.size === 0) {
    errors.push(`${ephemeralRel}: 无法解析 EphemeralEnvWhitelist 键集合`);
  }

  if (managedKeys && whitelist) {
    const missing = managedKeys.filter((k) => !whitelist.has(k));
    if (missing.length > 0) {
      errors.push(`${ephemeralRel}: EphemeralEnvWhitelist 缺少 ClaudeManagedEnvKeys 键: ${missing.join(', ')}`);
    }
  }

  return { name: 'ephemeral-env-parity', ok: errors.length === 0, errors };
}

export async function checkRedactionContracts(root = REPO_ROOT) {
  const errors = [];
  const maskRel = 'plugins/acp-http/internal/mask/mask.go';
  const ephemeralRel = 'plugins/acp-http/internal/backend/ephemeral.go';

  const maskSource = await readText(root, maskRel);
  if (!/regexp\.MustCompile\([^)]*sk-ant-/.test(maskSource)) {
    errors.push(`${maskRel}: 缺少 sk-ant- 脱敏正则`);
  }
  if (!/regexp\.MustCompile\([^)]*lwt_acp_/.test(maskSource)) {
    errors.push(`${maskRel}: 缺少 lwt_acp_ 脱敏正则`);
  }

  const ephemeralSource = await readText(root, ephemeralRel);
  const internalMatch = /ephemeralInternalEnvKeys\s*=\s*map\[string\]struct\{\}\s*\{/.exec(ephemeralSource);
  if (!internalMatch) {
    errors.push(`${ephemeralRel}: 缺少 ephemeralInternalEnvKeys`);
  } else {
    const block = extractBlockAt(ephemeralSource, internalMatch.index + internalMatch[0].length - 1) ?? '';
    const required = ['LWT_INTERNAL_SECRET', 'LWT_ACP_TOKEN', 'LWT_STATE_DIR'];
    const missing = required.filter((k) => !block.includes(`"${k}"`));
    if (missing.length > 0) {
      errors.push(`${ephemeralRel}: ephemeralInternalEnvKeys 缺少剔除键: ${missing.join(', ')}`);
    }
  }

  if (!ephemeralSource.includes('.credentials.json')) {
    errors.push(`${ephemeralRel}: 缺少 .credentials.json 拒绝逻辑`);
  }
  if (!ephemeralSource.includes('refresh_token')) {
    errors.push(`${ephemeralRel}: 缺少 refresh_token 拒绝逻辑`);
  }

  return { name: 'redaction-contracts', ok: errors.length === 0, errors };
}

export async function checkCredentialModeContracts(root = REPO_ROOT) {
  const errors = [];
  const serverRel = 'plugins/acp-http/internal/server/server.go';
  const modelRel = 'plugins/acp-http/internal/model/types.go';
  const rpRel = 'plugins/acp-http/internal/backend/remote_profile.go';

  const serverSource = await readText(root, serverRel);
  for (const mode of ['"ephemeral"', '"remote-default"', '"remote-profile"']) {
    if (!serverSource.includes(mode)) {
      errors.push(`${serverRel}: 缺少 credentialMode 分支 ${mode}`);
    }
  }
  if (!serverSource.includes('cannot be combined with')) {
    errors.push(`${serverRel}: 缺少三态互斥校验`);
  }
  if (!serverSource.includes('RemoteProfile: remoteProfileName')) {
    errors.push(`${serverRel}: 审计记录缺少 RemoteProfile 字段透传`);
  }

  const modelSource = await readText(root, modelRel);
  if (!/RemoteProfile\s+string\s+`json:"remoteProfile,omitempty"`/.test(modelSource)) {
    errors.push(`${modelRel}: AuditEvent 缺少 RemoteProfile json 标签`);
  }

  const rpSource = await readText(root, rpRel);
  if (!rpSource.includes('validRemoteProfileID') || !rpSource.includes('ErrCodeRemoteProfileNotFound')) {
    errors.push(`${rpRel}: 缺少 remoteProfile ID 校验或未找到错误码`);
  }

  return { name: 'credential-mode-contracts', ok: errors.length === 0, errors };
}

export async function runAllChecks(root = REPO_ROOT) {
  const results = [];
  for (const check of [checkIngressAuthContracts, checkEphemeralEnvParity, checkRedactionContracts, checkCredentialModeContracts]) {
    try {
      results.push(await check(root));
    } catch (err) {
      results.push({ name: check.name, ok: false, errors: [err?.message ?? String(err)] });
    }
  }
  return results;
}

async function main() {
  const args = process.argv.slice(2);
  const jsonMode = args.includes('--json');
  const results = await runAllChecks(REPO_ROOT);
  const allOk = results.every((r) => r.ok);

  if (jsonMode) {
    console.log(JSON.stringify({ ok: allOk, results }, null, 2));
  } else {
    for (const r of results) {
      console.log(`${r.ok ? 'PASS' : 'FAIL'} ${r.name}`);
      for (const e of r.errors) {
        console.log(`  - ${e}`);
      }
    }
    console.log(allOk ? 'ALL ACP CONTRACT CHECKS PASSED' : 'ACP CONTRACT CHECKS FAILED');
  }
  process.exit(allOk ? 0 : 1);
}

const invokedDirectly =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (invokedDirectly) {
  await main();
}
