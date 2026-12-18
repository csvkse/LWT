import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  clampToViewport,
  createFloatingCollisionCoordinator,
  rectsIntersect,
  resolveFloatingLayouts,
} from '../../src/LinuxWebTool.WebHost/wwwroot/app/utils/floatingCollision.js';

const VIEWPORT = { width: 1000, height: 800 };

test('FLOATING-COLLISION-01: 两控件重叠时低优先级自动向上错开并保持水平对齐', () => {
  const layouts = resolveFloatingLayouts([
    { id: 'assistant', x: 880, y: 700, width: 44, height: 44, priority: 10 },
    { id: 'switcher', x: 860, y: 700, width: 110, height: 36, priority: 5 },
  ], { viewport: VIEWPORT, margin: 16, gap: 12 });
  const byId = Object.fromEntries(layouts.map((layout) => [layout.id, layout]));
  assert.equal(byId.assistant.y, 700);
  assert.equal(byId.assistant.x, 880);
  assert.equal(byId.assistant.moved, false);
  assert.equal(byId.switcher.y, 700 - 36 - 12);
  assert.equal(byId.switcher.x, 860);
  assert.equal(byId.switcher.moved, true);
  assert.equal(rectsIntersect(byId.assistant, byId.switcher, 12), false);
});

test('FLOATING-COLLISION-02: 顶部空间不足时自动向下错开', () => {
  const layouts = resolveFloatingLayouts([
    { id: 'anchor', x: 400, y: 20, width: 200, height: 44, priority: 10 },
    { id: 'follower', x: 400, y: 20, width: 200, height: 36, priority: 1 },
  ], { viewport: VIEWPORT, margin: 16, gap: 12 });
  const byId = Object.fromEntries(layouts.map((layout) => [layout.id, layout]));
  assert.equal(byId.anchor.y, 20);
  // 向上被视口顶部 margin 夹紧后仍碰撞，改向下避让
  assert.equal(byId.follower.y, 20 + 44 + 12);
  assert.equal(byId.follower.x, 400);
  assert.equal(rectsIntersect(byId.anchor, byId.follower, 12), false);
});

test('FLOATING-COLLISION-03: 四边视口边缘严格防剪切并支持自定义安全区', () => {
  assert.deepEqual(
    clampToViewport({ x: -100, y: -100 }, { width: 100, height: 40 }, { width: 800, height: 600 }),
    { x: 16, y: 16 },
  );
  assert.deepEqual(
    clampToViewport({ x: 5000, y: 5000 }, { width: 100, height: 40 }, { width: 800, height: 600 }),
    { x: 800 - 100 - 16, y: 600 - 40 - 16 },
  );
  assert.deepEqual(
    clampToViewport({ x: 9999, y: 9999 }, { width: 100, height: 40 }, { width: 800, height: 600 }, { margin: 12, safeArea: { top: 20, right: 30, bottom: 10, left: 8 } }),
    { x: 800 - 100 - (12 + 30), y: 600 - 40 - (12 + 10) },
  );
  assert.deepEqual(
    clampToViewport({ x: 2, y: 2 }, { width: 100, height: 40 }, { width: 800, height: 600 }, { margin: 12, safeArea: { top: 20, left: 8 } }),
    { x: 20, y: 32 },
  );
});

test('FLOATING-COLLISION-04: 动态增删控件自动重排并恢复原始偏好位置', () => {
  const coordinator = createFloatingCollisionCoordinator({
    getViewport: () => VIEWPORT,
    margin: 16,
    gap: 12,
    window: null,
  });
  const makeEl = (width, height) => ({
    style: {},
    getBoundingClientRect: () => ({ left: 0, top: 0, width, height }),
  });
  const follower = coordinator.register('switcher', {
    element: makeEl(100, 36),
    priority: 5,
    preferred: { x: 400, y: 400 },
  });
  assert.equal(follower.layout.y, 400);

  const anchor = coordinator.register('assistant', {
    element: makeEl(120, 44),
    priority: 10,
    preferred: { x: 400, y: 400 },
  });
  assert.equal(anchor.layout.y, 400);
  assert.equal(follower.layout.y, 400 - 36 - 12);
  assert.equal(follower.layout.moved, true);

  // 移除高优先级控件后，剩余控件回到偏好锚点
  anchor.unregister();
  assert.equal(follower.layout.y, 400);
  assert.equal(follower.layout.moved, false);
  assert.equal(follower.layout.x, 400);
  coordinator.destroy();
});

test('FLOATING-COLLISION-05: 多控件级联避让且全部保持安全间距与边界', () => {
  const layouts = resolveFloatingLayouts([
    { id: 'a', x: 16, y: 740, width: 968, height: 44, priority: 10, order: 0 },
    { id: 'b', x: 16, y: 740, width: 968, height: 36, priority: 5, order: 1 },
    { id: 'c', x: 16, y: 740, width: 968, height: 36, priority: 5, order: 2 },
  ], { viewport: VIEWPORT, margin: 16, gap: 12 });
  const byId = Object.fromEntries(layouts.map((layout) => [layout.id, layout]));
  assert.equal(byId.a.y, 740);
  assert.equal(byId.b.y, 740 - 36 - 12);
  assert.equal(byId.c.y, 740 - 36 - 12 - 36 - 12);
  for (const layout of layouts) {
    assert.ok(layout.x >= 16 && layout.x + layout.width <= VIEWPORT.width - 16);
    assert.ok(layout.y >= 16 && layout.y + layout.height <= VIEWPORT.height - 16);
  }
  assert.equal(rectsIntersect(byId.a, byId.b, 12), false);
  assert.equal(rectsIntersect(byId.b, byId.c, 12), false);
  assert.equal(rectsIntersect(byId.a, byId.c, 12), false);
});

test('FLOATING-COLLISION-06: 最近拖动控件优先保留拖拽落点，其余控件自动避让', () => {
  const layouts = resolveFloatingLayouts([
    { id: 'assistant', x: 400, y: 400, width: 120, height: 44, priority: 10, lastDraggedAt: 0 },
    { id: 'switcher', x: 400, y: 400, width: 100, height: 36, priority: 5, lastDraggedAt: 20 },
  ], { viewport: VIEWPORT, margin: 16, gap: 12 });
  const byId = Object.fromEntries(layouts.map((layout) => [layout.id, layout]));
  assert.equal(byId.switcher.x, 400);
  assert.equal(byId.switcher.y, 400);
  assert.equal(byId.assistant.y, 400 - 44 - 12);
  assert.equal(rectsIntersect(byId.assistant, byId.switcher, 12), false);
});
