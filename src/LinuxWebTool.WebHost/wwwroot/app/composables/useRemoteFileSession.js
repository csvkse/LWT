import { ref, computed } from 'vue';
import { http, httpDownload, httpUpload, readUiStorage, writeUiStorage } from '../api/client.js';
import { API } from '../config.js';
import { formatTime } from '../utils/format.js';
import { openConfirm } from '../store/modal.js';
import { toast } from '../store/toast.js';
import { createUploadQueue } from '../utils/remoteUploadQueue.js';

const SHOW_HIDDEN_KEY = 'linuxwebtool.remoteFilesShowHidden';

/** 远程 SFTP 文件会话：导航、竞态防护、隐藏文件过滤、上传队列、权限与多选操作。 */
export function useRemoteFileSession() {
  const host = ref(null);
  const currentPath = ref('');
  const pathInput = ref('');
  const loading = ref(false);
  const error = ref('');
  const errorCode = ref('');
  const meta = ref({ engine: '', degraded: false, degradedReason: '', warnings: [], workingDirectory: '' });
  const entries = ref([]);
  const selectedPaths = ref([]);
  const showHidden = ref(Boolean(readUiStorage(SHOW_HIDDEN_KEY, false)));
  const uploadItems = ref([]);
  const lastPathByHost = new Map();
  let loadSeq = 0;
  let pendingUploadSuccess = 0;

  const visibleEntries = computed(() => {
    const list = Array.isArray(entries.value) ? entries.value : [];
    return showHidden.value ? list : list.filter((entry) => !String(entry.name || '').startsWith('.'));
  });

  const breadcrumbSegments = computed(() => {
    const p = currentPath.value || '/';
    if (p === '/') return [{ name: '根目录', path: '/' }];
    const segments = [{ name: '根目录', path: '/' }];
    const parts = p.split('/').filter(Boolean);
    let acc = '';
    for (const part of parts) {
      acc += `/${part}`;
      segments.push({ name: part, path: acc });
    }
    return segments;
  });

  const uploadQueue = createUploadQueue({
    concurrency: 2,
    onUpdate: (items) => {
      uploadItems.value = items;
      const busy = items.some((i) => i.status === 'queued' || i.status === 'uploading');
      if (!busy && pendingUploadSuccess > 0) {
        pendingUploadSuccess = 0;
        void loadFiles(currentPath.value);
      }
    },
    uploadFn: async ({ item, signal, onProgress }) => {
      if (!host.value) return { ok: false, message: '未选择远程主机' };
      const url = API.remoteHosts.fileUpload(host.value.id, item.dir || currentPath.value || '/');
      const res = await httpUpload(url, { file: item.file, signal, onProgress });
      if (res.ok) pendingUploadSuccess += 1;
      return res;
    },
  });

  async function loadFiles(path) {
    if (!host.value) return;
    const target = path || currentPath.value || '~';
    const seq = ++loadSeq;
    loading.value = true;
    error.value = '';
    errorCode.value = '';
    try {
      const res = await http(API.remoteHosts.files(host.value.id), {
        method: 'GET',
        params: { path: target },
        timeoutMs: 20000,
      });
      if (seq !== loadSeq) return;
      if (res.ok && res.data) {
        const data = res.data;
        const resolved = data.currentPath || (target === '~' ? data.workingDirectory : target) || data.workingDirectory || '~';
        currentPath.value = resolved;
        pathInput.value = resolved;
        lastPathByHost.set(host.value.id, resolved);
        meta.value = {
          engine: data.engine || 'sftp',
          degraded: data.degraded === true,
          degradedReason: data.degradedReason || '',
          warnings: Array.isArray(data.warnings) ? data.warnings : [],
          workingDirectory: data.workingDirectory || meta.value.workingDirectory || '',
        };
        entries.value = (data.entries || []).slice().sort((a, b) => {
          if (a.isDirectory && !b.isDirectory) return -1;
          if (!a.isDirectory && b.isDirectory) return 1;
          return a.name.localeCompare(b.name);
        });
        selectedPaths.value = [];
      } else {
        error.value = res.message || '获取远程文件列表失败';
        errorCode.value = res.data?.errorCode || '';
        if (res.data?.workingDirectory) {
          meta.value = { ...meta.value, workingDirectory: res.data.workingDirectory };
        }
        entries.value = [];
        selectedPaths.value = [];
        toast.error(error.value);
      }
    } catch (err) {
      if (seq !== loadSeq) return;
      error.value = err?.message || '加载远程文件发生异常';
      entries.value = [];
      selectedPaths.value = [];
      toast.error(error.value);
    } finally {
      if (seq === loadSeq) loading.value = false;
    }
  }

  function open(nextHost, initialPath = null) {
    host.value = nextHost;
    uploadQueue.clearFinished();
    selectedPaths.value = [];
    error.value = '';
    errorCode.value = '';
    const start = initialPath || lastPathByHost.get(nextHost.id) || '~';
    currentPath.value = start === '~' ? '' : start;
    pathInput.value = start === '~' ? '' : start;
    entries.value = [];
    return loadFiles(start);
  }

  function close() {
    loadSeq += 1;
    host.value = null;
    entries.value = [];
    selectedPaths.value = [];
    uploadQueue.clearFinished();
  }

  function goUpDir() {
    if (!currentPath.value || currentPath.value === '/' || currentPath.value === '~') return;
    const parts = currentPath.value.split('/').filter(Boolean);
    parts.pop();
    void loadFiles('/' + parts.join('/'));
  }

  function goHome() {
    void loadFiles('~');
  }

  function jumpToPath() {
    void loadFiles(pathInput.value?.trim() || '~');
  }

  async function runAction(body) {
    if (!host.value) return { ok: false };
    return http(API.remoteHosts.fileAction(host.value.id), { method: 'POST', body, timeoutMs: 30000 });
  }

  async function createDirectory(name) {
    const clean = String(name || '').trim();
    if (!clean) { toast.error('请输入文件夹名称'); return false; }
    const dirPath = currentPath.value === '/' ? `/${clean}` : `${currentPath.value}/${clean}`;
    const res = await runAction({ action: 'mkdir', path: dirPath });
    if (res.ok) { toast.success('文件夹创建成功'); await loadFiles(currentPath.value); return true; }
    toast.error(res.message || '创建文件夹失败');
    return false;
  }

  async function renameEntry(entry, destName) {
    const dest = String(destName || '').trim();
    if (!dest || dest === entry.name) return true;
    const parent = entry.path.slice(0, entry.path.lastIndexOf('/')) || '/';
    const destPath = parent === '/' ? `/${dest}` : `${parent}/${dest}`;
    const res = await runAction({ action: 'rename', path: entry.path, destination: destPath });
    if (res.ok) { toast.success('重命名成功'); await loadFiles(currentPath.value); return true; }
    toast.error(res.message || '重命名失败');
    return false;
  }

  async function copyEntry(entry, dest) {
    if (!dest?.trim()) { toast.error('请输入复制目标路径'); return false; }
    const res = await runAction({ action: 'copy', path: entry.path, destination: dest.trim() });
    if (res.ok) { toast.success('复制成功'); await loadFiles(currentPath.value); return true; }
    toast.error(res.message || '复制失败');
    return false;
  }

  async function moveEntry(entry, dest) {
    if (!dest?.trim() || dest.trim() === entry.path) return true;
    const res = await runAction({ action: 'move', path: entry.path, destination: dest.trim() });
    if (res.ok) { toast.success('移动成功'); await loadFiles(currentPath.value); return true; }
    toast.error(res.message || '移动失败');
    return false;
  }

  async function chmodEntry(entry, mode) {
    const clean = String(mode || '').trim();
    if (!/^[0-7]{3,4}$/.test(clean)) { toast.error('权限模式必须为 3-4 位八进制数字'); return false; }
    const res = await runAction({ action: 'chmod', path: entry.path, mode: clean });
    if (res.ok) { toast.success('权限修改成功'); await loadFiles(currentPath.value); return true; }
    toast.error(res.message || '权限修改失败');
    return false;
  }

  function deletePaths(paths, recursive) {
    const list = (Array.isArray(paths) ? paths : []).filter(Boolean);
    if (!list.length) return;
    openConfirm({
      title: list.length > 1 ? `删除 ${list.length} 个项目` : (recursive ? '删除远程目录' : '删除远程文件'),
      message: `确定要删除所选远程项目吗？${recursive ? '目录内部的所有子文件与文件夹将被递归清除，且不可恢复！' : '此操作不可恢复！'}`,
      confirmText: '确认删除',
      danger: true,
      onConfirm: async () => {
        let failed = 0;
        for (const path of list) {
          try {
            const res = await runAction({ action: 'delete', path, recursive });
            if (!res.ok) failed += 1;
          } catch { failed += 1; }
        }
        if (failed === 0) toast.success('删除成功');
        else toast.error(`${failed} 个项目删除失败`);
        await loadFiles(currentPath.value);
      },
    });
  }

  function deleteEntry(entry) { deletePaths([entry.path], entry.isDirectory); }

  function deleteSelected() {
    const items = visibleEntries.value.filter((e) => selectedPaths.value.includes(e.path));
    const dirs = items.filter((e) => e.isDirectory).map((e) => e.path);
    const files = items.filter((e) => !e.isDirectory).map((e) => e.path);
    if (!dirs.length && !files.length) return;
    if (dirs.length) deletePaths(dirs, true);
    if (files.length) deletePaths(files, false);
  }

  function toggleSelect(path) {
    selectedPaths.value = selectedPaths.value.includes(path)
      ? selectedPaths.value.filter((p) => p !== path)
      : [...selectedPaths.value, path];
  }

  function toggleHidden() {
    showHidden.value = !showHidden.value;
    writeUiStorage(SHOW_HIDDEN_KEY, showHidden.value);
  }

  async function downloadEntry(entry) {
    if (!host.value || !entry?.path) return;
    if (entry.isDirectory) { toast.warning('暂不支持直接下载整个远程目录，请在远程主机压缩后再下载'); return; }
    toast.info(`正在下载: ${entry.name}...`);
    const res = await httpDownload(API.remoteHosts.fileDownload(host.value.id, entry.path));
    if (res && res.ok) toast.success(`下载完成: ${res.filename || entry.name}`);
  }

  function enqueueFiles(fileList, dir = null) {
    return uploadQueue.enqueue(fileList, { dir: dir || currentPath.value || '/' });
  }

  function cancelUpload(id) { return uploadQueue.cancel(id); }
  function retryUpload(id) { return uploadQueue.retry(id); }
  function removeUpload(id) { return uploadQueue.remove(id); }
  function clearFinishedUploads() { uploadQueue.clearFinished(); }

  function dispose() {
    uploadQueue.dispose();
    host.value = null;
  }

  return {
    host, currentPath, pathInput, loading, error, errorCode, meta, entries, selectedPaths, showHidden,
    uploadItems, visibleEntries, breadcrumbSegments,
    open, close, loadFiles, goUpDir, goHome, jumpToPath,
    createDirectory, renameEntry, copyEntry, moveEntry, chmodEntry,
    deleteEntry, deleteSelected, toggleSelect, toggleHidden, downloadEntry,
    enqueueFiles, cancelUpload, retryUpload, removeUpload, clearFinishedUploads,
    dispose, formatTime,
  };
}
