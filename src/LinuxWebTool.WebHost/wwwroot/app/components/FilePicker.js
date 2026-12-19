import { computed, defineComponent, nextTick, onMounted, ref, watch } from 'vue';
import { http } from '../api/client.js';
import { API } from '../config.js';
import { toast } from '../store/toast.js';
import { buildFileBreadcrumbs, inferExcludeRuleOptions, normalizeBrowsePath, shouldShowBreadcrumbSeparator } from '../utils/filePaths.js';
import { formatBytes as fmtBytes, formatTime as fmtTime } from '../utils/format.js';
import AppIcon from './AppIcon.js';

// 文件/文件夹选择器弹窗：浏览服务器目录并返回所选路径。
// mode='file' 可选中文件；mode='folder' 可选当前目录；mode='any' 可选文件或文件夹；mode='exclude' 连续点选排除规则。复用 /api/Files 列表。
export default defineComponent({
  name: 'FilePicker',
  components: { AppIcon },
  props: {
    closeOnBackdrop: { type: Boolean, default: true },
    show: { type: Boolean, default: false },
    mode: { type: String, default: 'folder' }, // 'file' | 'folder' | 'any' | 'exclude'
    startPath: { type: String, default: '/' },
    basePath: { type: String, default: '' },
    title: { type: String, default: '' },
    target: { type: String, default: 'container' }, // 'container' | 'host'
    allowTargetSwitch: { type: Boolean, default: true },
  },
  emits: ['select', 'close', 'select-exclude'],
  setup(props, { emit }) {
    const currentPath = ref(normalizeBrowsePath(props.startPath));
    const currentTarget = ref(props.target || 'container');
    const isPrivilegedContainer = ref(false);
    const entries = ref([]);
    const loading = ref(false);
    const error = ref('');
    const selectedFile = ref(''); // mode='file' 时选中的文件路径
    const breadcrumbs = ref(buildFileBreadcrumbs(currentPath.value));
    const virtualRoot = ref(false);
    const excludeRuleModal = ref(null); // { entry, info, selectedPattern }
    const filterText = ref('');
    const editingPath = ref(false);
    const pathInput = ref(currentPath.value);
    const pathInputRef = ref(null);
    const isRoot = computed(() => breadcrumbs.value.length <= 1);
    const isDockerTarget = computed(() => String(currentTarget.value || '').startsWith('docker:'));
    const filteredEntries = computed(() => {
      const q = filterText.value.trim().toLowerCase();
      if (!q) return entries.value;
      return entries.value.filter((entry) => String(entry?.name || '').toLowerCase().includes(q));
    });

    async function load(targetPath = currentPath.value) {
      const requested = normalizeBrowsePath(targetPath);
      loading.value = true;
      error.value = '';
      try {
        const result = await http(API.files.list, {
          method: 'GET',
          params: { path: requested, target: currentTarget.value }
        });
        if (result.ok && result.data && Array.isArray(result.data.entries)) {
          const resolved = normalizeBrowsePath(result.data.path || requested);
          entries.value = result.data.entries;
          currentPath.value = resolved;
          virtualRoot.value = result.data.isVirtualRoot === true;
          breadcrumbs.value = buildFileBreadcrumbs(result.data.path || resolved);
          if (virtualRoot.value && breadcrumbs.value[0]) breadcrumbs.value[0].name = '磁盘';
          selectedFile.value = '';
          filterText.value = '';
          return;
        }
        error.value = result.message || '目录加载失败';
      } catch (e) {
        error.value = e?.message || '目录加载失败';
      } finally {
        loading.value = false;
      }
    }

    async function switchTarget(t) {
      if (currentTarget.value === t) return;
      currentTarget.value = t;
      currentPath.value = '/';
      editingPath.value = false;
      await load('/');
    }

    watch(() => props.show, (val) => {
      if (val) {
        currentTarget.value = props.target || 'container';
        currentPath.value = normalizeBrowsePath(props.startPath);
        editingPath.value = false;
        load(currentPath.value);
      }
    });

    watch(() => props.startPath, (val) => {
      const next = normalizeBrowsePath(val);
      if (val && props.show && next !== currentPath.value) {
        currentPath.value = next;
        load(next);
      }
    });

    watch(() => props.target, (val) => {
      if (val) currentTarget.value = val;
    });

    function goPath(path) {
      load(path);
    }

    function goHome() {
      goPath('/');
    }

    function goUp() {
      const parts = breadcrumbs.value;
      if (parts.length > 1) goPath(parts[parts.length - 2].path);
    }

    function startEditPath() {
      pathInput.value = currentPath.value || '/';
      editingPath.value = true;
      nextTick(() => {
        pathInputRef.value?.focus?.();
        pathInputRef.value?.select?.();
      });
    }

    function cancelEditPath() {
      editingPath.value = false;
    }

    async function submitPathInput() {
      const raw = pathInput.value.trim();
      editingPath.value = false;
      if (!raw) return;
      const normalized = normalizeBrowsePath(raw);
      if (normalized === currentPath.value) return;
      await goPath(normalized);
    }

    function openEntry(entry) {
      if (entry.isDirectory) {
        selectedFile.value = '';
        goPath(entry.path);
      } else if (props.mode === 'file' || props.mode === 'any') {
        selectedFile.value = entry.path;
      }
    }

    function pickFile(entry) {
      selectedFile.value = entry.path;
    }

    function pickDir(entry) {
      emit('select', entry.path, currentTarget.value);
      selectedFile.value = '';
      currentPath.value = normalizeBrowsePath(props.startPath);
    }

    function openExcludeMenu(entry) {
      const info = inferExcludeRuleOptions(props.basePath || currentPath.value, entry);
      excludeRuleModal.value = {
        entry,
        info,
        selectedPattern: info.options[0]?.pattern || ''
      };
    }

    function confirmAddExclude(pattern) {
      const pat = pattern || excludeRuleModal.value?.selectedPattern;
      if (!pat) return;
      emit('select-exclude', pat);
      toast.success(`已添加排除规则: ${pat}`);
      excludeRuleModal.value = null;
    }

    function confirmSelect() {
      if (loading.value || error.value || (virtualRoot.value && !selectedFile.value)) return;
      if (props.mode === 'file') {
        if (!selectedFile.value) return toast.error('请选择一个文件');
        emit('select', selectedFile.value, currentTarget.value);
        return;
      }
      if (props.mode === 'any') {
        if (selectedFile.value) {
          emit('select', selectedFile.value, currentTarget.value);
        } else {
          emit('select', currentPath.value, currentTarget.value);
        }
        return;
      }
      if (props.mode === 'exclude') {
        close();
        return;
      }
      emit('select', currentPath.value, currentTarget.value);
    }

    function close() {
      currentPath.value = normalizeBrowsePath(props.startPath);
      selectedFile.value = '';
      editingPath.value = false;
      excludeRuleModal.value = null;
      emit('close');
    }

    const formatBytes = (n) => (n ? fmtBytes(n) : '—');
    const formatTime = (t) => (t ? fmtTime(t).slice(0, 16) : '');

    onMounted(async () => {
      try {
        const envRes = await http(API.services.environment, { method: 'GET' }).catch(() => null);
        if (envRes && envRes.ok && envRes.data) {
          isPrivilegedContainer.value = envRes.data.isPrivilegedContainer === true;
        }
      } catch {}

      if (props.show) load();
    });

    return {
      currentPath, currentTarget, isPrivilegedContainer, isDockerTarget, switchTarget, isRoot,
      entries, filteredEntries, filterText, loading, error, selectedFile, breadcrumbs, virtualRoot,
      editingPath, pathInput, pathInputRef, startEditPath, cancelEditPath, submitPathInput, shouldShowBreadcrumbSeparator,
      excludeRuleModal,
      load, goPath, goHome, goUp, openEntry, confirmSelect, close, pickFile, pickDir,
      openExcludeMenu, confirmAddExclude, formatBytes, formatTime,
    };
  },
  template: `
    <div v-if="show" class="fixed inset-0 z-sheet flex items-center justify-center bg-scrim-strong backdrop-blur-sm p-4" role="dialog" aria-modal="true" aria-label="文件选择器" @click.self="closeOnBackdrop && close()">
      <div class="panel w-full max-w-2xl p-5 max-h-[88vh] flex flex-col">
        <div class="flex items-center gap-2 mb-3">
          <h3 class="font-display text-base text-action-soft shrink-0">
            {{ title || (mode === 'file' ? '选择文件' : mode === 'any' ? '选择文件 / 文件夹' : mode === 'exclude' ? '点选目录/文件添加排除规则' : '选择文件夹') }}
          </h3>

          <!-- 仅在特权容器环境且非 docker:<id> 锁定时显示目标环境切换 -->
          <div v-if="allowTargetSwitch && isPrivilegedContainer && !isDockerTarget" class="flex items-center bg-surface-1 border border-line-strong/60 rounded p-0.5 text-xs ml-2">
            <button type="button" class="px-2 py-0.5 rounded transition-colors flex items-center gap-1 font-medium" :class="currentTarget === 'container' ? 'bg-action/20 text-action-soft border border-action/40' : 'text-fg-secondary hover:text-fg-primary'" @click="switchTarget('container')">
              <span><AppIcon name="package" :size="14" /> 容器</span>
            </button>
            <button type="button" class="px-2 py-0.5 rounded transition-colors flex items-center gap-1 font-medium" :class="currentTarget === 'host' ? 'bg-warning/20 text-warning border border-warning/40' : 'text-fg-secondary hover:text-fg-primary'" @click="switchTarget('host')">
              <span><AppIcon name="server" :size="14" /> 宿主</span>
            </button>
          </div>

          <span v-else-if="isDockerTarget" class="badge border-action/40 text-action-soft text-xs shrink-0 ml-2">容器 {{ currentTarget.slice(7, 15) }}</span>
          <span v-if="currentTarget === 'host'" class="badge border-warning/40 text-warning text-xs font-mono shrink-0 ml-1">宿主</span>
          <button class="btn btn-xs ml-auto shrink-0" @click="close()" aria-label="关闭"><AppIcon name="close" :size="16" /></button>
        </div>

        <div v-if="mode === 'exclude' && basePath" class="text-xs text-fg-secondary bg-surface-1/50 px-2.5 py-1.5 rounded mb-2 flex items-center gap-2">
          <span class="text-fg-muted">相对基准根路径:</span>
          <span class="font-mono text-action-soft truncate" :title="basePath">{{ basePath }}</span>
          <span class="text-fg-muted ml-auto shrink-0">(点击右侧 ＋ 排除 按钮生成规则)</span>
        </div>

        <div class="flex flex-wrap items-center gap-1.5 text-xs text-fg-muted mb-2">
          <button type="button" class="btn btn-xs shrink-0" :disabled="isRoot || loading" :title="currentTarget === 'host' ? '宿主根目录' : '容器根目录'" :aria-label="currentTarget === 'host' ? '返回宿主根目录' : '返回容器根目录'" @click="goHome()"><AppIcon :name="currentTarget === 'host' ? 'server' : 'home'" :size="14" /></button>
          <button type="button" class="btn btn-xs shrink-0" :disabled="isRoot || loading" @click="goUp()"><AppIcon name="arrowUp" :size="14" /> 上一级</button>
          <div v-if="editingPath" class="flex-1 min-w-[10rem]">
            <input ref="pathInputRef" v-model="pathInput" type="text" class="input font-mono w-full" placeholder="输入完整路径回车跳转，如 /data/lwt" aria-label="输入完整路径" @keyup.enter="submitPathInput()" @keyup.esc="cancelEditPath()" @blur="cancelEditPath()" />
          </div>
          <div v-else class="flex items-center gap-1 flex-1 min-w-[10rem] bg-surface-1/60 border border-line-subtle/60 rounded-lg px-2 py-1 font-mono cursor-text" title="双击或点右侧图标手动输入路径" @dblclick="startEditPath()">
            <div class="flex items-center gap-1 overflow-x-auto no-scrollbar flex-1 min-w-0" aria-label="路径面包屑">
              <template v-for="(crumb, i) in breadcrumbs" :key="crumb.path">
                <span v-if="shouldShowBreadcrumbSeparator(breadcrumbs, i)" class="text-fg-muted shrink-0">/</span>
                <button type="button" class="px-1 rounded hover:text-action-soft whitespace-nowrap shrink-0 transition-colors" :class="i === breadcrumbs.length - 1 ? 'text-fg-primary font-medium' : 'text-action-soft'" @click="goPath(crumb.path)">{{ crumb.name }}</button>
              </template>
            </div>
            <button type="button" class="btn btn-ghost p-0.5 text-fg-muted hover:text-action-soft shrink-0" title="手动输入路径跳转" aria-label="手动输入路径" @click="startEditPath()"><AppIcon name="edit" :size="12" /></button>
          </div>
          <input v-model="filterText" type="text" class="input w-28 sm:w-36 shrink-0" placeholder="过滤…" aria-label="过滤当前目录" />
          <button type="button" class="btn btn-xs shrink-0" :disabled="loading" @click="load()">刷新</button>
        </div>

        <div v-if="error" class="text-danger text-xs mb-2">{{ error }}</div>
        <div class="border border-line-subtle rounded-lg overflow-x-hidden flex-1 min-h-0 overflow-y-auto list-viewport">
          <table class="data-table hidden md:table">
            <thead>
              <tr>
                <th class="whitespace-nowrap">名称</th>
                <th class="whitespace-nowrap">大小</th>
                <th class="whitespace-nowrap">修改时间</th>
                <th class="text-right whitespace-nowrap">操作</th>
              </tr>
            </thead>
            <tbody>
              <tr v-if="!filteredEntries.length && !loading"><td colspan="4" class="text-fg-muted py-8 text-center">{{ filterText ? '无匹配项' : (currentPath === '/' ? '根目录为空' : '此目录为空') }}</td></tr>
              <tr v-for="entry in filteredEntries" :key="entry.path" @click="openEntry(entry)"
                  class="cursor-pointer hover:bg-action/5 transition"
                  :class="{ 'bg-action/10': selectedFile === entry.path }">
                <td>
                  <div class="flex items-center gap-1.5 min-w-0">
                    <span class="shrink-0"><AppIcon :name="entry.isDirectory ? 'folder' : 'file'" :size="14" /></span>
                    <span class="font-mono text-xs truncate" :class="entry.isDirectory ? 'text-action-soft' : 'text-fg-secondary'">{{ entry.name }}</span>
                    <AppIcon v-if="entry.isSymlink" class="badge !border-line-strong/40 text-fg-secondary !text-[0.6rem] !py-0 !px-1 shrink-0" name="link" :size="16" />
                  </div>
                </td>
                <td class="text-xs text-fg-muted whitespace-nowrap">{{ entry.isDirectory ? '—' : formatBytes(entry.size) }}</td>
                <td class="text-xs text-fg-muted whitespace-nowrap">{{ formatTime(entry.modified) }}</td>
                <td class="text-right text-xs whitespace-nowrap">
                  <span v-if="mode === 'any' && entry.isDirectory" class="badge border-warning/50 text-warning cursor-pointer"
                        @click.stop="pickDir(entry)">选文件夹</span>
                  <span v-if="(mode === 'file' || mode === 'any') && !entry.isDirectory" class="badge border-success/50 text-success cursor-pointer"
                        @click.stop="pickFile(entry)">选择</span>
                  <button v-if="mode === 'exclude'" type="button"
                          class="badge border-danger/50 text-danger hover:bg-danger/20 cursor-pointer transition px-2 py-0.5"
                          @click.stop="openExcludeMenu(entry)"
                          title="为此项添加排除过滤规则">
                    <AppIcon name="plus" :size="14" /> 排除
                  </button>
                </td>
              </tr>
            </tbody>
          </table>
          <div class="md:hidden divide-y divide-line-subtle/40 list-viewport" data-testid="filepicker-mobile-list">
            <div v-if="!filteredEntries.length && !loading" class="text-fg-muted py-8 text-center text-xs">{{ filterText ? '无匹配项' : (currentPath === '/' ? '根目录为空' : '此目录为空') }}</div>
            <div v-for="entry in filteredEntries" :key="'m-' + entry.path" @click="openEntry(entry)"
                 class="p-3 flex flex-col gap-1.5 cursor-pointer hover:bg-action/5 transition min-w-0"
                 :class="{ 'bg-action/10': selectedFile === entry.path }">
              <div class="flex items-center gap-1.5 min-w-0">
                <AppIcon :name="entry.isDirectory ? 'folder' : 'file'" :size="14" />
                <span class="font-mono text-xs truncate min-w-0" :class="entry.isDirectory ? 'text-action-soft' : 'text-fg-secondary'">{{ entry.name }}</span>
                <AppIcon v-if="entry.isSymlink" class="text-fg-secondary shrink-0" name="link" :size="14" />
              </div>
              <div class="flex flex-wrap items-center gap-2 text-xs text-fg-muted">
                <span>{{ entry.isDirectory ? '—' : formatBytes(entry.size) }}</span>
                <span>{{ formatTime(entry.modified) }}</span>
                <span v-if="mode === 'any' && entry.isDirectory" class="badge border-warning/50 text-warning cursor-pointer"
                      @click.stop="pickDir(entry)">选文件夹</span>
                <span v-if="(mode === 'file' || mode === 'any') && !entry.isDirectory" class="badge border-success/50 text-success cursor-pointer"
                      @click.stop="pickFile(entry)">选择</span>
                <button v-if="mode === 'exclude'" type="button"
                        class="badge border-danger/50 text-danger hover:bg-danger/20 cursor-pointer transition px-2 py-0.5"
                        @click.stop="openExcludeMenu(entry)">
                  <AppIcon name="plus" :size="14" /> 排除
                </button>
              </div>
            </div>
          </div>
        </div>

        <div class="flex items-center justify-end gap-2 mt-4">
          <span v-if="(mode === 'file' || mode === 'any') && selectedFile" class="text-xs text-success truncate min-w-0 flex-1 mr-2" :title="selectedFile">
            <span v-if="currentTarget === 'host'" class="text-warning font-mono mr-1">[宿主]</span>{{ selectedFile }}
          </span>
          <span v-else-if="mode === 'exclude'" class="text-xs text-fg-secondary truncate min-w-0 flex-1 mr-2">可连续点击行右侧「＋ 排除」添加多条规则</span>
          <button class="btn shrink-0" @click="close()">{{ mode === 'exclude' ? '完成' : '取消' }}</button>
          <button v-if="mode !== 'exclude'" class="btn btn-primary shrink-0"
                  :disabled="loading || !!error || (mode === 'file' && !selectedFile) || (virtualRoot && !selectedFile)"
                  @click="confirmSelect()">
            选择{{ mode === 'file' ? (selectedFile ? '' : '文件') : mode === 'any' ? (selectedFile ? '文件' : '当前文件夹') : '当前文件夹' }}
          </button>
        </div>
      </div>

      <!-- 智能排除规则选择弹出层 -->
      <div v-if="excludeRuleModal" @click.self="excludeRuleModal = null" class="fixed inset-0 z-toast flex items-center justify-center bg-scrim-strong backdrop-blur-sm p-4" role="dialog" aria-modal="true" aria-label="文件选择器">
        <div class="panel w-full max-w-md p-5 border border-danger/40 shadow-2xl">
          <div class="flex items-center gap-2 mb-3">
            <span class="text-danger text-sm font-bold flex items-center gap-1.5"><AppIcon name="shield" :size="16" /> 添加排除过滤规则</span>
            <button class="btn btn-xs ml-auto" @click="excludeRuleModal = null" aria-label="关闭"><AppIcon name="close" :size="16" /></button>
          </div>
          <div class="text-xs text-fg-secondary mb-3">
            目标项: <span class="font-mono text-action-soft font-bold">{{ excludeRuleModal.entry.name }}</span>
            <div v-if="basePath" class="text-fg-muted text-xs mt-1 truncate">
              相对基准: {{ basePath }}
            </div>
          </div>
          <div class="space-y-2 mb-4 max-h-56 overflow-y-auto">
            <label v-for="opt in excludeRuleModal.info.options" :key="opt.pattern"
                   class="flex items-start gap-2.5 p-2.5 rounded border border-line-subtle/50 hover:border-action/50 cursor-pointer transition bg-surface-1/60"
                   :class="{ 'border-action-hover bg-action/15': excludeRuleModal.selectedPattern === opt.pattern }">
              <input type="radio" name="exclude_rule_option" :value="opt.pattern" v-model="excludeRuleModal.selectedPattern" class="mt-0.5" />
              <div class="min-w-0 flex-1">
                <div class="font-mono text-xs text-action-soft font-medium break-all">{{ opt.pattern }}</div>
                <div class="text-xs text-fg-secondary mt-0.5">{{ opt.description }}</div>
              </div>
            </label>
          </div>
          <div class="flex justify-end gap-2">
            <button class="btn btn-xs" @click="excludeRuleModal = null">取消</button>
            <button class="btn btn-xs btn-primary" :disabled="!excludeRuleModal.selectedPattern"
                    @click="confirmAddExclude()">
              确认添加
            </button>
          </div>
        </div>
      </div>
    </div>
  `,
});
