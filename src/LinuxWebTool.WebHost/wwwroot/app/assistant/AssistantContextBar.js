// 上下文占用条：紧凑进度条、阈值配色、悬浮预算明细与一键压缩。
import { computed, defineComponent } from 'vue';
import AppIcon from '../components/AppIcon.js';
import { contextTone, contextTooltip, contextUsageLabel, contextUsagePercent } from './AssistantContextState.js';

const BAR_CLASS = Object.freeze({ ok: 'bg-action', warning: 'bg-warning', danger: 'bg-danger' });
const TEXT_CLASS = Object.freeze({ ok: 'text-fg-secondary', warning: 'text-warning', danger: 'text-danger' });

export default defineComponent({
  name: 'AssistantContextBar',
  components: { AppIcon },
  props: {
    usage: { type: Object, default: null },
    busy: { type: Boolean, default: false },
    compacting: { type: Boolean, default: false },
    canCompact: { type: Boolean, default: false },
    disabledReason: { type: String, default: '' },
  },
  emits: ['compact'],
  setup(props) {
    const label = computed(() => contextUsageLabel(props.usage));
    const percent = computed(() => contextUsagePercent(props.usage));
    const tooltip = computed(() => contextTooltip(props.usage));
    const tone = computed(() => contextTone(props.usage));
    const barClass = computed(() => BAR_CLASS[tone.value] || BAR_CLASS.ok);
    const textClass = computed(() => TEXT_CLASS[tone.value] || TEXT_CLASS.ok);
    const disabled = computed(() => !props.canCompact || props.busy || props.compacting);
    const buttonTitle = computed(() => {
      if (props.compacting) return '正在压缩上下文…';
      if (props.busy) return '助手正在处理消息，完成后再压缩';
      if (!props.canCompact) return props.disabledReason || '会话尚未就绪，暂不可压缩';
      return tooltip.value || '压缩上下文';
    });
    return { label, percent, tooltip, tone, barClass, textClass, disabled, buttonTitle };
  },
  template: `
    <div class="px-3 py-1.5 border-b border-line-subtle bg-surface-2 flex items-center gap-2 text-xs min-w-0" data-assistant-context="true">
      <span class="text-fg-muted shrink-0">上下文</span>
      <div class="flex-1 min-w-0 h-1.5 rounded-full bg-surface-0 overflow-hidden" role="progressbar" aria-label="上下文占用" aria-valuemin="0" aria-valuemax="100" :aria-valuenow="percent" :title="tooltip">
        <div class="h-full rounded-full" :class="barClass" :style="{ width: percent + '%' }"></div>
      </div>
      <span class="tabular-nums min-w-0 truncate" :class="textClass" :title="tooltip" data-assistant-context-label="true">{{ label || '统计中…' }}</span>
      <button type="button" class="btn btn-xs shrink-0" :disabled="disabled" :aria-label="compacting ? '正在压缩上下文' : (disabled ? (disabledReason || '压缩上下文不可用') : '压缩上下文')" :title="buttonTitle" @click="$emit('compact')">
        <AppIcon name="refresh" :size="13" /><span class="ml-1">{{ compacting ? '压缩中…' : '压缩' }}</span>
      </button>
    </div>
  `,
});
