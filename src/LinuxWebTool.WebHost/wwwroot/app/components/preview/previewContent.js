// 文件预览内容分块加载 composable：统一封装读取/追加/跳尾/保存/重试/编码切换。
// 网络请求仅通过 api/client.js 的 http()，支持注入便于单元测试。

import { computed, ref } from 'vue';
import { http as defaultHttp } from '../../api/client.js';
import { API } from '../../config.js';

const DEFAULT_MAX_BYTES = 262144;

function readValue(source, fallback = '') {
  if (typeof source === 'function') {
    try { return source(); } catch { return fallback; }
  }
  if (source && typeof source === 'object' && 'value' in source) {
    return source.value ?? fallback;
  }
  return source === undefined || source === null ? fallback : source;
}

function textByteLength(value) {
  if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(value || '').length;
  return String(value || '').length;
}

function hexDumpBytes(value) {
  const lines = String(value || '').split('\n').filter((line) => line.length > 0);
  if (!lines.length) return 0;
  const last = lines[lines.length - 1];
  const start = last.indexOf('|');
  const end = last.lastIndexOf('|');
  return (lines.length - 1) * 16 + (start !== -1 && end > start ? end - start - 1 : 0);
}

function requestModeOf(targetMode) {
  if (targetMode === 'hex') return 'hex';
  if (targetMode === 'text') return 'text';
  return 'auto';
}

export function usePreviewContent(options = {}) {
  const httpImpl = options.http || options.request || defaultHttp;
  const filePathSource = options.filePath ?? options.path ?? options.getFilePath ?? '';
  const targetSource = options.target ?? 'container';
  const maxBytes = Number(options.maxBytes) > 0 ? Number(options.maxBytes) : DEFAULT_MAX_BYTES;

  const content = ref('');
  const loadedMode = ref('');
  const offset = ref(0);
  const truncated = ref(Boolean(options.truncated));
  const totalBytes = ref(Number(options.totalBytes ?? options.initialTotalBytes ?? options.entry?.size ?? 0) || 0);
  const binary = ref(Boolean(options.binary ?? options.isBinary ?? false));
  const loading = ref(false);
  const saving = ref(false);
  const error = ref('');
  const saveError = ref('');
  const dirty = ref(false);
  const encoding = ref(String(options.encoding ?? 'auto'));
  const detectedEncoding = ref(String(options.detectedEncoding ?? ''));
  const codeValue = ref(String(options.initialContent ?? ''));
  const mode = ref(String(options.mode ?? 'auto'));
  const lastTargetMode = ref(String(options.mode ?? 'auto'));
  const lastLoad = ref(null);
  let lastAction = '';

  const filePath = computed(() => String(readValue(filePathSource, '') || ''));
  const target = computed(() => String(readValue(targetSource, 'container') || 'container'));
  const readOnly = computed(() => Boolean(readValue(options.isReadOnly, false)));
  const isBinary = binary;
  const loaded = content;
  const canSave = computed(() => !readOnly.value && !binary.value && !truncated.value && !loading.value && !saving.value);

  function emitError(message) {
    if (typeof options.onError === 'function') options.onError(message);
  }
  function emitSaved(payload) {
    if (typeof options.onSaved === 'function') options.onSaved(payload);
  }

  async function loadContent(targetMode = 'auto', append = false, startOffset = 0) {
    const path = filePath.value;
    if (!path) return false;
    loading.value = true;
    error.value = '';
    if (!append) saveError.value = '';
    lastAction = 'load';
    try {
      if (!append) {
        lastTargetMode.value = targetMode || 'auto';
        mode.value = targetMode || 'auto';
      }
      const reqMode = append
        ? (loadedMode.value === 'hex' ? 'hex' : 'text')
        : requestModeOf(targetMode);
      const requestOffset = append ? offset.value : startOffset;
      lastLoad.value = { targetMode: targetMode || 'auto', append: Boolean(append), startOffset: requestOffset };
      const result = await httpImpl(API.files.content, {
        method: 'GET',
        params: {
          path,
          target: target.value,
          mode: reqMode,
          offset: requestOffset,
          maxBytes,
          encoding: encoding.value,
        },
      });
      if (!result || !result.ok || !result.data) {
        error.value = (result && result.message) || '读取文件失败';
        emitError(error.value);
        return false;
      }
      const data = result.data;
      const incoming = data.content ?? '';
      const actualMode = data.mode || reqMode;
      const consumed = actualMode === 'hex' ? hexDumpBytes(incoming) : textByteLength(incoming);
      const baseOffset = append
        ? offset.value
        : (typeof data.offset === 'number' ? data.offset : Math.max(0, startOffset));
      content.value = append ? content.value + incoming : incoming;
      offset.value = typeof data.nextOffset === 'number' ? data.nextOffset : baseOffset + consumed;
      if (data.encoding) detectedEncoding.value = data.encoding;
      loadedMode.value = actualMode;
      binary.value = data.isBinary === true;
      truncated.value = data.truncated === true;
      if (data.totalBytes !== undefined && data.totalBytes !== null) totalBytes.value = data.totalBytes;
      if (!append) {
        codeValue.value = actualMode === 'hex' ? '' : content.value;
        dirty.value = false;
      }
      return true;
    } catch (e) {
      error.value = e?.message || '读取文件失败';
      emitError(error.value);
      return false;
    } finally {
      loading.value = false;
    }
  }

  function clearLoaded() {
    content.value = '';
    loadedMode.value = '';
    offset.value = 0;
    truncated.value = false;
    binary.value = false;
    error.value = '';
    saveError.value = '';
    dirty.value = false;
    codeValue.value = '';
  }

  function reloadFrom(startOffset = 0) {
    clearLoaded();
    return loadContent(lastTargetMode.value || 'auto', false, startOffset);
  }

  function loadMore() {
    if (loading.value || !truncated.value) return Promise.resolve(false);
    return loadContent(loadedMode.value === 'hex' ? 'hex' : 'text', true);
  }

  function loadTail() {
    if (loading.value) return Promise.resolve(false);
    clearLoaded();
    return loadContent(lastTargetMode.value || 'auto', false, -1);
  }

  function setMode(nextMode) {
    const value = String(nextMode || 'auto');
    mode.value = value;
    lastTargetMode.value = value;
    return reloadFrom(0);
  }

  function setEncoding(nextEncoding) {
    encoding.value = String(nextEncoding || 'auto');
    return reloadFrom(0);
  }

  function onEncodingChange() {
    return reloadFrom(0);
  }

  function onModeChange() {
    return reloadFrom(0);
  }

  function onInput(value) {
    codeValue.value = String(value ?? '');
    dirty.value = true;
  }

  function retry() {
    if (lastAction === 'save' && saveError.value) return save();
    if (!lastLoad.value) return Promise.resolve(false);
    const { targetMode, append, startOffset } = lastLoad.value;
    if (append) return loadContent(targetMode, true);
    if (startOffset === -1 || startOffset < 0) {
      clearLoaded();
      return loadContent(targetMode, false, -1);
    }
    return loadContent(targetMode, false, startOffset);
  }

  async function save(contentOverride) {
    if (!canSave.value || saving.value) return false;
    const path = filePath.value;
    if (!path) return false;
    const payload = typeof contentOverride === 'string'
      ? contentOverride
      : (dirty.value ? codeValue.value : content.value);
    saving.value = true;
    saveError.value = '';
    error.value = '';
    lastAction = 'save';
    try {
      const result = await httpImpl(API.files.content, {
        method: 'POST',
        body: { path, content: payload, target: target.value },
      });
      if (result && result.ok) {
        content.value = payload;
        codeValue.value = payload;
        dirty.value = false;
        emitSaved({ path, content: payload, result });
        return true;
      }
      saveError.value = (result && result.message) || '保存失败';
      error.value = saveError.value;
      emitError(saveError.value);
      return false;
    } catch (e) {
      saveError.value = e?.message || '保存失败';
      error.value = saveError.value;
      emitError(saveError.value);
      return false;
    } finally {
      saving.value = false;
    }
  }

  return {
    content,
    loaded,
    loadedMode,
    offset,
    truncated,
    totalBytes,
    binary,
    isBinary,
    loading,
    saving,
    error,
    saveError,
    dirty,
    encoding,
    detectedEncoding,
    codeValue,
    mode,
    filePath,
    target,
    readOnly,
    canSave,
    loadContent,
    clearLoaded,
    reloadFrom,
    loadMore,
    loadTail,
    setMode,
    setEncoding,
    onEncodingChange,
    onModeChange,
    onInput,
    retry,
    save,
  };
}

export const createPreviewContent = usePreviewContent;
export default usePreviewContent;
