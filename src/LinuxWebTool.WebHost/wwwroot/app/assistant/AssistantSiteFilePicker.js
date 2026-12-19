// 站内文件浏览器弹窗：快捷目录、面包屑、手动路径直达、即时过滤，一键引用文本或图片附件。
import { computed, defineComponent, ref, watch } from 'vue';
import { http } from '../api/client.js';
import { API } from '../config.js';
import { buildFileBreadcrumbs, shouldShowBreadcrumbSeparator } from '../utils/filePaths.js';
import { formatBytes } from './AssistantAttachmentCore.js';
import AppIcon from '../components/AppIcon.js';

export const SITE_QUICK_PATHS = Object.freeze(['/data/lwt', '/data/lwt/works', '/app', '/etc', '/']);
export const SITE_MAX_REFERENCE_BYTES = 131072;
const IMAGE_RE = /\.(png|jpe?g|webp|gif)$/i;

export function normalizeSitePath(raw) {
  let value = String(raw ?? '').trim().replace(/\\/g, '/');
  if (!value) return '/';
  if (!value.startsWith('/')) value = `/${value}`;
  const parts = [];
  for (const segment of value.split('/')) {
    if (!segment || segment === '.') continue;
    if (segment === '..') { parts.pop(); continue; }
    parts.push(segment);
  }
  return `/${parts.join('/')}` || '/';
}

export function siteBreadcrumbs(path) {
  return buildFileBreadcrumbs(normalizeSitePath(path));
}

export function classifySiteEntry(entry = {}) {
  if (entry.isDirectory || entry.isDir) return 'dir';
  if (IMAGE_RE.test(String(entry.name || entry.path || ''))) return 'image';
  if (entry.isTextual === false) return 'binary';
  return 'text';
}

export function filterSiteEntries(entries, keyword = '') {
  const list = (Array.isArray(entries) ? entries : [])
    .filter((entry) => entry && typeof entry === 'object')
    .map((entry) => {
      const isDirectory = Boolean(entry.isDirectory || entry.isDir);
      const size = Number(entry.size) || 0;
      return {
        ...entry, isDirectory, size, kind: classifySiteEntry({ ...entry, isDirectory }),
        sizeLabel: isDirectory ? '—' : formatBytes(size),
        oversized: !isDirectory && size > SITE_MAX_REFERENCE_BYTES,
      };
    });
  const needle = String(keyword || '').trim().toLowerCase();
  const matched = needle ? list.filter((entry) => String(entry.name || '').toLowerCase().includes(needle)) : list;
  return matched.sort((a, b) => {
    const dirDiff = Number(b.isDirectory) - Number(a.isDirectory);
    if (dirDiff) return dirDiff;
    return String(a.name || '').localeCompare(String(b.name || ''), 'zh-CN');
  });
}

export default defineComponent({
  name: 'AssistantSiteFilePicker',
  components: { AppIcon },
  props: {
    show: { type: Boolean, default: false },
    target: { type: String, default: 'container' },
    startPath: { type: String, default: '/' },
    closeOnBackdrop: { type: Boolean, default: true },
  },
  emits: ['select', 'close'],
  setup(props, { emit }) {
    const currentPath = ref('/');
    const entries = ref([]);
    const loading = ref(false);
    const error = ref('');
    const notice = ref('');
    const keyword = ref('');
    const manualPath = ref('/');
    const dirReadOnly = ref(false);
    const breadcrumbs = computed(() => siteBreadcrumbs(currentPath.value));
    const filtered = computed(() => filterSiteEntries(entries.value, keyword.value));
    const canGoUp = computed(() => breadcrumbs.value.length > 1);
    const quickPaths = SITE_QUICK_PATHS;

    async function load(rawPath) {
      const targetPath = normalizeSitePath(rawPath);
      loading.value = true;
      error.value = '';
      notice.value = '';
      try {
        const result = await http(API.files.list, {
          method: 'GET',
          params: { path: targetPath, target: props.target || 'container' },
        });
        const data = result?.data;
        if (result?.ok && data && Array.isArray(data.entries)) {
          currentPath.value = normalizeSitePath(data.path || targetPath);
          manualPath.value = currentPath.value;
          entries.value = data.entries;
          dirReadOnly.value = data.isReadOnly === true;
          keyword.value = '';
          if (data.isVirtualRoot === true) notice.value = '当前为虚拟根目录，请选择快捷目录或输入绝对路径';
          return;
        }
        error.value = result?.message || '目录加载失败';
      } catch (err) {
        error.value = err?.message || '目录加载失败';
      } finally {
        loading.value = false;
      }
    }

    function close() { emit('close'); }
    function goCrumb(crumb) { if (crumb?.path) load(crumb.path); }
    function goUp() {
      const list = breadcrumbs.value;
      if (list.length > 1) load(list[list.length - 2].path);
    }
    function openDir(entry) { if (entry?.isDirectory && entry.path) load(entry.path); }
    function pickQuick(path) { load(path); }
    function submitManual() { load(normalizeSitePath(manualPath.value)); }
    function refresh() { load(currentPath.value); }
    function iconOf(entry) {
      if (entry.isDirectory) return 'folder';
      return entry.kind === 'image' ? 'image' : 'file';
    }
    function pickEntry(entry) {
      if (!entry || entry.isDirectory) return;
      if (entry.kind === 'binary') {
        notice.value = `「${entry.name}」疑似二进制文件，暂不支持引用`;
        return;
      }
      if (entry.oversized) notice.value = `「${entry.name}」超过 128 KB，引用内容将自动截断`;
      emit('select', entry.path);
      emit('close');
    }

    watch(() => props.show, (visible) => {
      if (!visible) return;
      keyword.value = '';
      manualPath.value = normalizeSitePath(props.startPath || '/');
      load(manualPath.value);
    });
    watch(() => props.startPath, (value) => {
      if (props.show && value) load(value);
    });

    return {
      currentPath, entries, loading, error, notice, keyword, manualPath, dirReadOnly,
      breadcrumbs, filtered, canGoUp, quickPaths,
      close, goCrumb, goUp, openDir, pickQuick, submitManual, refresh, iconOf, pickEntry, formatBytes, shouldShowBreadcrumbSeparator,
    };
  },
  template: `
    <Teleport to="body">
      <div v-if="show" class="fixed inset-0 z-modal flex items-center justify-center bg-scrim-strong backdrop-blur-sm p-4" role="dialog" aria-modal="true" aria-label="站内文件浏览器" @click.self="closeOnBackdrop && close()">
        <div class="panel w-full max-w-3xl max-h-[85vh] flex flex-col overflow-hidden border border-line-strong shadow-2xl" @click.stop>
          <div class="flex items-center gap-2 px-3 py-2 border-b border-line-subtle bg-surface-2">
            <AppIcon name="folderOpen" :size="16" class="text-action-soft" />
            <h3 class="font-display text-sm text-fg-primary shrink-0">站内文件浏览器</h3>
            <span class="text-xs text-fg-muted min-w-0 flex-1 truncate font-mono" :title="currentPath">{{ currentPath }}</span>
            <button type="button" class="btn btn-xs shrink-0" aria-label="关闭站内文件浏览器" @click="close()"><AppIcon name="close" :size="14" /></button>
          </div>

          <div class="px-3 py-2 flex flex-col gap-2 border-b border-line-subtle bg-surface-1">
            <div class="flex flex-wrap gap-1 max-h-20 overflow-y-auto" aria-label="快捷目录">
              <button v-for="quick in quickPaths" :key="quick" type="button" class="btn btn-xs" :title="'跳转到 ' + quick" @click="pickQuick(quick)">{{ quick }}</button>
            </div>
            <div class="flex items-center gap-1.5">
              <input v-model="manualPath" type="text" class="input input-xs flex-1 min-w-0 font-mono" placeholder="输入或粘贴绝对路径后回车，如 /data/lwt/works" aria-label="手动输入路径" @keydown.enter.prevent="submitManual()" />
              <button type="button" class="btn btn-primary btn-xs shrink-0" @click="submitManual()">前往</button>
            </div>
            <div class="flex items-center gap-1.5 min-w-0">
              <button type="button" class="btn btn-xs shrink-0" :disabled="!canGoUp || loading" aria-label="返回上级目录" @click="goUp()"><AppIcon name="arrowUp" :size="13" /><span class="ml-1">上级</span></button>
              <div class="flex items-center gap-1 overflow-x-auto no-scrollbar flex-1 min-w-0 py-0.5" aria-label="路径面包屑">
                <template v-for="(crumb, index) in breadcrumbs" :key="crumb.path">
                  <span v-if="shouldShowBreadcrumbSeparator(breadcrumbs, index)" class="text-fg-muted shrink-0">/</span>
                  <button type="button" class="text-xs whitespace-nowrap shrink-0 hover:text-action-soft" :class="index === breadcrumbs.length - 1 ? 'text-fg-primary font-medium' : 'text-fg-secondary'" @click="goCrumb(crumb)">{{ crumb.name }}</button>
                </template>
              </div>
              <button type="button" class="btn btn-xs shrink-0" :disabled="loading" @click="refresh()">刷新</button>
            </div>
            <div class="flex items-center gap-1.5">
              <input v-model="keyword" type="text" class="input input-xs flex-1 min-w-0" placeholder="按文件名即时过滤当前目录…" aria-label="过滤文件名" />
              <span v-if="keyword.trim()" class="text-xs text-fg-muted shrink-0">命中 {{ filtered.length }} / {{ entries.length }}</span>
            </div>
            <div v-if="error" class="text-xs text-danger">{{ error }}</div>
            <div v-if="notice" class="text-xs text-warning">{{ notice }}</div>
          </div>

          <div class="flex-1 min-h-0 max-h-[55vh] overflow-y-auto bg-surface-1">
            <div v-if="loading" class="px-3 py-8 text-center text-xs text-fg-muted">正在加载目录…</div>
            <div v-else-if="!filtered.length" class="px-3 py-8 text-center text-xs text-fg-muted">{{ keyword.trim() ? '没有匹配的文件或目录' : '当前目录为空' }}</div>
            <div v-for="entry in filtered" :key="entry.path" class="flex items-center gap-2 px-3 py-1.5 border-b border-line-subtle/60 last:border-b-0 hover:bg-action/5 transition-colors">
              <button v-if="entry.isDirectory" type="button" class="flex items-center gap-2 min-w-0 flex-1 text-left" :title="'进入目录 ' + entry.path" @click="openDir(entry)">
                <AppIcon name="folder" :size="14" class="text-action-soft" />
                <span class="font-mono text-xs truncate text-action-soft">{{ entry.name }}</span>
                <span v-if="entry.isSymlink" class="badge !text-[0.6rem] shrink-0">链接</span>
                <span v-if="entry.isReadOnly || dirReadOnly" class="badge !text-[0.6rem] shrink-0">只读</span>
              </button>
              <div v-else class="flex items-center gap-2 min-w-0 flex-1">
                <AppIcon :name="iconOf(entry)" :size="14" class="text-fg-secondary" />
                <span class="font-mono text-xs truncate text-fg-primary" :title="entry.path">{{ entry.name }}</span>
                <span v-if="entry.kind === 'image'" class="badge !text-[0.6rem] shrink-0">图片</span>
                <span v-else-if="entry.kind === 'binary'" class="badge !text-[0.6rem] shrink-0">二进制</span>
                <span v-if="entry.oversized" class="badge !text-[0.6rem] text-warning shrink-0">超大·将截断</span>
                <span v-if="entry.isSymlink" class="badge !text-[0.6rem] shrink-0">链接</span>
                <span v-if="entry.isReadOnly || dirReadOnly" class="badge !text-[0.6rem] shrink-0">只读</span>
                <span class="text-xs text-fg-muted shrink-0 ml-auto">{{ entry.sizeLabel }}</span>
                <button type="button" class="btn btn-primary btn-xs shrink-0" :aria-label="'引用文件 ' + entry.name" @click="pickEntry(entry)">引用</button>
              </div>
            </div>
          </div>

          <div class="flex items-center justify-between gap-2 px-3 py-2 border-t border-line-subtle bg-surface-2">
            <span class="text-xs text-fg-muted min-w-0 flex-1 truncate">支持文本 / 代码 / 日志 / 配置 / 图片；二进制与超大文件会自动提示或截断。</span>
            <button type="button" class="btn btn-xs shrink-0" @click="close()">取消</button>
          </div>
        </div>
      </div>
    </Teleport>
  `,
});
