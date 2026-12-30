// 扩展格式预览路由壳层：按类型分发至 EPUB / 压缩包 / CSV / HTML / Word / Excel / PPT 子面板。
import { defineComponent } from 'vue';
import ArchivePreviewPane from './ArchivePreviewPane.js';
import ChmPreviewPane from './ChmPreviewPane.js';
import CsvPreviewPane from './CsvPreviewPane.js';
import DocxPreviewPane from './DocxPreviewPane.js';
import EpubPreviewPane from './EpubPreviewPane.js';
import ExcelPreviewPane from './ExcelPreviewPane.js';
import HtmlPreviewPane from './HtmlPreviewPane.js';
import PptxPreviewPane from './PptxPreviewPane.js';

export default defineComponent({
  name: 'ExtraFormatPreview',
  components: {
    ArchivePreviewPane, ChmPreviewPane, CsvPreviewPane, DocxPreviewPane, EpubPreviewPane,
    ExcelPreviewPane, HtmlPreviewPane, PptxPreviewPane,
  },
  props: {
    kind: { type: String, default: '' },
    filePath: { type: String, default: '' },
    fileName: { type: String, default: '' },
    target: { type: String, default: 'container' },
    rawText: { type: String, default: '' },
    totalSize: { type: [Number, String], default: 0 },
  },
  emits: ['download'],
  template: `
    <div class="h-full min-h-0 min-w-0 flex flex-col bg-surface-0 text-fg-secondary">
      <EpubPreviewPane v-if="kind === 'epub'" :file-path="filePath" :file-name="fileName" :target="target" />
      <ChmPreviewPane v-else-if="kind === 'chm'" :file-path="filePath" :file-name="fileName" :target="target" />
      <ArchivePreviewPane v-else-if="kind === 'archive'" :file-path="filePath" :target="target" />
      <HtmlPreviewPane v-else-if="kind === 'html'" :raw-text="rawText" :file-name="fileName" />
      <DocxPreviewPane v-else-if="kind === 'docx'" :file-path="filePath" :file-name="fileName" :target="target" :total-size="totalSize" @download="$emit('download')" />
      <ExcelPreviewPane v-else-if="kind === 'excel'" :file-path="filePath" :file-name="fileName" :target="target" :total-size="totalSize" @download="$emit('download')" />
      <PptxPreviewPane v-else-if="kind === 'pptx'" :file-path="filePath" :file-name="fileName" :target="target" :total-size="totalSize" @download="$emit('download')" />
      <CsvPreviewPane v-else :raw-text="rawText" />
    </div>
  `,
});
