// CSV/TSV 表格预览面板：搜索过滤、分隔符切换、行列统计、500 行上限说明与桌面表格/移动卡片。
import { computed, defineComponent, ref } from 'vue';
import EmptyState from '../EmptyState.js';
import { CSV_DELIMITER_OPTIONS, MAX_CSV_PREVIEW_ROWS, buildCsvPreview } from './csvCore.js';

export default defineComponent({
  name: 'CsvPreviewPane',
  components: { EmptyState },
  props: {
    rawText: { type: String, default: '' },
  },
  setup(props) {
    const delimiter = ref('auto');
    const search = ref('');
    const preview = computed(() => buildCsvPreview(props.rawText, { delimiter: delimiter.value, query: search.value }));
    const hasRows = computed(() => preview.value.rows.length > 0);
    const truncatedNote = computed(() => {
      if (preview.value.truncated) return `仅显示前 ${MAX_CSV_PREVIEW_ROWS} 行匹配结果（共匹配 ${preview.value.matchedRows} 行），可缩小搜索范围。`;
      if (preview.value.sourceTruncated) return `最多展示前 ${MAX_CSV_PREVIEW_ROWS} 行（文件共 ${preview.value.totalRows} 行），可搜索过滤或切换分隔符。`;
      return '';
    });
    return {
      delimiter, search, preview, hasRows, truncatedNote,
      delimiterOptions: CSV_DELIMITER_OPTIONS,
      clearSearch: () => { search.value = ''; },
    };
  },
  template: `
    <div class="h-full min-h-0 flex flex-col overflow-hidden">
      <div class="preview-toolbar flex-none px-3 py-2 border-b border-line-subtle bg-surface-1 text-xs" data-testid="csv-toolbar">
        <select v-model="delimiter" class="input hit-target preview-select" aria-label="分隔符">
          <option v-for="opt in delimiterOptions" :key="opt.value" :value="opt.value">{{ opt.label }}</option>
        </select>
        <input v-model="search" type="text" class="input hit-target min-w-0 flex-1" placeholder="搜索单元格内容" aria-label="搜索表格" />
      </div>
      <div class="flex flex-wrap items-center gap-2 px-3 py-1.5 border-b border-line-subtle bg-surface-1 text-xs text-fg-muted" data-testid="csv-stats">
        <span class="badge border-action/50 text-action-soft">{{ preview.delimiterLabel }}</span>
        <span>共 {{ preview.totalRows }} 行 / {{ preview.totalCols }} 列</span>
        <span v-if="search.trim()">匹配 {{ preview.matchedRows }} 行</span>
        <span v-if="preview.truncated || preview.sourceTruncated" class="badge border-warning/50 text-warning">仅显示前 500 行</span>
      </div>
      <div v-if="truncatedNote" class="shrink-0 px-3 py-1.5 border-b border-line-subtle bg-surface-1 text-xs text-warning" data-testid="csv-truncated-note">{{ truncatedNote }}</div>
      <div v-if="!hasRows" class="p-4"><EmptyState icon="listOrdered" title="无表格内容" description="当前文件没有可解析的行列数据。" /></div>
      <div v-else class="flex-1 min-h-0 overflow-auto list-viewport">
        <EmptyState v-if="search.trim() && !preview.body.length" icon="search" title="无匹配行" :description="'没有符合「' + search + '」的单元格内容。'" action-label="清空搜索" @action="clearSearch()" />
        <table v-else class="data-table w-full text-xs hidden md:table">
          <thead>
            <tr><th class="w-12">#</th><th v-for="(cell, ci) in preview.header" :key="ci">{{ cell }}</th></tr>
          </thead>
          <tbody>
            <tr v-for="(row, ri) in preview.body" :key="ri">
              <td class="whitespace-nowrap text-fg-muted">{{ ri + 2 }}</td>
              <td v-for="(cell, ci) in row" :key="ci" class="whitespace-nowrap">{{ cell }}</td>
            </tr>
          </tbody>
        </table>
        <div v-if="preview.body.length" class="md:hidden divide-y divide-line-subtle/40" data-testid="csv-mobile-list">
          <div v-for="(row, ri) in preview.body" :key="'m-' + ri" class="p-3 flex flex-col gap-1 text-xs min-w-0">
            <div class="text-fg-muted font-mono">#{{ ri + 2 }}</div>
            <div v-for="(cell, ci) in row" :key="ci" class="flex items-start gap-2 min-w-0">
              <span class="shrink-0 text-fg-muted">{{ preview.header[ci] || ('列 ' + (ci + 1)) }}</span>
              <span class="min-w-0 break-all text-fg-primary">{{ cell }}</span>
            </div>
          </div>
        </div>
      </div>
    </div>
  `,
});
