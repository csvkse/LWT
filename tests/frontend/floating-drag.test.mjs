import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import vm from 'node:vm';

const DRAG_URL = new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/composables/useFloatingDrag.js', import.meta.url);

// 极简 Vue 响应式替身（与 video-player.test.mjs 保持零外部依赖风格）。
function createMiniVue() {
  const watchers = [];
  const ref = (initial) => {
    let value = initial;
    const obj = {
      get value() { return value; },
      set value(next) {
        if (Object.is(value, next)) return;
        const prev = value;
        value = next;
        for (const w of watchers) {
          if (w.source === obj) w.cb(next, prev);
        }
      },
    };
    return obj;
  };
  const computed = (getter) => ({ get value() { return getter(); } });
  const watch = (source, cb, opts) => {
    watchers.push({ source, cb });
    if (opts && opts.immediate) cb(source.value, undefined);
  };
  return { ref, computed, watch };
}

function createDragHarness(initialStyle, initialRect, options = {}) {
  const winListeners = new Map();
  const elListeners = new Map();
  const timers = new Map();
  let timerSeq = 1;
  const win = {
    innerWidth: 1280,
    innerHeight: 800,
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, new Set());
      winListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) { winListeners.get(type)?.delete(fn); },
    requestAnimationFrame(fn) {
      const id = 1;
      queueMicrotask(fn);
      return id;
    },
    cancelAnimationFrame() {},
    setTimeout(fn, ms) {
      const id = timerSeq++;
      timers.set(id, { fn, ms });
      return id;
    },
    clearTimeout(id) { timers.delete(id); },
    dispatch(type, event) {
      for (const fn of [...(winListeners.get(type) || [])]) fn(event);
    },
  };
  let captured = false;
  const el = {
    style: { ...initialStyle },
    getBoundingClientRect: () => ({ ...initialRect }),
    setPointerCapture() { captured = true; },
    hasPointerCapture: () => captured,
    releasePointerCapture() { captured = false; },
    addEventListener(type, fn) {
      if (!elListeners.has(type)) elListeners.set(type, new Set());
      elListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) { elListeners.get(type)?.delete(fn); },
    dispatch(type, event) {
      for (const fn of [...(elListeners.get(type) || [])]) fn(event);
    },
  };
  const hooks = { unmounted: [] };
  const vue = createMiniVue();
  const context = vm.createContext({ window: win, setTimeout: win.setTimeout, clearTimeout: win.clearTimeout });
  return { win, el, hooks, timers, context, options, vue, ref: vue.ref, isCaptured: () => captured, winListeners };
}

async function loadUseFloatingDrag(harness) {
  const { ref, computed, watch } = harness.vue;
  const vue = new vm.SyntheticModule(
    ['computed', 'ref', 'watch', 'onBeforeUnmount'],
    function () {
      this.setExport('computed', computed);
      this.setExport('ref', ref);
      this.setExport('watch', watch);
      this.setExport('onBeforeUnmount', (fn) => harness.hooks.unmounted.push(fn));
    },
    { context: harness.context, identifier: 'vue' },
  );
  const mod = new vm.SourceTextModule(await readFile(DRAG_URL, 'utf8'), {
    context: harness.context,
    identifier: 'useFloatingDrag',
  });
  await mod.link((specifier) => {
    if (specifier === 'vue') return vue;
    throw new Error(`unexpected import ${specifier}`);
  });
  await mod.evaluate();
  return mod.namespace.useFloatingDrag;
}

test('FDRAG-01: 首次从 right/top 锚点拖拽时同步归一化到 left:0/top:0，避免飞出视口', async () => {
  const h = createDragHarness(
    { left: 'auto', right: '16px', top: '8px', bottom: 'auto', transform: 'none' },
    { left: 1091, top: 8, width: 173, height: 34 },
  );
  const useFloatingDrag = await loadUseFloatingDrag(h);
  const drag = useFloatingDrag(h.ref(h.el), { anchor: { right: 16, top: 8 }, margin: 8, threshold: 4 });

  drag.onPointerDown({ isPrimary: true, pointerType: 'mouse', button: 0, pointerId: 1, clientX: 1101, clientY: 25 });
  h.win.dispatch('pointermove', { pointerId: 1, pointerType: 'mouse', buttons: 1, clientX: 1001, clientY: 75, cancelable: true, preventDefault() {} });
  await Promise.resolve();

  assert.equal(h.el.style.left, '0px');
  assert.equal(h.el.style.top, '0px');
  assert.equal(h.el.style.right, 'auto');
  assert.equal(h.el.style.bottom, 'auto');
  assert.equal(h.el.style.transform, 'translate3d(991px, 58px, 0)');
  assert.equal(h.isCaptured(), true);

  h.win.dispatch('pointerup', { pointerId: 1 });
  assert.equal(drag.position.value.x, 991);
  assert.equal(drag.position.value.y, 58);
  assert.equal(drag.isDragging.value, false);
});

test('FDRAG-02: 首次从居中锚点拖拽同步归一化，discard 回滚原始行内样式', async () => {
  const h = createDragHarness(
    { left: '50%', right: 'auto', top: '10px', bottom: 'auto', transform: 'translate3d(-50%, 0, 0)' },
    { left: 534, top: 10, width: 212, height: 34 },
  );
  const useFloatingDrag = await loadUseFloatingDrag(h);
  const drag = useFloatingDrag(h.ref(h.el), { margin: 8, threshold: 4 });

  drag.onPointerDown({ isPrimary: true, pointerType: 'mouse', button: 0, pointerId: 2, clientX: 544, clientY: 25 });
  h.win.dispatch('pointermove', { pointerId: 2, pointerType: 'mouse', buttons: 1, clientX: 624, clientY: 125, cancelable: true, preventDefault() {} });
  await Promise.resolve();

  assert.equal(h.el.style.left, '0px');
  assert.equal(h.el.style.top, '0px');
  assert.equal(h.el.style.transform, 'translate3d(614px, 110px, 0)');

  drag.endDrag({ discard: true });
  assert.equal(h.el.style.left, '50%');
  assert.equal(h.el.style.top, '10px');
  assert.equal(h.el.style.transform, 'translate3d(-50%, 0, 0)');
  assert.equal(drag.position.value, null);
});

test('FDRAG-03: lostpointercapture 不中断拖拽；mouse buttons=0 自动收尾；click 抑制可被下次 pointerdown 解除', async () => {
  const h = createDragHarness(
    { left: '0px', right: 'auto', top: '0px', bottom: 'auto', transform: 'translate3d(200px, 20px, 0)' },
    { left: 200, top: 20, width: 173, height: 34 },
  );
  const useFloatingDrag = await loadUseFloatingDrag(h);
  const drag = useFloatingDrag(h.ref(h.el), { margin: 8, threshold: 4 });

  drag.onPointerDown({ isPrimary: true, pointerType: 'mouse', button: 0, pointerId: 3, clientX: 210, clientY: 30 });
  h.win.dispatch('pointermove', { pointerId: 3, pointerType: 'mouse', buttons: 1, clientX: 260, clientY: 80, cancelable: true, preventDefault() {} });
  await Promise.resolve();
  h.el.dispatch('lostpointercapture', { pointerId: 3 });
  assert.equal(drag.isDragging.value, true, 'lostpointercapture 不应提前终止拖拽');

  h.win.dispatch('pointermove', { pointerId: 3, pointerType: 'mouse', buttons: 1, clientX: 310, clientY: 130, cancelable: true, preventDefault() {} });
  await Promise.resolve();
  assert.equal(h.el.style.transform, 'translate3d(300px, 120px, 0)');

  // 模拟在窗口外松开鼠标后移回（buttons === 0）
  h.win.dispatch('pointermove', { pointerId: 3, pointerType: 'mouse', buttons: 0, clientX: 320, clientY: 140, cancelable: true, preventDefault() {} });
  assert.equal(drag.isDragging.value, false);
  assert.equal(drag.position.value.x, 300);
  assert.equal(drag.position.value.y, 120);

  // 新一次点击开始时立即解除旧拖拽遗留的 click 抑制
  drag.onPointerDown({ isPrimary: true, pointerType: 'mouse', button: 0, pointerId: 4, clientX: 310, clientY: 130 });
  let prevented = false;
  drag.onClickCapture({ preventDefault() { prevented = true; }, stopPropagation() {} });
  assert.equal(prevented, false);
  h.win.dispatch('pointerup', { pointerId: 4 });
  h.hooks.unmounted.forEach((fn) => fn());
  assert.equal((h.winListeners.get('pointermove') || new Set()).size, 0);
});
