// 消息时间线：单一滚动容器、Markdown 渲染、思考/工具卡片、复制/编辑/重试与代码块复制。
import { computed, defineComponent, nextTick, onUnmounted, ref, watch } from 'vue';
import AppIcon from '../components/AppIcon.js';
import { ThinkingCard, ToolCard, SummaryCard } from './AssistantCards.js';
import { ASSISTANT_PRESETS } from './AssistantCommands.js';
import { usageSummaryText } from './AssistantContextState.js';
import { copyToClipboard, renderMarkdown } from './AssistantMarkdown.js';
import { formatBytes } from './AssistantAttachments.js';
import { resolveLightboxSrc } from './AssistantLightbox.js';

export default defineComponent({
  name: 'AssistantMessages',
  components: { AppIcon, ThinkingCard, ToolCard, SummaryCard },
  props: {
    messages: { type: Array, default: () => [] },
    busy: { type: Boolean, default: false },
    editingId: { type: [Number, String], default: null },
    editText: { type: String, default: '' },
    clientId: { type: String, default: '' },
    mode: { type: String, default: 'read_only' },
  },
  emits: ['edit-start', 'edit-input', 'edit-save', 'edit-cancel', 'retry', 'preset', 'preview-image'],
  setup(props, { emit }) {
    const copiedId = ref(null);
    const scrollEl = ref(null);
    const stickToBottom = ref(true);
    let copiedTimer = null;

    function markCopied(id) {
      copiedId.value = id;
      if (copiedTimer !== null) clearTimeout(copiedTimer);
      copiedTimer = setTimeout(() => { copiedId.value = null; copiedTimer = null; }, 1500);
    }

    async function copyMessage(msg) {
      const copied = await copyToClipboard(msg?.text || '');
      if (copied) markCopied(msg.id);
    }

    async function decodeCodeText(button) {
      const block = button?.closest?.('.assistant-code-block');
      const code = block?.querySelector?.('code');
      return code?.textContent || '';
    }

    async function onListClick(event) {
      const button = event?.target?.closest?.('[data-copy-code]');
      if (!button) return;
      const text = await decodeCodeText(button);
      const copied = await copyToClipboard(text);
      if (copied) {
        const original = button.textContent;
        button.textContent = '已复制';
        setTimeout(() => { button.textContent = original || '复制'; }, 1200);
      }
    }

    function onScroll(event) {
      const el = event?.target || scrollEl.value;
      if (!el) return;
      const distance = Number(el.scrollHeight || 0) - Number(el.scrollTop || 0) - Number(el.clientHeight || 0);
      stickToBottom.value = distance <= 48;
    }

    function scrollToBottom(behavior = 'smooth') {
      const el = scrollEl.value;
      if (!el) return;
      if (typeof el.scrollTo === 'function') {
        try { el.scrollTo({ top: el.scrollHeight, behavior }); return; } catch { /* fall through */ }
      }
      el.scrollTop = el.scrollHeight;
    }

    watch(() => props.messages, (next, previous) => {
      const grew = (next?.length || 0) > (previous?.length || 0);
      const last = next?.[next.length - 1];
      if (grew && last?.role === 'user') stickToBottom.value = true;
      if (!stickToBottom.value) return;
      nextTick(() => scrollToBottom('smooth'));
    }, { deep: true });

    const expandedToolGroups = ref({});
    function isToolsExpanded(msg) {
      const key = String(msg?.id ?? '');
      if (key in expandedToolGroups.value) return Boolean(expandedToolGroups.value[key]);
      return (msg?.toolCards || []).some((c) => c.status === 'running' || c.status === 'awaiting');
    }
    function toggleTools(msg) {
      const key = String(msg?.id ?? '');
      expandedToolGroups.value = { ...expandedToolGroups.value, [key]: !isToolsExpanded(msg) };
    }
    function toolGroupSummary(cards = []) {
      const total = cards.length;
      const running = cards.filter((c) => c.status === 'running' || c.status === 'awaiting').length;
      const failed = cards.filter((c) => c.status === 'error' || c.status === 'denied').length;
      if (running) return `正在执行工具（共 ${total} 项，${running} 项进行中）`;
      return failed ? `已完成 ${total} 项工具调用（${failed} 项失败）` : `已完成 ${total} 项工具调用`;
    }

    function isEditing(msg) {
      return props.editingId === msg.id;
    }

    const hasMessages = computed(() => props.messages.length > 0);
    const emptyHint = computed(() => {
      if (props.mode === 'auto_approve') return '暂无消息。当前无限制模式，权限内操作将自动放行（R4 仍禁止）。';
      if (props.mode === 'read_write') return '暂无消息。当前读写模式，可让助手查看或操作页面（写操作前需确认）。';
      return '暂无消息。当前只读模式，可让助手查看当前路由、快照并引导操作。';
    });
    onUnmounted(() => { if (copiedTimer !== null) clearTimeout(copiedTimer); });

    return {
      copiedId, scrollEl, hasMessages, emptyHint, markCopied, copyMessage, onListClick, onScroll, isEditing,
      isToolsExpanded, toggleTools, toolGroupSummary,
      renderMarkdown, formatBytes, presets: ASSISTANT_PRESETS,
      thumbOf: (att) => resolveLightboxSrc(att, props.clientId),
      previewMsgImage: (msg, att) => {
        const images = (msg?.attachments || []).filter((item) => item?.kind === 'image');
        const idx = Math.max(0, images.findIndex((item) => (item.id || item.localId) === (att.id || att.localId)));
        emit('preview-image', { items: images, index: idx });
      },
      usageLine: (msg) => usageSummaryText(msg?.usage, msg?.durationMs),
      applyPreset: (prompt) => emit('preset', prompt),
      onEditInput: (event) => emit('edit-input', event?.target?.value ?? ''),
    };
  },
  template: `
    <div ref="scrollEl" class="flex-1 min-h-0 min-w-0 overflow-y-auto overflow-x-hidden list-viewport px-3 py-2" style="max-height: none" role="log" aria-live="polite" @scroll="onScroll" @click="onListClick($event)">
      <div v-if="!hasMessages" class="flex flex-col items-center gap-3 py-6">
        <p class="text-xs text-fg-muted text-center">{{ emptyHint }}</p>
        <div class="grid grid-cols-1 gap-1.5 w-full max-w-xs" aria-label="快捷预设">
          <button v-for="preset in presets" :key="preset.id" type="button" class="btn btn-xs justify-start text-left min-w-0" :title="preset.prompt" :aria-label="preset.label" @click="applyPreset(preset.prompt)">{{ preset.label }}</button>
        </div>
      </div>
      <div v-else class="flex flex-col gap-3 min-w-0 max-w-full pb-4">
        <div v-for="msg in messages" :key="msg.id" class="flex flex-col gap-1.5 min-w-0 max-w-full" :class="msg.role === 'user' ? 'items-end' : 'items-stretch'">
          <template v-if="msg.role === 'summary'">
            <SummaryCard :summary="msg.summary" />
          </template>
          <template v-else-if="msg.role === 'user'">
            <div v-if="isEditing(msg)" class="w-full min-w-0 max-w-full rounded-lg border border-line-subtle bg-surface-2 p-2 flex flex-col gap-2">
              <textarea :value="editText" rows="3" class="input w-full resize-none" aria-label="编辑用户消息" @input="onEditInput"></textarea>
              <div class="flex items-center justify-end gap-1.5">
                <button type="button" class="btn btn-xs" @click="$emit('edit-cancel')">取消</button>
                <button type="button" class="btn btn-primary btn-xs" :disabled="busy || !editText.trim()" @click="$emit('edit-save')">保存并重发</button>
              </div>
            </div>
            <div v-else class="flex flex-col items-end gap-1.5 min-w-0 max-w-[90%]">
              <div v-if="(msg.attachments || []).length" class="flex items-center justify-end gap-1.5 flex-wrap">
                <template v-for="att in msg.attachments" :key="att.id || att.localId || att.name">
                  <button v-if="att.kind === 'image' && thumbOf(att)" type="button" class="rounded-lg overflow-hidden border border-line-subtle bg-surface-2 hover:border-action" :aria-label="'预览图片 ' + att.name" @click="previewMsgImage(msg, att)">
                    <img :src="thumbOf(att)" :alt="att.name" class="w-20 h-20 object-cover block" />
                  </button>
                  <span v-else class="inline-flex items-center gap-1 rounded border border-line-subtle bg-surface-2 px-2 py-1 text-xs text-fg-secondary max-w-[14rem]">
                    <span>📄</span><span class="truncate">{{ att.name }}</span><span class="text-fg-muted shrink-0">{{ formatBytes(att.size) }}</span>
                  </span>
                </template>
              </div>
              <div v-if="msg.text" class="text-sm rounded-lg px-2.5 py-2 whitespace-pre-wrap break-words bg-action/15 text-fg-primary min-w-0 max-w-full">{{ msg.text }}</div>
            </div>
            <div v-if="!isEditing(msg)" class="flex items-center gap-1">
              <button type="button" class="btn btn-xs" :aria-label="copiedId === msg.id ? '已复制' : '复制消息'" @click="copyMessage(msg)">
                <AppIcon name="copy" :size="13" /><span class="ml-1">{{ copiedId === msg.id ? '已复制' : '复制' }}</span>
              </button>
              <button v-if="!busy" type="button" class="btn btn-xs" aria-label="编辑并重发消息" @click="$emit('edit-start', msg)">
                <AppIcon name="edit" :size="13" /><span class="ml-1">编辑</span>
              </button>
            </div>
          </template>
          <template v-else>
            <div class="text-sm rounded-lg px-2.5 py-2 bg-surface-2 text-fg-primary flex flex-col gap-2 min-w-0 max-w-full">
              <ThinkingCard v-if="msg.thinking" :text="msg.thinking" :streaming="Boolean(msg.thinkingStreaming)" :duration-ms="msg.durationMs" />
              <div v-if="(msg.toolCards || []).length" class="flex flex-col gap-1 max-w-full min-w-0">
                <button v-if="(msg.toolCards || []).length > 2" type="button" class="w-full flex items-center justify-between gap-2 rounded-lg border border-line-subtle bg-surface-0 px-2 py-1 text-[11px] text-fg-secondary hover:bg-surface-2" :aria-expanded="isToolsExpanded(msg) ? 'true' : 'false'" @click="toggleTools(msg)">
                  <span class="truncate">{{ toolGroupSummary(msg.toolCards) }}</span>
                  <span class="shrink-0 text-fg-muted">{{ isToolsExpanded(msg) ? '收起' : '展开' }}</span>
                </button>
                <div v-if="(msg.toolCards || []).length <= 2 || isToolsExpanded(msg)" class="flex flex-col gap-1 max-h-44 max-w-full min-w-0 overflow-y-auto">
                  <ToolCard v-for="card in (msg.toolCards || [])" :key="card.callId || card.name" :card="card" />
                </div>
              </div>
              <div v-if="msg.text" class="assistant-markdown break-words min-w-0 max-w-full" v-html="renderMarkdown(msg.text)"></div>
              <div v-if="msg.streaming" class="flex items-center gap-1.5 text-xs text-fg-muted">
                <span class="inline-block w-1.5 h-3.5 bg-action animate-pulse"></span><span>生成中…</span>
              </div>
              <div v-if="msg.cancelled" class="text-xs text-warning">已停止生成{{ msg.cancelReason ? '：' + msg.cancelReason : '' }}</div>
              <div v-if="msg.limitReached || msg.doomLoop" class="w-full max-w-full rounded-md border border-warning/40 bg-warning/10 px-2.5 py-2 flex items-center justify-between gap-2 flex-wrap text-xs text-warning" data-assistant-limit-banner="true">
                <span class="min-w-0 flex-1 break-words">{{ msg.limitReason || (msg.doomLoop ? '检测到重复无进展操作，已自动暂停。' : '已达单轮步数上限，任务尚未完成。') }}</span>
                <button v-if="msg.limitReached && !busy" type="button" class="btn btn-primary btn-xs shrink-0" @click="applyPreset('继续执行剩余步骤')">继续执行</button>
              </div>
            </div>
            <div class="flex items-center gap-1 flex-wrap">
              <button type="button" class="btn btn-xs" :aria-label="copiedId === msg.id ? '已复制' : '复制消息'" @click="copyMessage(msg)">
                <AppIcon name="copy" :size="13" /><span class="ml-1">{{ copiedId === msg.id ? '已复制' : '复制' }}</span>
              </button>
              <button v-if="!busy" type="button" class="btn btn-xs" aria-label="重试该回复" @click="$emit('retry', msg)">
                <AppIcon name="rotateCcw" :size="13" /><span class="ml-1">重试</span>
              </button>
              <span v-if="usageLine(msg)" class="text-xs text-fg-muted tabular-nums ml-1" data-assistant-usage="true">{{ usageLine(msg) }}</span>
            </div>
          </template>
        </div>
      </div>
    </div>
  `,
});
