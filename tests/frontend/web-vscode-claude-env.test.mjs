import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

const {
  ALLOWED_PREFIXES,
  candidateSources,
  readClaudeEnv,
  resolveClaudeEnv,
  applyClaudeEnv,
  describeClaudeEnv
} = await import('../../plugins/web-vscode/lib/claude-env.js');

const roots = [];
function makeTree(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wvs-claude-env-'));
  roots.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, typeof content === 'string' ? content : JSON.stringify(content), 'utf8');
  }
  return dir;
}

after(() => {
  for (const dir of roots) fs.rmSync(dir, { recursive: true, force: true });
});

const SAMPLE = {
  env: {
    ANTHROPIC_BASE_URL: 'https://gateway.example.com',
    ANTHROPIC_AUTH_TOKEN: 'sk-test-placeholder',
    ANTHROPIC_MODEL: 'stable-code-latest',
    CLAUDE_CODE_CONTEXT_WINDOW: '1000000',
    HOME: '/should/not/leak',
    PATH: '/should/not/leak'
  }
};

test('CLAUDE-ENV-01: 读取 env 块并只保留白名单前缀', () => {
  const dir = makeTree({ '.claude/settings.json': SAMPLE });
  const result = readClaudeEnv(path.join(dir, '.claude/settings.json'));
  assert.ok(result);
  assert.equal(result.env.ANTHROPIC_BASE_URL, 'https://gateway.example.com');
  assert.equal(result.env.ANTHROPIC_AUTH_TOKEN, 'sk-test-placeholder');
  assert.equal(result.env.CLAUDE_CODE_CONTEXT_WINDOW, '1000000');
  assert.equal(result.env.HOME, undefined, 'HOME must never be forwarded');
  assert.equal(result.env.PATH, undefined, 'PATH must never be forwarded');
  assert.deepEqual(result.skipped.sort(), ['HOME', 'PATH']);
});

for (const prefix of ALLOWED_PREFIXES) {
  assert.ok(prefix.length > 0);
}

test('CLAUDE-ENV-02: 文件缺失 / JSON 损坏 / 无 env 均返回 null', () => {
  const dir = makeTree({
    'broken/settings.json': '{ not json',
    'noenv/settings.json': { theme: 'auto' }
  });
  assert.equal(readClaudeEnv(path.join(dir, 'missing.json')), null);
  assert.equal(readClaudeEnv(path.join(dir, 'broken/settings.json')), null);
  assert.equal(readClaudeEnv(path.join(dir, 'noenv/settings.json')), null);
});

test('CLAUDE-ENV-03: 缺少 ANTHROPIC_BASE_URL 视为不可用', () => {
  const dir = makeTree({
    's.json': { env: { ANTHROPIC_AUTH_TOKEN: 'sk-test-placeholder', ANTHROPIC_MODEL: 'm' } }
  });
  assert.equal(readClaudeEnv(path.join(dir, 's.json')), null);
});

test('CLAUDE-ENV-04: 非字符串或空值被忽略', () => {
  const dir = makeTree({
    's.json': { env: { ANTHROPIC_BASE_URL: 'https://gateway.example.com', ANTHROPIC_MODEL: '', ANTHROPIC_PORT: 443 } }
  });
  const result = readClaudeEnv(path.join(dir, 's.json'));
  assert.ok(result);
  assert.equal(result.env.ANTHROPIC_MODEL, undefined);
  assert.equal(result.env.ANTHROPIC_PORT, undefined);
});

test('CLAUDE-ENV-05: 显式源优先，且不再探测默认路径', () => {
  const dir = makeTree({
    'explicit.json': SAMPLE,
    'cloudcli/home/.claude/settings.json': SAMPLE,
    'root/.claude/settings.json': SAMPLE
  });
  const files = candidateSources({
    explicit: path.join(dir, 'explicit.json'),
    volumeDir: path.join(dir, 'web-vscode'),
    home: path.join(dir, 'root')
  });
  assert.deepEqual(files, [path.join(dir, 'explicit.json')]);
});

test('CLAUDE-ENV-06: 默认按 cloudcli 卷 → HOME 顺序探测', () => {
  const dir = makeTree({
    'web-vscode/x': '',
    'cloudcli/home/.claude/settings.json': SAMPLE,
    'root/.claude/settings.json': SAMPLE
  });
  const files = candidateSources({
    explicit: '',
    volumeDir: path.join(dir, 'web-vscode'),
    home: path.join(dir, 'root')
  });
  assert.equal(files.length, 2);
  assert.ok(files[0].includes(`${path.sep}cloudcli${path.sep}`), 'cloudcli volume is probed first');
  assert.equal(files[1], path.join(dir, 'root', '.claude', 'settings.json'));
});

test('CLAUDE-ENV-07: 解析跳过不可用源，返回第一个可用文件', () => {
  const dir = makeTree({
    'web-vscode/x': '',
    'cloudcli/home/.claude/settings.json': { theme: 'auto' },
    'root/.claude/settings.json': SAMPLE
  });
  const resolved = resolveClaudeEnv({
    explicit: '',
    volumeDir: path.join(dir, 'web-vscode'),
    home: path.join(dir, 'root')
  });
  assert.ok(resolved);
  assert.equal(resolved.path, path.join(dir, 'root', '.claude', 'settings.json'));
});

test('CLAUDE-ENV-08: 全部不可用返回 null', () => {
  const dir = makeTree({ 'web-vscode/x': '' });
  assert.equal(resolveClaudeEnv({
    explicit: '',
    volumeDir: path.join(dir, 'web-vscode'),
    home: path.join(dir, 'nope')
  }), null);
});

test('CLAUDE-ENV-09: 合并时不覆盖容器里已显式设置的变量', () => {
  const base = { ANTHROPIC_BASE_URL: 'https://from-container.example.com', PATH: '/usr/bin' };
  const { env, applied, preserved } = applyClaudeEnv(base, {
    ANTHROPIC_BASE_URL: 'https://gateway.example.com',
    ANTHROPIC_AUTH_TOKEN: 'sk-test-placeholder'
  });
  assert.equal(env.ANTHROPIC_BASE_URL, 'https://from-container.example.com');
  assert.equal(env.ANTHROPIC_AUTH_TOKEN, 'sk-test-placeholder');
  assert.equal(env.PATH, '/usr/bin', 'unrelated environment must be untouched');
  assert.deepEqual(applied, ['ANTHROPIC_AUTH_TOKEN']);
  assert.deepEqual(preserved, ['ANTHROPIC_BASE_URL']);
});

test('CLAUDE-ENV-10: 空值不视为「已设置」', () => {
  const { env, applied } = applyClaudeEnv({ ANTHROPIC_MODEL: '' }, { ANTHROPIC_MODEL: 'stable-code-latest' });
  assert.equal(env.ANTHROPIC_MODEL, 'stable-code-latest');
  assert.deepEqual(applied, ['ANTHROPIC_MODEL']);
});

test('CLAUDE-ENV-11: 日志描述只含变量名，绝不含值', () => {
  const text = describeClaudeEnv(['ANTHROPIC_AUTH_TOKEN'], ['ANTHROPIC_BASE_URL']);
  assert.equal(text.includes('sk-'), false, 'token value must never appear in logs');
  assert.equal(text.includes('https://'), false, 'url value must never appear in logs');
  assert.match(text, /injected ANTHROPIC_AUTH_TOKEN/);
  assert.match(text, /kept existing ANTHROPIC_BASE_URL/);
});
