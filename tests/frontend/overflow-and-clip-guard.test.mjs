import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../..');
const pluginsDir = path.join(repoRoot, 'plugins');
const appDir = path.join(repoRoot, 'src/LinuxWebTool.WebHost/wwwroot/app');
const EXCLUDED_DIRS = new Set(['node_modules', 'dist', 'build', '.cache', '.git']);
const PLUGIN_UI_RE = /(?:^|[\\/])(?:ui|internal[\\/]web)[\\/][^\\/]+\.(?:html|css)$/i;

function walkFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (EXCLUDED_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, out);
    else out.push(full);
  }
  return out;
}

/* ---------- 规则 1：裸 minmax(<N>px, 1fr) 窄屏溢出 ---------- */

export function findBareWideMinmaxIssues(source, fileLabel = '<input>') {
  const issues = [];
  const re = /minmax\(\s*(\d+(?:\.\d+)?)px\s*,\s*1fr\s*\)/g;
  for (const match of source.matchAll(re)) {
    const px = Number(match[1]);
    if (px >= 300) {
      const line = source.slice(0, match.index).split('\n').length;
      issues.push(`${fileLabel}:${line} 出现裸 minmax(${match[1]}px, 1fr)，须写为 minmax(min(100%, ${match[1]}px), 1fr)`);
    }
  }
  return issues;
}

/* ---------- 规则 2：插件 UI 卡片与键值元信息防溢出/断字 ---------- */

function extractRuleBlocks(source) {
  const blocks = [];
  const re = /([^{}]+)\{([^{}]*)\}/g;
  for (const match of source.matchAll(re)) {
    const selectors = match[1].split(',').map((s) => s.trim()).filter(Boolean);
    blocks.push({ selectors, body: match[2] });
  }
  return blocks;
}

function blocksForClass(blocks, className) {
  const clsRe = new RegExp(`^\\.${className.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`);
  return blocks.filter((block) => block.selectors.some((s) => clsRe.test(s)));
}
export function findPluginUiIssues(source, fileLabel = '<input>') {
  const issues = [];
  const blocks = extractRuleBlocks(source);
  for (const cls of ['agent-card', 'provider-card', 'container-card']) {
    for (const block of blocksForClass(blocks, cls)) {
      if (!/\bmin-width\s*:\s*0\b/.test(block.body)) {
        issues.push(`${fileLabel}: .${cls} 缺少 min-width: 0`);
      }
    }
  }
  const wrapGuardRe = /(?:overflow-wrap\s*:\s*(?:anywhere|break-word)|word-break\s*:\s*(?:break-all|break-word)|text-overflow\s*:\s*ellipsis)/;
  for (const cls of ['agent-meta-v', 'path-bar']) {
    for (const block of blocksForClass(blocks, cls)) {
      if (!wrapGuardRe.test(block.body)) {
        issues.push(`${fileLabel}: .${cls} 缺少断字保护`);
      }
    }
  }
  for (const block of blocksForClass(blocks, 'agent-meta-k')) {
    if (!/white-space\s*:\s*nowrap\b/.test(block.body)) {
      issues.push(`${fileLabel}: .agent-meta-k 缺少 white-space: nowrap`);
    }
  }
  return issues;
}

/* ---------- 规则 3：插件侧栏 Flex 列表项 & MCP 预览防撞穿/防剪切 ---------- */

function blocksMatchingSelector(blocks, selectorRe) {
  return blocks.filter((block) => block.selectors.some((s) => selectorRe.test(s)));
}

export function findFlexNavAndMcpOverflowIssues(source, fileLabel = '<input>') {
  const issues = [];
  const blocks = extractRuleBlocks(source);
  const ellipsisOrWrapRe = /(?:text-overflow\s*:\s*ellipsis|overflow-wrap\s*:\s*(?:anywhere|break-word)|word-break\s*:\s*(?:break-all|break-word))/;

  const agentItemBlocks = blocksForClass(blocks, 'agent-item');
  if (agentItemBlocks.length > 0) {
    const mergedItem = agentItemBlocks.map((b) => b.body).join(';');
    if (!/\bmin-width\s*:\s*0\b/.test(mergedItem)) {
      issues.push(`${fileLabel}: .agent-item 缺少 min-width: 0（Flex 侧栏长路径会撑破或覆盖右侧徽章）`);
    }
    if (!/\boverflow\s*:\s*hidden\b/.test(mergedItem)) {
      issues.push(`${fileLabel}: .agent-item 缺少 overflow: hidden`);
    }

    const childWrapBlocks = blocksMatchingSelector(blocks, /^\.agent-item\s*>\s*div$/);
    const mergedChild = childWrapBlocks.map((b) => b.body).join(';');
    if (!/\bmin-width\s*:\s*0\b/.test(mergedChild)) {
      issues.push(`${fileLabel}: .agent-item > div 缺少 min-width: 0（Flex 子容器无法收缩）`);
    }

    for (const sub of ['name', 'meta']) {
      const subBlocks = blocksMatchingSelector(blocks, new RegExp(`^\\.agent-item\\s+\\.${sub}$`));
      if (subBlocks.length === 0) continue;
      const mergedSub = subBlocks.map((b) => b.body).join(';');
      if (!ellipsisOrWrapRe.test(mergedSub)) {
        issues.push(`${fileLabel}: .agent-item .${sub} 缺少省略号截断或断字保护`);
      }
      if (/text-overflow\s*:\s*ellipsis/.test(mergedSub) && !/\boverflow\s*:\s*hidden\b/.test(mergedSub)) {
        issues.push(`${fileLabel}: .agent-item .${sub} 使用了 text-overflow: ellipsis 但缺少 overflow: hidden`);
      }
    }

    const badgeBlocks = blocksMatchingSelector(blocks, /^\.agent-item(?:\s*>\s*\.tag|\s+\.badge-cnt)$/);
    const mergedBadge = badgeBlocks.map((b) => b.body).join(';');
    if (!/\bflex-shrink\s*:\s*0\b/.test(mergedBadge)) {
      issues.push(`${fileLabel}: .agent-item 计数徽章缺少 flex-shrink: 0`);
    }
    if (!/\bwhite-space\s*:\s*nowrap\b/.test(mergedBadge)) {
      issues.push(`${fileLabel}: .agent-item 计数徽章缺少 white-space: nowrap`);
    }
  }

  const mcpPreBlocks = blocksMatchingSelector(blocks, /^\.mcp-preview\s+pre$/);
  if (mcpPreBlocks.length > 0) {
    const mergedPre = mcpPreBlocks.map((b) => b.body).join(';');
    if (!/\boverflow(?:-x)?\s*:\s*auto\b/.test(mergedPre)) {
      issues.push(`${fileLabel}: .mcp-preview pre 缺少 overflow: auto / overflow-x: auto 横向滚动保护`);
    }
  }

  for (const block of blocksForClass(blocks, 'mcp-receipt-card')) {
    if (!/\bmin-width\s*:\s*0\b/.test(block.body)) {
      issues.push(`${fileLabel}: .mcp-receipt-card 缺少 min-width: 0`);
    }
    if (!ellipsisOrWrapRe.test(block.body)) {
      issues.push(`${fileLabel}: .mcp-receipt-card 缺少断字/溢出保护`);
    }
  }

  return issues;
}
export function findTableOverflowIssues(source, fileLabel = '<input>') {
  if (!source.includes('<table')) return [];
  if (/\boverflow-(?:x-)?auto\b/.test(source)) return [];
  return [`${fileLabel}: 包含 <table 但缺少横向滚动护栏（overflow-x-auto / overflow-auto）`];
}

export function findInspectorHeaderIssues(source, fileLabel = '<input>') {
  const issues = [];
  const classRe = /class\s*=\s*["']([^"']*)["']/g;
  let foundHeader = false;
  for (const match of source.matchAll(classRe)) {
    const cls = match[1];
    if (!/\bpx-4\b/.test(cls) || !/\bpb-3\b/.test(cls)) continue;
    if (!/\b(?:md:)?pt-\d/.test(cls) && !/\bpt-0\b/.test(cls)) continue;
    foundHeader = true;
    if (/\b(?:md:)?pt-0\b/.test(cls)) {
      issues.push(`${fileLabel}: 抽屉头部使用 pt-0 贴死顶边（"${cls}"）`);
    } else if (!/\b(?:md:)?pt-(?!0\b)\d/.test(cls)) {
      issues.push(`${fileLabel}: 抽屉头部缺少有效 pt- 内边距（"${cls}"）`);
    }
  }
  if (!foundHeader) issues.push(`${fileLabel}: 未找到抽屉头部内边距声明`);
  return issues;
}
export function findSmbTableIssues(source, fileLabel = '<input>') {
  const issues = [];
  const theadMatch = source.match(/<thead\b[^>]*>([\s\S]*?)<\/thead>/i);
  if (!theadMatch) return [`${fileLabel}: 未找到 <thead>`];
  const thCount = (theadMatch[1].match(/<th\b/gi) || []).length;
  if (thCount > 6) issues.push(`${fileLabel}: <thead> 内 <th> 列数 ${thCount} 超过 6`);
  if (!/\bwhitespace-nowrap\b/.test(source)) issues.push(`${fileLabel}: 关键操作区缺少 whitespace-nowrap`);
  return issues;
}

test('FE-OVERFLOW-CLIP-GUARD-01: 插件 UI 宽网格禁止裸 minmax(N>=300px, 1fr)', () => {
  const issues = [];
  for (const file of walkFiles(pluginsDir)) {
    if (!PLUGIN_UI_RE.test(file)) continue;
    const rel = path.relative(repoRoot, file).replace(/\\/g, '/');
    issues.push(...findBareWideMinmaxIssues(fs.readFileSync(file, 'utf8'), rel));
  }
  assert.deepEqual(issues, [], issues.join('\n'));
});

test('FE-OVERFLOW-CLIP-GUARD-02: 插件 UI 卡片与键值元信息具备防溢出/断字保护', () => {
  const issues = [];
  for (const file of walkFiles(pluginsDir)) {
    if (!PLUGIN_UI_RE.test(file)) continue;
    const rel = path.relative(repoRoot, file).replace(/\\/g, '/');
    issues.push(...findPluginUiIssues(fs.readFileSync(file, 'utf8'), rel));
  }
  assert.deepEqual(issues, [], issues.join('\n'));
});
test('FE-OVERFLOW-CLIP-GUARD-03: 主应用视图表格与抽屉防剪切', () => {
  const issues = [];
  const scanRoots = [path.join(appDir, 'views'), path.join(appDir, 'components')];
  const files = [];
  for (const root of scanRoots) {
    if (!fs.existsSync(root)) continue;
    for (const file of walkFiles(root)) {
      if (file.endsWith('.js')) files.push(file);
    }
  }
  for (const file of files) {
    const rel = path.relative(repoRoot, file).replace(/\\/g, '/');
    const source = fs.readFileSync(file, 'utf8');
    issues.push(...findTableOverflowIssues(source, rel));
    if (path.basename(file) === 'PluginInspectorSheet.js') issues.push(...findInspectorHeaderIssues(source, rel));
    if (path.basename(file) === 'SmbMountsView.js') issues.push(...findSmbTableIssues(source, rel));
  }
  assert.deepEqual(issues, [], issues.join('\n'));
});
test('FE-OVERFLOW-CLIP-GUARD-04: 插件侧栏 Flex 列表项与 MCP 预览具备防撞穿/防剪切保护', () => {
  const issues = [];
  for (const file of walkFiles(pluginsDir)) {
    if (!PLUGIN_UI_RE.test(file)) continue;
    const rel = path.relative(repoRoot, file).replace(/\\/g, '/');
    issues.push(...findFlexNavAndMcpOverflowIssues(fs.readFileSync(file, 'utf8'), rel));
  }
  assert.deepEqual(issues, [], issues.join('\n'));
});

test('FE-OVERFLOW-CLIP-GUARD-05: 检查器纯函数正反例自测', () => {
  assert.ok(findBareWideMinmaxIssues('.x { grid-template-columns: repeat(auto-fit, minmax(340px, 1fr)); }').length > 0);
  assert.deepEqual(findBareWideMinmaxIssues('.x { grid-template-columns: repeat(auto-fit, minmax(min(100%, 340px), 1fr)); }'), []);
  assert.deepEqual(findBareWideMinmaxIssues('.x { grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); }'), []);
  assert.ok(findPluginUiIssues('.agent-card { padding: 8px; }').length > 0);
  assert.ok(findPluginUiIssues('.provider-card { padding: 8px; }').length > 0);
  assert.ok(findPluginUiIssues('.container-card { padding: 8px; }').length > 0);
  assert.deepEqual(findPluginUiIssues('.agent-card { min-width: 0; } .provider-card { min-width: 0; } .container-card { min-width: 0; }'), []);
  assert.ok(findPluginUiIssues('.agent-meta-v { color: red; } .path-bar { color: red; }').length >= 2);
  assert.deepEqual(findPluginUiIssues('.agent-meta-v { overflow-wrap: anywhere; } .path-bar { word-break: break-all; } .agent-meta-k { white-space: nowrap; }'), []);
  assert.ok(findPluginUiIssues('.agent-meta-k { color: red; }').length > 0);
  assert.deepEqual(findPluginUiIssues('.agent-meta-k { white-space: nowrap; }'), []);
  assert.ok(findTableOverflowIssues('<template><table></table></template>').length > 0);
  assert.deepEqual(findTableOverflowIssues('<template><div class="overflow-x-auto"><table></table></div></template>'), []);
  assert.deepEqual(findTableOverflowIssues('<template><div class="overflow-auto"><table></table></div></template>'), []);
  assert.ok(findInspectorHeaderIssues('<div class="px-4 pt-0 pb-3"></div>').length > 0);
  assert.deepEqual(findInspectorHeaderIssues('<div class="px-4 pt-1 md:pt-4 pb-3"></div>'), []);
  assert.ok(findSmbTableIssues('<table><thead><tr><th>1</th></tr></thead></table>').length > 0);
  assert.deepEqual(findSmbTableIssues('<table><thead><tr><th>1</th><th>2</th></tr></thead><tbody><td class="whitespace-nowrap">x</td></tbody></table>'), []);
  // 侧栏 Flex 列表项与 MCP 预览正反例
  assert.ok(findFlexNavAndMcpOverflowIssues('.agent-item { display: flex; } .agent-item .meta { font-size: 11px; }').length >= 4);
  assert.deepEqual(
    findFlexNavAndMcpOverflowIssues(`
      .agent-item { display: flex; min-width: 0; overflow: hidden; }
      .agent-item > div { flex: 1; min-width: 0; overflow: hidden; }
      .agent-item > .tag, .agent-item .badge-cnt { flex-shrink: 0; white-space: nowrap; }
      .agent-item .name { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      .agent-item .meta { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      .mcp-preview pre { overflow: auto; }
      .mcp-receipt-card { min-width: 0; overflow-wrap: anywhere; }
    `),
    [],
  );
  assert.ok(findFlexNavAndMcpOverflowIssues('.mcp-preview pre { white-space: pre; } .mcp-receipt-card { padding: 8px; }').length >= 3);
});
