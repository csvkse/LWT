// 输入区组件：Enter 发送、忙碌时排队、Shift+Enter 换行、IME 保护、粘贴图片/文本、拖拽附件与站内文件直引。
import { computed, defineComponent, ref } from 'vue';
import AppIcon from '../components/AppIcon.js';
import { SLASH_COMMANDS } from './AssistantCommands.js';
import { formatBytes } from './AssistantAttachments.js';
import { resolveLightboxSrc } from './AssistantLightbox.js';
import AssistantSiteFilePicker from './AssistantSiteFilePicker.js';

const MAX_TEXT_BYTES = 8000;
const FILE_ACCEPT = 'image/png,image/jpeg,image/webp,image/gif,.txt,.log,.md,.json,.yaml,.yml,.toml,.ini,.conf,.sh,.ps1,.js,.ts,.cs,.go,.py,.css,.html,.csv,.xml,.docx,.pdf';

function utf8Length(text) {
  const value = String(text || '');
  if (typeof TextEncoder === 'function') return new TextEncoder().encode(value).length;
  return unescape(encodeURIComponent(value)).length;
}

export default defineComponent({
  name: 'AssistantComposer',
  components: { AppIcon, AssistantSiteFilePicker },
  props: {
    modelValue: { type: String, default: '' },
    disabled: { type: Boolean, default: false },
    busy: { type: Boolean, default: false },
    mode: { type: String, default: 'read_only' },
    queue: { type: Array, default: () => [] },
    attachments: { type: Array, default: () => [] },
    uploading: { type: Boolean, default: false },
    clientId: { type: String, default: '' },
  },
  emits: ['update:modelValue', 'send', 'remove-queued', 'clear-queue', 'add-files', 'remove-attachment', 'capture-screen', 'add-site-file', 'preview-image'],
  setup(props, { emit }) {
    const fileInputEl = ref(null);
    const dragging = ref(false);
    const siteFileOpen = ref(false);
    const length = computed(() => utf8Length(props.modelValue));
    const tooLong = computed(() => length.value > MAX_TEXT_BYTES);
    const hasAttachments = computed(() => (props.attachments || []).length > 0);
    const canSubmit = computed(() => (Boolean(String(props.modelValue || '').trim()) || hasAttachments.value) && !props.disabled && !props.uploading && !tooLong.value);
    const placeholder = computed(() => (props.busy
      ? '当前轮次运行中，输入将加入排队（Enter 排队，Shift+Enter 换行）'
      : '描述你想做的页面操作…（Enter 发送，Shift+Enter 换行）'));
    const modeHint = computed(() => {
      if (props.mode === 'auto_approve') return { text: '无限制模式：权限内自动放行（R4 仍禁止）', cls: 'text-warning font-medium' };
      if (props.mode === 'read_write') return { text: '读写审批：写操作前需人工确认', cls: 'text-fg-secondary' };
      return { text: '只读模式：仅查询，不可执行写操作', cls: 'text-fg-muted' };
    });
    const hintText = computed(() => (props.busy ? '当前轮次结束后自动发送下一条' : modeHint.value.text));
    const hintClass = computed(() => {
      if (tooLong.value) return 'text-danger';
      if (length.value > 6000) return 'text-warning';
      return props.busy ? 'text-fg-muted' : modeHint.value.cls;
    });
    const slashActive = computed(() => String(props.modelValue || '').trimStart().startsWith('/'));
    const slashSuggestions = computed(() => {
      const token = String(props.modelValue || '').trimStart().slice(1).split(/\s+/)[0].toLowerCase();
      if (!token) return SLASH_COMMANDS;
      return SLASH_COMMANDS.filter((item) => item.name.startsWith(token));
    });

    function pickCommand(command) {
      if (!command) return;
      setValue(command.insert);
    }

    function setValue(value) {
      emit('update:modelValue', String(value ?? ''));
    }

    function submit() {
      if (!canSubmit.value) return;
      emit('send');
    }

    function onKeydown(event) {
      if (event.key !== 'Enter') return;
      if (event.isComposing || event.keyCode === 229) return;
      if (event.shiftKey) return;
      event.preventDefault();
      submit();
    }

    function extractClipboardFiles(clipboard) {
      if (!clipboard) return [];
      const found = [];
      for (const item of Array.from(clipboard.items || [])) {
        if (item && item.kind === 'file' && typeof item.getAsFile === 'function') {
          const file = item.getAsFile();
          if (file) found.push(file);
        }
      }
      if (!found.length && clipboard.files?.length) {
        for (const file of Array.from(clipboard.files)) {
          if (file) found.push(file);
        }
      }
      return found;
    }

    function onPaste(event) {
      const clipboard = event?.clipboardData;
      if (!clipboard) return;
      const files = extractClipboardFiles(clipboard);
      if (files.length) {
        event.preventDefault();
        emit('add-files', files);
        return;
      }
      if (typeof clipboard.getData !== 'function') return;
      const text = clipboard.getData('text/plain');
      if (typeof text !== 'string' || text === '') return;
      event.preventDefault();
      const target = event.target;
      const current = String(props.modelValue || '');
      const start = Number.isInteger(target?.selectionStart) ? target.selectionStart : current.length;
      const end = Number.isInteger(target?.selectionEnd) ? target.selectionEnd : start;
      setValue(`${current.slice(0, start)}${text}${current.slice(end)}`);
    }

    function onDragOver(event) {
      if (event?.dataTransfer) event.dataTransfer.dropEffect = 'copy';
      dragging.value = true;
    }
    function onDragLeave(event) {
      if (event?.currentTarget && event?.relatedTarget && event.currentTarget.contains(event.relatedTarget)) return;
      dragging.value = false;
    }
    function onDrop(event) {
      dragging.value = false;
      const files = Array.from(event?.dataTransfer?.files || []);
      if (files.length) emit('add-files', files);
    }
    function triggerFilePick() { fileInputEl.value?.click?.(); }
    function onFileChange(event) {
      const files = Array.from(event?.target?.files || []);
      if (files.length) emit('add-files', files);
      if (event?.target) event.target.value = '';
    }
    function openSiteFile() { siteFileOpen.value = true; }
    function closeSiteFile() { siteFileOpen.value = false; }
    function onSiteFilePick(path) {
      const targetPath = String(path || '').trim();
      if (targetPath) emit('add-site-file', targetPath);
      siteFileOpen.value = false;
    }
    function previewPending(att) {
      const images = (props.attachments || []).filter((item) => item?.kind === 'image');
      const idx = Math.max(0, images.findIndex((item) => (item.localId || item.id) === (att.localId || att.id)));
      emit('preview-image', { items: images, index: idx });
    }
    function thumbOf(att) { return resolveLightboxSrc(att, props.clientId); }

    function previewOf(text) {
      const value = String(text || '');
      return value.length > 120 ? `${value.slice(0, 120)}…` : value;
    }

    return {
      fileInputEl, dragging, siteFileOpen, fileAccept: FILE_ACCEPT,
      length, tooLong, hasAttachments, canSubmit, placeholder, modeHint, hintText, hintClass, submit,
      onKeydown, onPaste, onDragOver, onDragLeave, onDrop, triggerFilePick, onFileChange,
      openSiteFile, closeSiteFile, onSiteFilePick,
      previewPending, thumbOf, formatBytes, previewOf,
      onInput: (event) => setValue(event?.target?.value), maxBytes: MAX_TEXT_BYTES,
      slashActive, slashSuggestions, pickCommand,
    };
  },
  template: `
    <form class="border-t border-line-subtle p-2 flex flex-col gap-2 bg-surface-1 transition-colors" :class="dragging ? 'ring-1 ring-action bg-action/5' : ''" @submit.prevent="submit()" @dragover.prevent="onDragOver" @dragleave="onDragLeave" @drop.prevent="onDrop">
      <input ref="fileInputEl" type="file" multiple class="hidden" :accept="fileAccept" @change="onFileChange($event)" />
      <div v-if="queue.length" class="rounded border border-line-subtle bg-surface-2 px-2 py-1.5 flex flex-col gap-1" aria-label="待发送队列">
        <div class="flex items-center justify-between gap-2 text-xs text-fg-secondary">
          <span class="whitespace-nowrap">待发送队列 · {{ queue.length }} 条</span>
          <button type="button" class="btn btn-xs" aria-label="清空待发送队列" @click="$emit('clear-queue')">清空</button>
        </div>
        <ul class="flex flex-col gap-1 max-h-24 overflow-y-auto">
          <li v-for="item in queue" :key="item.id" class="flex items-center gap-2 text-xs">
            <span class="flex-1 min-w-0 truncate text-fg-primary" :title="item.text">{{ previewOf(item.text) }}</span>
            <button type="button" class="btn btn-xs shrink-0" aria-label="删除排队消息" @click="$emit('remove-queued', item.id)">✕</button>
          </li>
        </ul>
      </div>
      <div v-if="hasAttachments" class="max-h-24 overflow-y-auto flex items-center gap-1.5 flex-wrap" aria-label="待发送附件">
        <div v-for="att in attachments" :key="att.localId || att.id" class="flex items-center gap-1.5 rounded border border-line-subtle bg-surface-2 px-1.5 py-1 text-xs max-w-[14rem]">
          <button v-if="att.kind === 'image'" type="button" class="shrink-0 rounded overflow-hidden border border-line-subtle" :aria-label="'预览图片 ' + att.name" @click="previewPending(att)">
            <img :src="thumbOf(att)" :alt="att.name" class="w-8 h-8 object-cover block" />
          </button>
          <span v-else class="shrink-0 text-fg-secondary">📄</span>
          <span class="min-w-0 flex-1 truncate text-fg-primary" :title="att.name">{{ att.name }}</span>
          <span class="shrink-0 text-fg-muted">{{ formatBytes(att.size) }}</span>
          <button type="button" class="btn btn-xs shrink-0 !px-1" :aria-label="'移除附件 ' + att.name" @click="$emit('remove-attachment', att.localId || att.id)">✕</button>
        </div>
      </div>
      <AssistantSiteFilePicker :show="siteFileOpen" :target="'container'" @select="onSiteFilePick" @close="closeSiteFile" />
      <textarea
        :value="modelValue"
        rows="2"
        class="input w-full resize-none max-h-40 overflow-y-auto"
        :disabled="disabled"
        :placeholder="placeholder"
        aria-label="发送给 通用AI助手的消息"
        @input="onInput"
        @keydown="onKeydown"
        @paste="onPaste"
      ></textarea>
      <div v-if="slashActive" class="flex items-center gap-1 flex-wrap" aria-label="斜杠指令提示">
        <button v-for="cmd in slashSuggestions" :key="cmd.name" type="button" class="btn btn-xs" :title="cmd.description" :aria-label="'填入指令 ' + cmd.usage" @click="pickCommand(cmd)">/{{ cmd.name }}</button>
        <span v-if="!slashSuggestions.length" class="text-xs text-fg-muted">未知指令，输入 /help 查看</span>
      </div>
      <div class="flex items-center justify-between gap-2">
        <div class="flex items-center gap-1 min-w-0">
          <button type="button" class="btn btn-xs shrink-0" :disabled="disabled || uploading" aria-label="添加图片或文件附件" title="添加图片/文件（也支持 Ctrl+V 粘贴或拖拽）" @click="triggerFilePick()"><AppIcon name="upload" :size="13" /></button>
          <button type="button" class="btn btn-xs shrink-0" :disabled="disabled || uploading" aria-label="快捷截屏" title="快捷截屏" @click="$emit('capture-screen')"><AppIcon name="camera" :size="13" /></button>
          <button type="button" class="btn btn-xs shrink-0" :disabled="disabled || uploading" aria-label="引用站内文件" title="引用站内文件" @click="openSiteFile()"><AppIcon name="file" :size="13" /></button>
          <span class="text-xs min-w-0 truncate ml-1" :class="hintClass" :title="hintText">
            <span v-if="uploading">上传中… · </span><span v-else-if="length > 6000">{{ length }}/{{ maxBytes }} · </span>{{ hintText }}
          </span>
        </div>
        <button type="submit" class="btn btn-primary btn-xs shrink-0" :disabled="!canSubmit">
          <AppIcon name="zap" :size="14" /><span class="ml-1">{{ busy ? '排队 (Enter)' : '发送' }}</span>
        </button>
      </div>
    </form>
  `,
});
