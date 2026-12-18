import { reactive } from 'vue';

// 会话级内存态文件剪贴板（遵守 FE-STORAGE，不落盘）
export const filesClipboard = reactive({
  target: '',
  mode: 'copy',
  paths: [],
  sourceDirectory: '',
});

export function clearFilesClipboard() {
  filesClipboard.target = '';
  filesClipboard.mode = 'copy';
  filesClipboard.paths = [];
  filesClipboard.sourceDirectory = '';
}

export function setFilesClipboard({ target = 'container', mode = 'copy', paths = [], sourceDirectory = '' } = {}) {
  const clean = Array.isArray(paths) ? paths.filter((p) => typeof p === 'string' && p) : [];
  if (!clean.length) { clearFilesClipboard(); return filesClipboard; }
  filesClipboard.target = String(target || 'container');
  filesClipboard.mode = mode === 'cut' ? 'cut' : 'copy';
  filesClipboard.paths = clean.slice();
  filesClipboard.sourceDirectory = String(sourceDirectory || '');
  return filesClipboard;
}

export function clipboardHasItems() {
  return filesClipboard.paths.length > 0;
}

export function canPasteToTarget(target) {
  return clipboardHasItems() && filesClipboard.target === String(target || 'container');
}

export function clipboardModeLabel() {
  return filesClipboard.mode === 'cut' ? '剪切' : '复制';
}
