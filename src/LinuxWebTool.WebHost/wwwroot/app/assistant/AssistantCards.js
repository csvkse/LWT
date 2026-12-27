// 可折叠思考卡片与结构化工具调用卡片（Vue 组件，纯展示，由 AssistantPanel 驱动）。
import { computed, defineComponent, ref, watch } from 'vue';
import AppIcon from '../components/AppIcon.js';
import { formatDuration, riskMetaOf, toolStatusMeta } from './AssistantCardState.js';
import { summaryCardBody, summaryCardMeta, summaryCardTitle } from './AssistantContextState.js';

export const ThinkingCard = defineComponent({
  name: 'AssistantThinkingCard',
  components: { AppIcon },
  props: {
    text: { type: String, default: '' },
    streaming: { type: Boolean, default: false },
    durationMs: { type: Number, default: null },
  },
  setup(props) {
    const expanded = ref(props.streaming);
    watch(() => props.streaming, (streaming) => { expanded.value = Boolean(streaming); });
    const chars = computed(() => String(props.text || '').length);
    const title = computed(() => {
      if (props.streaming) return `思考中…（已 ${chars.value} 字）`;
      const duration = formatDuration(props.durationMs);
      return duration ? `已思考 ${duration}（${chars.value} 字，点击${expanded.value ? '收起' : '展开'}）` : `已思考（${chars.value} 字，点击${expanded.value ? '收起' : '展开'}）`;
    });
    return { expanded, title };
  },
  template: `
    <div class="shrink-0 rounded-lg border border-line-subtle bg-surface-0 overflow-hidden">
      <button type="button" class="w-full flex items-center gap-1.5 px-2 py-1 text-left text-[11px] text-fg-secondary hover:bg-surface-2" :aria-expanded="expanded ? 'true' : 'false'" @click="expanded = !expanded">
        <AppIcon name="bulb" :size="13" />
        <span :class="streaming ? 'text-accent' : ''">{{ title }}</span>
      </button>
      <div v-show="expanded" class="px-2 pb-1.5 text-xs leading-relaxed text-fg-secondary whitespace-pre-wrap break-words max-h-40 overflow-y-auto font-mono border-t border-line-subtle pt-1.5">{{ text }}</div>
    </div>
  `,
});

export const ToolCard = defineComponent({
  name: 'AssistantToolCard',
  components: { AppIcon },
  props: {
    card: { type: Object, required: true },
  },
  setup(props) {
    const expanded = ref(false);
    const risk = computed(() => riskMetaOf(props.card?.risk));
    const status = computed(() => toolStatusMeta(props.card));
    const duration = computed(() => formatDuration(props.card?.durationMs));
    const argsJson = computed(() => {
      try { return JSON.stringify(props.card?.arguments || {}, null, 2); } catch { return '{}'; }
    });
    const isError = computed(() => props.card?.status === 'error' || props.card?.status === 'denied');
    const hasFull = computed(() => props.card?.fullResult !== null && props.card?.fullResult !== undefined);
    const fullText = computed(() => {
      if (!expanded.value || !hasFull.value) return '';
      try { return JSON.stringify(props.card.fullResult, null, 2) || ''; } catch { return String(props.card.fullResult); }
    });
    return { expanded, risk, status, duration, argsJson, isError, hasFull, fullText };
  },
  template: `
    <div class="shrink-0 rounded-lg border text-[11px] overflow-hidden" :class="isError ? 'border-danger/40 bg-danger/10' : 'border-line-subtle bg-surface-0'">
      <button type="button" class="w-full flex items-center gap-1.5 px-2 py-1 text-left hover:bg-surface-2" :title="card.argsSummary || card.name" :aria-expanded="expanded ? 'true' : 'false'" @click="expanded = !expanded">
        <AppIcon :name="status.icon" :size="13" :class="status.cls" />
        <span class="font-medium text-fg-primary truncate">{{ card.title || card.name }}</span>
        <span class="font-mono text-fg-muted truncate">{{ card.name }}</span>
        <span class="badge" :class="risk.cls" :title="card.riskReason || risk.title">{{ risk.label }}</span>
        <span class="ml-auto shrink-0 text-fg-secondary" :class="status.cls">{{ status.label }}<span v-if="duration"> · {{ duration }}</span></span>
      </button>
      <div v-show="expanded" class="border-t border-line-subtle px-2 py-1.5 flex flex-col gap-1.5 text-xs">
        <div v-if="card.argsSummary" class="text-fg-secondary break-words">{{ card.argsSummary }}</div>
        <div>
          <div class="text-fg-muted mb-1">参数</div>
          <pre class="output-block max-h-40 overflow-y-auto">{{ argsJson }}</pre>
        </div>
        <div v-if="card.error">
          <div class="text-danger mb-1">{{ card.error.code || '错误' }}</div>
          <pre class="output-block max-h-40 overflow-y-auto whitespace-pre-wrap break-words">{{ card.error.message || '' }}</pre>
        </div>
        <div v-else-if="card.preview || card.summary || hasFull">
          <div class="text-fg-muted mb-1">结果<span v-if="card.truncated">（已截断）</span><span v-if="hasFull" class="ml-1">· 可展开完整结果<template v-if="card.resultRef">（{{ card.resultRef }}）</template></span></div>
          <pre class="output-block max-h-48 overflow-y-auto whitespace-pre-wrap break-words">{{ fullText || card.preview || card.summary }}</pre>
        </div>
        <div v-if="card.approvalStatus" class="text-fg-muted">审批：{{ card.approvalStatus }}</div>
      </div>
    </div>
  `,
});

export const SummaryCard = defineComponent({
  name: 'AssistantSummaryCard',
  components: { AppIcon },
  props: {
    summary: { type: Object, required: true },
  },
  setup(props) {
    const expanded = ref(false);
    const title = computed(() => summaryCardTitle(props.summary));
    const meta = computed(() => summaryCardMeta(props.summary));
    const body = computed(() => summaryCardBody(props.summary));
    return { expanded, title, meta, body };
  },
  template: `
    <div class="rounded-lg border border-line-subtle bg-surface-0 overflow-hidden" data-assistant-summary="true">
      <button type="button" class="w-full flex items-center gap-2 px-2.5 py-1.5 text-left text-xs text-fg-secondary hover:bg-surface-2" :aria-expanded="expanded ? 'true' : 'false'" aria-label="历史摘要" @click="expanded = !expanded">
        <AppIcon name="clock" :size="14" />
        <span class="font-medium text-fg-primary min-w-0 truncate">{{ title }}</span>
        <span v-if="meta" class="ml-auto shrink-0 text-fg-muted">{{ meta }}</span>
      </button>
      <div v-show="expanded" class="px-2.5 pb-2 pt-2 border-t border-line-subtle text-xs leading-relaxed text-fg-secondary whitespace-pre-wrap break-words max-h-48 overflow-y-auto">{{ body }}</div>
    </div>
  `,
});

export default { ThinkingCard, ToolCard, SummaryCard };
