import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

const appDir = path.resolve('src/LinuxWebTool.WebHost/wwwroot/app');
const editorPath = path.join(appDir, 'components', 'MountOptionsEditor.js');
const corePath = 'file://' + path.join(appDir, 'components', 'MountOptionsCore.js').replace(/\\/g, '/');
const vuePath = 'file://' + path.join(appDir, 'vendor', 'vue.esm-browser.prod.js').replace(/\\/g, '/');

const decodeEntities = (str) => str
  .replace(/&amp;/g, '&')
  .replace(/&lt;/g, '<')
  .replace(/&gt;/g, '>')
  .replace(/&quot;/g, '"')
  .replace(/&#39;/g, "'");

let inner = '';
globalThis.document = {
  createElement: () => ({
    get innerHTML() { return inner; },
    set innerHTML(v) { inner = v; },
    get textContent() { return decodeEntities(inner); },
    get children() {
      return [{
        getAttribute: () => {
          const match = inner.match(/foo="([^"]*)"/);
          return match ? decodeEntities(match[1]) : '';
        },
      }];
    },
  }),
};

const vue = await import(vuePath);
const core = await import(corePath);

function extractSetupReturnKeys(src) {
  const setupStart = src.indexOf('setup(props');
  assert.ok(setupStart >= 0, 'MountOptionsEditor must define setup(props, ...)');
  const slice = src.slice(setupStart, src.indexOf('computed:', setupStart));
  const match = slice.match(/return\s*\{([\s\S]*?)\};/);
  assert.ok(match, 'MountOptionsEditor setup() must have a return object literal');
  return new Set(
    match[1]
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
      .map((s) => s.split(':')[0].trim()),
  );
}

test('MountOptionsEditor compiles cleanly and exposes all bindings used by its template', () => {
  const src = fs.readFileSync(editorPath, 'utf8');
  const templateMatch = src.match(/template:\s*(`[\s\S]*?`)\s*,\s*\n*\}\);/);
  assert.ok(templateMatch, 'MountOptionsEditor must define a template literal');
  const template = eval(templateMatch[1]);

  const errors = [];
  const renderFn = vue.compile(template, {
    onError: (err) => errors.push({ code: err.code, message: err.message, source: err.loc?.source }),
  });
  assert.deepEqual(errors, [], `Vue template compilation errors: ${JSON.stringify(errors)}`);

  const returnKeys = extractSetupReturnKeys(src);
  for (const required of [
    'schema', 'analysis', 'loading', 'separatorHint', 'rawOpen', 'fieldValue',
    'primaryKeys', 'isPrimary', 'enabledCount',
    'onFieldInput', 'onCheckboxChange', 'onRawInput', 'onRawToggle', 'resetDefaults',
  ]) {
    assert.ok(returnKeys.has(required), `MountOptionsEditor setup() must return "${required}"`);
  }

  // Render the compiled template using only bindings exported from setup()/props/computed
  const schema = core.getFallbackSchema('smb');
  const modelValue = 'vers=3.0,uid=1001,gid=1001';
  const tokens = core.parseMountOptions('smb', modelValue);
  const primaryKeys = ['vers', 'uid', 'gid'];
  const ctx = {};
  for (const key of returnKeys) {
    if (key === 'schema') ctx[key] = schema;
    else if (key === 'analysis') ctx[key] = core.validateMountOptions('smb', modelValue);
    else if (key === 'loading') ctx[key] = false;
    else if (key === 'separatorHint') ctx[key] = 'hint';
    else if (key === 'rawOpen') ctx[key] = false;
    else if (key === 'primaryKeys') ctx[key] = primaryKeys;
    else if (key === 'enabledCount') ctx[key] = 3;
    else if (key === 'isPrimary') ctx[key] = (f) => primaryKeys.includes(String(f.Key).toLowerCase());
    else if (key === 'fieldValue') {
      ctx[key] = (f) => {
        const token = tokens.find((t) => t.key === String(f.Key).toLowerCase());
        if (!token) return f.Type === 'checkbox' ? false : '';
        return f.Type === 'checkbox' ? (token.value === null) : (token.value ?? '');
      };
    } else ctx[key] = () => {};
  }
  ctx.modelValue = modelValue;
  ctx.isRclone = false;

  const vnode = renderFn.call(ctx, ctx, [], {}, {}, {}, {});
  assert.equal(vnode.type, 'section');

  const json = JSON.stringify(vnode, (k, v) => (k === 'parent' || typeof v === 'function' ? undefined : v));
  assert.ok(json.includes('只读挂载'), 'Rendered VNode must include the 只读挂载 checkbox');
  assert.ok(json.includes('高级设置（手写原始挂载选项）'), 'Rendered VNode must include the 高级设置 summary');
  assert.ok(json.includes('SMB 协议版本'), 'Rendered VNode must include primary SMB fields');
});
