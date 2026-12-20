#!/usr/bin/env node
/**
 * 跨平台插件安全与质量静态门禁（Plugin Security & Quality Gate）。
 *
 * 根治拦截以下已在实战审计中出现的同类问题：
 *  - PLG-GATE-01: 长度绕过鉴权（len(token) >= 16）或未先校验 X-LWT-Internal-Secret 就信任 X-LWT-Auth-Type
 *  - PLG-GATE-02: 生产 Go http.Server 缺失 ReadHeaderTimeout 或裸调 http.ListenAndServe
 *  - PLG-GATE-03: json.NewDecoder(r.Body) 未套用 http.MaxBytesReader / io.LimitReader
 *  - PLG-GATE-04: 常驻/守护类 plugin.json 默认监听端口冲突（含 extraPorts）
 *  - PLG-GATE-05: 生产 Go 控制面 http.Server 硬编码绑定全网卡 (:port / 0.0.0.0:port)
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PLUGINS_ROOT = path.join(REPO_ROOT, 'plugins');

export function scanGoPluginSource(relPath, content) {
  const issues = [];
  const norm = relPath.replace(/\\/g, '/');
  if (norm.endsWith('_test.go') || norm.includes('/testkit/') || norm.endsWith('/selftest.go')) {
    return issues;
  }

  // PLG-GATE-01a: length-based auth bypass (e.g. len(tokenQuery) >= 16)
  for (const m of content.matchAll(/len\(\s*([A-Za-z_][A-Za-z0-9_.]*)\s*\)\s*>=\s*(\d+)/g)) {
    const ident = m[1];
    const threshold = Number(m[2]);
    if (threshold >= 8 && /(token|secret|auth|bearer|apikey|password)/i.test(ident) && !/(secrets|keys|tokens|passwords)$/i.test(ident)) {
      issues.push({ rule: 'PLG-GATE-01', file: norm, message: `禁止使用长度判断作为鉴权放行条件: ${m[0]}` });
    }
  }

  // PLG-GATE-01b: trusting X-LWT-Auth-Type without mandatory ConstantTimeCompare on X-LWT-Internal-Secret
  if (/X-LWT-Auth-Type/.test(content) && /AdminSession/.test(content)) {
    const bypassPattern = /authType\s*!=\s*"AdminSession"\s*&&\s*subtle\.ConstantTimeCompare|else\s+if\s+r\.Header\.Get\("X-LWT-Auth-Type"\)\s*==\s*"AdminSession"/;
    const hasSecretGuard = /X-LWT-Internal-Secret/.test(content) && /subtle\.ConstantTimeCompare/.test(content);
    if (bypassPattern.test(content) || !hasSecretGuard) {
      issues.push({ rule: 'PLG-GATE-01', file: norm, message: '禁止在未先恒定时间校验 X-LWT-Internal-Secret 的前提下信任 X-LWT-Auth-Type: AdminSession' });
    }
  }

  // PLG-GATE-02: http.Server missing ReadHeaderTimeout / bare ListenAndServe
  if (/&http\.Server\{/.test(content)) {
    const serverBlocks = content.split(/&http\.Server\{/).slice(1);
    for (const tail of serverBlocks) {
      const end = tail.indexOf('\n\t}');
      const block = end >= 0 ? tail.slice(0, end) : tail.slice(0, 400);
      if (!/ReadHeaderTimeout\s*:/.test(block)) {
        issues.push({ rule: 'PLG-GATE-02', file: norm, message: 'http.Server 必须配置 ReadHeaderTimeout（建议 5s~15s）' });
      }
      // PLG-GATE-05: wildcard listen addr on control-plane server
      if (/Addr\s*:\s*fmt\.Sprintf\(\s*"(?:0\.0\.0\.0)?:%d"/.test(block)) {
        issues.push({ rule: 'PLG-GATE-05', file: norm, message: 'http.Server 控制面应绑定回环地址 127.0.0.1:%d，避免全网卡暴露' });
      }
    }
    if (/serverAddr\s*:=\s*fmt\.Sprintf\(\s*"(?:0\.0\.0\.0)?:%d"/.test(content)) {
      issues.push({ rule: 'PLG-GATE-05', file: norm, message: 'serverAddr 应绑定回环地址 127.0.0.1:%d，避免全网卡暴露' });
    }
  }
  if (/\bhttp\.ListenAndServe\(/.test(content)) {
    issues.push({ rule: 'PLG-GATE-02', file: norm, message: '禁止裸调 http.ListenAndServe（缺少超时保护）' });
  }

  // PLG-GATE-03: unbounded json.NewDecoder(r.Body) (per-occurrence with preceding 5-line lookback)
  const lines = content.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    if (/json\.NewDecoder\(\s*r\.Body\s*\)/.test(lines[i])) {
      const ctxWindow = lines.slice(Math.max(0, i - 5), i + 1).join('\n');
      if (!/MaxBytesReader|LimitReader/.test(ctxWindow)) {
        issues.push({ rule: 'PLG-GATE-03', file: norm, message: `第 ${i + 1} 行 json.NewDecoder(r.Body) 必须通过 http.MaxBytesReader 或 io.LimitReader 限制请求体大小` });
      }
    }
  }

  // PLG-GATE-06: structural-only unverified JWT check (e.g. strings.Count(v, ".") == 2 && len(v) > 40)
  if (/func\s+isJWT\s*\(/.test(content) || /strings\.Count\(\s*[A-Za-z_][A-Za-z0-9_]*\s*,\s*"\."\s*\)\s*==\s*2\s*&&\s*len\(/.test(content)) {
    issues.push({ rule: 'PLG-GATE-06', file: norm, message: '禁止仅凭格式长度做未验签 JWT 鉴权放行；请改用恒定时间校验 X-LWT-Internal-Secret' });
  }

  return issues;
}

export function scanManifestPortConflicts(manifests) {
  const issues = [];
  const ownersByPort = new Map();
  for (const m of manifests) {
    if (!m || !m.id) continue;
    const profile = String(m.profile || '').toLowerCase();
    // OneShot CLI 控制器共享外部宿主服务端口（如 Caddy Admin API 2019）不视作插件监听端口冲突
    if (profile === 'oneshot') continue;
    const net = m.network || {};
    if (net.port) {
      const list = ownersByPort.get(net.port) || [];
      list.push(m.id);
      ownersByPort.set(net.port, list);
    }
    for (const ep of (Array.isArray(net.extraPorts) ? net.extraPorts : [])) {
      const port = typeof ep === 'object' ? ep?.port : ep;
      if (!port) continue;
      const list = ownersByPort.get(port) || [];
      list.push(`${m.id}(extra)`);
      ownersByPort.set(port, list);
    }
  }
  for (const [port, owners] of [...ownersByPort.entries()].sort((a, b) => a[0] - b[0])) {
    if (owners.length > 1) {
      issues.push({
        rule: 'PLG-GATE-04',
        file: 'plugins/*/plugin.json',
        message: `默认端口 ${port} 冲突: ${owners.join(', ')}`,
      });
    }
  }
  return issues;
}

function walkGoFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === 'vendor') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkGoFiles(full, out);
    else if (entry.isFile() && entry.name.endsWith('.go')) out.push(full);
  }
  return out;
}

export function runAllChecks(pluginsRoot = PLUGINS_ROOT) {
  const issues = [];
  const manifests = [];
  const goFiles = walkGoFiles(pluginsRoot);
  for (const gf of goFiles) {
    const rel = path.relative(path.dirname(pluginsRoot), gf);
    issues.push(...scanGoPluginSource(rel, fs.readFileSync(gf, 'utf8')));
  }
  for (const entry of fs.readdirSync(pluginsRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const mp = path.join(pluginsRoot, entry.name, 'plugin.json');
    if (!fs.existsSync(mp)) continue;
    try {
      manifests.push(JSON.parse(fs.readFileSync(mp, 'utf8')));
    } catch (err) {
      issues.push({ rule: 'PLG-GATE-04', file: path.relative(path.dirname(pluginsRoot), mp), message: `plugin.json 解析失败: ${err.message}` });
    }
  }
  issues.push(...scanManifestPortConflicts(manifests));
  return { issues, scannedGoFiles: goFiles.length, scannedManifests: manifests.length };
}

export function scanPluginBinaryFreshness(pluginsRoot = PLUGINS_ROOT) {
  const warnings = [];
  for (const entry of fs.readdirSync(pluginsRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(pluginsRoot, entry.name);
    const goMod = path.join(dir, 'go.mod');
    const binPath = path.join(dir, entry.name);
    if (!fs.existsSync(goMod) || !fs.existsSync(binPath)) continue;
    const binMtime = fs.statSync(binPath).mtimeMs;
    const goFiles = walkGoFiles(dir).filter((f) => !f.endsWith('_test.go'));
    let newestGo = null;
    for (const gf of goFiles) {
      const mt = fs.statSync(gf).mtimeMs;
      if (mt > binMtime + 1000 && (!newestGo || mt > newestGo.mt)) {
        newestGo = { file: path.relative(path.dirname(pluginsRoot), gf).replace(/\\/g, '/'), mt };
      }
    }
    if (newestGo) {
      warnings.push({
        rule: 'PLG-BIN-STALE',
        file: newestGo.file,
        message: `源码晚于预编二进制 plugins/${entry.name}/${entry.name}，热更新时请加 --build 重编`,
      });
    }
  }
  return warnings;
}

function main() {
  const strictFreshness = process.argv.includes('--strict-freshness');
  const { issues, scannedGoFiles, scannedManifests } = runAllChecks();
  const freshnessWarnings = scanPluginBinaryFreshness();
  if (freshnessWarnings.length > 0) {
    const logger = strictFreshness ? console.error : console.warn;
    logger(`⚠️  [Plugin Gate] 检测到 ${freshnessWarnings.length} 个插件源码晚于预编二进制：`);
    for (const w of freshnessWarnings) {
      logger(`  [${w.rule}] ${w.file}: ${w.message}`);
    }
    if (strictFreshness) {
      process.exit(1);
    }
  }
  if (issues.length > 0) {
    console.error(`❌ [Plugin Gate] 发现 ${issues.length} 项违规：`);
    for (const iss of issues) {
      console.error(`  [${iss.rule}] ${iss.file}: ${iss.message}`);
    }
    process.exit(1);
  }
  console.log(`✅ [Plugin Gate] 验证通过（扫描 ${scannedGoFiles} 个 Go 文件 / ${scannedManifests} 份 plugin.json，0 项违规）`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
