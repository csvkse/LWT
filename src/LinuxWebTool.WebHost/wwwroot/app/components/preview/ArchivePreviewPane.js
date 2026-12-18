// 压缩包清单面板：清单/搜索/移动端卡片/服务端截断提示，支持单条目只读提取预览与下载。
import { computed, defineComponent, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { http, httpDownload } from '../../api/client.js';
import { API } from '../../config.js';
import { formatBytes, formatTime } from '../../utils/format.js';
import { toast } from '../../store/toast.js';
import AppIcon from '../AppIcon.js';
import EmptyState from '../EmptyState.js';

async function fetchJson(endpoint, params) {
  const result = await http(endpoint, { method: 'GET', params });
  if (!result.ok || !result.data) throw new Error(result.message || '读取失败');
  return result.data;
}
function firstValue(source, keys, fallback = '') {
  if (!source) return fallback;
  for (const key of keys) {
    const value = source[key];
    if (value !== undefined && value !== null && value !== '') return value;
  }
  return fallback;
}
function timeLabel(value) {
  if (value === undefined || value === null || value === '') return '—';
  if (typeof value === 'number') return formatTime(value < 1e12 ? value * 1000 : value);
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? String(value) : formatTime(value);
}
function normalizeArchiveEntry(item, index) {
  const path = String(firstValue(item, ['path', 'Path', 'name', 'Name', 'fullName', 'FullName'], ''));
  const isDir = Boolean(firstValue(item, ['isDirectory', 'IsDirectory', 'directory', 'Directory'], false)) || path.endsWith('/');
  const type = firstValue(item, ['type', 'Type'], isDir ? '目录' : '文件');
  return {
    index,
    path,
    isDirectory: isDir,
    type: String(type),
    size: firstValue(item, ['size', 'Size', 'uncompressedSize', 'UncompressedSize', 'originalSize', 'OriginalSize', 'length', 'Length'], undefined),
    compressed: firstValue(item, ['compressedSize', 'CompressedSize', 'compressed', 'Compressed', 'compressedLength', 'CompressedLength', 'packedSize', 'PackedSize'], undefined),
    modified: firstValue(item, ['modified', 'Modified', 'modifiedTime', 'ModifiedTime', 'time', 'Time', 'lastModified', 'LastModified', 'mtime', 'Mtime'], ''),
  };
}

export default defineComponent({
  name: 'ArchivePreviewPane',
  components: { AppIcon, EmptyState },
  props: {
    filePath: { type: String, default: '' },
    target: { type: String, default: 'container' },
  },
  setup(props) {
    const loading = ref(false);
    const error = ref('');
    const format = ref('');
    const entries = ref([]);
    const total = ref(0);
    const truncated = ref(false);
    const search = ref('');
    const activeEntry = ref(null);
    const entryLoading = ref(false);
    const entryError = ref('');
    const entryData = ref(null);
    const drawerCloseRef = ref(null);
    let previewTrigger = null;

    const filtered = computed(() => {
      const keyword = search.value.trim().toLowerCase();
      if (!keyword) return entries.value;
      return entries.value.filter((entry) => entry.path.toLowerCase().includes(keyword) || entry.type.toLowerCase().includes(keyword));
    });

    async function loadArchive() {
      loading.value = true;
      error.value = '';
      entries.value = [];
      total.value = 0;
      format.value = '';
      truncated.value = false;
      search.value = '';
      activeEntry.value = null;
      entryData.value = null;
      entryError.value = '';
      entryLoading.value = false;
      try {
        const payload = await fetchJson(API.files.archive, { path: props.filePath, target: props.target || 'container' });
        const list = Array.isArray(payload) ? payload : firstValue(payload, ['entries', 'Entries', 'items', 'Items', 'files', 'Files'], []);
        format.value = Array.isArray(payload) ? '' : String(firstValue(payload, ['format', 'Format', 'archiveFormat', 'ArchiveFormat', 'type', 'Type'], ''));
        entries.value = (Array.isArray(list) ? list : []).map(normalizeArchiveEntry);
        const declaredTotal = Array.isArray(payload) ? entries.value.length
          : Number(firstValue(payload, ['totalEntries', 'TotalEntries', 'total', 'Total', 'count', 'Count'], entries.value.length));
        total.value = Number.isFinite(declaredTotal) && declaredTotal > 0 ? declaredTotal : entries.value.length;
        truncated.value = Array.isArray(payload) ? false : firstValue(payload, ['truncated', 'Truncated', 'isTruncated', 'IsTruncated'], false) === true;
      } catch (err) {
        error.value = err?.message || '压缩包读取失败';
      } finally {
        loading.value = false;
      }
    }
    async function previewEntry(row) {
      if (!row || row.isDirectory || !row.path) return;
      previewTrigger = typeof document !== 'undefined' ? document.activeElement : null;
      activeEntry.value = row;
      entryLoading.value = true;
      entryError.value = '';
      entryData.value = null;
      try {
        const payload = await fetchJson(API.files.archiveEntry, { path: props.filePath, target: props.target || 'container', entry: row.path });
        entryData.value = {
          entryPath: String(firstValue(payload, ['entryPath', 'EntryPath', 'path', 'Path'], row.path)),
          size: Number(firstValue(payload, ['size', 'Size'], row.size || 0)),
          isBinary: firstValue(payload, ['isBinary', 'IsBinary', 'binary', 'Binary'], false) === true,
          truncated: firstValue(payload, ['truncated', 'Truncated'], false) === true,
          content: String(firstValue(payload, ['content', 'Content'], '')),
        };
        await nextTick();
        const close = drawerCloseRef.value;
        if (close && typeof close.focus === 'function') close.focus();
      } catch (err) {
        entryError.value = err?.message || '读取条目失败';
      } finally {
        entryLoading.value = false;
      }
    }
    function closePreviewEntry(restoreFocus = true) {
      if (!activeEntry.value) return;
      activeEntry.value = null;
      entryData.value = null;
      entryError.value = '';
      entryLoading.value = false;
      const target = previewTrigger;
      previewTrigger = null;
      if (restoreFocus && target && typeof target.focus === 'function') target.focus();
    }
    async function downloadEntry(row) {
      if (!row || row.isDirectory || !row.path) return;
      const result = await httpDownload(API.files.archiveEntry, {
        params: { path: props.filePath, target: props.target || 'container', entry: row.path, download: true },
      });
      if (!result || !result.ok) toast.error(result?.message || '下载条目失败');
    }
    function onWindowKeydown(event) {
      if (!activeEntry.value || !event) return;
      if (event.key === 'Escape') {
        event.preventDefault?.();
        event.stopPropagation?.();
        event.stopImmediatePropagation?.();
        closePreviewEntry(true);
      }
    }

    watch(() => props.filePath, () => loadArchive(), { immediate: true });
    onMounted(() => {
      if (typeof window !== 'undefined' && window.addEventListener) window.addEventListener('keydown', onWindowKeydown, true);
    });
    onBeforeUnmount(() => {
      if (typeof window !== 'undefined' && window.removeEventListener) window.removeEventListener('keydown', onWindowKeydown, true);
      previewTrigger = null;
    });

    return {
      loading, error, format, entries, total, truncated, search, filtered, loadArchive,
      activeEntry, entryLoading, entryError, entryData, drawerCloseRef,
      previewEntry, closePreviewEntry, downloadEntry, onWindowKeydown,
      formatBytes, timeLabel,
      clearSearch: () => { search.value = ''; },
    };
  },
  template: `
    <div class="h-full min-h-0 flex flex-col overflow-hidden">
      <div class="preview-toolbar flex-none px-3 py-2 border-b border-line-subtle bg-surface-1 text-xs" data-testid="archive-toolbar">
        <span class="badge shrink-0 border-action/50 text-action-soft">{{ format || '压缩包' }}</span>
        <span class="hidden sm:inline shrink-0 text-fg-muted">共 {{ total }} 条</span>
        <span v-if="truncated" class="badge shrink-0 border-warning/50 text-warning" title="服务端最多返回前 1000 条">已截断</span>
        <input v-model="search" type="text" class="input hit-target min-w-0 flex-1" placeholder="搜索路径或类型" aria-label="过滤压缩包条目" />
      </div>
      <div v-if="activeEntry" class="shrink-0 flex flex-col max-h-[50%] border-b border-line-subtle bg-surface-1" data-testid="archive-entry-preview">
        <div class="preview-toolbar flex-none px-3 py-2 border-b border-line-subtle text-xs">
          <span class="min-w-0 flex-1 truncate font-mono text-fg-primary" :title="activeEntry.path">{{ activeEntry.path }}</span>
          <span class="badge shrink-0">{{ formatBytes(entryData ? entryData.size : activeEntry.size) }}</span>
          <button type="button" class="btn btn-xs hit-target" @click="downloadEntry(activeEntry)"><AppIcon name="download" :size="14" /><span>下载</span></button>
          <button ref="drawerCloseRef" type="button" class="btn btn-xs hit-target preview-icon-btn" aria-label="关闭条目预览" title="关闭条目预览" @click="closePreviewEntry(true)"><AppIcon name="close" :size="16" /></button>
        </div>
        <div class="min-h-0 flex-1 overflow-auto">
          <div v-if="entryLoading" class="p-3 text-xs text-fg-muted" aria-busy="true" role="status">加载中…</div>
          <div v-else-if="entryError" class="p-3 text-xs text-danger" role="alert">{{ entryError }}</div>
          <div v-else-if="entryData && entryData.isBinary" class="p-3 flex flex-wrap items-center gap-2 text-xs text-warning" data-testid="archive-entry-binary">
            <span class="min-w-0 flex-1">该条目为二进制文件，无法文本预览，可下载查看。</span>
            <button type="button" class="btn btn-xs hit-target" @click="downloadEntry(activeEntry)"><AppIcon name="download" :size="14" /><span>下载条目</span></button>
          </div>
          <div v-else-if="entryData" data-testid="archive-entry-content">
            <div v-if="entryData.truncated" class="px-3 py-2 border-b border-line-subtle text-xs text-warning">内容超过 512KB 预览上限，仅展示前 512KB，可下载完整条目。</div>
            <pre v-if="entryData.content" class="p-3 font-mono text-xs text-fg-secondary whitespace-pre-wrap break-words">{{ entryData.content }}</pre>
            <div v-else class="p-3 text-xs text-fg-muted">条目内容为空</div>
          </div>
        </div>
      </div>
      <div v-if="loading" class="p-4 text-xs text-fg-muted" aria-busy="true" role="status">加载中…</div>
      <div v-else-if="error" class="p-4"><EmptyState icon="alert" title="压缩包读取失败" :description="error" action-label="重试" @action="loadArchive()" /></div>
      <div v-else-if="!entries.length" class="p-4"><EmptyState icon="package" title="压缩包为空" description="该压缩包中没有可列出的条目。" action-label="重新读取" @action="loadArchive()" /></div>
      <template v-else>
        <div v-if="truncated" class="shrink-0 px-3 py-2 border-b border-line-subtle bg-surface-1 text-xs text-warning" data-testid="archive-truncated">服务端仅返回前 1000 条，其余条目已截断。</div>
        <div class="flex-1 min-h-0 overflow-auto list-viewport">
          <EmptyState v-if="!filtered.length" icon="search" title="无匹配条目" :description="'没有符合「' + search + '」的路径或类型。'" action-label="清空搜索" @action="clearSearch()" />
          <table v-else class="data-table w-full text-xs hidden md:table">
            <thead><tr><th>路径</th><th>类型</th><th>原大小</th><th>压缩后大小</th><th>修改时间</th><th>操作</th></tr></thead>
            <tbody>
              <tr v-for="row in filtered" :key="row.index">
                <td class="font-mono break-all">{{ row.path }}</td><td class="whitespace-nowrap">{{ row.type }}</td>
                <td class="whitespace-nowrap">{{ formatBytes(row.size) }}</td><td class="whitespace-nowrap">{{ formatBytes(row.compressed) }}</td>
                <td class="whitespace-nowrap">{{ timeLabel(row.modified) }}</td>
                <td class="whitespace-nowrap">
                  <div class="inline-flex items-center gap-1.5">
                    <button v-if="!row.isDirectory" type="button" class="btn btn-xs hit-target" @click="previewEntry(row)">预览</button>
                    <button v-if="!row.isDirectory" type="button" class="btn btn-xs hit-target" @click="downloadEntry(row)">下载</button>
                    <span v-if="row.isDirectory" class="text-fg-muted">—</span>
                  </div>
                </td>
              </tr>
            </tbody>
          </table>
          <div v-if="filtered.length" class="md:hidden divide-y divide-line-subtle/40" data-testid="archive-mobile-list">
            <div v-for="row in filtered" :key="'m-' + row.index" class="p-3 flex flex-col gap-1 text-xs min-w-0">
              <div class="font-mono break-all text-fg-primary">{{ row.path }}</div>
              <div class="flex flex-wrap items-center gap-2 text-fg-muted">
                <span class="badge">{{ row.type }}</span>
                <span>{{ formatBytes(row.size) }}</span>
                <span v-if="row.compressed !== undefined && row.compressed !== null">压缩后 {{ formatBytes(row.compressed) }}</span>
                <span>{{ timeLabel(row.modified) }}</span>
              </div>
              <div v-if="!row.isDirectory" class="flex items-center gap-1.5 pt-1">
                <button type="button" class="btn btn-xs hit-target" @click="previewEntry(row)">预览</button>
                <button type="button" class="btn btn-xs hit-target" @click="downloadEntry(row)">下载</button>
              </div>
            </div>
          </div>
        </div>
      </template>
    </div>
  `,
});
