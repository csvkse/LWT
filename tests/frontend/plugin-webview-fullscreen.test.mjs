import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  getIconPaths,
  hasIcon,
} from '../../src/LinuxWebTool.WebHost/wwwroot/app/utils/icons.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const modalPath = path.resolve(
  __dirname,
  '../../src/LinuxWebTool.WebHost/wwwroot/app/components/plugins/PluginWebviewModal.js',
);

test('WEBVIEW-FS-01: maximize 与 minimize 图标已在图标注册表中注册', () => {
  assert.equal(hasIcon('maximize'), true);
  assert.equal(hasIcon('minimize'), true);
  assert.ok(getIconPaths('maximize').length >= 4);
  assert.ok(getIconPaths('minimize').length >= 4);
});

test('WEBVIEW-FS-02: PluginWebviewModal 提供全屏入口、悬浮退出控制栏与防遮挡拖拽契约', () => {
  const source = fs.readFileSync(modalPath, 'utf8');

  // 头部提供全屏切换按钮
  assert.match(source, /@click="enterFullscreen\(\)"/);
  assert.match(source, /name="maximize"/);

  // 全屏模式下隐藏头部栏、通过 Teleport 挂载到 body 规避父级 space-y 偏移，展开满屏并显示悬浮退出按钮
  assert.match(source, /<Teleport to="body">/);
  assert.match(source, /fixed inset-0 !m-0/);
  assert.match(source, /v-if="!isFullscreen"/);
  assert.match(source, /isFullscreen \? 'w-full h-full bg-surface-0'/);
  assert.match(source, /data-testid="webview-fullscreen-float"/);
  assert.match(source, /data-testid="webview-exit-fullscreen"/);
  assert.match(source, /@click="exitFullscreen\(\)"/);
  assert.match(source, /name="minimize"/);

  // 悬浮按钮支持拖拽（由 useFloatingDrag 统一接管 window pointermove/up/cancel）且拖拽期间屏蔽 iframe 指针事件
  assert.match(source, /@pointerdown="onFloatPointerDown\(\$event\)"/);
  assert.doesNotMatch(source, /@pointermove|@pointerup|@pointercancel/);
  assert.match(source, /'pointer-events-none': isDraggingFloat/);

  // 支持 Esc 退出全屏与 iframe allow-modals 安全契约
  assert.match(source, /event\.key\s*[!=]==\s*'Escape'/);
  assert.match(source, /sandbox="[^"]*allow-modals[^"]*"/);
});
