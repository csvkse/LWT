// Excel 表格预览面板：SheetJS 离线解析、工作表标签、搜索过滤、1000 行截断与桌面表格/移动卡片。
import { computed, defineComponent, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { formatBytes } from '../../utils/format.js';
import AppIcon from '../AppIcon.js';
import EmptyState from '../EmptyState.js';
import { OFFICE_PREVIEW_MAX_BYTES, fetchOfficeArrayBuffer, loadSheetJs } from './officeVendorLoader.js';

export const MAX_EXCEL_PREVIEW_ROWS = 1000;

function cellText(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (value instanceof Date) return value.toISOString();
  return String(value);
}

export default defineComponent({
  name: 'ExcelPreviewPane',
  components: { AppIcon, EmptyState },
  props: {
    filePath: { type: String, default: '' },
    fileName: { type: String, default: '' },
    target: { type: String, default: 'container' },
    totalSize: { type: [Number, String], default: 0 },
  },
  emits: ['download'],
  setup(props, { emit }) {
    const loading = ref(false);
    const error = ref('');
    const hasLoaded = ref(false);
    const sheetNames = ref([]);
    const activeSheet = ref('');
    const search = ref('');
    const forceLoad = ref(false);
    const workbook = ref(null);

    let activeController = null;
    let requestSeq = 0;
    let mounted = false;
    let lastSource = '';
    let xlsxLib = null;

    const totalBytes = computed(() => {
      const value = Number(props.totalSize);
      return Number.isFinite(value) && value > 0 ? value : 0;
    });
    const maxMegabytes = Math.round(OFFICE_PREVIEW_MAX_BYTES / (1024 * 1024));
    const overLimit = computed(() => !forceLoad.value && totalBytes.value > OFFICE_PREVIEW_MAX_BYTES);
    const sizeGuardText = computed(() => `文件大小 ${formatBytes(totalBytes.value)} 超过 ${maxMegabytes}MB 预览上限，直接加载可能导致浏览器卡顿或内存溢出。可下载后本地查看，或确认仍要加载。`);

    const rawRows = computed(() => {
      const wb = workbook.value;
      const sheetName = activeSheet.value;
      if (!wb || !sheetName || !wb.Sheets || !xlsxLib || !xlsxLib.utils || typeof xlsxLib.utils.sheet_to_json !== 'function') return [];
      const sheet = wb.Sheets[sheetName];
      if (!sheet) return [];
      try {
        const rows = xlsxLib.utils.sheet_to_json(sheet, { header: 1, raw: false, defval: '', blankrows: false });
        if (!Array.isArray(rows)) return [];
        return rows.map((row) => (Array.isArray(row) ? Array.from(row) : []));
      } catch {
        return [];
      }
    });
    const totalCols = computed(() => rawRows.value.reduce((max, row) => Math.max(max, row.length), 0));
    const headerRow = computed(() => Array.from(rawRows.value[0] || [], cellText));
    const bodyRows = computed(() => rawRows.value.slice(1).map((row) => Array.from(row, cellText)));
    const totalRows = computed(() => bodyRows.value.length);
    const hasRows = computed(() => rawRows.value.length > 0);
    const filteredBody = computed(() => {
      const needle = search.value.trim().toLowerCase();
      if (!needle) return bodyRows.value;
      const terms = needle.split(/\s+/).filter(Boolean);
      return bodyRows.value.filter((row) => {
        const haystack = row.join('\n').toLowerCase();
        return terms.every((term) => haystack.includes(term));
      });
    });
    const matchedRows = computed(() => filteredBody.value.length);
    const displayedBody = computed(() => filteredBody.value.slice(0, MAX_EXCEL_PREVIEW_ROWS));
    const truncated = computed(() => filteredBody.value.length > MAX_EXCEL_PREVIEW_ROWS);
    const sourceTruncated = computed(() => bodyRows.value.length > MAX_EXCEL_PREVIEW_ROWS);
    const truncatedNote = computed(() => {
      if (truncated.value) return `仅显示前 ${MAX_EXCEL_PREVIEW_ROWS} 行匹配结果（共匹配 ${matchedRows.value} 行），可缩小搜索范围。`;
      if (sourceTruncated.value) return `最多展示前 ${MAX_EXCEL_PREVIEW_ROWS} 行（当前工作表共 ${bodyRows.value.length} 行数据），可搜索过滤或切换工作表。`;
      return '';
    });

    const emitDownload = () => emit('download');
    const clearSearch = () => { search.value = ''; };

    function cancelActive() {
      if (!activeController) return;
      try { activeController.abort(); } catch { /* ignore */ }
      activeController = null;
    }

    function resetData() {
      workbook.value = null;
      sheetNames.value = [];
      activeSheet.value = '';
      search.value = '';
      hasLoaded.value = false;
      xlsxLib = null;
    }

    async function loadWorkbook() {
      cancelActive();
      const seq = ++requestSeq;
      const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
      activeController = controller;
      resetData();
      error.value = '';
      loading.value = false;
      if (overLimit.value || !props.filePath) return;
      loading.value = true;
      const stale = () => seq !== requestSeq || Boolean(controller && controller.signal && controller.signal.aborted);
      try {
        const XLSX = await loadSheetJs();
        if (stale()) return;
        if (!XLSX || typeof XLSX.read !== 'function') throw new Error('Excel 解析组件不可用');
        const buffer = await fetchOfficeArrayBuffer(props.filePath, props.target || 'container', { signal: controller ? controller.signal : undefined });
        if (stale()) return;
        const parsed = XLSX.read(new Uint8Array(buffer), { type: 'array' });
        if (stale()) return;
        const names = parsed && Array.isArray(parsed.SheetNames) ? parsed.SheetNames.slice() : [];
        xlsxLib = XLSX;
        workbook.value = parsed || null;
        sheetNames.value = names;
        activeSheet.value = names[0] || '';
        hasLoaded.value = true;
      } catch (err) {
        if (stale() || (err && err.name === 'AbortError')) return;
        error.value = (err && err.message) || 'Excel 表格加载失败';
        resetData();
      } finally {
        if (seq === requestSeq) {
          loading.value = false;
          if (activeController === controller) activeController = null;
        }
      }
    }

    function syncAndLoad() {
      const key = `${props.filePath}|${props.target || 'container'}`;
      if (key !== lastSource) {
        lastSource = key;
        forceLoad.value = false;
      }
      if (mounted) loadWorkbook();
    }

    function confirmForceLoad() {
      forceLoad.value = true;
      loadWorkbook();
    }
    function selectSheet(sheetName) {
      if (!sheetName || sheetName === activeSheet.value) return;
      activeSheet.value = sheetName;
      search.value = '';
    }

    watch(() => [props.filePath, props.target, props.totalSize], syncAndLoad);
    onMounted(() => {
      mounted = true;
      syncAndLoad();
    });
    onBeforeUnmount(() => {
      mounted = false;
      cancelActive();
      requestSeq += 1;
      xlsxLib = null;
    });

    return {
      loading, error, hasLoaded, sheetNames, activeSheet, search, forceLoad,
      overLimit, sizeGuardText, headerRow, bodyRows, totalRows, totalCols, hasRows, matchedRows,
      displayedBody, truncated, sourceTruncated, truncatedNote,
      maxRows: MAX_EXCEL_PREVIEW_ROWS,
      emitDownload, loadWorkbook, confirmForceLoad, selectSheet, clearSearch,
    };
  },
  template: `
    <div class="h-full min-h-0 min-w-0 flex flex-col overflow-hidden">
      <div v-if="overLimit" class="p-4" data-testid="excel-size-guard">
        <EmptyState icon="alert" title="文件过大，暂不加载预览" :description="sizeGuardText" action-label="仍要加载预览" @action="confirmForceLoad()">
          <button type="button" class="btn btn-xs hit-target" @click="emitDownload()"><AppIcon name="download" :size="14" /><span>下载文件</span></button>
        </EmptyState>
      </div>
      <template v-else>
        <div class="flex flex-none flex-wrap items-center gap-1.5 px-3 py-2 border-b border-line-subtle bg-surface-1 text-xs" data-testid="excel-toolbar">
          <span class="badge border-action/50 text-action-soft">Excel</span>
          <input v-model="search" type="text" class="input hit-target min-w-0 flex-1" placeholder="搜索单元格内容" aria-label="搜索表格" />
          <button type="button" class="btn btn-xs hit-target" title="下载文件" data-testid="excel-download" @click="emitDownload()"><AppIcon name="download" :size="14" /><span>下载</span></button>
        </div>
        <div v-if="sheetNames.length" class="flex flex-none flex-wrap items-center gap-1 px-3 py-1.5 border-b border-line-subtle bg-surface-1" role="tablist" aria-label="工作表" data-testid="excel-sheet-tabs">
          <button v-for="sheetName in sheetNames" :key="sheetName" type="button" role="tab" class="btn btn-xs hit-target" :class="sheetName === activeSheet ? 'btn-primary' : ''" :aria-selected="sheetName === activeSheet ? 'true' : 'false'" @click="selectSheet(sheetName)">{{ sheetName }}</button>
        </div>
        <div v-if="loading" class="p-4 text-xs text-fg-muted" aria-busy="true" role="status" data-testid="excel-loading">加载中…</div>
        <div v-else-if="error" class="p-4">
          <EmptyState icon="alert" title="Excel 表格预览失败" :description="error" action-label="重试" @action="loadWorkbook()">
            <button type="button" class="btn btn-xs hit-target" @click="emitDownload()"><AppIcon name="download" :size="14" /><span>下载文件</span></button>
          </EmptyState>
        </div>
        <template v-else-if="hasLoaded">
          <div class="flex flex-wrap items-center gap-2 px-3 py-1.5 border-b border-line-subtle bg-surface-1 text-xs text-fg-muted" data-testid="excel-stats">
            <span class="badge border-action/50 text-action-soft">{{ activeSheet || '工作表' }}</span>
            <span>共 {{ totalRows }} 行 / {{ totalCols }} 列</span>
            <span v-if="search.trim()">匹配 {{ matchedRows }} 行</span>
            <span v-if="truncated || sourceTruncated" class="badge border-warning/50 text-warning">仅显示前 {{ maxRows }} 行</span>
          </div>
          <div v-if="truncatedNote" class="shrink-0 px-3 py-1.5 border-b border-line-subtle bg-surface-1 text-xs text-warning" data-testid="excel-truncated-note">{{ truncatedNote }}</div>
          <div v-if="!hasRows" class="p-4">
            <EmptyState icon="listOrdered" title="无表格内容" description="当前工作表没有可解析的行列数据。" action-label="下载文件" @action="emitDownload()" />
          </div>
          <div v-else class="flex-1 min-h-0 overflow-auto list-viewport">
            <EmptyState v-if="search.trim() && !displayedBody.length" icon="search" title="无匹配行" :description="'没有符合「' + search + '」的单元格内容。'" action-label="清空搜索" @action="clearSearch()" />
            <template v-else>
              <table class="data-table w-full text-xs hidden md:table">
                <thead>
                  <tr><th class="w-12">#</th><th v-for="(cell, ci) in headerRow" :key="ci">{{ cell }}</th></tr>
                </thead>
                <tbody>
                  <tr v-for="(row, ri) in displayedBody" :key="ri">
                    <td class="whitespace-nowrap text-fg-muted">{{ ri + 2 }}</td>
                    <td v-for="(cell, ci) in row" :key="ci" class="whitespace-nowrap">{{ cell }}</td>
                  </tr>
                </tbody>
              </table>
              <div v-if="displayedBody.length" class="md:hidden divide-y divide-line-subtle/40" data-testid="excel-mobile-list">
                <div v-for="(row, ri) in displayedBody" :key="'m-' + ri" class="p-3 flex flex-col gap-1 text-xs min-w-0">
                  <div class="text-fg-muted font-mono">#{{ ri + 2 }}</div>
                  <div v-for="(cell, ci) in row" :key="ci" class="flex items-start gap-2 min-w-0">
                    <span class="shrink-0 text-fg-muted">{{ headerRow[ci] || ('列 ' + (ci + 1)) }}</span>
                    <span class="min-w-0 break-all text-fg-primary">{{ cell }}</span>
                  </div>
                </div>
              </div>
            </template>
          </div>
        </template>
      </template>
    </div>
  `,
});
