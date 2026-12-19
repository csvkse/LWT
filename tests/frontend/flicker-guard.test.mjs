import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = path.resolve(__dirname, '../../src/LinuxWebTool.WebHost/wwwroot/app');

function collectJsFiles(dir) {
  const result = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'vendor') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) result.push(...collectJsFiles(full));
    else if (entry.name.endsWith('.js')) result.push(full);
  }
  return result;
}

test('FLICKER-01: 禁止非 v-for 的 <img> 绑定动态 :key（防止切图销毁重建 DOM 闪黑屏）', () => {
  const violations = [];
  for (const file of collectJsFiles(APP_ROOT)) {
    const rel = path.relative(APP_ROOT, file).replace(/\\/g, '/');
    const src = fs.readFileSync(file, 'utf8');
    const tags = src.match(/<img\b[^>]*>/g) || [];
    for (const tag of tags) {
      if (/\bv-for=/.test(tag)) continue;
      if (/\s:key=/.test(tag)) {
        violations.push(`${rel}: ${tag.slice(0, 120)}`);
      }
    }
  }
  assert.deepEqual(violations, [], `发现导致切图闪烁的 <img :key=...>:\n${violations.join('\n')}`);
});

test('FLICKER-02: 图片预览采用离屏双缓冲与延迟加载提示，禁止全舞台同步黑幕遮罩', () => {
  const previewDir = path.join(APP_ROOT, 'components/preview');
  const violations = [];
  for (const file of collectJsFiles(previewDir)) {
    const rel = path.relative(APP_ROOT, file).replace(/\\/g, '/');
    const src = fs.readFileSync(file, 'utf8');
    if (/v-if="[^"]*imageLoading[^"]*"[^>]*absolute\s+inset-0/.test(src)) {
      violations.push(`${rel}: 禁止对 imageLoading 使用全舞台同步 absolute inset-0 遮罩`);
    }
  }
  assert.deepEqual(violations, [], violations.join('\n'));

  const imgPane = fs.readFileSync(path.join(previewDir, 'ImagePreviewPane.js'), 'utf8');
  assert.match(imgPane, /displayedSrc/, 'ImagePreviewPane.js 需使用离屏双缓冲 displayedSrc 保持上一帧直到新图解码完成');
  assert.match(imgPane, /showLoading/, 'ImagePreviewPane.js 需使用延迟加载提示 showLoading 避免缓存命中时闪屏');
  assert.match(imgPane, /setTimeout\(/, 'ImagePreviewPane.js 需延迟触发加载提示');
});

test('FLICKER-03: 列表/表格刷新时禁止无空数据守卫的 v-if="...loading" 推挤已有内容抖动', () => {
  const viewsDir = path.join(APP_ROOT, 'views');
  const violations = [];
  for (const file of collectJsFiles(viewsDir)) {
    const rel = path.relative(APP_ROOT, file).replace(/\\/g, '/');
    const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
    for (let i = 0; i < lines.length - 1; i += 1) {
      const line = lines[i];
      const nextLine = lines[i + 1];
      if (!/v-if="[^"]*\bloading\b[^"]*"/.test(line)) continue;
      if (!/v-else-if="[^"]*!.*(?:\.length|=== 0)/.test(nextLine)) continue;
      const condMatch = line.match(/v-if="([^"]*)"/);
      const cond = condMatch ? condMatch[1] : '';
      if (!/\.length|=== 0|!/.test(cond)) {
        violations.push(`${rel}:${i + 1}: ${line.trim()}`);
      }
    }
  }
  assert.deepEqual(violations, [], `发现刷新时会推挤/清空已有列表的 v-if="loading":\n${violations.join('\n')}`);
});

test('FLICKER-04: PreviewStatus 延迟骨架与 EpubPreviewPane 切章不卸载已有正文', () => {
  const statusSrc = fs.readFileSync(path.join(APP_ROOT, 'components/preview/PreviewStatus.js'), 'utf8');
  assert.match(statusSrc, /showLoading/, 'PreviewStatus.js 应使用延迟 showLoading 避免短耗时切文件骨架闪烁');
  assert.match(statusSrc, /setTimeout\(/, 'PreviewStatus.js 应使用延迟定时器控制骨架显示');

  const epubSrc = fs.readFileSync(path.join(APP_ROOT, 'components/preview/EpubPreviewPane.js'), 'utf8');
  assert.match(epubSrc, /v-if="\(metaLoading \|\| chapterLoading\) && !chapterHtml"/, 'EpubPreviewPane.js 切章时不应卸载已有正文');
});


test('FLICKER-05: 移动端预览防裁切、单指滑动切图、信息抽屉可达与初始聚焦门禁', () => {
  // 全仓禁止 justify-center 与 overflow-x-auto 作用于同一 class 元素（Flex 溢出会把左侧推进负滚动区导致裁切）
  const assets = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'vendor') continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.(?:js|html)$/.test(entry.name)) assets.push(full);
    }
  };
  walk(APP_ROOT);
  const overflowViolations = [];
  for (const file of assets) {
    const rel = path.relative(APP_ROOT, file).replace(/\\/g, '/');
    const src = fs.readFileSync(file, 'utf8');
    for (const [, cls] of src.matchAll(/class\s*=\s*["']([^"']*)["']/g)) {
      if (/\bjustify-center\b/.test(cls) && /\boverflow-x-auto\b/.test(cls)) {
        overflowViolations.push(`${rel}: ${cls.slice(0, 140)}`);
      }
    }
  }
  assert.deepEqual(overflowViolations, [], `发现 justify-center 与 overflow-x-auto 同元素裁切反模式:\n${overflowViolations.join('\n')}`);

  const imgPane = fs.readFileSync(path.join(APP_ROOT, 'components/preview/ImagePreviewPane.js'), 'utf8');
  assert.doesNotMatch(imgPane, /overflow-x-auto/, '图片工具栏不得依赖横向滚动，窄屏左右会被裁切');
  assert.match(imgPane, /shrink-0 flex-nowrap items-center justify-center/, '图片工具栏需单行居中对齐且不依赖横向滚动');
  assert.doesNotMatch(imgPane, /\bflex-wrap\b/, '图片工具栏不得折行产生孤儿行');
  assert.match(imgPane, /SWIPE_NAV_DISTANCE/, '图片面板需声明水平滑动切图阈值');
  assert.match(imgPane, /canSwipeSiblings/, '滑动切图需限定在未放大且未 1:1 状态');
  assert.match(imgPane, /stepSibling\(dx < 0 \? 1 : -1\)/, '滑动切图应映射到父级相邻切换');
  assert.match(imgPane, /min-w-0 flex flex-col/, '图片根容器需 min-w-0 约束，避免工具栏撑宽舞台导致偏左与双滚动条');

  const modal = fs.readFileSync(path.join(APP_ROOT, 'components/FilePreviewModal.js'), 'utf8');
  assert.match(modal, /min-w-0 outline-none/, '弹窗根容器需聚焦无边框且 min-w-0 防撑宽');
  assert.doesNotMatch(modal, /closeBtnRef/, '打开弹窗不得聚焦关闭按钮，避免移动端蓝色焦点框');
  assert.match(modal, /const root = modalRef\.value;[\s\S]*?root\.focus\(\)/, '打开弹窗应聚焦根容器 modalRef');
  assert.equal((modal.match(/<PreviewInfoDrawer\b/g) || []).length, 1, 'PreviewInfoDrawer 仅能挂载单实例');
  assert.match(modal, /ref="infoDrawerRef"/);
  assert.match(modal, /data-testid="preview-info-overflow"/);
  assert.match(modal, /openInfoDrawer\(\); close\(\)/, '移动端溢出菜单需提供文件信息入口');
});

test('FLICKER-06: 移动端 .btn.hit-target 不得用 position:relative 覆写 .absolute/.fixed 定位按钮', () => {
  const css = fs.readFileSync(path.join(APP_ROOT, 'design-system/components.css'), 'utf8');
  assert.doesNotMatch(css, /\.btn\.hit-target\s*\{[^}]*position:\s*relative/, '禁止裸 .btn.hit-target 覆盖 .absolute/.fixed 定位');
  assert.match(css, /\.btn\.hit-target:not\(\.absolute\):not\(\.fixed\)\s*\{[^}]*position:\s*relative/, '需使用 :not(.absolute):not(.fixed) 保护绝对/固定定位按钮');
});

test('FLICKER-07: 底部锚定托盘/浮层防首帧高度跳动、防空洞留白与滚动条重排门禁', () => {
  const css = fs.readFileSync(path.join(APP_ROOT, 'design-system/components.css'), 'utf8');
  assert.doesNotMatch(
    css,
    /\.global-tray-panel\s*\{[^}]*\bheight\s*:/,
    '禁止在 .global-tray-panel 写死 height，避免折叠子菜单时底部出现大块空白'
  );
  assert.match(
    css,
    /\.global-tray-body\s*\{[^}]*scrollbar-gutter:\s*stable/,
    '.global-tray-body 必须声明 scrollbar-gutter: stable，避免滚动条显隐触发换行重排抖动'
  );
  assert.match(
    css,
    /\.global-tray-pinned-flyout\s*\{/,
    '桌面端固定工具需使用独立弹出子菜单 .global-tray-pinned-flyout，避免撑高主面板造成按钮位移'
  );

  // 全仓扫描 *TrayPopover.js / *TrayFlyout.js / *TrayPinnedFlyout.js
  const trayFiles = collectJsFiles(path.join(APP_ROOT, 'components'))
    .filter((f) => /(?:TrayPopover|TrayPinnedFlyout|TrayFlyout)\.js$/.test(path.basename(f)));
  const violations = [];
  for (const file of trayFiles) {
    const rel = path.relative(APP_ROOT, file).replace(/\\/g, '/');
    const src = fs.readFileSync(file, 'utf8');
    // 禁止在 60dvh 的 workspace-tray-panel 内层嵌套更大的 dvh max-h 限制（如 max-h-[65dvh]）
    if (src.includes('workspace-tray-panel')) {
      for (const [, pct] of src.matchAll(/\bmax-h-\[(\d+)dvh\]/g)) {
        if (Number(pct) > 60) {
          violations.push(`${rel}: 内层 max-h-[${pct}dvh] 超过 .workspace-tray-panel 的 60dvh 上限`);
        }
      }
    }
    // 禁止在组件内用局部 ref([]) 异步拉取数据且缺少 loaded/loading 首帧占位（会引起打开后跳高）
    const hasAsyncLoad = /async function\s+load\w*\s*\(/.test(src) || /await\s+http\(/.test(src);
    if (hasAsyncLoad && /setup\s*\([\s\S]*?const\s+\w+\s*=\s*ref\(\[\]\)/.test(src)) {
      if (!/loaded/i.test(src) && !/loading/i.test(src)) {
        violations.push(`${rel}: 存在局部 ref([]) 异步加载且缺少 loaded/loading 首帧占位，打开托盘后会跳高`);
      }
    }
  }
  assert.deepEqual(violations, [], `托盘高度稳定性门禁失败:\n${violations.join('\n')}`);

  // 锁定全局托盘预加载 + 首帧占位契约
  const hostSrc = fs.readFileSync(path.join(APP_ROOT, 'components/GlobalTrayHost.js'), 'utf8');
  const popoverSrc = fs.readFileSync(path.join(APP_ROOT, 'components/GlobalTrayPopover.js'), 'utf8');
  const flyoutSrc = fs.readFileSync(path.join(APP_ROOT, 'components/GlobalTrayPinnedFlyout.js'), 'utf8');
  assert.match(hostSrc, /loadQuickTools\(\)/, 'GlobalTrayHost.js 必须在挂载后预加载固定工具列表');
  assert.match(flyoutSrc, /export const quickPluginsLoaded\s*=\s*ref\(false\)/, 'GlobalTrayPinnedFlyout.js 需导出共享 quickPluginsLoaded 状态');
  assert.match(popoverSrc, /v-if="pinnedTools\.length > 0 \|\| !quickPluginsLoaded"/, 'GlobalTrayPopover.js 需在未加载完成前首帧保留固定工具行高度');
});

test('FLICKER-08: 异步 Popover 列表禁止挂载后无占位动态插入 <section v-if="list.length > 0">', () => {
  const popoverFiles = collectJsFiles(path.join(APP_ROOT, 'components'))
    .filter((f) => /Popover\.js$/.test(path.basename(f)));
  const violations = [];
  for (const file of popoverFiles) {
    const rel = path.relative(APP_ROOT, file).replace(/\\/g, '/');
    const src = fs.readFileSync(file, 'utf8');
    if (!/\bonMounted\s*\(/.test(src)) continue;
    const loadsOnMount = /onMounted\s*\([\s\S]{0,200}\bload\w*\s*\(/.test(src);
    if (!loadsOnMount) continue;
    for (const [, cond] of src.matchAll(/<section\b[^>]*\bv-if="([^"]*\.length\s*>\s*0[^"]*)"/g)) {
      if (!/(?:loaded|loading|ready|pending|initialized)/i.test(cond)) {
        violations.push(`${rel}: 挂载异步加载的 Popover 使用裸 v-if="${cond}"，首帧会缺行随后跳高`);
      }
    }
  }
  assert.deepEqual(violations, [], `Popover 异步插入跳动门禁失败:\n${violations.join('\n')}`);
});
