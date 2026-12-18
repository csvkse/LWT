import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import vm from 'node:vm';
import { computed, reactive, ref } from '../../src/LinuxWebTool.WebHost/wwwroot/app/vendor/vue.esm-browser.prod.js';

const APP = new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/', import.meta.url);
const readApp = (rel) => readFile(new URL(rel, APP), 'utf8');

function syntheticModule(name, values, context) {
  return new vm.SyntheticModule(Object.keys(values), function () {
    for (const [key, value] of Object.entries(values)) this.setExport(key, value);
  }, { identifier: name, context });
}

async function loadEditor({ http, downloadBlob, events }) {
  const source = await readApp('components/ExcludeRuleEditor.js');
  const context = vm.createContext({ Blob, console, setTimeout, clearTimeout });
  const module = new vm.SourceTextModule(source, { context });
  const deps = {
    vue: syntheticModule('vue', { computed, defineComponent: (x) => x, ref }, context),
    '../api/client.js': syntheticModule('api/client', { http, downloadBlob }, context),
    '../config.js': syntheticModule('config', { API: { backupSync: { probeExcludes: '/p', previewExcludeImport: '/i', testExcludeRule: '/t', exportExcludes: '/e' } } }, context),
    '../store/toast.js': syntheticModule('store/toast', { toast: { success() {}, error() {}, info() {}, warning() {} } }, context),
    './AppIcon.js': syntheticModule('AppIcon', { default: { name: 'AppIcon' } }, context),
    './ExcludeRuleImportModal.js': syntheticModule('ExcludeRuleImportModal', { default: { name: 'ExcludeRuleImportModal' } }, context),
    './ExcludeRuleTestPanel.js': syntheticModule('ExcludeRuleTestPanel', { default: { name: 'ExcludeRuleTestPanel' } }, context),
  };
  await module.link((specifier) => {
    const dep = deps[specifier];
    if (!dep) throw new Error(`unexpected import ${specifier}`);
    return dep;
  });
  await module.evaluate();
  const setup = module.namespace.default.setup;
  const props = reactive({
    modelValue: '*.log\n# keep',
    sourcePath: '/srv/source',
    targetPath: '',
    includeTreeGitignores: false,
  });
  const state = setup(props, { emit: (name, value) => events.push([name, value]) });
  return { state, props };
}

test('排除规则编辑器使用 gitignore 文本模型并应用导入与树内开关', async () => {
  const events = [];
  const calls = [];
  const http = async (url, options) => {
    calls.push({ url, options });
    return { ok: true, data: { success: true, content: 'node_modules/\n', filename: 'exclude-rules.tix', warnings: ['w'] } };
  };
  const downloads = [];
  const downloadBlob = (blob, filename) => downloads.push({ blob, filename });
  const { state } = await loadEditor({ http, downloadBlob, events });

  assert.equal(state.ruleCount.value, 1);

  state.applyPreset({ name: 'VCS', patterns: ['.git/', '.svn/'] });
  assert.deepEqual(events.at(-1), ['update:modelValue', '*.log\n# keep\n.git/\n.svn/']);

  state.onImportApply('a/\nb');
  assert.deepEqual(events.at(-1), ['update:modelValue', 'a/\nb']);

  state.onTreeModeChange({ target: { checked: true } });
  assert.deepEqual(events.at(-1), ['update:includeTreeGitignores', true]);

  await state.exportRules('tix');
  assert.equal(calls.at(-1).url, '/e');
  assert.equal(calls.at(-1).options.method, 'POST');
  assert.equal(calls.at(-1).options.body.format, 'tix');
  assert.equal(downloads.at(-1).filename, 'exclude-rules.tix');
});

test('前端组件与门禁契约：textarea、导入预演、导出、测试路径与树内 .gitignore', async () => {
  const [editor, modal, panel, view, config, gateSource] = await Promise.all([
    readApp('components/ExcludeRuleEditor.js'),
    readApp('components/ExcludeRuleImportModal.js'),
    readApp('components/ExcludeRuleTestPanel.js'),
    readApp('views/BackupSyncView.js'),
    readApp('config.js'),
    readApp('../frontend-gate.cjs'),
  ]);

  for (const [name, content] of [['ExcludeRuleEditor.js', editor], ['ExcludeRuleImportModal.js', modal], ['ExcludeRuleTestPanel.js', panel]]) {
    assert.ok(content.split(/\r?\n/).length <= 400, `${name} 必须 <= 400 行`);
    assert.ok(!/\bfetch\s*\(/.test(content), `${name} 不得直接调用 fetch`);
    assert.ok(!/\blocalStorage\b|\bsessionStorage\b/.test(content), `${name} 不得直接访问 Web Storage`);
  }

  assert.match(editor, /<textarea[\s\S]*:value="modelValue"/);
  assert.match(editor, /\.gitignore/);
  assert.match(editor, /includeTreeGitignores/);
  assert.match(editor, /ExcludeRuleImportModal/);
  assert.match(editor, /exportExcludes/);
  assert.match(editor, /downloadBlob/);
  assert.doesNotMatch(editor, /split\(\/\[;,\]\/\)/, '不得再按分号/逗号拆分 gitignore 规则');

  assert.match(modal, /previewExcludeImport/);
  assert.match(modal, /warnings/);
  assert.match(modal, /normalizedRules/);
  assert.match(modal, /onFileChange\(\$event\)/);
  assert.match(modal, /MAX_IMPORT_BYTES/);

  assert.match(panel, /testExcludeRule/);
  assert.match(panel, /includeTreeGitignores/);
  assert.match(panel, /matchedRule/);

  assert.match(view, /excludeRules/);
  assert.match(view, /includeTreeGitignores/);
  assert.match(view, /v-model:include-tree-gitignores/);
  assert.ok(view.split(/\r?\n/).length <= 2000, 'BackupSyncView.js 必须 <= 2000 行');

  for (const key of ['previewExcludeImport', 'testExcludeRule', 'exportExcludes', 'importTaskExcludes', 'exportTaskExcludes']) {
    assert.ok(config.includes(key), `config.js 缺少 ${key}`);
  }
  assert.ok(gateSource.includes('FE-API-METHOD'), 'frontend-gate 仍应校验 API 方法映射');
});
