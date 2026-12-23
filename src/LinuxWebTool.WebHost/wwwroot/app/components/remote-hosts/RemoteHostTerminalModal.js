import { defineComponent, ref, computed, onMounted, onBeforeUnmount } from 'vue';
import AppIcon from '../AppIcon.js';
import TerminalKeyBar from '../TerminalKeyBar.js';
import TerminalSearchBar from '../TerminalSearchBar.js';
import { toast } from '../../store/toast.js';
import { useRemoteTerminalSession } from '../../composables/useRemoteTerminalSession.js';
import { latencyLevel, latencyBadgeClass, formatLatencyMs } from '../../utils/terminalLatency.js';
import {
  DEFAULT_SNIPPET_GROUPS,
  loadCustomSnippets,
  saveCustomSnippets,
  normalizeSnippet,
} from '../../utils/remoteTerminalSnippets.js';

export default defineComponent({
  name: 'RemoteHostTerminalModal',
  components: { AppIcon, TerminalKeyBar, TerminalSearchBar },
  props: { host: { type: Object, required: true } },
  emits: ['close', 'open-files'],
  setup(props, { emit }) {
    const session = useRemoteTerminalSession();
    const showSnippets = ref(false);
    const customSnippets = ref(loadCustomSnippets());
    const newSnippetLabel = ref('');
    const newSnippetCmd = ref('');

    const showTerminalTextView = ref(false);
    const terminalTextViewText = ref('');
    const latencyText = computed(() => formatLatencyMs(session.latencyMs.value));
    const latencyClass = computed(() => latencyBadgeClass(latencyLevel(session.latencyMs.value)));
    const statusLabel = computed(() => {
      if (session.terminalStatus.value === 'connected') return '● 会话就绪';
      if (session.terminalStatus.value === 'connecting') return '○ 连接中';
      if (session.terminalStatus.value === 'disconnected') return '已断开';
      return '错误';
    });
    const statusClass = computed(() => ({
      'border-action/50 text-action-soft bg-action/15': session.terminalStatus.value === 'connecting',
      'border-success/50 text-success bg-success/10': session.terminalStatus.value === 'connected',
      'border-warning/50 text-warning bg-warning/10': session.terminalStatus.value === 'disconnected',
      'border-danger/50 text-danger bg-danger/10': session.terminalStatus.value === 'error',
    }));
    const snippetGroups = computed(() => [
      ...DEFAULT_SNIPPET_GROUPS,
      { id: 'custom', label: '自定义', items: customSnippets.value },
    ]);

    function close() {
      session.closeTerminalModal();
      emit('close');
    }
    function openTerminalTextView() {
      const text = session.getBufferText();
      if (!text) { toast.info('终端暂无输出内容'); return; }
      terminalTextViewText.value = text;
      showTerminalTextView.value = true;
    }
    function closeTerminalTextView() {
      showTerminalTextView.value = false;
      terminalTextViewText.value = '';
    }
    function openFiles() { emit('open-files', props.host); }
    function toggleSnippets() { showSnippets.value = !showSnippets.value; }
    function sendSnippet(cmd) {
      if (!cmd) return;
      const text = String(cmd).endsWith('\n') ? String(cmd) : `${cmd}\n`;
      session.sendQuickCmd(text);
    }
    function addSnippet() {
      const snippet = normalizeSnippet({ label: newSnippetLabel.value, cmd: newSnippetCmd.value });
      if (!snippet) { toast.error('请填写片段名称与命令'); return; }
      customSnippets.value = saveCustomSnippets([snippet, ...customSnippets.value]);
      newSnippetLabel.value = '';
      newSnippetCmd.value = '';
      toast.success('快捷片段已保存');
    }
    function removeSnippet(index) {
      const next = customSnippets.value.filter((_, i) => i !== index);
      customSnippets.value = saveCustomSnippets(next);
    }
    function retry() { session.reconnectTerminal(); }
    function openSearchFromButton() { session.openSearch(); }
    function toggleSnippetsInline() { showSnippets.value = !showSnippets.value; }

    function suspend() { session.suspendTerminal(); }
    async function resume() { await session.resumeTerminal(); }
    function dispose() { session.disposeTerminal(); }

    onMounted(async () => {
      await session.openTerminal(props.host);
    });
    onBeforeUnmount(() => {
      if (session.showTerminalModal.value) session.closeTerminalModal();
      else session.disposeTerminal();
    });

    return {
      ...session,
      showSnippets, customSnippets, newSnippetLabel, newSnippetCmd, snippetGroups,
      latencyText, latencyClass, statusLabel, statusClass,
      close, openFiles, toggleSnippets, sendSnippet, addSnippet, removeSnippet, retry,
      openSearchFromButton, toggleSnippetsInline, suspend, resume, dispose,
      showTerminalTextView, terminalTextViewText, openTerminalTextView, closeTerminalTextView,
    };
  },
  template: `
    <div class="fixed inset-0 z-dropdown flex items-center justify-center bg-scrim-strong backdrop-blur-sm p-2 sm:p-4" role="dialog" aria-modal="true" aria-label="交互式 Web 终端" data-backdrop-dismiss="locked">
      <div class="panel w-full max-w-5xl h-[85vh] flex flex-col border-action/40 shadow-2xl overflow-hidden">
        <div class="flex items-center justify-between gap-2 px-4 py-2.5 bg-surface-1 border-b border-line-subtle shrink-0">
          <div class="flex items-center gap-2 min-w-0">
            <AppIcon name="terminal" :size="16" />
            <div class="flex items-center gap-2 text-xs min-w-0">
              <span class="font-semibold text-fg-primary truncate">{{ host?.name }}</span>
              <span class="font-mono text-fg-secondary truncate hidden sm:inline">({{ host?.username }}@{{ host?.host }}:{{ host?.port }})</span>
            </div>
            <span class="badge text-xs shrink-0" :class="statusClass">{{ statusLabel }}</span>
            <span v-if="latencyText" class="badge text-xs shrink-0 hidden sm:inline-flex" :class="latencyClass" title="WS 延迟">
              {{ latencyText }}
            </span>
          </div>
          <div class="flex items-center gap-1 shrink-0">
            <button class="btn btn-secondary btn-xs" title="搜索终端输出 (Ctrl+F)" @click="openSearchFromButton()">
              <AppIcon name="search" :size="14" />
            </button>
            <button class="btn btn-secondary btn-xs" :class="showSnippets ? 'border-action/60 text-action-soft' : ''" title="快捷指令片段" @click="toggleSnippetsInline()">
              <AppIcon name="command" :size="14" />
            </button>
            <button class="btn btn-secondary btn-xs" title="打开远程文件" @click="openFiles()">
              <AppIcon name="folder" :size="14" />
            </button>
            <button class="btn btn-secondary btn-xs text-action-soft border-action/30 hover:bg-action/15" @click="retry()">重新连接</button>
            <button class="text-fg-secondary hover:text-fg-primary text-lg px-2 cursor-pointer" aria-label="关闭终端" @click="close()">×</button>
          </div>
        </div>
        <div v-if="reconnectPending" class="flex items-center justify-between gap-2 px-3 py-1.5 bg-warning/10 border-b border-warning/40 text-warning text-xs shrink-0">
          <span>连接已断开，将在 {{ reconnectCountdown }} 秒后自动重连</span>
          <div class="flex items-center gap-2">
            <button class="btn btn-secondary btn-xs" @click="reconnectTerminal()">立即重连</button>
            <button class="btn btn-secondary btn-xs" @click="cancelReconnect()">取消自动重连</button>
          </div>
        </div>
        <div v-if="showSnippets" class="flex flex-col gap-2 px-3 py-2 bg-surface-0/90 border-b border-line-subtle/80 shrink-0 text-xs">
          <div class="max-h-48 overflow-y-auto flex flex-col gap-2">
            <div v-for="group in snippetGroups" :key="group.id" class="flex flex-col gap-1">
              <span class="text-fg-muted">{{ group.label }}</span>
              <div class="flex flex-wrap gap-1">
                <span v-for="(item, idx) in group.items" :key="group.id + '-' + idx" class="inline-flex items-center gap-1">
                  <button type="button" class="btn btn-secondary btn-xs" @click="sendSnippet(item.cmd)">
                    {{ item.label }}
                  </button>
                  <button
                    v-if="group.id === 'custom'"
                    type="button"
                    class="btn btn-xs text-danger"
                    title="删除片段"
                    @click="removeSnippet(idx)">
                    ×
                  </button>
                </span>
              </div>
            </div>
          </div>
          <div class="flex flex-col sm:flex-row items-stretch sm:items-center gap-1.5 border-t border-line-subtle/60 pt-2">
            <input v-model="newSnippetLabel" type="text" class="input w-36" placeholder="片段名称" />
            <input v-model="newSnippetCmd" type="text" class="input flex-1 font-mono" placeholder="命令内容" @keyup.enter="addSnippet()" />
            <button type="button" class="btn btn-primary btn-xs shrink-0" @click="addSnippet()">保存片段</button>
          </div>
        </div>
        <div class="flex items-center gap-2 px-3 py-1.5 bg-surface-0/80 border-b border-line-subtle/80 overflow-x-auto shrink-0 text-xs">
          <span class="text-fg-muted text-xs shrink-0">快捷指令:</span>
          <button
            v-for="cmd in QUICK_COMMANDS"
            :key="cmd.label"
            class="btn btn-secondary btn-xs text-fg-secondary hover:text-action-soft hover:border-action/50 shrink-0"
            @click="sendQuickCmd(cmd.cmd)">
            {{ cmd.label }}
          </button>
        </div>
        <div class="flex-1 bg-terminal p-2 overflow-hidden relative min-h-0" :class="{ 'terminal-keybar-space': showKeyBar }">
          <TerminalSearchBar
            v-if="searchOpen"
            :query="searchQuery"
            :match-count="searchMatches.length"
            :active-index="searchActiveIndex"
            @update:query="setSearchQuery($event)"
            @next="stepSearch(false)"
            @prev="stepSearch(true)"
            @close="closeSearch()"
            @case-change="setSearchCaseSensitive($event)"
          />
          <div ref="terminalContainer" class="w-full h-full"></div>
        </div>
        <TerminalKeyBar
          v-if="showKeyBar"
          :modifiers="keyModifiers"
          :application-cursor-keys-getter="applicationCursorKeysActive"
          @toggle-modifier="toggleKeyModifier"
          @key="sendKeySequence"
          @paste="pasteToTerminal"
          @copy="copySelectionOrHint()"
          @open-text-view="openTerminalTextView()"
        />
      </div>
      <Teleport to="body">
        <div v-if="showTerminalTextView" class="fixed inset-0 z-modal bg-scrim-strong backdrop-blur-sm flex items-center justify-center p-4" role="dialog" aria-modal="true" aria-label="终端文本视图" data-backdrop-dismiss="locked">
          <div class="panel w-full max-w-4xl max-h-[85vh] flex flex-col gap-3 p-4 border-line-strong">
            <div class="flex items-center justify-between shrink-0">
              <h3 class="font-semibold text-fg-primary text-sm">终端文本视图</h3>
              <button type="button" class="text-fg-secondary hover:text-fg-primary text-lg px-2 cursor-pointer" aria-label="关闭文本视图" @click="closeTerminalTextView()">×</button>
            </div>
            <textarea readonly :value="terminalTextViewText" class="w-full min-h-0 flex-1 bg-surface-1 text-fg-primary border border-line-subtle rounded-lg p-3 font-mono text-xs leading-relaxed resize-none focus:outline-none" rows="16"></textarea>
          </div>
        </div>
      </Teleport>
    </div>
  `,
});
