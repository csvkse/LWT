import { defineComponent, nextTick, ref, watch } from 'vue';
import AppIcon from './AppIcon.js';

/**
 * 终端内搜索条：纯展示/输入组件，不直接访问 WS 或终端实例。
 * 移动端以绝对定位浮层呈现，不挤压终端绘制高度。
 */
export default defineComponent({
  name: 'TerminalSearchBar',
  components: { AppIcon },
  props: {
    query: { type: String, default: '' },
    matchCount: { type: Number, default: 0 },
    activeIndex: { type: Number, default: -1 },
  },
  emits: ['update:query', 'next', 'prev', 'close', 'case-change'],
  setup(props, { emit }) {
    const inputEl = ref(null);
    const caseSensitive = ref(false);

    function focus() {
      nextTick(() => {
        const el = inputEl.value;
        if (!el) return;
        try { el.focus(); el.select?.(); } catch { /* 忽略聚焦失败 */ }
      });
    }

    watch(() => props.query, () => {}, { immediate: false });

    function onInput(event) {
      emit('update:query', event?.target?.value ?? '');
    }

    function onKeydown(event) {
      if (!event) return;
      if (event.key === 'Escape') {
        event.preventDefault?.();
        emit('close');
        return;
      }
      if (event.key === 'Enter') {
        event.preventDefault?.();
        if (event.shiftKey) emit('prev');
        else emit('next');
      }
    }

    function toggleCase() {
      caseSensitive.value = !caseSensitive.value;
      emit('case-change', caseSensitive.value);
    }

    function close() { emit('close'); }
    function prev() { emit('prev'); }
    function next() { emit('next'); }

    return { inputEl, caseSensitive, focus, onInput, onKeydown, toggleCase, close, prev, next };
  },
  template: `
    <div
      class="absolute top-1.5 right-1.5 z-20 flex items-center gap-1 px-1.5 py-1 rounded-lg bg-surface-0/95 border border-line-subtle shadow-lg backdrop-blur-sm max-w-[calc(100%-0.75rem)]"
      data-testid="terminal-search-bar"
      role="search"
      aria-label="终端内搜索"
      @click.stop
    >
      <input
        ref="inputEl"
        :value="query"
        type="search"
        class="input w-32 sm:w-48 min-w-0 font-mono"
        placeholder="在终端中查找…"
        aria-label="搜索终端输出"
        spellcheck="false"
        autocomplete="off"
        @input="onInput"
        @keydown="onKeydown"
      />
      <span class="text-xs font-mono text-fg-muted whitespace-nowrap tabular-nums min-w-[3.5rem] text-center">
        {{ matchCount > 0 && activeIndex >= 0 ? (activeIndex + 1) + '/' + matchCount : '0/0' }}
      </span>
      <button
        type="button"
        class="btn btn-xs shrink-0"
        :class="caseSensitive ? 'btn-primary' : ''"
        title="区分大小写"
        aria-label="区分大小写"
        @click="toggleCase()"
      >Aa</button>
      <button type="button" class="btn btn-xs shrink-0" title="上一个 (Shift+Enter)" aria-label="上一个匹配" :disabled="!matchCount" @click="prev()">
        <AppIcon name="chevron-up" :size="13" />
      </button>
      <button type="button" class="btn btn-xs shrink-0" title="下一个 (Enter)" aria-label="下一个匹配" :disabled="!matchCount" @click="next()">
        <AppIcon name="chevron-down" :size="13" />
      </button>
      <button type="button" class="btn btn-xs shrink-0" title="关闭 (Esc)" aria-label="关闭搜索" @click="close()">
        <AppIcon name="close" :size="13" />
      </button>
    </div>
  `,
});
