import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { readTrayTheme, resolveTrayColor } from '../../src/LinuxWebTool.WebHost/wwwroot/app/utils/globalTrayColor.js';
import { contrastRatio, parseCssColor } from '../../src/LinuxWebTool.WebHost/wwwroot/app/utils/workbenchColor.js';

const css = ['primitive','semantic'].map(name => readFileSync(new URL(
  '../../src/LinuxWebTool.WebHost/wwwroot/app/design-system/tokens.' + name + '.css', import.meta.url), 'utf8')).join('\n');
function theme(light) {
  const source = light ? css : css.split("[data-theme='light']")[0];
  const values = Object.fromEntries([...source.matchAll(/(--[\w-]+-rgb):\s*([^;]+)/g)].map(m => m.slice(1)));
  const getPropertyValue = key => (values[key] || '').replace(/var\((--[\w-]+)\)/g, (_, name) => values[name]);
  return readTrayTheme({ getPropertyValue });
}
const entry = Object.freeze({ pluginId: 'a', phase: 'active', activePane: 'workbench', colorPreset: 'follow', sampledColor: '#31ab75' });
const input = { open: true, entry, theme: theme(false) };

test('关闭、强制颜色、无活动工作台和无效来源清除局部样式', () => {
  assert.equal(resolveTrayColor({ ...input, open: false }).mode, 'Closed');
  assert.deepEqual(resolveTrayColor({ ...input, forcedColors: true }).vars, {});
  for (const patch of [{ minimized:true }, { phase:'minimized' }, { activePane:'terminal' }, { colorPreset:'neutral' },
    { colorPreset:'unknown' }, { sampledColor:null }, { sampledColor:[-1, NaN, 300] }, { sampledColor:'var(--bad)' }]) {
    assert.deepEqual(resolveTrayColor({ ...input, entry:{ ...entry, ...patch } }).vars, {});
  }
  assert.deepEqual(resolveTrayColor({ ...input, entry:null }).vars, {});
});

test('切换到固定预设忽略旧样本，只有表面时保留主题按钮', () => {
  const preset = { ...entry, pluginId:'b', colorPreset:'amber' };
  const result = resolveTrayColor({ ...input, entry:preset });
  assert.equal(result.mode, 'Preset');
  assert.equal(result.sourceId, 'b');
  assert.deepEqual(result, resolveTrayColor({ ...input, entry:{ ...preset, sampledColor:null } }));
  const surface = resolveTrayColor({ ...input, entry:{ ...entry, sampledColor:{surface:'#191919'} } });
  assert.ok(surface.vars['--surface-4']);
  assert.equal(surface.vars['--action'], undefined);
});

for (const light of [false,true]) test('实际主题的按钮、文字与焦点对比度 light=' + light, () => {
  for (const accent of ['#000','#fff','#777','#31ab75','#f00']) {
    const { mode, vars } = resolveTrayColor({ ...input, theme:theme(light), entry:{ ...entry, sampledColor:{accent,surface:accent} } });
    assert.equal(mode, 'Follow');
    const color = key => parseCssColor(vars['--' + key]);
    for (const state of ['action','action-hover','action-active']) {
      assert.ok(contrastRatio(color(state), color('on-action')) >= 4.5);
      assert.equal(vars['--' + state + '-rgb'], color(state).join(' '));
    }
    for (const bg of ['surface-1','surface-2','surface-3','surface-4']) {
      for (const fg of ['text-primary','text-secondary','text-muted','action-soft','action-focus']) {
        assert.ok(contrastRatio(color(fg),color(bg)) >= (fg === 'action-focus' ? 3 : 4.5));
      }
    }
  }
});

test('同明暗下工作台底色主导，卡片和图标逐级抬升，强调色保留色相', () => {
  const { vars } = resolveTrayColor({ ...input, entry: { ...entry, sampledColor: {
    surface: [24, 27, 26], accent: [32, 116, 74],
  } } });
  const rgb = key => parseCssColor(vars['--' + key]);
  const panel = rgb('surface-4');
  assert.ok(Math.max(...panel) - Math.min(...panel) <= 6);
  assert.ok(rgb('surface-3')[0] >= panel[0] + 6);
  assert.ok(rgb('surface-2')[0] >= rgb('surface-3')[0] + 6);
  const [r, g, b] = rgb('action');
  assert.ok(g > b && b > r && g - r > 50);
});
