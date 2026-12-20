import { defineComponent } from 'vue';
import AppIcon from '../AppIcon.js';

export default defineComponent({
  name: 'FileClipboardBar',
  components: { AppIcon },
  props: {
    selectedCount: { type: Number, default: 0 },
    hasClipboard: { type: Boolean, default: false },
    clipboardCount: { type: Number, default: 0 },
    clipboardModeText: { type: String, default: '复制' },
    clipboardSourceDir: { type: String, default: '' },
    clipboardTarget: { type: String, default: '' },
    canPaste: { type: Boolean, default: false },
    isReadOnly: { type: Boolean, default: false },
    virtualRoot: { type: Boolean, default: false },
    busy: { type: Boolean, default: false },
  },
  emits: ['copy', 'cut', 'move', 'compress', 'clear-selection', 'paste', 'clear-clipboard'],
  template: `
    <div v-if="selectedCount > 0 || hasClipboard" class="flex flex-col gap-2" data-testid="files-ops-bar">
      <div v-if="selectedCount > 0" class="panel px-3 py-2 flex flex-wrap items-center gap-2 text-xs bg-action/5 border-action/30" data-testid="files-selection-bar">
        <span class="font-medium text-action-soft shrink-0">已选 {{ selectedCount }} 项</span>
        <div class="flex flex-wrap items-center gap-1.5 ml-auto">
          <button type="button" class="btn btn-xs hit-target" :disabled="virtualRoot || busy" @click="$emit('copy')">
            <AppIcon name="copy" :size="12" /> 复制
          </button>
          <button type="button" class="btn btn-xs hit-target" :disabled="virtualRoot || isReadOnly || busy" @click="$emit('cut')">
            剪切
          </button>
          <button type="button" class="btn btn-xs hit-target" :disabled="virtualRoot || isReadOnly || busy" @click="$emit('move')">
            移动到
          </button>
          <button type="button" class="btn btn-xs hit-target" :disabled="virtualRoot || busy" :title="isReadOnly ? '当前目录只读，压缩时请选择可写输出目录' : '压缩所选'" @click="$emit('compress')">
            压缩所选
          </button>
          <button type="button" class="btn btn-ghost btn-xs hit-target text-fg-muted" @click="$emit('clear-selection')">
            取消选择
          </button>
        </div>
      </div>

      <div v-if="hasClipboard" class="panel px-3 py-2 flex flex-wrap items-center gap-2 text-xs bg-surface-1/90 border-line-strong/60" data-testid="files-clipboard-bar">
        <div class="flex items-center gap-1.5 min-w-0 flex-1">
          <span class="badge border-action/40 text-action-soft shrink-0">{{ clipboardModeText }}</span>
          <span class="text-fg-secondary shrink-0">{{ clipboardCount }} 项</span>
          <span v-if="clipboardSourceDir" class="font-mono text-fg-muted truncate" :title="clipboardSourceDir">· 来自 {{ clipboardSourceDir }}</span>
          <span v-if="!canPaste" class="text-warning shrink-0" :title="'剪贴板来自目标环境: ' + clipboardTarget">（跨目标不可粘贴）</span>
        </div>
        <div class="flex items-center gap-1.5 shrink-0">
          <button
            type="button"
            class="btn btn-xs btn-primary hit-target"
            data-testid="files-paste-btn"
            :disabled="!canPaste || virtualRoot || isReadOnly || busy"
            :title="!canPaste ? '剪贴板来自其他目标环境，无法粘贴到当前目标' : (isReadOnly ? '当前目录只读' : '粘贴到当前目录')"
            @click="$emit('paste')"
          >{{ busy ? '处理中…' : '粘贴到此目录' }}</button>
          <button type="button" class="btn btn-ghost btn-xs hit-target text-fg-muted" data-testid="files-clipboard-clear" @click="$emit('clear-clipboard')">清空</button>
        </div>
      </div>
    </div>
  `,
});
