import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { test } from 'node:test';
import { computed, ref } from '../../src/LinuxWebTool.WebHost/wwwroot/app/vendor/vue.esm-browser.prod.js';

const appBase = new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/', import.meta.url);

async function loadLayout({ innerWidth = 1280, innerHeight = 800 } = {}) {
  const store = new Map();
  const listeners = new Map();
  const win = {
    innerWidth,
    innerHeight,
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
  };
  const bodyStyle = { userSelect: '' };
  const fakeIframe = { style: { pointerEvents: '' } };
  const doc = {
    body: { style: bodyStyle },
    querySelectorAll: () => [fakeIframe],
  };
  const context = vm.createContext({ window: win, document: doc, Math, Number, Object, Set, JSON });
  const source = await readFile(new URL('assistant/AssistantPanelLayout.js', appBase), 'utf8');
  const mod = new vm.SourceTextModule(source, { context });
  const deps = {
    vue: { computed, ref, onUnmounted() {} },
    '../api/client.js': {
      readUiStorage: (k, f) => (store.has(k) ? store.get(k) : f),
      writeUiStorage: (k, v) => { store.set(k, v); return true; },
    },
  };
  await mod.link((name) => new vm.SyntheticModule(Object.keys(deps[name]), function () {
    for (const [k, v] of Object.entries(deps[name])) this.setExport(k, v);
  }, { context }));
  await mod.evaluate();
  const emit = (type, ev = {}) => {
    for (const fn of [...(listeners.get(type) || [])]) fn(ev);
  };
  return { ns: mod.namespace, store, listeners, emit, bodyStyle, fakeIframe };
}

test('ASST-DRAG-01: 浮窗支持标题栏自由移动、忽略按钮点击、边界夹紧与双击还原', async () => {
  const { ns, store, emit, bodyStyle, fakeIframe } = await loadLayout({ innerWidth: 1280, innerHeight: 800 });
  const layout = ns.useAssistantPanelLayout({});
  assert.equal(layout.position.value, null);

  // 点击内部按钮不得触发移动
  layout.startMove({
    button: 0,
    pointerId: 1,
    clientX: 900,
    clientY: 200,
    target: { closest: () => ({ tagName: 'BUTTON' }) },
    currentTarget: { parentElement: { getBoundingClientRect: () => ({ left: 850, top: 180, width: 416, height: 520 }) } },
  });
  assert.equal(layout.dragging.value, false);

  // 正常拖标题栏移动并夹紧
  let captured = false;
  const headerEl = {
    parentElement: { getBoundingClientRect: () => ({ left: 850, top: 180, width: 416, height: 520 }) },
    setPointerCapture: () => { captured = true; },
    hasPointerCapture: () => captured,
    releasePointerCapture: () => { captured = false; },
    addEventListener() {},
    removeEventListener() {},
  };
  layout.startMove({ button: 0, pointerId: 2, clientX: 900, clientY: 200, target: { closest: () => null }, currentTarget: headerEl });
  assert.equal(layout.dragging.value, true);
  assert.equal(bodyStyle.userSelect, 'none', '拖动期间应禁选中');
  assert.equal(fakeIframe.style.pointerEvents, 'none', '拖动期间应屏蔽 iframe 事件');

  emit('pointermove', { pointerId: 2, clientX: 500, clientY: 120 });
  assert.deepEqual(JSON.parse(JSON.stringify(layout.position.value)), { x: 450, y: 100 });
  assert.equal(layout.panelStyle.value.left, '450px');
  assert.equal(layout.panelStyle.value.top, '100px');

  emit('pointerup', { pointerId: 2 });
  assert.equal(layout.dragging.value, false);
  assert.equal(bodyStyle.userSelect, '', '结束后应恢复 userSelect');
  assert.equal(fakeIframe.style.pointerEvents, '', '结束后应恢复 iframe pointerEvents');
  assert.deepEqual(JSON.parse(JSON.stringify(store.get('lwt_ui_assistant_panel_pos'))), { x: 450, y: 100 });

  // 双击标题栏还原默认锚点
  layout.resetPosition({ target: { closest: () => null } });
  assert.equal(layout.position.value, null);
  assert.equal(layout.panelStyle.value.left, undefined);
});

test('ASST-DRAG-02: pointercancel / blur / lostpointercapture 均立即结束拖拽防止粘连', async () => {
  const { ns, emit, bodyStyle, fakeIframe } = await loadLayout({ innerWidth: 1280, innerHeight: 800 });
  const layout = ns.useAssistantPanelLayout({});

  for (const cancelEvt of ['pointercancel', 'blur']) {
    layout.startHeightResize({
      button: 0,
      pointerId: 7,
      clientY: 400,
      currentTarget: { parentElement: { getBoundingClientRect: () => ({ height: 500, bottom: 720 }) } },
    });
    assert.equal(layout.resizing.value, true);
    emit(cancelEvt, { pointerId: 7 });
    assert.equal(layout.resizing.value, false, `${cancelEvt} 必须释放 resizing 防止粘连`);
    assert.equal(bodyStyle.userSelect, '');
    assert.equal(fakeIframe.style.pointerEvents, '');
  }

  // 测试 lostpointercapture
  let lostHandler = null;
  const handleEl = {
    parentElement: { getBoundingClientRect: () => ({ height: 500, bottom: 720 }) },
    setPointerCapture() {},
    hasPointerCapture: () => true,
    releasePointerCapture() {},
    addEventListener(type, fn) { if (type === 'lostpointercapture') lostHandler = fn; },
    removeEventListener() {},
  };
  layout.startHeightResize({ button: 0, pointerId: 9, clientY: 400, currentTarget: handleEl });
  assert.equal(layout.resizing.value, true);
  assert.ok(lostHandler);
  lostHandler({ pointerId: 9 });
  assert.equal(layout.resizing.value, false, 'lostpointercapture 必须释放 resizing');
});

test('ASST-DRAG-03: 缩小后再增加高度无死区粘连，自由定位态保持底边锚定', async () => {
  const { ns, emit } = await loadLayout({ innerWidth: 1280, innerHeight: 800 });
  const layout = ns.useAssistantPanelLayout({});

  // 先缩小到 380
  layout.startHeightResize({
    button: 0,
    pointerId: 3,
    clientY: 200,
    currentTarget: { parentElement: { getBoundingClientRect: () => ({ height: 520, bottom: 720 }) } },
  });
  emit('pointermove', { pointerId: 3, clientY: 340 }); // 520 + (200 - 340) = 380
  emit('pointerup', { pointerId: 3 });
  assert.equal(layout.height.value, 380);

  // 再从 380 向上拉大 220px -> 立刻变为 600（无死区）
  layout.startHeightResize({
    button: 0,
    pointerId: 4,
    clientY: 340,
    currentTarget: { parentElement: { getBoundingClientRect: () => ({ height: 380, bottom: 720 }) } },
  });
  emit('pointermove', { pointerId: 4, clientY: 120 }); // 380 + (340 - 120) = 600
  emit('pointerup', { pointerId: 4 });
  assert.equal(layout.height.value, 600);

  // 验证自由定位态下从顶部调高会同步更新 top 保持 bottom=620 不变
  layout.position.value = { x: 300, y: 240 };
  layout.startHeightResize({
    button: 0,
    pointerId: 5,
    clientY: 240,
    currentTarget: { parentElement: { getBoundingClientRect: () => ({ height: 380, bottom: 620 }) } },
  });
  emit('pointermove', { pointerId: 5, clientY: 140 }); // height=480, top=620-480=140
  emit('pointerup', { pointerId: 5 });
  assert.equal(layout.height.value, 480);
  assert.equal(layout.position.value.y, 140);
});
