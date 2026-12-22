import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const appDir = path.resolve(__dirname, '../../src/LinuxWebTool.WebHost/wwwroot/app');
const clientFile = path.normalize(path.join(appDir, 'api', 'client.js'));
const VERBS = 'get|post|put|delete|patch|head|options';

function walk(dir, files = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'vendor' || entry.name === 'node_modules') continue;
      walk(full, files);
    } else if (entry.name.endsWith('.js')) {
      files.push(full);
    }
  }
  return files;
}

function maskJsComments(source) {
  let out = '';
  let quote = null;
  for (let i = 0; i < source.length; i++) {
    const ch = source[i];
    const next = source[i + 1];
    if (quote) {
      out += ch;
      if (ch === '\\') {
        out += next ?? '';
        i++;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '\'' || ch === '"' || ch === '`') {
      quote = ch;
      out += ch;
      continue;
    }
    if (ch === '/' && next === '/') {
      const end = source.indexOf('\n', i);
      const stop = end === -1 ? source.length : end;
      out += ' '.repeat(stop - i);
      i = stop - 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      const end = source.indexOf('*/', i + 2);
      const stop = end === -1 ? source.length : end + 2;
      out += source.slice(i, stop).replace(/[^\n]/g, ' ');
      i = stop - 1;
      continue;
    }
    out += ch;
  }
  return out;
}

function detectApiClientShapeViolations(content, file) {
  const violations = [];
  const aliases = new Map();

  const namedImports = content.matchAll(/import\s*\{([^{};]*?)\}\s*from\s*["']([^"']+)["']/g);
  for (const [, namesBlock, spec] of namedImports) {
    const target = path.normalize(path.join(path.dirname(file), spec));
    if (target !== clientFile) continue;
    for (let rawName of namesBlock.split(',')) {
      rawName = rawName.trim();
      if (!rawName) continue;
      const parts = rawName.split(/\s+as\s+/);
      const importedName = parts[0].trim();
      const alias = (parts[1] || importedName).trim();
      if (importedName && alias) aliases.set(alias, importedName);
    }
  }
  const namespaceImports = content.matchAll(/import\s*\*\s*as\s+([A-Za-z_$][\w$]*)\s+from\s*["']([^"']+)["']/g);
  for (const [, alias, spec] of namespaceImports) {
    const target = path.normalize(path.join(path.dirname(file), spec));
    if (target === clientFile && alias) aliases.set(alias, '*');
  }

  const masked = maskJsComments(content);
  for (const [alias, importedName] of aliases) {
    const escAlias = alias.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

    const dotRe = new RegExp(`\\b${escAlias}\\s*\\.\\s*(${VERBS})\\s*\\(`, 'g');
    for (const m of masked.matchAll(dotRe)) {
      const line = content.slice(0, m.index).split('\n').length;
      violations.push({ kind: 'dot', alias, member: m[1], importedName, line, index: m.index });
    }

    const bracketRe = new RegExp(`\\b${escAlias}\\s*\\[\\s*['"\`](${VERBS})['"\`]\\s*\\]`, 'g');
    for (const m of masked.matchAll(bracketRe)) {
      const line = content.slice(0, m.index).split('\n').length;
      violations.push({ kind: 'bracket', alias, member: m[1], importedName, line, index: m.index });
    }

    const destructureRe = new RegExp(`\\b(?:const|let|var)\\s*\\{([^}]*)\\}\\s*=\\s*${escAlias}\\b`, 'g');
    for (const m of masked.matchAll(destructureRe)) {
      const verb = m[1].match(new RegExp(`\\b(${VERBS})\\b`));
      if (!verb) continue;
      const line = content.slice(0, m.index).split('\n').length;
      violations.push({ kind: 'destructure', alias, member: verb[1], importedName, line, index: m.index });
    }
  }
  return violations;
}

test('API-CLIENT-SHAPE-01: 当前仓库业务代码 0 处 http.<verb> / 方括号 / 解构误用', () => {
  const files = walk(appDir);
  assert.ok(files.length >= 40, `预期扫描到至少 40 个前端 JS 文件，实际 ${files.length}`);

  const violations = [];
  for (const file of files) {
    if (path.normalize(file) === clientFile) continue;
    const content = fs.readFileSync(file, 'utf8');
    for (const v of detectApiClientShapeViolations(content, file)) {
      violations.push(`${path.relative(appDir, file).replace(/\\/g, '/')}:${v.line} ${v.alias}.${v.member}`);
    }
  }
  assert.deepEqual(violations, [], `发现 API 客户端调用形状违规:\n${violations.join('\n')}`);
});

test('API-CLIENT-SHAPE-02: 门禁拦截 http.get / http.post 及方括号访问', () => {
  const sampleFile = path.join(appDir, 'components', '__sample_dot__.js');
  const sample = `
    import { http } from '../api/client.js';
    export async function load() {
      const a = await http.get('/api/Nodes');
      const b = await http.post('/api/Nodes', { name: 'x' });
      const c = await http['put']('/api/Nodes/1');
      const d = await http['delete']('/api/Nodes/1');
      return [a, b, c, d];
    }
  `;
  const violations = detectApiClientShapeViolations(sample, sampleFile);
  const found = violations.map((v) => `${v.kind}:${v.member}`).sort();
  assert.deepEqual(found, ['bracket:delete', 'bracket:put', 'dot:get', 'dot:post']);
});

test('API-CLIENT-SHAPE-03: 门禁识别别名导入（import { http as req }）与解构访问', () => {
  const sampleFile = path.join(appDir, 'components', '__sample_alias__.js');
  const sample = `
    import { http as req } from '../api/client.js';
    const { get } = req;
    const { post: doPost } = req;
    export async function run() {
      await req.get('/api/Nodes');
      await req.post('/api/Nodes');
      await req['patch']('/api/Nodes/1');
      return { get, doPost };
    }
  `;
  const violations = detectApiClientShapeViolations(sample, sampleFile);
  const kinds = violations.map((v) => `${v.kind}:${v.alias}:${v.member}`).sort();
  assert.ok(kinds.includes('dot:req:get'), `应拦截别名 req.get，实际: ${kinds.join(', ')}`);
  assert.ok(kinds.includes('dot:req:post'), `应拦截别名 req.post，实际: ${kinds.join(', ')}`);
  assert.ok(kinds.includes('bracket:req:patch'), `应拦截别名 req['patch']，实际: ${kinds.join(', ')}`);
  assert.ok(kinds.some((k) => k.startsWith('destructure:req:get')), `应拦截解构 { get } = req，实际: ${kinds.join(', ')}`);
  assert.ok(kinds.some((k) => k.startsWith('destructure:req:post')), `应拦截解构 { post: doPost } = req，实际: ${kinds.join(', ')}`);
});

test('API-CLIENT-SHAPE-04: 合法调用 http(url, { method, body }) / httpGet / httpPost 与注释不误报', () => {
  const sampleFile = path.join(appDir, 'components', '__sample_ok__.js');
  const sample = `
    import { http, httpGet, httpPost } from '../api/client.js';
    // 旧写法 http.get('/api/legacy') 已废弃，仅作注释示例
    /* http.post('/api/legacy') */
    export async function ok() {
      const a = await http('/api/Nodes', { method: 'POST', body: { name: 'x' } });
      const b = await httpGet('/api/Nodes');
      const c = await httpPost('/api/Nodes', { name: 'y' });
      return { a, b, c };
    }
  `;
  const violations = detectApiClientShapeViolations(sample, sampleFile);
  assert.deepEqual(violations, []);
});

test('API-CLIENT-SHAPE-05: 不相关模块的 get/post 成员访问不误报', () => {
  const sampleFile = path.join(appDir, 'components', '__sample_other__.js');
  const sample = `
    import { readUiStorage } from '../api/client.js';
    export function use(cache) {
      return { a: cache.get('k'), b: cache.post('x'), c: readUiStorage('k') };
    }
  `;
  const violations = detectApiClientShapeViolations(sample, sampleFile);
  // readUiStorage 虽为 client 导出，但不会以 cache 别名访问；readUiStorage('k') 是函数调用
  assert.deepEqual(violations, []);
});

function loadGateHelpers() {
  const gateSrc = fs.readFileSync(path.resolve(appDir, '..', 'frontend-gate.cjs'), 'utf8');
  const findCallEndMatch = gateSrc.match(/function findCallEnd\([\s\S]*?\n\}/);
  const parseMatch = gateSrc.match(/function parseTemplateElements\([\s\S]*?\n\}/);
  const boundMatch = gateSrc.match(/function isElementBoundByAncestor\([\s\S]*?\n\}/);
  const catchMatch = gateSrc.match(/function findClientCatchAntiPatterns\([\s\S]*?\n\}/);
  assert.ok(findCallEndMatch && parseMatch && boundMatch && catchMatch, 'frontend-gate.cjs 应包含全部契约判定辅助函数');
  return new Function(
    `${findCallEndMatch[0]}\n${parseMatch[0]}\n${boundMatch[0]}\n${catchMatch[0]}\nreturn { parseTemplateElements, isElementBoundByAncestor, findClientCatchAntiPatterns };`
  )();
}

test('API-CLIENT-SHAPE-06: 拦截非拒绝型 http(...).catch(业务兜底)，豁免 noop/null 守卫', () => {
  const { findClientCatchAntiPatterns } = loadGateHelpers();
  const bad = `const res = await http('/api/Nodes/1/snapshots', { method: 'GET' }).catch(() => []);`;
  const goodNoop = `await http('/api/ping').catch(() => {});`;
  const goodNull = `await http('/api/ping').catch(() => null);`;
  const goodOk = `const res = await http('/api/Nodes', { method: 'GET' }); if (!res.ok) return [];`;
  assert.equal(findClientCatchAntiPatterns(bad, 'http').length, 1);
  assert.equal(findClientCatchAntiPatterns(goodNoop, 'http').length, 0);
  assert.equal(findClientCatchAntiPatterns(goodNull, 'http').length, 0);
  assert.equal(findClientCatchAntiPatterns(goodOk, 'http').length, 0);
});

test('CONTAINER-HEIGHT-ANCESTOR-01: 兄弟 max-h-* 容器不得掩盖无界 v-for 列表', () => {
  const { parseTemplateElements, isElementBoundByAncestor } = loadGateHelpers();
  const unboundedTpl = `
    <div class="panel">
      <div class="max-h-40 overflow-y-auto"><div v-for="d in domains" :key="d.id">{{ d.id }}</div></div>
      <div>
        <span>冲突裁决</span>
        <div v-for="item in conflictItems" :key="item.id">{{ item.id }}</div>
      </div>
    </div>`;
  const boundedTpl = `
    <div class="panel">
      <div class="max-h-72 overflow-y-auto pr-1">
        <div v-for="item in conflictItems" :key="item.id">{{ item.id }}</div>
      </div>
    </div>`;
  const elsBad = parseTemplateElements(unboundedTpl);
  const conflictBad = elsBad.find((e) => e.attrs.includes('conflictItems'));
  const domainGood = elsBad.find((e) => e.attrs.includes('domains'));
  assert.equal(isElementBoundByAncestor(domainGood), true);
  assert.equal(isElementBoundByAncestor(conflictBad), false);

  const elsOk = parseTemplateElements(boundedTpl);
  const conflictOk = elsOk.find((e) => e.attrs.includes('conflictItems'));
  assert.equal(isElementBoundByAncestor(conflictOk), true);
});
