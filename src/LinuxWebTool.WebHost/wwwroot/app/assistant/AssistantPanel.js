// 前端 UI 通用助手悬浮面板：组合会话控制器与三态布局，渲染消息、输入、历史与 HITL 审批。
import { computed, defineComponent, watch } from 'vue';
import AppIcon from '../components/AppIcon.js';
import AssistantMessages from './AssistantMessages.js';
import AssistantComposer from './AssistantComposer.js';
import AssistantHistory from './AssistantHistory.js';
import AssistantContextBar from './AssistantContextBar.js';
import AssistantLightbox, { useAssistantLightbox } from './AssistantLightbox.js';
import { useAssistantSession } from './AssistantPanelSession.js';
import { useAssistantPanelLayout, resolveAssistantPanelClass } from './AssistantPanelLayout.js';
import { useFloatingActionRegistration } from '../store/floatingActions.js';
import { bindAssistantPanelController, syncAssistantPanelState } from '../store/assistantPanelState.js';
import { onUnmounted } from 'vue';

function assistantBadgeDotClass(session) {
  if (session.offline.value || session.connection.value === 'reconnecting' || session.connection.value === 'disconnected') return 'bg-danger';
  if (session.busy.value || session.connecting.value || session.status.value === 'connecting') return 'bg-action animate-pulse';
  return '';
}

export default defineComponent({
  name: 'AssistantPanel',
  components: { AppIcon, AssistantMessages, AssistantComposer, AssistantHistory, AssistantContextBar, AssistantLightbox },
  props: {
    trayHosted: { type: Boolean, default: false },
  },
  setup(props = {}) {
    const session = useAssistantSession();
    const lightbox = useAssistantLightbox();
    const openPreview = ({ items, index } = {}) => lightbox.openAt(items || [], index || 0);
    const layout = useAssistantPanelLayout({
      onOpen: () => {
        session.historyOpen.value = false;
        session.ensureSession();
      },
    });
    const layoutClass = computed(() => resolveAssistantPanelClass(layout.layout.value));
    const unbindController = bindAssistantPanelController({
      toggleOpen: () => layout.toggleOpen(),
      closePanel: () => layout.closePanel(),
    });
    const dockRegistration = props.trayHosted ? null : useFloatingActionRegistration({
      id: 'ui-assistant',
      label: 'UI 助手',
      icon: 'bot',
      variant: 'accent',
      priority: 15,
      order: 5,
      visible: () => !layout.open.value,
      badgeDotClass: assistantBadgeDotClass(session),
      ariaLabel: '打开 UI 助手',
      onClick: () => layout.toggleOpen(),
    });
    const syncState = () => {
      const dot = assistantBadgeDotClass(session);
      syncAssistantPanelState({ open: layout.open.value, badgeDotClass: dot, statusLabel: session.statusLabel?.value || '' });
      dockRegistration?.update({ badgeDotClass: dot });
    };
    syncState();
    watch(
      () => [layout.open.value, session.offline.value, session.connecting.value, session.busy.value, session.status.value, session.connection.value],
      syncState,
    );
    onUnmounted(() => { unbindController(); });
    const modeLabel = computed(() => {
      if (session.mode.value === 'auto_approve') return '无限制';
      return session.mode.value === 'read_write' ? '读写' : '只读';
    });
    const modeTitle = computed(() => {
      if (session.mode.value === 'auto_approve') return '当前：无限制（会话级免确认，R4 永禁）· 点击切回只读';
      return session.mode.value === 'read_write' ? '当前：读写 · 点击切换无限制' : '当前：只读 · 点击切换读写';
    });
    const showHeaderStatus = computed(() => Boolean(
      session.offline.value || session.connecting.value || session.busy.value
      || session.status.value === 'connecting'
      || session.connection.value === 'reconnecting' || session.connection.value === 'disconnected'
    ));
    const headerStatusClass = computed(() => {
      if (session.offline.value) return 'bg-danger';
      if (session.busy.value || session.connecting.value) return 'bg-action animate-pulse';
      return 'bg-warning';
    });
    return { ...session, ...layout, layoutClass, modeLabel, modeTitle, showHeaderStatus, headerStatusClass, lightbox, openPreview };
  },
  template: `
    <Teleport to="body">
      <section v-if="open" :class="[layoutClass, 'flex flex-col panel-raised bg-surface-1 border border-line-strong shadow-2xl overflow-hidden']" :style="panelStyle" :data-fullscreen-overlay="fullscreen ? 'true' : undefined" :data-layout="layout" data-assistant-panel="true" role="dialog" aria-modal="false" aria-label="UI 通用助手">
        <div v-if="!fullscreen" class="hidden md:block absolute left-0 top-0 bottom-0 w-2 z-10 touch-none cursor-ew-resize hover:bg-action/20" role="separator" aria-orientation="vertical" aria-label="调整助手面板宽度" tabindex="0" @pointerdown.prevent="startResize" @keydown="onResizeKeydown"></div>
        <div v-if="layout === 'float'" class="hidden md:block absolute left-0 right-0 top-0 h-2 z-10 touch-none cursor-ns-resize hover:bg-action/20" role="separator" aria-orientation="horizontal" aria-label="调整助手面板高度" tabindex="0" @pointerdown.prevent="startHeightResize" @keydown="onHeightResizeKeydown"></div>
        <header class="flex items-center justify-between gap-2 px-2.5 sm:px-3 py-2 border-b border-line-subtle bg-surface-2 min-w-0 overflow-hidden select-none" :class="layout === 'float' ? (dragging ? 'cursor-grabbing touch-none' : 'cursor-grab touch-none') : ''" :title="layout === 'float' ? '拖拽可自由移动 · 双击还原位置' : ''" data-assistant-panel="true" data-assistant-header="true" @pointerdown="startMove($event)" @dblclick="resetPosition($event)">
          <div class="flex items-center gap-1.5 min-w-0 flex-1">
            <AppIcon name="bot" :size="16" class="shrink-0" />
            <span class="text-sm font-semibold text-fg-primary truncate min-w-0">UI 通用助手</span>
            <span v-if="showHeaderStatus" class="inline-flex items-center shrink-0" role="status" :title="statusLabel" :aria-label="statusLabel">
              <span class="inline-block w-2 h-2 rounded-full" :class="headerStatusClass"></span>
            </span>
          </div>
          <div class="flex items-center gap-1 shrink-0">
            <div class="hidden sm:flex items-center rounded border border-line-subtle overflow-hidden" role="group" aria-label="面板布局" data-assistant-layout-switch="true">
              <button type="button" class="shrink-0 whitespace-nowrap leading-none px-2 py-1 text-xs focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-action-focus" :class="layout === 'float' ? 'bg-action/20 text-action font-medium' : 'text-fg-secondary hover:text-fg-primary'" :aria-pressed="layout === 'float'" aria-label="浮窗模式" title="浮窗" @click="setLayout('float')">浮</button>
              <button type="button" class="shrink-0 whitespace-nowrap leading-none px-2 py-1 text-xs border-l border-line-subtle focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-action-focus" :class="layout === 'dock' ? 'bg-action/20 text-action font-medium' : 'text-fg-secondary hover:text-fg-primary'" :aria-pressed="layout === 'dock'" aria-label="右侧停靠抽屉" title="右侧停靠" @click="setLayout('dock')">停</button>
              <button type="button" class="shrink-0 whitespace-nowrap leading-none px-2 py-1 text-xs border-l border-line-subtle focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-action-focus" :class="layout === 'fullscreen' ? 'bg-action/20 text-action font-medium' : 'text-fg-secondary hover:text-fg-primary'" :aria-pressed="layout === 'fullscreen'" aria-label="全屏面板" title="全屏" @click="setLayout('fullscreen')">全</button>
            </div>
            <button type="button" class="btn btn-xs" aria-label="历史会话" title="历史会话" @click="toggleHistory()"><AppIcon name="clock" :size="14" /></button>
            <button type="button" class="btn btn-xs" aria-label="新建对话" title="新建/清空会话" :disabled="connecting" @click="newConversation()"><AppIcon name="plus" :size="14" /></button>
            <button type="button" class="btn btn-xs" :class="mode === 'read_only' ? '' : (mode === 'auto_approve' ? 'text-danger border-danger/60' : 'text-warning')" :aria-pressed="mode !== 'read_only'" :aria-label="'切换助手模式，当前' + modeLabel" :disabled="busy || connecting" :title="modeTitle" @click="toggleMode()">
              <AppIcon :name="mode === 'read_only' ? 'lock' : (mode === 'auto_approve' ? 'alert' : 'unlock')" :size="14" /><span class="ml-1 hidden sm:inline">{{ modeLabel }}</span>
            </button>
            <button type="button" class="btn btn-xs" aria-label="关闭 UI 助手" @click="closePanel()"><AppIcon name="close" :size="16" /></button>
          </div>
        </header>
        <div v-if="busy || phase !== 'idle'" class="flex items-center justify-between gap-2 px-3 py-1.5 border-b border-line-subtle bg-surface-2 text-xs">
          <span class="flex items-center gap-1.5 text-fg-secondary min-w-0">
            <span class="inline-block w-1.5 h-1.5 rounded-full bg-action animate-pulse shrink-0"></span>
            <span class="truncate">{{ phaseText || statusLabel }}</span>
            <span v-if="busy" class="tabular-nums text-fg-muted shrink-0">{{ elapsedLabel }}</span>
          </span>
          <button v-if="busy" type="button" class="btn btn-xs shrink-0" :disabled="stopping" aria-label="停止生成" @click="stopTurn()">
            <AppIcon name="stop" :size="13" /><span class="ml-1">{{ stopping ? '停止中…' : '停止' }}</span>
          </button>
        </div>
        <div v-if="errorText || offline || locked" class="px-3 py-2 text-xs border-b border-line-subtle flex flex-col gap-1.5 bg-surface-2">
          <span class="text-danger break-all">{{ errorText || '助手插件离线或未启动，主界面不受影响' }}</span>
          <div class="flex items-center gap-2">
            <button v-if="offline" type="button" class="btn btn-xs" :disabled="connecting" @click="retryConnection()"><AppIcon name="refresh" :size="14" /><span class="ml-1">重试连接</span></button>
            <button v-if="locked" type="button" class="btn btn-xs" @click="takeoverSession()"><AppIcon name="shield" :size="14" /><span class="ml-1">接管会话</span></button>
          </div>
        </div>
        <div v-if="noticeText" class="px-3 py-1.5 text-xs border-b border-line-subtle bg-surface-2 flex items-start justify-between gap-2" data-assistant-notice="true">
          <span class="text-fg-secondary whitespace-pre-wrap break-words min-w-0">{{ noticeText }}</span>
          <button type="button" class="btn btn-xs shrink-0" aria-label="关闭提示" @click="noticeText = ''">✕</button>
        </div>
        <AssistantContextBar :usage="contextUsage" :busy="busy" :compacting="compacting" :can-compact="canCompact" @compact="compactContext" />
        <AssistantMessages :messages="messages" :busy="busy" :editing-id="editingId" :edit-text="editText" :client-id="clientId" :mode="mode" @edit-start="startEdit" @edit-input="editText = $event" @edit-save="saveEdit" @edit-cancel="cancelEdit" @retry="retryMessage" @preset="applyPreset" @preview-image="openPreview" />
        <AssistantComposer v-model="input" :disabled="connecting" :busy="busy" :mode="mode" :queue="queuedMessages" :attachments="pendingAttachments" :uploading="attachmentUploading" :client-id="clientId" @send="send" @remove-queued="removeQueued" @clear-queue="clearQueue" @add-files="addAttachmentFiles" @remove-attachment="removeAttachment" @capture-screen="captureScreenshot" @add-site-file="addSiteFile" @preview-image="openPreview" />
        <AssistantHistory :open="historyOpen" :items="historyItems" :loading="historyLoading" :current-session-id="sessionId" @close="historyOpen = false" @refresh="refreshHistory" @select="selectHistory" />
      </section>
    </Teleport>
    <AssistantLightbox :open="lightbox.open.value" :items="lightbox.items.value" :index="lightbox.index.value" :client-id="clientId" @close="lightbox.close()" @update:index="lightbox.setIndex($event)" />
    <Teleport to="body">
      <div v-if="autoApproveConfirm" class="fixed inset-0 z-sheet bg-scrim flex items-center justify-center p-4" role="dialog" aria-modal="true" aria-label="开启无限制模式确认">
        <div class="panel-raised bg-surface-1 border border-danger/60 rounded-xl shadow-2xl w-full max-w-md p-4 flex flex-col gap-3">
          <div class="flex items-center gap-2">
            <AppIcon name="alert" :size="18" />
            <h2 class="text-sm font-semibold text-danger">开启「无限制」模式？</h2>
          </div>
          <ul class="text-xs text-fg-secondary list-disc pl-4 flex flex-col gap-1">
            <li>仅当前会话生效，新建对话或刷新页面自动回落只读。</li>
            <li>服务端自动放行 R1/R2（以及已启用 allowR3 的 R3）工具调用，不再弹窗确认。</li>
            <li>不突破权限边界，R4 凭据/安全边界操作仍永久禁止。</li>
          </ul>
          <div class="flex items-center justify-end gap-2 pt-1">
            <button type="button" class="btn btn-xs" @click="cancelAutoApprove()">取消</button>
            <button type="button" class="btn btn-danger btn-xs" @click="confirmAutoApprove()">
              <AppIcon name="alert" :size="14" /><span class="ml-1">确认开启无限制</span>
            </button>
          </div>
        </div>
      </div>
    </Teleport>
    <Teleport to="body">
      <div v-if="pendingApproval" class="fixed inset-0 z-sheet bg-scrim flex items-center justify-center p-4" role="dialog" aria-modal="true" aria-label="工具调用审批" data-backdrop-dismiss="locked">
        <div class="panel-raised bg-surface-1 border border-line-strong rounded-xl shadow-2xl w-full max-w-md max-h-[85vh] overflow-y-auto p-4 flex flex-col gap-3">
          <div class="flex items-center gap-2">
            <AppIcon name="shield" :size="18" />
            <h2 class="text-sm font-semibold text-fg-primary">工具调用审批</h2>
            <span class="text-xs px-2 py-0.5 rounded-full border border-line-subtle text-fg-secondary">{{ pendingApproval.risk }}</span>
          </div>
          <p class="text-sm text-fg-primary break-all">{{ pendingApproval.title || pendingApproval.tool || '工具' }}：{{ pendingApproval.argsSummary || '无参数摘要' }}</p>
          <p v-if="pendingApproval.impact" class="text-xs text-warning break-all">{{ pendingApproval.impact }}</p>
          <label v-if="pendingApproval.strongConfirm" class="flex items-start gap-2 text-xs text-danger">
            <input v-model="strongConfirm" type="checkbox" class="mt-0.5" />
            <span>我已确认这是 R3 高危操作，理解其影响且同意本次执行。</span>
          </label>
          <div class="flex items-center justify-end gap-2 pt-1">
            <button type="button" class="btn btn-xs" :disabled="approvalBusy" @click="resolveApproval(false)">拒绝</button>
            <button type="button" class="btn btn-primary btn-xs" :disabled="!canApprove" @click="resolveApproval(true)">
              <AppIcon name="check" :size="14" /><span class="ml-1">批准一次</span>
            </button>
          </div>
        </div>
      </div>
    </Teleport>
  `,
});
