// 全类型相邻文件导航：在当前目录的非目录文件之间切换上一项 / 下一项。
import { computed, defineComponent } from 'vue';
import AppIcon from '../AppIcon.js';

export default defineComponent({
  name: 'PreviewFileNav',
  components: { AppIcon },
  props: {
    filePath: { type: String, default: '' },
    siblings: { type: Array, default: () => [] },
  },
  emits: ['select-entry'],
  setup(props, { emit }) {
    const files = computed(() => (props.siblings || []).filter((item) => item && !item.isDirectory && item.path));
    const index = computed(() => files.value.findIndex((item) => item.path === props.filePath));
    const total = computed(() => files.value.length);
    const position = computed(() => (index.value >= 0 ? index.value + 1 : 0));

    function step(delta) {
      if (total.value < 2 || index.value < 0) return;
      const next = (index.value + delta + total.value) % total.value;
      emit('select-entry', files.value[next]);
    }

    return { index, total, position, step };
  },
  template: `
    <div v-if="total > 1" class="preview-toolbar shrink-0" data-testid="preview-file-nav">
      <button type="button" class="btn btn-xs hit-target preview-icon-btn" aria-label="上一个文件" title="上一个文件" @click="step(-1)"><AppIcon name="chevron-left" :size="16" /></button>
      <span class="text-xs text-fg-muted tabular-nums shrink-0" data-testid="preview-file-position">{{ position }}/{{ total }}</span>
      <button type="button" class="btn btn-xs hit-target preview-icon-btn" aria-label="下一个文件" title="下一个文件" @click="step(1)"><AppIcon name="chevron-right" :size="16" /></button>
    </div>
  `,
});
