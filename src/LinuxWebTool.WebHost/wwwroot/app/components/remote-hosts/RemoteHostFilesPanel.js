import { defineComponent, ref, watch, onBeforeUnmount } from 'vue';
import { toast } from '../../store/toast.js';
import { formatBytes } from '../../utils/format.js';
import { useRemoteFileSession } from '../../composables/useRemoteFileSession.js';
import AppIcon from '../AppIcon.js';
import RemoteHostFileDialog from './RemoteHostFileDialogs.js';
import RemoteHostFileEditorModal from './RemoteHostFileEditorModal.js';
import RemoteHostUploadTray from './RemoteHostUploadTray.js';

export default defineComponent({
  name: 'RemoteHostFilesPanel',
  components: { AppIcon, RemoteHostFileDialog, RemoteHostFileEditorModal, RemoteHostUploadTray },
  props: { host: { type: Object, default: null } },
  emits: ['close', 'open-terminal'],
  setup(props, { emit }) {
    const session = useRemoteFileSession();
    const fileUploadInput = ref(null);
    const dialog = ref(null);
    const editorEntry = ref(null);
    const dragActive = ref(false);
    let dragDepth = 0;

    watch(() => props.host, (next) => {
      if (next) void session.open(next);
    });

    function close() {
      session.close();
      emit('close');
    }
    function openTerminal() {
      if (props.host) emit('open-terminal', props.host);
    }
    function triggerUpload() { fileUploadInput.value?.click(); }
    function onFileSelected(event) {
      const files = Array.from(event.target?.files || []);
      if (files.length) session.enqueueFiles(files, session.currentPath.value || '/');
      if (event.target) event.target.value = '';
    }
    function openEntry(entry) {
      if (entry.isDirectory) void session.loadFiles(entry.path);
      else editorEntry.value = entry;
    }
    function openDialog(type, entry = null) {
      if (type === 'mkdir') dialog.value = { type, title: '新建远程目录', label: '目录名称', placeholder: '请输入文件夹名称', confirmText: '创建' };
      else if (type === 'rename') dialog.value = { type, title: '重命名', label: '新名称', initialValue: entry.name, confirmText: '确认', entry };
      else if (type === 'copy') dialog.value = { type, title: '复制文件 / 目录', label: '目标路径 / 副本名称', initialValue: entry.path + '_copy', confirmText: '确认复制', entry };
      else if (type === 'move') dialog.value = { type, title: '移动文件 / 目录', label: '目标目录 / 新完整路径', initialValue: entry.path, confirmText: '确认移动', entry };
      else if (type === 'chmod') {
        const mode = entry.permissions && entry.permissions.length >= 9 ? entry.permissions.slice(1, 10) : '644';
        dialog.value = { type, title: '修改权限', label: '八进制权限 (如 644 或 0755)', initialValue: '', hint: '当前权限: ' + (entry.permissions || '—'), placeholder: '644', confirmText: '修改权限', entry };
      }
    }
    async function confirmDialog(value) {
      const current = dialog.value;
      if (!current) return;
      let ok = false;
      if (current.type === 'mkdir') ok = await session.createDirectory(value);
      else if (current.type === 'rename') ok = await session.renameEntry(current.entry, value);
      else if (current.type === 'copy') ok = await session.copyEntry(current.entry, value);
      else if (current.type === 'move') ok = await session.moveEntry(current.entry, value);
      else if (current.type === 'chmod') ok = await session.chmodEntry(current.entry, value);
      if (ok !== false) dialog.value = null;
    }
    function cancelDialog() { dialog.value = null; }
    function onDragEnter(event) { event.preventDefault(); dragDepth += 1; dragActive.value = true; }
    function onDragOver(event) { event.preventDefault(); }
    function onDragLeave(event) { event.preventDefault(); dragDepth = Math.max(0, dragDepth - 1); if (dragDepth === 0) dragActive.value = false; }
    function onDrop(event) {
      event.preventDefault();
      dragDepth = 0;
      dragActive.value = false;
      const files = Array.from(event.dataTransfer?.files || []);
      if (!files.length) { toast.info('未检测到可上传的文件'); return; }
      session.enqueueFiles(files, session.currentPath.value || '/');
    }
    function editSaved() {
      const path = session.currentPath.value;
      editorEntry.value = null;
      void session.loadFiles(path);
    }
    function closeEditor() { editorEntry.value = null; }
    function onUploadClick(id) { session.cancelUpload(id); }
    function onUploadRetry(id) { session.retryUpload(id); }
    function onUploadRemove(id) { session.removeUpload(id); }
    function onUploadClear() { session.clearFinishedUploads(); }

    onBeforeUnmount(() => { session.dispose(); });

    return {
      ...session, fileUploadInput, dialog, editorEntry, dragActive,
      formatBytes,
      close, openTerminal, triggerUpload, onFileSelected, openEntry, openDialog,
      confirmDialog, cancelDialog, onDragEnter, onDragOver, onDragLeave, onDrop,
      editSaved, closeEditor, onUploadClick, onUploadRetry, onUploadRemove, onUploadClear,
    };
  },
  template: `
    <div v-if="host" class="fixed inset-0 z-dropdown flex items-center justify-center bg-scrim-strong backdrop-blur-sm p-2 sm:p-4" role="dialog" aria-modal="true" aria-label="远程文件系统 (SFTP)" data-backdrop-dismiss="locked">
      <div class="panel w-full max-w-5xl h-[85vh] flex flex-col border-line-strong shadow-2xl overflow-hidden">
        <div class="flex items-center justify-between gap-2 px-4 py-2.5 bg-surface-1 border-b border-line-subtle shrink-0">
          <div class="flex items-center gap-2 min-w-0 text-xs">
            <AppIcon class="text-action shrink-0" name="folder" :size="16" />
            <span class="font-semibold text-fg-primary">远程文件系统 (SFTP)</span>
            <span class="text-fg-muted">·</span>
            <span class="text-action-soft font-mono truncate">{{ host?.name }} ({{ host?.host }})</span>
          </div>
          <div class="flex items-center gap-1 shrink-0">
            <button type="button" class="btn btn-secondary btn-xs" title="在终端中打开" @click="openTerminal()">
              <AppIcon name="terminal" :size="14" />
            </button>
            <button type="button" class="text-fg-secondary hover:text-fg-primary text-lg px-2 cursor-pointer" aria-label="关闭文件面板" @click="close()">×</button>
          </div>
        </div>
        <div class="flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-2 px-4 py-2 bg-surface-0/60 border-b border-line-subtle/80 text-xs shrink-0">
          <div class="flex items-center gap-2 flex-1 min-w-0">
            <button type="button" class="btn btn-secondary btn-xs shrink-0" :disabled="currentPath === '/'" title="返回上一级" @click="goUpDir()">上一级</button>
            <button type="button" class="btn btn-secondary btn-xs shrink-0" title="返回远程主目录" @click="goHome()">主目录</button>
            <div class="flex items-center gap-1 overflow-x-auto py-0.5">
              <span v-for="(seg, idx) in breadcrumbSegments" :key="seg.path" class="inline-flex items-center shrink-0">
                <span v-if="idx > 0" class="text-fg-muted mr-1">/</span>
                <button type="button" class="hover:text-action-soft text-fg-secondary cursor-pointer" @click="loadFiles(seg.path)">{{ seg.name }}</button>
              </span>
            </div>
          </div>
          <div class="flex flex-wrap items-center gap-2">
            <div class="flex items-center min-w-0">
              <input v-model="pathInput" type="text" class="input w-40 font-mono rounded-r-none" placeholder="输入绝对路径" @keyup.enter="jumpToPath()" />
              <button type="button" class="btn btn-secondary btn-xs rounded-l-none border-l-0" @click="jumpToPath()">前往</button>
            </div>
            <input ref="fileUploadInput" type="file" multiple class="hidden" @change="onFileSelected($event)" />
            <button type="button" class="btn btn-secondary btn-xs" :disabled="loading" title="上传文件到当前目录" @click="triggerUpload()">
              <AppIcon name="upload" :size="14" /><span>上传</span>
            </button>
            <button type="button" class="btn btn-secondary btn-xs" @click="openDialog('mkdir')"><AppIcon name="plus" :size="14" /> 新建</button>
            <button type="button" class="btn btn-secondary btn-xs" :class="showHidden ? 'border-action/60 text-action-soft' : ''" title="显示/隐藏点文件" @click="toggleHidden()">
              <AppIcon :name="showHidden ? 'eye' : 'eyeOff'" :size="14" />
            </button>
            <button v-if="selectedPaths.length" type="button" class="btn btn-xs btn-danger" @click="deleteSelected()">删除所选 ({{ selectedPaths.length }})</button>
            <button type="button" class="btn btn-secondary btn-xs" :disabled="loading" title="刷新" @click="loadFiles(currentPath)"><AppIcon name="refresh" :size="14" /></button>
          </div>
        </div>
        <RemoteHostUploadTray :items="uploadItems" @cancel="onUploadClick($event)" @retry="onUploadRetry($event)" @remove="onUploadRemove($event)" @clear="onUploadClear()" />
        <div v-if="error" class="p-3 bg-danger/10 border-b border-danger/40 text-danger text-xs flex items-center justify-between shrink-0">
          <span class="inline-flex items-start gap-1.5 min-w-0"><AppIcon class="shrink-0 mt-0.5" name="alert" :size="14" /><span class="break-words min-w-0">{{ error }}</span></span>
          <button type="button" class="text-danger hover:text-danger underline" @click="goHome()">返回主目录</button>
        </div>
        <div v-if="meta.degraded" class="px-4 py-2 bg-warning/10 border-b border-warning/40 text-warning text-xs flex items-center gap-2 shrink-0">
          <AppIcon class="shrink-0" name="alert" :size="14" />
          <span class="break-words min-w-0">SFTP 已降级至命令模式{{ meta.degradedReason ? '（' + meta.degradedReason + '）' : '' }}，部分操作能力可能受限</span>
        </div>
        <div v-if="meta.warnings?.length" class="px-4 py-2 bg-warning/10 border-b border-warning/40 text-warning text-xs break-words shrink-0">
          警告: {{ meta.warnings.join(', ') }}
        </div>
        <div
          class="flex-1 min-h-0 overflow-y-auto p-4 bg-surface-1/30 relative"
          @dragenter="onDragEnter($event)"
          @dragover="onDragOver($event)"
          @dragleave="onDragLeave($event)"
          @drop="onDrop($event)">
          <div v-if="dragActive" class="absolute inset-0 z-10 flex items-center justify-center bg-action/10 border-2 border-dashed border-action/60 pointer-events-none text-action-soft text-sm">
            释放以上传文件到当前目录
          </div>
          <div v-if="loading && entries.length === 0" class="flex flex-col items-center justify-center h-48 text-fg-secondary text-xs gap-3">
            <div class="flex items-center gap-2"><span class="animate-spin text-lg text-action">↻</span><span>正在读取远程目录 ({{ currentPath || '主目录' }})...</span></div>
            <button type="button" class="px-2.5 py-1 text-xs text-danger border border-danger/40 rounded bg-danger/10" @click="loadFiles(currentPath)">取消等待</button>
          </div>
          <div v-else-if="!error && visibleEntries.length === 0" class="flex flex-col items-center justify-center h-48 text-fg-muted text-xs gap-2">
            <AppIcon class="text-3xl" name="folderOpen" :size="16" />
            <span>{{ meta.engine === 'exec' ? '当前目录为空（命令模式）' : '当前目录为空' }}</span>
          </div>
          <table v-else class="data-table">
            <thead>
              <tr>
                <th class="w-8"><span class="sr-only">选择</span></th>
                <th class="w-1/2">名称</th>
                <th>权限</th>
                <th>大小</th>
                <th>修改时间</th>
                <th class="text-right">操作</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="entry in visibleEntries" :key="entry.path" class="hover:bg-action/15 cursor-pointer" @click="openEntry(entry)">
                <td @click.stop="">
                  <input type="checkbox" :checked="selectedPaths.includes(entry.path)" :aria-label="'选择 ' + entry.name" @change="toggleSelect(entry.path)" />
                </td>
                <td class="font-medium text-fg-primary">
                  <div class="flex items-center gap-2">
                    <AppIcon :name="entry.isDirectory ? 'folder' : 'file'" :size="14" />
                    <span class="truncate hover:text-action-soft" :title="entry.name">{{ entry.name }}</span>
                  </div>
                </td>
                <td class="font-mono text-fg-secondary text-xs">{{ entry.permissions || '—' }}</td>
                <td class="font-mono text-fg-secondary text-xs">{{ entry.isDirectory ? '—' : formatBytes(entry.size) }}</td>
                <td class="text-fg-secondary text-xs">{{ formatTime(entry.lastModified) }}</td>
                <td class="text-right" @click.stop="">
                  <div class="flex items-center justify-end gap-2 text-xs flex-wrap">
                    <button v-if="!entry.isDirectory" type="button" class="text-action hover:text-action-soft cursor-pointer" @click="editorEntry = entry">编辑</button>
                    <button type="button" class="text-success cursor-pointer" @click="downloadEntry(entry)">下载</button>
                    <button type="button" class="text-warning cursor-pointer" @click="openDialog('copy', entry)">复制</button>
                    <button type="button" class="text-info cursor-pointer" @click="openDialog('move', entry)">移动</button>
                    <button type="button" class="text-fg-secondary hover:text-fg-primary cursor-pointer" @click="openDialog('rename', entry)">重命名</button>
                    <button type="button" class="text-action hover:text-action-soft cursor-pointer" @click="openDialog('chmod', entry)">权限</button>
                    <button type="button" class="text-danger cursor-pointer" @click="deleteEntry(entry)">删除</button>
                  </div>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>
      <RemoteHostFileDialog :dialog="dialog" @confirm="confirmDialog($event)" @cancel="cancelDialog()" />
      <RemoteHostFileEditorModal v-if="editorEntry" :host-id="host.id" :path="editorEntry.path" :name="editorEntry.name" @close="closeEditor()" @saved="editSaved()" />
    </div>
  `,
});
