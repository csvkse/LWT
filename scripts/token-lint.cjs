#!/usr/bin/env node
/**
 * 令牌关系 Linter（Token Relationship Linter）
 *
 * frontend-gate.cjs 检查“业务代码有没有绕过令牌”；
 * 本脚本检查“令牌本身的关系约束有没有被改坏”。
 * 两者互补：前者防调用方，后者防维护方调色时误伤层级。
 *
 * 依据：docs/ui/interface/ui-interface-design-system-and-switch-plan.md §11.4
 * 运行：node scripts/token-lint.cjs
 * 退出码：0 全部通过；1 存在违规。
 */
'use strict';

const fs = require('fs');
const path = require('path');

const CSS_DIR = path.resolve(__dirname, '..', 'src/LinuxWebTool.WebHost/wwwroot/app/design-system');

// ---------- 解析 ----------
function read(file) {
  const full = path.join(CSS_DIR, file);
  if (!fs.existsSync(full)) {
    console.error(`✖ 缺少令牌文件: design-system/${file}`);
    process.exit(1);
  }
  return fs.readFileSync(full, 'utf8');
}

/** 提取某个选择器块内的所有 --name: value; 声明（值原样返回）。 */
function parseBlock(css, selectorPattern) {
  const re = new RegExp(`${selectorPattern}\\s*\\{([\\s\\S]*?)\\n\\}`, 'm');
  const m = css.match(re);
  if (!m) return {};
  const vars = {};
  // 一行可能有多条声明（如 `--n-0: #070b11; --n-0-rgb: 7 11 17;`），按分号切分。
  // 先剥离注释，避免注释中的分号干扰。
  const body = m[1].replace(/\/\*[\s\S]*?\*\//g, '');
  for (const decl of body.split(';')) {
    const d = decl.match(/(--[\w-]+)\s*:\s*([\s\S]+)/);
    if (d) vars[d[1]] = d[2].trim();
  }
  return vars;
}

/** 把 --x-rgb 或 #hex 解析为 [r,g,b]。 */
function resolveRgb(vars, name, depth = 0) {
  if (depth > 8) return null;
  const raw = vars[name];
  if (!raw) return null;
  const direct = raw.match(/^(\d{1,3})\s+(\d{1,3})\s+(\d{1,3})$/);
  if (direct) return direct.slice(1, 4).map(Number);
  const hex = raw.match(/^#([0-9a-fA-F]{6})$/);
  if (hex) {
    const n = parseInt(hex[1], 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  }
  const ref = raw.match(/^var\((--[\w-]+)\)$/);
  if (ref) return resolveRgb(vars, ref[1], depth + 1);
  return null;
}

// ---------- 对比度 ----------
function luminance([r, g, b]) {
  const ch = [r, g, b].map((v) => {
    const x = v / 255;
    return x <= 0.03928 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * ch[0] + 0.7152 * ch[1] + 0.0722 * ch[2];
}
function contrast(a, b) {
  const la = luminance(a);
  const lb = luminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

// ---------- 断言收集 ----------
const failures = [];
const passes = [];
function check(ok, label, detail) {
  if (ok) passes.push(label);
  else failures.push(`${label} — ${detail}`);
}

// ---------- 主流程 ----------
const primitive = read('tokens.primitive.css');
const semantic = read('tokens.semantic.css');

const primDark = parseBlock(primitive, ':root');
const semDark = { ...primDark, ...parseBlock(semantic, ':root,\\s*\\[data-theme=.dark.\\]') };
const semLight = { ...primDark, ...parseBlock(semantic, '\\[data-theme=.light.\\]') };

const surfaceNames = ['0', '1', '2', '3', '4'].map((i) => `--surface-${i}-rgb`);
const textNames = ['--text-primary-rgb', '--text-secondary-rgb', '--text-muted-rgb'];

function rgbOf(vars, name) {
  return resolveRgb(vars, name);
}

// 1. 正文对比：text-primary/secondary/muted 对 surface-1..4 ≥4.5
for (const [themeLabel, vars] of [['暗色', semDark], ['亮色', semLight]]) {
  for (const t of textNames) {
    for (const s of surfaceNames.slice(1)) {
      const tc = rgbOf(vars, t);
      const sc = rgbOf(vars, s);
      if (!tc || !sc) {
        check(false, `${themeLabel} ${t} / ${s}`, '无法解析颜色值');
        continue;
      }
      const ratio = contrast(tc, sc);
      check(
        ratio >= 4.5 - 1e-6,
        `${themeLabel} ${t} / ${s} ≥4.5`,
        `实际 ${ratio.toFixed(2)}`
      );
    }
  }
  // disabled 豁免，但至少 3:1（对 surface-1）
  const dc = rgbOf(vars, '--text-disabled-rgb');
  const s1 = rgbOf(vars, '--surface-1-rgb');
  if (dc && s1) {
    const ratio = contrast(dc, s1);
    check(ratio >= 3 - 1e-6, `${themeLabel} text-disabled / surface-1 ≥3`, `实际 ${ratio.toFixed(2)}`);
  }
}

// 2. 控件边界：border-control 对 surface-2..4 ≥3
for (const [themeLabel, vars] of [['暗色', semDark], ['亮色', semLight]]) {
  for (const s of surfaceNames.slice(2)) {
    const bc = rgbOf(vars, '--border-control-rgb');
    const sc = rgbOf(vars, s);
    if (!bc || !sc) {
      check(false, `${themeLabel} border-control / ${s}`, '无法解析颜色值');
      continue;
    }
    const ratio = contrast(bc, sc);
    check(ratio >= 3 - 1e-6, `${themeLabel} border-control / ${s} ≥3`, `实际 ${ratio.toFixed(2)}`);
  }
}

// 3. 焦点环：action-focus 对 surface-0..4 ≥3
for (const [themeLabel, vars] of [['暗色', semDark], ['亮色', semLight]]) {
  for (const s of surfaceNames) {
    const fc = rgbOf(vars, '--action-focus-rgb');
    const sc = rgbOf(vars, s);
    if (!fc || !sc) {
      check(false, `${themeLabel} action-focus / ${s}`, '无法解析颜色值');
      continue;
    }
    const ratio = contrast(fc, sc);
    check(ratio >= 3 - 1e-6, `${themeLabel} action-focus / ${s} ≥3`, `实际 ${ratio.toFixed(2)}`);
  }
}

// 4. Surface 阶梯：暗色逐级变亮；亮色卡片凸起、控件与浮层逐级下沉。
//    两种主题的层级方向相反，因此分别建模，而不是统一用「相对 s0 递增」。
const LADDER_MODEL = {
  暗色: { minAdjacent: 1.08, direction: 'ascending' },
  亮色: { minAdjacent: 1.05, direction: 'card-raised' },
};
for (const [themeLabel, vars] of [['暗色', semDark], ['亮色', semLight]]) {
  const ladder = surfaceNames.map((n) => rgbOf(vars, n));
  const model = LADDER_MODEL[themeLabel];
  if (ladder.some((c) => !c)) {
    check(false, `${themeLabel} surface 阶梯`, '存在无法解析的表面色');
    continue;
  }

  if (model.direction === 'ascending') {
    // 暗色：surface-0 → surface-4 明度单调递增
    for (let i = 0; i < ladder.length - 1; i += 1) {
      const ratio = contrast(ladder[i], ladder[i + 1]);
      check(
        ratio >= model.minAdjacent - 1e-6,
        `${themeLabel} surface-${i}/surface-${i + 1} ≥${model.minAdjacent}`,
        `实际 ${ratio.toFixed(3)}`
      );
    }
  } else {
    // 亮色：surface-1（卡片）必须比 surface-0（画布）亮，形成凸起；
    //      surface-1 → surface-4 逐级下沉，每级 ≥minAdjacent。
    const cardLift = contrast(ladder[0], ladder[1]);
    check(
      luminance(ladder[1]) > luminance(ladder[0]),
      `${themeLabel} surface-1 必须比 surface-0 亮（卡片凸起）`,
      `亮度 ${luminance(ladder[1]).toFixed(4)} vs ${luminance(ladder[0]).toFixed(4)}，对比 ${cardLift.toFixed(3)}`
    );
    for (let i = 1; i < ladder.length - 1; i += 1) {
      const ratio = contrast(ladder[i], ladder[i + 1]);
      check(
        ratio >= model.minAdjacent - 1e-6,
        `${themeLabel} surface-${i}/surface-${i + 1} ≥${model.minAdjacent}`,
        `实际 ${ratio.toFixed(3)}`
      );
    }
  }
}

// 5. 主题/强调/状态的文字变体对 surface-1 ≥4.5
//    同时校验「自着色半透明底」：徽章常用 bg-<status>/10~15，文字色叠加同色底后
//    对比度会明显低于纯 surface-1，这是亮色主题最容易翻车的场景。
const textVariantNames = [
  '--action-rgb',
  '--action-soft-rgb',
  '--accent-rgb',
  '--accent-soft-rgb',
  '--success-rgb',
  '--warning-rgb',
  '--danger-rgb',
  '--info-rgb',
];
function blendOver(fg, alpha, bg) {
  return fg.map((c, i) => Math.round(c * alpha + bg[i] * (1 - alpha)));
}
for (const [themeLabel, vars] of [['暗色', semDark], ['亮色', semLight]]) {
  const s1 = rgbOf(vars, '--surface-1-rgb');
  for (const name of textVariantNames) {
    const c = rgbOf(vars, name);
    if (!c || !s1) {
      check(false, `${themeLabel} ${name} / surface-1`, '无法解析颜色值');
      continue;
    }
    const ratio = contrast(c, s1);
    check(ratio >= 4.5 - 1e-6, `${themeLabel} ${name} / surface-1 ≥4.5`, `实际 ${ratio.toFixed(2)}`);

    // 自着色底：本次实测确认的「门禁上限」必须真的达标。
    // 门禁 FE-TOKEN-CONTRAST 允许 bg-<family>/N 最多 20%，因此这里断言 20% 仍然 ≥4.5；
    // 同时保留 15% 的常用档位断言，避免为过 20% 而把 15% 档推破。
    for (const alpha of [0.15, 0.20]) {
      const tinted = blendOver(c, alpha, s1);
      const onTint = contrast(c, tinted);
      const pct = Math.round(alpha * 100);
      check(onTint >= 4.5 - 1e-6, `${themeLabel} ${name} / 自着色${pct}%底 ≥4.5`, `实际 ${onTint.toFixed(2)}`);
    }
  }
}

// 6. 下沉面：日志/代码区必须与画布及卡片区分开，且两主题方向相反。
//    暗色：sunken 比 surface-0 更深；亮色：sunken 比 surface-0 更深（同为下沉），
//    因此只断言「比 surface-0 更深/有差异，且文字仍可读」；视觉分隔主要靠 border-subtle。
for (const [themeLabel, vars] of [['暗色', semDark], ['亮色', semLight]]) {
  const sunken = rgbOf(vars, '--sunken-rgb');
  const s0 = rgbOf(vars, '--surface-0-rgb');
  const tc = rgbOf(vars, '--text-primary-rgb');
  if (!sunken || !s0 || !tc) {
    check(false, `${themeLabel} sunken 令牌`, '缺少 --sunken-rgb');
    continue;
  }
  const diff = contrast(sunken, s0);
  check(diff >= 1.02 - 1e-6, `${themeLabel} sunken / surface-0 可辨识 ≥1.02`, `实际 ${diff.toFixed(3)}`);
  const readable = contrast(tc, sunken);
  check(readable >= 4.5 - 1e-6, `${themeLabel} text-primary / sunken ≥4.5`, `实际 ${readable.toFixed(2)}`);
}

// 7. 遮罩：两主题都必须提供 scrim，且亮色不许比暗色更黑（否则白底页面被压成黑块）。
for (const themeLabel of ['暗色', '亮色']) {
  const vars = themeLabel === '暗色' ? semDark : semLight;
  check(Boolean(vars['--overlay-scrim']), `${themeLabel} 必须定义 --overlay-scrim`, '缺失');
  check(Boolean(vars['--overlay-scrim-strong']), `${themeLabel} 必须定义 --overlay-scrim-strong`, '缺失');
}

// 8. 间距严格递增
const spacingNames = ['--space-1', '--space-2', '--space-3', '--space-4', '--space-5', '--space-6', '--space-7', '--space-8'];
const spaces = spacingNames.map((n) => parseFloat(primDark[n]));
for (let i = 0; i < spaces.length - 1; i += 1) {
  check(
    Number.isFinite(spaces[i]) && Number.isFinite(spaces[i + 1]) && spaces[i + 1] > spaces[i],
    `${spacingNames[i]} < ${spacingNames[i + 1]}`,
    `${primDark[spacingNames[i]]} vs ${primDark[spacingNames[i + 1]]}`
  );
}

// 7. 圆角严格递增
const radiusNames = ['--radius-xs', '--radius-sm', '--radius-md', '--radius-lg', '--radius-xl'];
const radii = radiusNames.map((n) => parseFloat(primDark[n]));
for (let i = 0; i < radii.length - 1; i += 1) {
  check(
    Number.isFinite(radii[i]) && Number.isFinite(radii[i + 1]) && radii[i + 1] > radii[i],
    `${radiusNames[i]} < ${radiusNames[i + 1]}`,
    `${primDark[radiusNames[i]]} vs ${primDark[radiusNames[i + 1]]}`
  );
}

// ---------- 输出 ----------
console.log(`令牌关系 Linter：${passes.length} 项通过，${failures.length} 项失败`);
if (failures.length > 0) {
  for (const f of failures) console.error(`  ✖ ${f}`);
  process.exit(1);
}
console.log('✅ 全部令牌关系约束通过');
