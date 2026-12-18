// 文件信息面板：顶部工具栏「文件信息 (I)」按钮 + Teleport 侧栏，展示元信息并支持路径复制与 Esc/Tab 焦点契约。
import { computed, defineComponent, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { copyToClipboard } from '../../utils/markdown.js';
import { formatBytes, formatTime } from '../../utils/format.js';
import { toast } from '../../store/toast.js';
import AppIcon from '../AppIcon.js';

const MIME_BY_EXT = {
  '.txt': 'text/plain', '.log': 'text/plain', '.md': 'text/markdown', '.markdown': 'text/markdown',
  '.json': 'application/json', '.jsonc': 'application/json', '.xml': 'application/xml',
  '.html': 'text/html', '.htm': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.mjs': 'text/javascript',
  '.csv': 'text/csv', '.tsv': 'text/tab-separated-values', '.pdf': 'application/pdf',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.svg': 'image/svg+xml',
  '.mp4': 'video/mp4', '.webm': 'video/webm', '.mkv': 'video/x-matroska', '.mov': 'video/quicktime', '.avi': 'video/x-msvideo',
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.flac': 'audio/flac', '.ogg': 'audio/ogg',
  '.zip': 'application/zip', '.gz': 'application/gzip', '.tar': 'application/x-tar', '.epub': 'application/epub+zip',
};

function isTypingTarget(el) {
  if (!el) return false;
  const tag = String(el.tagName || '').toLowerCase();
  return tag === 'input' || tag === 'textarea' || tag === 'select' || el.isContentEditable === true;
}

export default defineComponent({
  name: 'PreviewInfoDrawer',
  components: { AppIcon },
  props: {
    entry: { type: Object, default: null },
    filePath: { type: String, default: '' },
    target: { type: String, default: 'container' },
    isReadOnly: { type: Boolean, default: false },
    mode: { type: String, default: '' },
    modeLabel: { type: String, default: '' },
  },
  setup(props) {
    const open = ref(false);
    const copied = ref(false);
    const triggerRef = ref(null);
    const drawerRef = ref(null);
    const closeRef = ref(null);
    let previousFocus = null;

    const fileName = computed(() => props.entry?.name || props.filePath.split('/').filter(Boolean).pop() || '');
    const pathText = computed(() => props.entry?.path || props.filePath || '');
    const sizeText = computed(() => formatBytes(Number(props.entry?.size || 0)));
    const modifiedText = computed(() => {
      const value = props.entry?.modified;
      if (!value) return '—';
      const raw = String(value);
      if (raw.startsWith('0001-')) return '—';
      return formatTime(value);
    });
    const permissionText = computed(() => {
      const entry = props.entry || {};
      const modeRaw = entry.permission ?? entry.permissions ?? entry.mode ?? entry.modeOctal ?? '';
      const ro = props.isReadOnly || entry.isReadOnly === true || entry.readOnly === true;
      const state = ro ? '只读 (RO)' : '可写';
      return modeRaw ? `${state} · ${modeRaw}` : state;
    });
    const mimeText = computed(() => {
      const entry = props.entry || {};
      if (entry.mime || entry.contentType) return String(entry.mime || entry.contentType);
      const rawExt = String(entry.extension || '').toLowerCase();
      const ext = rawExt.startsWith('.') ? rawExt : (rawExt ? '.' + rawExt : (fileName.value.includes('.') ? '.' + fileName.value.split('.').pop().toLowerCase() : ''));
      return MIME_BY_EXT[ext] || 'application/octet-stream';
    });
    const modeText = computed(() => props.modeLabel || props.mode || '自动');

    function focusables() {
      const root = drawerRef.value;
      if (!root || typeof root.querySelectorAll !== 'function') return [];
      const selector = 'a[href],button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])';
      return Array.from(root.querySelectorAll(selector)).filter((el) => !el.hidden && el.getAttribute?.('aria-hidden') !== 'true');
    }

    function closeDrawer(restore = true) {
      if (!open.value) return;
      open.value = false;
      copied.value = false;
      if (restore) {
        const target = previousFocus || triggerRef.value;
        if (target && typeof target.focus === 'function') target.focus();
      }
      previousFocus = null;
    }

    async function toggleOpen() {
      if (open.value) { closeDrawer(true); return; }
      previousFocus = typeof document !== 'undefined' ? document.activeElement : null;
      open.value = true;
      copied.value = false;
      await nextTick();
      const target = closeRef.value || focusables()[0];
      if (target && typeof target.focus === 'function') target.focus();
    }

    async function copyPath() {
      const ok = await copyToClipboard(pathText.value);
      copied.value = ok;
      if (ok) toast.success('已复制完整路径');
      else toast.error('复制失败');
    }

    function trapTab(event) {
      const items = focusables();
      if (!items.length) { event.preventDefault?.(); return; }
      const active = typeof document !== 'undefined' ? document.activeElement : null;
      const index = items.indexOf(active);
      if (event.shiftKey) {
        if (index <= 0) { event.preventDefault?.(); items[items.length - 1].focus?.(); }
      } else if (index === -1 || index === items.length - 1) {
        event.preventDefault?.(); items[0].focus?.();
      }
    }

    function onDrawerKeydown(event) {
      if (!open.value || !event) return;
      if (event.key === 'Escape') {
        event.preventDefault?.(); event.stopPropagation?.(); event.stopImmediatePropagation?.();
        closeDrawer(true);
        return;
      }
      if (event.key === 'Tab') trapTab(event);
    }

    function onWindowKeydown(event) {
      if (!event) return;
      if (open.value && (event.key === 'Escape' || event.key === 'Tab')) {
        if (event.key === 'Escape') {
          event.preventDefault?.(); event.stopPropagation?.(); event.stopImmediatePropagation?.();
          closeDrawer(true);
        } else {
          event.stopImmediatePropagation?.();
          trapTab(event);
        }
        return;
      }
      if (open.value) return;
      if (isTypingTarget(typeof document !== 'undefined' ? document.activeElement : null)) return;
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      if (String(event.key).toLowerCase() === 'i') {
        event.preventDefault?.();
        toggleOpen();
      }
    }

    watch(() => [props.filePath, props.entry?.path], () => { if (open.value) closeDrawer(false); });
    onMounted(() => {
      if (typeof window !== 'undefined' && window.addEventListener) window.addEventListener('keydown', onWindowKeydown, true);
    });
    onBeforeUnmount(() => {
      if (typeof window !== 'undefined' && window.removeEventListener) window.removeEventListener('keydown', onWindowKeydown, true);
      previousFocus = null;
    });

    return {
      open, copied, triggerRef, drawerRef, closeRef,
      fileName, pathText, sizeText, modifiedText, permissionText, mimeText, modeText,
      toggleOpen, closeDrawer, copyPath, onDrawerKeydown, onWindowKeydown,
    };
  },
  template: `
    <button ref="triggerRef" type="button" class="btn btn-xs hit-target preview-icon-btn shrink-0" data-testid="preview-info-toggle" :aria-expanded="open ? 'true' : 'false'" aria-controls="preview-info-drawer" aria-label="文件信息 (I)" title="文件信息 (I)" @click="toggleOpen()">
      <AppIcon name="info" :size="16" />
    </button>
    <Teleport to="body">
      <div v-if="open" class="fixed inset-0 z-sheet flex justify-end" role="dialog" aria-modal="true" aria-label="文件信息" data-testid="preview-info-wrap" @click.self="closeDrawer()">
        <div class="absolute inset-0 bg-scrim" @click="closeDrawer()"></div>
        <aside ref="drawerRef" id="preview-info-drawer" class="relative z-10 h-full w-full max-w-sm overflow-auto overscroll-contain border-l border-line-strong bg-surface-1 p-4 shadow-lg" @keydown="onDrawerKeydown($event)">
          <div class="mb-3 flex items-center justify-between gap-2">
            <h4 class="font-display text-sm text-action-soft">文件信息</h4>
            <button ref="closeRef" type="button" class="btn btn-xs hit-target preview-icon-btn" aria-label="关闭文件信息" title="关闭文件信息" @click="closeDrawer()"><AppIcon name="close" :size="16" /></button>
          </div>
          <dl class="flex flex-col gap-2.5 text-xs">
            <div class="min-w-0"><dt class="text-fg-muted">文件名</dt><dd class="mt-0.5 break-all font-mono text-fg-primary">{{ fileName || '—' }}</dd></div>
            <div class="min-w-0">
              <dt class="text-fg-muted">完整路径</dt>
              <dd class="mt-0.5 flex items-start gap-1.5 min-w-0">
                <span class="min-w-0 flex-1 break-all font-mono text-fg-primary" data-testid="preview-info-path">{{ pathText || '—' }}</span>
                <button type="button" class="btn btn-xs hit-target shrink-0" aria-label="复制完整路径" title="复制完整路径" @click="copyPath()"><AppIcon name="copy" :size="14" /><span>{{ copied ? '已复制' : '复制' }}</span></button>
              </dd>
            </div>
            <div class="min-w-0"><dt class="text-fg-muted">大小</dt><dd class="mt-0.5 text-fg-primary">{{ sizeText }}</dd></div>
            <div class="min-w-0"><dt class="text-fg-muted">修改时间</dt><dd class="mt-0.5 text-fg-primary">{{ modifiedText }}</dd></div>
            <div class="min-w-0"><dt class="text-fg-muted">权限 / 只读状态</dt><dd class="mt-0.5 text-fg-primary">{{ permissionText }}</dd></div>
            <div class="min-w-0"><dt class="text-fg-muted">MIME / 模式</dt><dd class="mt-0.5 break-all text-fg-primary">{{ mimeText }} · {{ modeText }}</dd></div>
          </dl>
        </aside>
      </div>
    </Teleport>
  `,
});
