import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  OSC52_MAX_BYTES,
  attachOsc52Handler,
  copyTextWithFallback,
  extractTerminalBufferText,
} from '../../src/LinuxWebTool.WebHost/wwwroot/app/utils/terminalClipboard.js';

const b64 = (value) => Buffer.from(value, 'utf8').toString('base64');
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

function makeDoc(execResult = true) {
  const appended = [];
  const commands = [];
  const makeTextarea = () => {
    const el = {
      tagName: 'TEXTAREA',
      value: '',
      readOnly: false,
      style: {},
      attributes: {},
      selection: null,
      parent: null,
      setAttribute(name, value) { this.attributes[name] = value; },
      focus() {},
      select() {},
      setSelectionRange(start, end) { this.selection = [start, end]; },
    };
    return el;
  };
  const doc = {
    appended,
    commands,
    createElement(tag) {
      assert.equal(tag, 'textarea');
      return makeTextarea();
    },
    body: {
      appendChild(el) { el.parent = this; appended.push(el); return el; },
      removeChild(el) { el.parent = null; },
    },
    execCommand(cmd) {
      commands.push(cmd);
      return typeof execResult === 'function' ? execResult(cmd) : execResult;
    },
  };
  return doc;
}

test('CLIP-01: 安全上下文优先使用 navigator.clipboard.writeText', async () => {
  const copied = [];
  const result = await copyTextWithFallback('hello 世界', {
    win: { isSecureContext: true },
    nav: { clipboard: { writeText: async (text) => { copied.push(text); } } },
    doc: makeDoc(false),
  });
  assert.deepEqual(result, { ok: true, method: 'clipboard-api', error: null });
  assert.deepEqual(copied, ['hello 世界']);
});

test('CLIP-02: 非安全上下文（HTTP）跳过 Clipboard API，走 textarea + execCommand 回退', async () => {
  const doc = makeDoc(true);
  let called = false;
  const result = await copyTextWithFallback('http fallback', {
    win: { isSecureContext: false },
    nav: { clipboard: { writeText: async () => { called = true; } } },
    doc,
  });
  assert.equal(called, false, 'HTTP 不应调用 Clipboard API');
  assert.equal(result.ok, true);
  assert.equal(result.method, 'exec-command');
  assert.equal(result.error, null);
  assert.deepEqual(doc.commands, ['copy']);
  assert.equal(doc.appended.length, 1);
  assert.equal(doc.appended[0].value, 'http fallback');
  assert.equal(doc.appended[0].readOnly, true);
  assert.deepEqual(doc.appended[0].selection, [0, 'http fallback'.length]);
  assert.equal(doc.appended[0].parent, null, '临时 textarea 必须清理');
});

test('CLIP-03: Clipboard API reject 时回退 execCommand', async () => {
  const doc = makeDoc(true);
  const result = await copyTextWithFallback('retry', {
    win: { isSecureContext: true },
    nav: { clipboard: { writeText: async () => { throw new Error('NotAllowedError'); } } },
    doc,
  });
  assert.equal(result.ok, true);
  assert.equal(result.method, 'exec-command');
  assert.deepEqual(doc.commands, ['copy']);
});

test('CLIP-04: 全部失败时返回 method=none 与错误对象', async () => {
  const doc = makeDoc(false);
  const result = await copyTextWithFallback('nope', {
    win: { isSecureContext: true },
    nav: { clipboard: { writeText: async () => { throw new Error('denied'); } } },
    doc,
  });
  assert.equal(result.ok, false);
  assert.equal(result.method, 'none');
  assert.ok(result.error instanceof Error);
  assert.equal(doc.appended[0].parent, null, '失败路径也要清理 textarea');

  const noDom = await copyTextWithFallback('x', { win: { isSecureContext: false }, doc: null, nav: null });
  assert.equal(noDom.ok, false);
  assert.equal(noDom.method, 'none');
  assert.ok(noDom.error);
});

test('CLIP-05: extractTerminalBufferText 读取尾部行并去除尾部空行', () => {
  const lines = ['L0', 'L1', 'L2', 'L3', ''];
  const term = {
    buffer: {
      active: {
        length: lines.length,
        getLine(i) {
          return { translateToString: (trimRight) => (trimRight ? lines[i].trimEnd() : lines[i]) };
        },
      },
    },
  };
  assert.equal(extractTerminalBufferText(term, 3), 'L2\nL3');
  assert.equal(extractTerminalBufferText(term, 10), 'L0\nL1\nL2\nL3');
  assert.equal(extractTerminalBufferText(null), '');
  assert.equal(extractTerminalBufferText({ buffer: { active: { length: 0 } } }), '');
});

function makeTerm() {
  const handlers = new Map();
  const disposables = [];
  const term = {
    parser: {
      registerOscHandler(id, handler) {
        handlers.set(id, handler);
        const disposable = { dispose() { handlers.delete(id); } };
        disposables.push(disposable);
        return disposable;
      },
    },
  };
  return { term, handlers, disposables, emit: (data) => handlers.get(52)(data) };
}

test('CLIP-06: OSC 52 写入安全上下文剪贴板并触发 onCopied', async () => {
  const { term, handlers, emit } = makeTerm();
  const copied = [];
  const onCopied = [];
  const failed = [];
  const disposable = attachOsc52Handler(term, {
    onCopied: (text) => onCopied.push(text),
    onFailed: (reason) => failed.push(reason),
    deps: {
      win: { isSecureContext: true },
      nav: { clipboard: { writeText: async (text) => { copied.push(text); } } },
    },
  });
  assert.ok(handlers.has(52), '应通过 xterm parser.registerOscHandler 注册 OSC 52');
  assert.equal(emit(`c;${b64('hello osc52')}`), true);
  await flush();
  assert.deepEqual(copied, ['hello osc52']);
  assert.deepEqual(onCopied, ['hello osc52']);
  assert.deepEqual(failed, []);
  assert.equal(typeof disposable.dispose, 'function');
});

test('CLIP-07: OSC 52 正确解码中文 UTF-8', async () => {
  const { term, emit } = makeTerm();
  const copied = [];
  attachOsc52Handler(term, {
    deps: {
      win: { isSecureContext: true },
      nav: { clipboard: { writeText: async (text) => { copied.push(text); } } },
    },
  });
  assert.equal(emit(`p;${b64('中文终端复制 ✓')}`), true);
  await flush();
  assert.deepEqual(copied, ['中文终端复制 ✓']);
});

test('CLIP-08: OSC 52 拒绝 ? 查询读取请求且不写剪贴板', async () => {
  const { term, emit } = makeTerm();
  let written = false;
  const failed = [];
  attachOsc52Handler(term, {
    onFailed: (reason) => failed.push(reason),
    deps: {
      win: { isSecureContext: true },
      nav: { clipboard: { writeText: async () => { written = true; } } },
    },
  });
  assert.equal(emit('c;?'), false);
  assert.equal(emit('?'), false);
  await flush();
  assert.equal(written, false);
  assert.equal(failed.length, 2);
  assert.ok(failed.every((reason) => String(reason).includes('query')));
});

test('CLIP-09: OSC 52 超长 payload 被拦截（128KB 上限）', async () => {
  const { term, emit } = makeTerm();
  let written = false;
  const failed = [];
  attachOsc52Handler(term, {
    onFailed: (reason) => failed.push(reason),
    deps: {
      win: { isSecureContext: true },
      nav: { clipboard: { writeText: async () => { written = true; } } },
    },
  });
  const huge = Buffer.alloc(OSC52_MAX_BYTES + 10, 0x61).toString('base64');
  assert.equal(emit(`c;${huge}`), false);
  await flush();
  assert.equal(written, false);
  assert.deepEqual(failed, ['payload-too-large']);
});

test('CLIP-10: 无 parser 的环境返回空 Disposable，不抛异常', () => {
  const disposable = attachOsc52Handler({}, {});
  assert.equal(typeof disposable.dispose, 'function');
  assert.doesNotThrow(() => disposable.dispose());
});
