import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const VIEWS = path.join(ROOT, 'src', 'LinuxWebTool.WebHost', 'wwwroot', 'app', 'views');
const COMPONENTS = path.join(ROOT, 'src', 'LinuxWebTool.WebHost', 'wwwroot', 'app', 'components');
const GATE = path.join(ROOT, 'src', 'LinuxWebTool.WebHost', 'wwwroot', 'frontend-gate.cjs');

function readView(name) {
  return fs.readFileSync(path.join(VIEWS, name), 'utf8');
}

function walkJs(dir, list = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkJs(full, list);
    else if (entry.name.endsWith('.js')) list.push(full);
  }
  return list;
}

test('frontend-gate 声明两条移动端门禁规则与精准豁免', () => {
  const gate = fs.readFileSync(GATE, 'utf8');
  assert.match(gate, /FE-MOBILE-TOOLBAR-COLLAPSE/);
  assert.match(gate, /FE-MOBILE-NO-HSCROLL-TABLE/);
  assert.match(gate, /MOBILE_TOOLBAR_EXEMPT/);
  assert.match(gate, /views\/DashboardView\.js/);
  assert.match(gate, /views\/SystemStatusView\.js/);
  assert.match(gate, /!rel\.startsWith\('views\/'\) && !rel\.startsWith\('components\/'\)/);
});

test('所有宽表格（min-w >= 24rem）均有桌面隐藏 + 移动端卡片/列表降级（含 components 子组件）', () => {
  const files = [
    ...fs.readdirSync(VIEWS).filter((f) => f.endsWith('.js')).map((f) => path.join(VIEWS, f)),
    ...walkJs(COMPONENTS),
  ];
  const wideTables = [];
  const componentWideTables = [];
  for (const full of files) {
    const rel = path.relative(path.join(ROOT, 'src', 'LinuxWebTool.WebHost', 'wwwroot', 'app'), full).replace(/\\/g, '/');
    const tpl = fs.readFileSync(full, 'utf8');
    for (const m of tpl.matchAll(/<table\b[^>]*>/gi)) {
      const w = m[0].match(/min-w-\[(\d+(?:\.\d+)?)rem\]/);
      if (w && parseFloat(w[1]) >= 24) {
        wideTables.push({ file: rel, tag: m[0] });
        if (rel.startsWith('components/')) componentWideTables.push(rel);
        const before = tpl.slice(Math.max(0, m.index - 500), m.index);
        const hidden = /hidden\s+(?:sm|md|lg):table/.test(m[0])
          || /hidden\s+(?:md|lg):(?:block|flex|grid)/.test(before);
        assert.ok(hidden, `${rel} 宽表格未在移动端隐藏: ${m[0]}`);
        const after = tpl.slice(m.index);
        assert.ok(
          /data-testid="[^"]*mobile-list"/.test(after) || /(?:sm|md|lg):hidden[\s\S]{0,500}?v-for=/.test(after),
          `${rel} 宽表格缺少移动端卡片/列表降级`,
        );
      }
    }
  }
  assert.ok(wideTables.length >= 12, `宽表格数量异常: ${wideTables.length}`);
  assert.ok(componentWideTables.includes('components/services/DockerSubmodule.js'), '门禁必须覆盖 DockerSubmodule 等子组件宽表');
  assert.ok(componentWideTables.includes('components/services/SystemdSubmodule.js'), '门禁必须覆盖 SystemdSubmodule 子组件宽表');
});

test('关键视图移动端顶部工具栏具备单行折叠与 aria 状态', () => {
  const views = [
    'FilesView.js', 'CommandsView.js', 'BackupSyncView.js', 'GatewayView.js',
    'ApiKeysView.js', 'TranscodeView.js', 'HistoryView.js', 'LogsView.js',
    'WorkflowsView.js', 'EasyTierView.js', 'FrpView.js', 'RemoteHostsView.js',
    'PluginsView.js',
  ];
  for (const file of views) {
    const tpl = readView(file);
    assert.match(tpl, /(?:sm|md|lg):hidden/, `${file} 缺少移动端折叠容器`);
    assert.match(tpl, /:?aria-expanded=/, `${file} 缺少 aria-expanded`);
    assert.match(tpl, /aria-controls=/, `${file} 缺少 aria-controls`);
  }
});

const DESIGN_SYSTEM = path.join(ROOT, 'src', 'LinuxWebTool.WebHost', 'wwwroot', 'app', 'design-system');

test('移动端控件令牌定义完整且被 .btn / .input / .select 等高消费', () => {
  const primitive = fs.readFileSync(path.join(DESIGN_SYSTEM, 'tokens.primitive.css'), 'utf8');
  const components = fs.readFileSync(path.join(DESIGN_SYSTEM, 'components.css'), 'utf8');
  const mobileMedia = primitive.match(/@media\s*\(max-width:\s*767px\)\s*\{([\s\S]*?)\n\}/);
  assert.ok(mobileMedia, 'tokens.primitive.css 缺少 ≤767px 移动端令牌块');
  for (const token of [
    '--mobile-control-h',
    '--mobile-control-h-sm',
    '--mobile-control-px',
    '--mobile-control-font',
    '--mobile-btn-gap',
    '--mobile-radius-control',
    '--mobile-toolbar-pad',
    '--mobile-toolbar-gap',
  ]) {
    assert.match(mobileMedia[1], new RegExp(`${token}\\s*:`), `缺少移动端令牌 ${token}`);
  }
  // 同一断点内 .btn 与 .input/.select 必须绑定同一控件高度令牌，避免高低不齐
  assert.match(components, /@media\s*\(max-width:\s*767px\)/);
  const componentMobile = components.slice(components.indexOf('@media (max-width: 767px)'));
  assert.match(componentMobile, /\.btn\s*\{[\s\S]*?height:\s*var\(--mobile-control-h\)/);
  assert.match(componentMobile, /\.input,\s*\.input-base,\s*\.select\s*\{[\s\S]*?height:\s*var\(--mobile-control-h\)/);
  assert.match(componentMobile, /\.mobile-toolbar\s*>\s*\.btn,\s*\.mobile-toolbar\s*>\s*\.btn-xs[\s\S]*?height:\s*var\(--mobile-control-h\)/);
  assert.match(components, /\.mobile-toolbar,[\s\S]*?align-items:\s*center/);
});

test('视图控件不手写覆盖移动端控件高度/内边距/圆角', () => {
  const files = [
    ...fs.readdirSync(VIEWS).filter((f) => f.endsWith('.js')).map((f) => path.join(VIEWS, f)),
    ...walkJs(COMPONENTS),
  ];
  const violations = [];
  for (const full of files) {
    const rel = path.relative(path.join(ROOT, 'src', 'LinuxWebTool.WebHost', 'wwwroot', 'app'), full).replace(/\\/g, '/');
    const tpl = fs.readFileSync(full, 'utf8');
    for (const m of tpl.matchAll(/class="([^"]*)"/g)) {
      const cls = m[1];
      const tokens = cls.split(/\s+/);
      if (!tokens.some((t) => /^(btn|btn-primary|btn-secondary|btn-ghost|btn-danger|input|input-base|select)$/.test(t))) continue;
      if (tokens.some((t) => /^(!?py-|!?px-|!h-|text-xs$|sm:text-xs$|input-sm$|min-h-\[34px\]$|rounded(?:-(?:md|lg))?$)/.test(t))) {
        violations.push(`${rel}: ${cls}`);
      }
    }
  }
  assert.deepEqual(violations.slice(0, 5), [], `存在手写控件尺寸覆盖: ${violations.slice(0, 5).join(' | ')}`);
  assert.equal(violations.length, 0, `共 ${violations.length} 处控件尺寸覆盖`);
});

test('各页面移动端工具栏统一使用 mobile-toolbar 基类', () => {
  const toolbars = [
    'ApiKeysView.js', 'BackupSyncView.js', 'CommandsView.js', 'EasyTierView.js', 'FilesView.js',
    'FrpView.js', 'GatewayView.js', 'HistoryView.js', 'LogsView.js', 'RemoteHostsView.js',
    'SchedulesView.js', 'SystemStatusView.js', 'TranscodeView.js', 'WorkflowsView.js',
  ];
  for (const file of toolbars) {
    const tpl = readView(file);
    const line = tpl.split('\n').find((l) => l.includes('data-testid="') && l.includes('mobile-toolbar"'));
    assert.ok(line, `${file} 缺少移动端工具栏`);
    assert.match(line, /class="[^"]*\bmobile-toolbar\b/, `${file} 移动端工具栏未使用 mobile-toolbar 基类`);
  }
});

const APP_DIR = path.join(ROOT, 'src', 'LinuxWebTool.WebHost', 'wwwroot', 'app');
const COMPONENTS_CSS = path.join(DESIGN_SYSTEM, 'components.css');
const INDEX_HTML = path.join(APP_DIR, 'index.html');

function sliceBalancedDiv(tpl, start) {
  const re = /<\/?div\b[^>]*>/g;
  re.lastIndex = start;
  let depth = 0;
  let m;
  while ((m = re.exec(tpl))) {
    if (m[0].startsWith('</')) {
      depth -= 1;
      if (depth === 0) return tpl.slice(start, re.lastIndex);
    } else {
      depth += 1;
    }
  }
  return tpl.slice(start);
}

function extractCssBlock(css, selectorRegex) {
  const m = selectorRegex.exec(css);
  if (!m) return '';
  const open = m[0].includes('{') ? m.index + m[0].lastIndexOf('{') : css.indexOf('{', m.index);
  if (open < 0) return '';
  let depth = 0;
  for (let i = open; i < css.length; i += 1) {
    if (css[i] === '{') depth += 1;
    else if (css[i] === '}') {
      depth -= 1;
      if (depth === 0) return css.slice(open + 1, i);
    }
  }
  return '';
}

test('index.html 按序加载设计系统样式且全部带缓存版本查询串（Tailwind 运行时注入最晚）', () => {
  const html = fs.readFileSync(INDEX_HTML, 'utf8');
  const links = [...html.matchAll(/<link\b[^>]*rel="stylesheet"[^>]*href="([^"]+)"/g)].map((m) => m[1]);
  const expected = [
    'tokens.primitive.css',
    'tokens.semantic.css',
    'foundations.css',
    'components.css',
    'shell.css',
  ];
  const designLinks = links.filter((href) => href.includes('./design-system/'));
  const coreDesignLinks = designLinks.filter((href) => expected.includes(href.split('/').pop().split('?')[0]));
  assert.deepEqual(
    coreDesignLinks.map((href) => href.split('/').pop().split('?')[0]),
    expected,
    'design-system 样式加载顺序异常（令牌必须在组件与壳层之前）',
  );
  // 任何额外 design-system 样式（如 video-player.css）必须在 shell.css 之后加载且带同一版本号
  const shellIdx = designLinks.findIndex((href) => href.includes('shell.css'));
  const extraDesignLinks = designLinks.slice(shellIdx + 1);
  assert.ok(extraDesignLinks.every((href) => !expected.includes(href.split('/').pop().split('?')[0])), '额外样式不得打乱核心 5 个 design-system 样式顺序');
  const versions = designLinks.map((href) => {
    const m = href.match(/[?&]v=([^&]+)/);
    assert.ok(m, `/app/design-system 被服务端缓存 7 天，缺少版本查询串: ${href}`);
    return m[1];
  });
  assert.equal(new Set(versions).size, 1, '全部 design-system 样式必须共享同一缓存版本号');
  const firstVendor = links.findIndex((href) => href.includes('./vendor/'));
  assert.ok(firstVendor < 0 || links.findIndex((href) => href.includes('shell.css')) < firstVendor, 'design-system 样式必须先于 vendor 样式加载');
  const tailwindScript = html.indexOf('./vendor/tailwind.js');
  assert.ok(tailwindScript > html.lastIndexOf('rel="stylesheet"'), 'Tailwind 运行时在样式之后注入 <style>，design-system 规则必须具备抗覆盖特异性');
});

test('CSS 级联：无 pointer: coarse 或后置规则覆盖移动端统一控件高度，工具栏内边距/间距/单行约束有效', () => {
  const cssFiles = ['tokens.primitive.css', 'tokens.semantic.css', 'foundations.css', 'components.css', 'shell.css'];
  const allCss = cssFiles.map((f) => fs.readFileSync(path.join(DESIGN_SYSTEM, f), 'utf8'));
  for (const [i, css] of allCss.entries()) {
    assert.doesNotMatch(css, /@media[^{]*pointer\s*:\s*coarse/, `${cssFiles[i]} 不得用 pointer: coarse 覆盖移动端控件尺寸`);
    const stripped = css.replace(/\/\*[\s\S]*?\*\//g, '');
    assert.doesNotMatch(stripped, /\/\*|\*\//, `${cssFiles[i]} 存在早闭/未闭合注释（注释体内的 */ 会吞掉后续规则）`);
  }
  const primitive = allCss[0];
  const foundations = allCss[2];
  const components = allCss[3];
  const shell = allCss[4];

  // 移动端令牌必须定义在同一 ≤767px 断点，值稳定为非零 36/32 档与 6/8px 工具栏间距。
  const tokenBlock = extractCssBlock(primitive, /@media\s*\(max-width:\s*767px\)\s*\{\s*:root\s*\{/);
  for (const [token, value] of [
    ['--mobile-control-h', '36px'],
    ['--mobile-control-h-sm', '32px'],
    ['--mobile-control-px', '10px'],
    ['--mobile-toolbar-pad', '6px 8px'],
    ['--mobile-toolbar-gap', '6px'],
  ]) {
    assert.match(tokenBlock, new RegExp(`${token}\\s*:\\s*${value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*;`), `令牌 ${token} 必须为 ${value}`);
  }

  // 基础工具栏规则：单行、垂直居中、有非零 gap/padding。
  const toolbarBase = extractCssBlock(components, /\.mobile-toolbar,\s*\.mobile-toolbar\.mobile-toolbar,\s*\.toolbar-row,\s*\.toolbar-row\.toolbar-row\s*\{/);
  assert.ok(toolbarBase, '缺少 .mobile-toolbar 基础规则');
  assert.match(toolbarBase, /flex-wrap:\s*nowrap/);
  assert.match(toolbarBase, /align-items:\s*center/);
  assert.match(toolbarBase, /gap:\s*var\(--space-2\)/);
  assert.match(toolbarBase, /padding:\s*var\(--space-2\)/);

  // display 必须保持单类特异性，避免压过模板上的 md:hidden / lg:hidden 导致桌面端工具栏泄漏。
  const displayRule = extractCssBlock(components, /\.mobile-toolbar,\s*\.toolbar-row\s*\{/);
  assert.match(displayRule, /display:\s*flex/, '.mobile-toolbar 必须显式 display:flex');
  assert.doesNotMatch(toolbarBase, /display\s*:/, '双类工具栏规则不得声明 display，否则会压过 Tailwind md:hidden/lg:hidden');
  const componentsNoComments = components.replace(/\/\*[\s\S]*?\*\//g, '');
  for (const rm of componentsNoComments.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const selectors = rm[1].split(',').map((s) => s.trim()).filter(Boolean);
    if (!/display\s*:/.test(rm[2])) continue;
    for (const sel of selectors) {
      if (/\.(?:mobile-toolbar|toolbar-row)\b/.test(sel)) {
        assert.match(sel, /^\.(?:mobile-toolbar|toolbar-row)$/, `声明 display 的工具栏选择器特异性不得高于单类: ${sel}`);
      }
    }
  }

  // 主输入框：flex-basis 0 + width:auto，禁止被 .input{width:100%} 撑到独占一行；按钮禁止收缩。
  const inputBase = extractCssBlock(components, /\.mobile-toolbar > \.input,[\s\S]*?\.mobile-toolbar\.mobile-toolbar > \.select\s*\{/);
  assert.match(inputBase, /flex:\s*1 1 0%/);
  assert.match(inputBase, /min-width:\s*0/);
  assert.match(inputBase, /width:\s*auto/);
  const shrinkBase = extractCssBlock(components, /\.mobile-toolbar > \.input,[\s\S]*?\.mobile-toolbar\.mobile-toolbar > \.btn-xs\s*\{/);
  assert.match(shrinkBase, /flex-shrink:\s*0/);
  assert.match(shrinkBase, /white-space:\s*nowrap/);

  // ≤767px 块：工具栏 gap/padding 消费令牌，控件等高 36px，且样式表尾部不得再有覆盖规则。
  const mobileStart = components.indexOf('@media (max-width: 767px) {\n  /* 移动端控件统一等高');
  assert.ok(mobileStart > 0, '缺少移动端统一控件高度 @media 块');
  const mobileBlock = extractCssBlock(components.slice(mobileStart), /@media\s*\(max-width:\s*767px\)\s*\{/);
  assert.match(mobileBlock, /gap:\s*var\(--mobile-toolbar-gap\)/);
  assert.match(mobileBlock, /padding:\s*var\(--mobile-toolbar-pad\)/);
  const toolbarButton = extractCssBlock(mobileBlock, /\.mobile-toolbar > \.btn,[\s\S]*?\.toolbar-row\.toolbar-row > \.btn-xs\s*\{/);
  assert.match(toolbarButton, /height:\s*var\(--mobile-control-h\)/);
  assert.match(toolbarButton, /min-height:\s*var\(--mobile-control-h\)/);
  assert.match(toolbarButton, /font-size:\s*var\(--mobile-control-font\)/);
  const toolbarInput = extractCssBlock(mobileBlock, /\.mobile-toolbar\.mobile-toolbar > \.input,[\s\S]*?\.toolbar-row\.toolbar-row > \.select\s*\{/);
  assert.match(toolbarInput, /height:\s*var\(--mobile-control-h\)/);
  assert.match(toolbarInput, /flex:\s*1 1 0%/);
  assert.match(toolbarInput, /width:\s*auto/);
  // .btn.hit-target 的 32px 档必须在工具栏专属规则之前，工具栏内仍为 36px。
  const hitIdx = mobileBlock.indexOf('.btn.hit-target {');
  const toolbarHitIdx = mobileBlock.indexOf('.mobile-toolbar > .btn.hit-target,');
  assert.ok(hitIdx >= 0 && toolbarHitIdx > hitIdx, '工具栏 .btn.hit-target 规则必须位于全局 .btn.hit-target 之后');
  const toolbarHit = extractCssBlock(mobileBlock, /\.mobile-toolbar > \.btn\.hit-target,[\s\S]*?\.toolbar-row\.toolbar-row > \.btn\.hit-target\s*\{/);
  assert.match(toolbarHit, /height:\s*var\(--mobile-control-h\)/);
  assert.match(toolbarHit, /min-height:\s*var\(--mobile-control-h\)/);

  // 移动端块之后不得再出现覆盖控件/工具栏的规则；shell.css / foundations.css 也不得覆盖。
  let depth = 0;
  let end = mobileStart;
  for (let i = components.indexOf('{', mobileStart); i < components.length; i += 1) {
    if (components[i] === '{') depth += 1;
    else if (components[i] === '}') {
      depth -= 1;
      if (depth === 0) { end = i + 1; break; }
    }
  }
  // 排除注释及独立作用域的 .preview-toolbar / .preview-icon-btn 预览条样式，严禁出现全局控件/工具栏覆盖规则
  const afterMobileNoPreview = components.slice(end)
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .filter((line) => !/\.preview-(?:toolbar|icon-btn)\b/.test(line))
    .join('\n');
  assert.doesNotMatch(afterMobileNoPreview, /\.(?:btn|btn-xs|input|input-base|select|mobile-toolbar)\b/);
  for (const [name, css] of [['shell.css', shell], ['foundations.css', foundations]]) {
    const noComments = css.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\.app-header\s+\.btn(?:-xs)?\b/g, '.app-header-ctl');
    assert.doesNotMatch(
      noComments,
      /\.(?:btn|btn-xs|input|input-base|select|mobile-toolbar)\b[^{]*\{[^}]*(?:height|min-height|padding|gap)\s*:/,
      `${name} 不得覆盖控件高度/内边距/间距`,
    );
  }
});

test('全站 mobile-toolbar 模板：桌面隐藏、单行容器、按钮统一 hit-target 且不手写尺寸覆盖', () => {
  const files = fs.readdirSync(VIEWS).filter((f) => f.endsWith('.js'));
  const encountered = [];
  const violations = [];
  for (const file of files) {
    const tpl = readView(file);
    for (const tm of tpl.matchAll(/<div\b[^>]*>/g)) {
      const tag = tm[0];
      const cm = tag.match(/(?:^|\s)class="([^"]*)"/);
      if (!cm) continue;
      const rootTokens = cm[1].split(/\s+/);
      if (!rootTokens.includes('mobile-toolbar')) continue;
      encountered.push(file);
      if (!rootTokens.includes('panel')) violations.push(`${file}: 工具栏缺少 panel 类`);
      if (!rootTokens.some((t) => /^(?:sm|md|lg):hidden$/.test(t))) violations.push(`${file}: 工具栏缺少桌面端隐藏类`);
      if (rootTokens.some((t) => /flex-wrap/.test(t))) violations.push(`${file}: 工具栏不得设置 flex-wrap`);
      const snippet = sliceBalancedDiv(tpl, tm.index);
      for (const bm of snippet.matchAll(/<button\b[^>]*>/g)) {
        const bc = bm[0].match(/(?:^|\s)class="([^"]*)"/);
        if (!bc) continue;
        const tokens = bc[1].split(/\s+/);
        if (!tokens.includes('btn')) continue;
        if (!tokens.includes('hit-target')) violations.push(`${file}: 工具栏按钮缺少 hit-target (${bc[1]})`);
        if (tokens.some((t) => /^(?:!?(?:py|px|h)-|min-h-\[|!?h-\[)/.test(t))) {
          violations.push(`${file}: 工具栏按钮手写高度/内边距 (${bc[1]})`);
        }
      }
      for (const im of snippet.matchAll(/<(?:input|select)\b[^>]*>/g)) {
        const ic = im[0].match(/(?:^|\s)class="([^"]*)"/);
        if (!ic) continue;
        const tokens = ic[1].split(/\s+/);
        if (tokens.some((t) => /^(?:!?(?:py|px|h)-|min-h-\[|!?h-\[)/.test(t))) {
          violations.push(`${file}: 工具栏输入控件手写高度/内边距 (${ic[1]})`);
        }
      }
    }
  }
  assert.ok(new Set(encountered).size >= 14, `mobile-toolbar 视图覆盖不足: ${new Set(encountered).size}`);
  assert.ok(encountered.includes('CommandsView.js') && encountered.includes('SystemStatusView.js'));
  assert.deepEqual(violations, [], violations.join(' | '));
});

test('CommandsView / SystemStatusView 本次根因模板回归：等高点击热区、运行时长不折行、Swap 行避让助手 FAB', () => {
  const commands = readView('CommandsView.js');
  const toolbarStart = commands.indexOf('data-testid="commands-mobile-toolbar"');
  assert.ok(toolbarStart > 0);
  const commandsToolbar = sliceBalancedDiv(commands, commands.lastIndexOf('<div', toolbarStart));
  for (const bm of commandsToolbar.matchAll(/<button\b[^>]*>/g)) {
    const bc = bm[0].match(/(?:^|\s)class="([^"]*)"/);
    assert.ok(bc && bc[1].includes('hit-target'), `CommandsView 工具栏按钮缺少 hit-target: ${bm[0]}`);
    assert.ok(bc[1].includes('whitespace-nowrap'), `CommandsView 工具栏按钮缺少 whitespace-nowrap: ${bc[1]}`);
  }
  assert.match(commandsToolbar, /<input[\s\S]*?class="input[^"]*min-w-0/);

  const status = readView('SystemStatusView.js');
  const statusStart = status.indexOf('data-testid="system-status-mobile-toolbar"');
  assert.ok(statusStart > 0);
  const statusToolbar = sliceBalancedDiv(status, status.lastIndexOf('<div', statusStart));
  assert.match(statusToolbar, /<label[^>]*class="[^"]*whitespace-nowrap/);
  assert.match(statusToolbar, /<button[^>]*class="[^"]*btn btn-xs hit-target[^"]*whitespace-nowrap/);
  assert.match(statusToolbar, /<button[^>]*class="[^"]*inline-flex items-center gap-1/);
  const uptimeLine = status.split('\n').find((l) => l.includes('formatUptime(status.host.uptimeSeconds)'));
  assert.ok(uptimeLine, '缺少运行时长展示');
  assert.match(uptimeLine, /\btext-lg\b/, '移动端运行时长需降档字号避免折行');
  assert.match(uptimeLine, /\bsm:text-2xl\b/);
  assert.match(uptimeLine, /\bwhitespace-nowrap\b/, '运行时长禁止折成两行');
  const swapRow = status.split('\n').find((l) => l.includes('内存 / Swap'));
  assert.ok(swapRow, '缺少内存/Swap 行');
  assert.match(swapRow, /\bpr-10\b/, '移动端右下角助手 FAB 会遮挡内存/Swap 行，需预留右侧避让');
  assert.match(swapRow, /\bmd:pr-0\b/);
});

test('AppLayout 页脚与底部留白：移动端恢复极简贴底页脚，收紧 main 与 list-viewport 底部留白', () => {
  const layout = fs.readFileSync(path.join(COMPONENTS, 'AppLayout.js'), 'utf8');
  const footerMatch = layout.match(/<footer\b[\s\S]*?class="([^"]*)"[\s\S]*?>([\s\S]*?)<\/footer>/);
  assert.ok(footerMatch, '缺少 <footer>');
  const footerClass = footerMatch[1];
  const footerBody = footerMatch[2];
  assert.doesNotMatch(footerClass, /\bhidden\b/, '移动端需展示极简贴底页脚，不再整块隐藏');
  assert.match(footerClass, /\bapp-footer\b/, '页脚需挂载 app-footer 承接底部安全区');
  assert.doesNotMatch(footerClass, /pb-\[/, '页脚不得再用任意 padding-bottom 制造底部黑洞');
  assert.match(footerClass, /\bmt-auto\b/, '页脚应稳定贴底');
  assert.match(footerClass, /\bborder-t\b/, '页脚应有顶部分隔线');
  assert.match(footerClass, /border-line-subtle\/60/, '分隔线需弱化为 border-line-subtle/60');
  assert.match(footerClass, /\btext-fg-muted\b/, '页脚文字使用弱化的 text-fg-muted');
  assert.match(footerBody, /class="md:hidden"[^>]*>LinuxWebTool/, '移动端展示精简单行页脚');
  assert.match(footerBody, /class="hidden md:inline"/, '桌面端展示完整页脚说明');

  const mainTag = layout.match(/<main\b[^>]*>/);
  assert.ok(mainTag && /<main\b[^>]*\bclass="[^"]*\bapp-main\b/.test(mainTag[0]), '<main> 需挂载 app-main');

  const css = fs.readFileSync(COMPONENTS_CSS, 'utf8');
  assert.match(css, /\.list-viewport\s*\{[\s\S]*?max-height:\s*calc\([\s\S]*?100dvh[\s\S]*?--nav-height[\s\S]*?--tabbar-height/, '移动端 .list-viewport 需动态按 100dvh 填满视口');
  assert.match(css, /\.list-viewport\s*\{[\s\S]*?padding-bottom:\s*3\.5rem;/, '.list-viewport 底部留白应收紧至 3.5rem');
  assert.match(css, /\.app-main\.app-main\.app-main\s*\{\s*padding-bottom:\s*0\.75rem;/, '.app-main 移动端底部间距应收紧至 0.75rem');
  assert.match(css, /\.app-footer\.app-footer\.app-footer\.mobile-tabbar-space\s*\{[\s\S]*?var\(--tabbar-height,\s*64px\)/, '.app-footer 在存在底部导航时应叠加 --tabbar-height');

  const shellCss = fs.readFileSync(path.join(path.dirname(COMPONENTS_CSS), 'shell.css'), 'utf8');
  assert.match(shellCss, /@media\s*\(max-width:\s*767px\)\s*\{\s*\.mobile-tabbar-space\.mobile-tabbar-space\s*\{/, 'shell.css 的 .mobile-tabbar-space 必须仅限移动端生效，避免桌面端页脚被撑出 76px 留白');

  const mounts = readView('SmbMountsView.js');
  assert.match(mounts, /data-testid="mounts-mobile-toolbar"/, 'SmbMountsView 移动端需接入统一 panel mobile-toolbar');
  assert.match(mounts, /<EmptyState\b/, 'SmbMountsView 移动端空态需复用 EmptyState');
  assert.match(mounts, /normalizeRemoteKey/, 'SmbMountsView 远程路径去重需忽略正反斜杠差异');
});

test('低高度视口顶栏收归 FloatingActionDock 与 Docker 容器列表优化回归', async () => {
  const shellCss = fs.readFileSync(path.join(path.dirname(COMPONENTS_CSS), 'shell.css'), 'utf8');
  assert.match(shellCss, /@media\s*\(max-height:\s*700px\)\s*and\s*\(max-width:\s*767px\)\s*\{[\s\S]*?--nav-height:\s*0px;[\s\S]*?\.app-header\s*\{\s*display:\s*none;/, '低高度移动端视口需自动隐藏顶栏 .app-header');

  const layout = fs.readFileSync(path.join(COMPONENTS, 'AppLayout.js'), 'utf8');
  assert.match(layout, /useLowHeightNavDock\(/, 'AppLayout 需注册低高度顶栏动作到 FloatingActionDock');
  assert.match(layout, /<header\b[^>]*class="[^"]*\bapp-header\b/, 'AppLayout 顶栏需挂载 app-header 类');

  const scanBar = fs.readFileSync(path.join(COMPONENTS, 'services/DockerScanBar.js'), 'utf8');
  assert.match(scanBar, /aria-controls="docker-scan-schedule-mobile"/, 'DockerScanBar 移动端定时区需支持折叠');

  const dockerSub = fs.readFileSync(path.join(COMPONENTS, 'services/DockerSubmodule.js'), 'utf8');
  assert.match(dockerSub, /data-testid="docker-containers-filter"/, 'DockerSubmodule 需提供容器搜索与状态筛选栏');
  assert.match(dockerSub, /openContainerMore\(/, 'DockerSubmodule 需将低频操作收敛进更多动作面板');

  const fmt = await import('../../src/LinuxWebTool.WebHost/wwwroot/app/components/services/dockerFormatters.js');
  assert.deepEqual(
    fmt.formatUniquePorts([
      { publicPort: 10803, privatePort: 10803, type: 'tcp' },
      { publicPort: 10803, privatePort: 10803, type: 'tcp' },
      { publicPort: 5272, privatePort: 5270, type: 'tcp' },
    ]),
    ['10803->10803/tcp', '5272->5270/tcp'],
    'IPv4/IPv6 重复端口必须去重',
  );
  assert.equal(fmt.formatContainerState('exited'), '已停止');
  assert.equal(fmt.formatContainerState('running'), '运行中');
});

test('终端移动端优化：动态填满软键栏上方、悬浮坞避让软键栏、低高隐藏连接提示、窄屏两行 Prompt', () => {
  const shellCss = fs.readFileSync(path.join(path.dirname(COMPONENTS_CSS), 'shell.css'), 'utf8');
  assert.match(shellCss, /\.terminal-stage-mobile\s*\{[\s\S]*?--kb-bar-height/, '移动端终端画布需按 --kb-bar-height 动态计算高度');
  assert.match(shellCss, /html:has\(\.terminal-keybar\)\s*\.floating-dock\s*\{[\s\S]*?--kb-bar-height/, '终端显示软键栏时悬浮坞需抬升避让');

  const terminal = readView('TerminalView.js');
  assert.match(terminal, /function isCompactTerminalViewport\([\s\S]*?\(max-width:\s*767px\)/, 'TerminalView 需对全部移动端视口启用紧凑终端模式');
  assert.match(terminal, /if\s*\(!isCompactTerminalViewport\(\)\)\s*\{\s*runtime\.term\.writeln\('\\x1b\[38;2;56;189;248m\[正在连接后台终端/, '移动端需跳过连接横幅');
  assert.match(terminal, /terminal-stage-mobile/, 'TerminalView 移动端主容器需使用 terminal-stage-mobile');

  const bashrcPath = path.resolve(ROOT, 'src/LinuxWebTool.Infrastructure/Features/Terminal/Platform/shell/terminal-bashrc.sh');
  const bashrc = fs.readFileSync(bashrcPath, 'utf8');
  assert.match(bashrc, /stty size[\s\S]*?__lwt_cols <= 72[\s\S]*?\\n\\\$ /, 'terminal-bashrc.sh 需用 stty size 读取实时列宽并在窄屏 <=72 列切换两行换行 Prompt');
  assert.doesNotMatch(bashrc, /\r\n/, 'terminal-bashrc.sh 必须保持纯 LF 换行符');
});
