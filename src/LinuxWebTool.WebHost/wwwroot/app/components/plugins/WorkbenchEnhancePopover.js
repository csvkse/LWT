import { computed, defineComponent, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue';
import AppIcon from '../AppIcon.js';
import { toast } from '../../store/toast.js';
import { activeEntry } from '../../store/workbenchTray.js';
import { readTrayTheme, resolveTrayColor } from '../../utils/globalTrayColor.js';
import {
  SCROLLBAR_OPTIONS, ENHANCER_ATOMS, loadWorkbenchPrefs,
  upsertCustomProfile, deleteCustomProfile, setPluginWorkbenchPref,
} from '../../utils/workbenchEnhancer.js';
import { WORKBENCH_COLOR_PRESETS } from '../../utils/workbenchColor.js';

const emptyDraft = () => ({
  id: '', name: '', scope: 'global', matchPlugins: '*', scrollbar: 'auto', enhancers: [],
  customCss: '', customHtml: '', customJs: '',
});

export default defineComponent({
  name: 'WorkbenchEnhancePopover',
  components: { AppIcon },
  props: {
    plugin: { type: Object, default: null },
    statusInfo: { type: Object, default: () => ({}) },
  },
  emits: ['apply'],
  setup(props, { emit }) {
    const open = ref(false);
    const editing = ref(false);
    const isDesktop = ref(false);
    const triggerRef = ref(null);
    const panelRef = ref(null);
    const pos = ref({ top: 8, left: 12, width: 340, maxHeight: 420 });
    const prefs = ref(loadWorkbenchPrefs());
    const draft = ref(emptyDraft());
    let mediaQuery = null;

    const forced = typeof window !== 'undefined' ? window.matchMedia?.('(forced-colors: active)') : null;
    const theme = shallowRef(null);
    function refreshTheme() {
      if (typeof document === 'undefined' || typeof getComputedStyle !== 'function') return;
      theme.value = forced?.matches ? null : readTrayTheme(getComputedStyle(document.documentElement));
    }
    const enhanceColor = computed(() => resolveTrayColor({
      open: open.value,
      theme: theme.value,
      forcedColors: forced?.matches,
      entry: activeEntry.value,
    }));
    watch(open, (isOpen) => {
      if (isOpen) refreshTheme();
    });

    const pluginId = computed(() => String(props.plugin?.id || ''));
    const patch = computed(() => prefs.value.perPluginWorkbench[pluginId.value] || {});
    const activeProfileId = computed(() => patch.value.profileId || prefs.value.activeGlobalWorkbenchProfileId || 'auto');
    const activeColorPreset = computed(() => patch.value.colorPreset || 'follow');
    const trusted = computed(() => patch.value.trustPluginCustomScripts === true);
    const canSaveDraft = computed(() => draft.value.name.trim().length > 0);
    const statusText = computed(() => {
      const info = props.statusInfo || {};
      const status = info.status || 'idle';
      if (status === 'cross-origin') return '跨域视图，浏览器限制样式注入（偏好已保存）';
      if (status === 'blocked') return '插件自定义脚本已被拦截（偏好已保存）';
      if (status === 'skipped') return info.reason || '已跳过：上游页面自绘滚动条或已选择一键还原';
      if (status !== 'applied') return info.reason || '尚未应用';
      const parts = [];
      const bar = SCROLLBAR_OPTIONS.find((option) => option.value === info.effectiveScrollbar);
      if (bar && bar.value !== 'off') parts.push(`滚动条 ${bar.label}`);
      const count = (info.activeEnhancers || []).length;
      if (count > 0) parts.push(`${count} 项增强`);
      if (info.nestedFrames > 0) parts.push('子框架未注入');
      return parts.length ? `已应用：${parts.join(' · ')}` : '已应用增强';
    });
    const desktopStyle = computed(() => (isDesktop.value ? {
      top: `${pos.value.top}px`,
      left: `${pos.value.left}px`,
      width: `${pos.value.width}px`,
      maxHeight: `${pos.value.maxHeight}px`,
    } : null));

    function measure() {
      const rect = triggerRef.value?.getBoundingClientRect();
      if (!rect) return;
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const width = Math.min(340, Math.max(200, vw - 24));
      const left = Math.min(Math.max(12, rect.right - width), Math.max(12, vw - width - 12));
      const top = Math.min(rect.bottom + 8, Math.max(12, vh - 200));
      pos.value = { top, left, width, maxHeight: Math.max(200, vh - top - 12) };
    }

    // 写入者负责持久化（setPluginWorkbenchPref / upsertCustomProfile 等），此处只重读回填。
    // 之前的实现用内存快照整份覆写，会把刚写入的单插件补丁覆盖回旧值，导致点击后状态与偏好同时丢失。
    const refresh = () => { prefs.value = loadWorkbenchPrefs(); };
    const persist = () => {
      prefs.value = loadWorkbenchPrefs();
      const saved = prefs.value.perPluginWorkbench[pluginId.value] || {};
      const wrote = saved.scrollbar !== undefined || saved.profileId !== undefined
        || Array.isArray(saved.enhancers) || saved.trustPluginCustomScripts !== undefined
        || saved.colorPreset !== undefined;
      if (!wrote && pluginId.value) toast.error('增强偏好保存失败，浏览器可能禁用了本地存储');
      emit('apply', { prefs: prefs.value });
    };

    function toggleOpen() {
      open.value = !open.value;
      if (open.value) refresh();
      else editing.value = false;
    }
    function close() {
      open.value = false;
      editing.value = false;
    }
    function onPointerDown(event) {
      const target = event.target;
      if (panelRef.value?.contains(target) || triggerRef.value?.contains(target)) return;
      close();
    }
    function onKeyDown(event) {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      close();
    }
    function onViewportChange(event) {
      if (event?.type === 'scroll' && event.target !== document) return;
      measure();
    }
    function onMediaChange(event) {
      isDesktop.value = event.matches;
      if (event.matches) nextTick(measure);
    }

    function detach() {
      window.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('resize', onViewportChange);
      window.removeEventListener('scroll', onViewportChange, true);
    }

    watch(open, async (value) => {
      detach();
      if (!value) return;
      await nextTick();
      measure();
      window.addEventListener('pointerdown', onPointerDown, true);
      window.addEventListener('keydown', onKeyDown, true);
      window.addEventListener('resize', onViewportChange);
      window.addEventListener('scroll', onViewportChange, true);
    });

    onMounted(() => {
      mediaQuery = window.matchMedia('(min-width: 640px)');
      isDesktop.value = mediaQuery.matches;
      if (mediaQuery.addEventListener) mediaQuery.addEventListener('change', onMediaChange);
      else mediaQuery.addListener(onMediaChange);
    });

    onBeforeUnmount(() => {
      detach();
      if (mediaQuery?.removeEventListener) mediaQuery.removeEventListener('change', onMediaChange);
      else mediaQuery?.removeListener(onMediaChange);
    });

    function selectScrollbar(value) {
      // 只改 L1，不劫持 L3 的方案选择；回到「自动」时清掉方案级滚动条覆写。
      const next = { scrollbar: value };
      if (value === 'auto' && patch.value.profileId) next.profileId = 'auto';
      setPluginWorkbenchPref(pluginId.value, next);
      persist();
    }
    function selectColorPreset(value) {
      setPluginWorkbenchPref(pluginId.value, { colorPreset: value });
      persist();
    }
    function isAtomOn(id) {
      return Array.isArray(patch.value.enhancers) && patch.value.enhancers.includes(id);
    }
    function toggleAtom(id) {
      const current = Array.isArray(patch.value.enhancers) ? patch.value.enhancers.slice() : [];
      const index = current.indexOf(id);
      if (index >= 0) current.splice(index, 1);
      else current.push(id);
      setPluginWorkbenchPref(pluginId.value, { enhancers: current });
      persist();
    }
    function chooseProfile(id) {
      // 选「跟随自动策略」时清除单插件滚动条覆写，否则自动策略永远被旧值遮蔽。
      setPluginWorkbenchPref(pluginId.value, id === 'auto' ? { profileId: id, scrollbar: 'auto' } : { profileId: id });
      persist();
    }
    function toggleTrust() {
      setPluginWorkbenchPref(pluginId.value, { trustPluginCustomScripts: !trusted.value });
      persist();
    }
    function resetOff() {
      // 一键还原：清空所有层（含插件自定义资产与信任位），并让 L3 回落可见为「跟随自动策略」。
      setPluginWorkbenchPref(pluginId.value, {
        scrollbar: 'off', enhancers: [], profileId: 'auto', colorPreset: 'follow',
        trustPluginCustomScripts: false, customCss: '', customHtml: '', customJs: '',
      });
      persist();
    }
    function startDraft() {
      draft.value = emptyDraft();
      editing.value = true;
    }
    function editDraft(profile) {
      draft.value = { ...emptyDraft(), ...profile, matchPlugins: (profile.matchPlugins || ['*']).join(',') };
      editing.value = true;
    }
    function cancelDraft() {
      draft.value = emptyDraft();
      editing.value = false;
    }
    function saveDraft() {
      if (!canSaveDraft.value) return;
      upsertCustomProfile({
        ...draft.value,
        id: draft.value.id || `profile-${Date.now().toString(36)}`,
        name: draft.value.name.trim(),
        matchPlugins: String(draft.value.matchPlugins || '*').split(',').map((s) => s.trim()).filter(Boolean),
      });
      draft.value = emptyDraft();
      editing.value = false;
      refresh();
      emit('apply', { prefs: prefs.value });
    }
    function removeProfile(id) {
      deleteCustomProfile(id);
      refresh();
      emit('apply', { prefs: prefs.value });
    }

    return {
      open, editing, isDesktop, triggerRef, panelRef, prefs, draft, pluginId, patch, trusted, statusText,
      activeProfileId, activeColorPreset, canSaveDraft, desktopStyle, enhanceColor,
      scrollbarOptions: SCROLLBAR_OPTIONS, atoms: ENHANCER_ATOMS, colorPresets: WORKBENCH_COLOR_PRESETS,
      toggleOpen, close, selectScrollbar, selectColorPreset, toggleAtom, isAtomOn, chooseProfile, toggleTrust,
      resetOff, startDraft, editDraft, saveDraft, cancelDraft, removeProfile,
    };
  },
  template: `
    <div class="relative">
      <button ref="triggerRef" type="button" class="btn btn-ghost btn-xs workbench-toolbar-btn flex items-center gap-1 shrink-0"
        :aria-expanded="open ? 'true' : 'false'" aria-haspopup="dialog" title="工作台增强" aria-label="工作台增强" @click="toggleOpen()">
        <AppIcon name="sliders" :size="15" />
        <span class="hidden sm:inline">增强</span>
        <AppIcon name="chevron-down" :size="13" class="hidden sm:inline-block" />
      </button>

      <Teleport to="body">
        <div v-if="open" role="dialog" aria-modal="true" aria-label="工作台增强设置"
          class="fixed inset-0 z-sheet"
          :class="isDesktop ? 'pointer-events-none bg-transparent' : 'bg-scrim flex items-end justify-center p-2.5'"
          @click.self="close()">
          <div ref="panelRef"
            class="panel panel-raised workbench-enhance-panel shadow-2xl flex flex-col overflow-y-auto overscroll-contain"
            :class="isDesktop ? 'fixed pointer-events-auto' : 'w-full max-w-[26rem] max-h-[78vh]'"
            :data-tray-color-mode="enhanceColor.mode"
            :style="[desktopStyle, enhanceColor.vars]">
            <div class="workbench-enhance-head sticky top-0 z-sticky bg-surface-4 px-3 py-2 border-b border-line-subtle flex items-center justify-between gap-2">
              <div class="flex items-center gap-2 min-w-0">
                <AppIcon name="sliders" :size="14" class="text-fg-secondary" />
                <h3 class="text-xs font-semibold text-fg-primary truncate">工作台增强</h3>
              </div>
              <button type="button" class="btn btn-ghost btn-xs shrink-0" title="关闭增强设置" aria-label="关闭增强设置" @click="close()">
                <AppIcon name="close" :size="14" />
              </button>
            </div>

            <div class="p-3 flex flex-col gap-3">
              <p class="text-xs text-fg-muted">{{ statusText }}</p>

              <section class="flex flex-col gap-2">
                <h4 class="text-xs font-semibold text-fg-secondary">L0 · 动态色彩跟随</h4>
                <p class="text-xs text-fg-muted">默认跟随同源工作台主色调；跨域视图自动退回极简中性。</p>
                <div class="flex flex-wrap gap-1.5">
                  <button v-for="preset in colorPresets" :key="preset.value" type="button" class="btn btn-xs"
                    :class="activeColorPreset === preset.value ? 'btn-primary' : 'btn-secondary'"
                    :aria-pressed="activeColorPreset === preset.value ? 'true' : 'false'"
                    :title="preset.desc" @click="selectColorPreset(preset.value)">{{ preset.label }}</button>
                </div>
              </section>

              <section class="flex flex-col gap-2">
                <h4 class="text-xs font-semibold text-fg-secondary">L1 · 滚动条模板</h4>
                <div class="flex flex-wrap gap-1.5">
                  <button v-for="option in scrollbarOptions" :key="option.value" type="button" class="btn btn-xs"
                    :class="patch.scrollbar === option.value ? 'btn-primary' : 'btn-secondary'"
                    :aria-pressed="patch.scrollbar === option.value ? 'true' : 'false'"
                    :title="option.desc" @click="selectScrollbar(option.value)">{{ option.label }}</button>
                </div>
              </section>

              <section class="flex flex-col gap-2">
                <h4 class="text-xs font-semibold text-fg-secondary">L2 · 内置增强原子</h4>
                <div class="flex flex-wrap gap-1.5">
                  <button v-for="atom in atoms" :key="atom.id" type="button" class="btn btn-xs"
                    :class="isAtomOn(atom.id) ? 'btn-primary' : 'btn-secondary'"
                    :aria-pressed="isAtomOn(atom.id) ? 'true' : 'false'"
                    :title="atom.desc" @click="toggleAtom(atom.id)">
                    <AppIcon v-if="isAtomOn(atom.id)" name="check" :size="12" />
                    <span>{{ atom.label }}</span>
                  </button>
                </div>
              </section>

              <section class="flex flex-col gap-2">
                <div class="flex items-center justify-between gap-2">
                  <h4 class="text-xs font-semibold text-fg-secondary">L3 · 自定义注入方案</h4>
                  <button type="button" class="btn btn-ghost btn-xs shrink-0" title="新建自定义方案" @click="startDraft()">
                    <AppIcon name="plus" :size="14" />
                    <span>新建</span>
                  </button>
                </div>
                <div class="flex flex-col gap-1.5 list-viewport max-h-[26vh] rounded-md">
                  <button type="button" class="btn btn-xs justify-start"
                    :class="activeProfileId === 'auto' ? 'btn-primary' : 'btn-secondary'"
                    @click="chooseProfile('auto')">跟随自动策略</button>
                  <div v-for="profile in prefs.workbenchProfiles" :key="profile.id" class="flex items-center gap-1.5">
                    <button type="button" class="btn btn-xs flex-1 justify-start min-w-0"
                      :class="activeProfileId === profile.id ? 'btn-primary' : 'btn-secondary'"
                      :title="profile.name" @click="chooseProfile(profile.id)">
                      <span class="truncate">{{ profile.name }}</span>
                    </button>
                    <button type="button" class="btn btn-ghost btn-xs shrink-0" title="编辑方案" aria-label="编辑方案" @click="editDraft(profile)">
                      <AppIcon name="edit" :size="14" />
                    </button>
                    <button type="button" class="btn btn-ghost btn-xs shrink-0" title="删除方案" aria-label="删除方案" @click="removeProfile(profile.id)">
                      <AppIcon name="trash" :size="14" />
                    </button>
                  </div>
                  <p v-if="!prefs.workbenchProfiles.length" class="text-xs text-fg-muted">暂无自定义方案</p>
                </div>
              </section>

              <section v-if="editing" class="flex flex-col gap-2 rounded-lg border border-line-subtle bg-surface-3/10 p-2.5">
                <h4 class="text-xs font-semibold text-fg-secondary">{{ draft.id ? '编辑方案' : '新建方案' }}</h4>
                <input v-model="draft.name" class="input bg-surface-0" type="text" placeholder="方案名称" />
                <div class="flex flex-col sm:flex-row gap-2">
                  <select v-model="draft.scope" class="input bg-surface-0 sm:flex-1">
                    <option value="global">全局</option>
                    <option value="plugin">当前插件</option>
                  </select>
                  <input v-model="draft.matchPlugins" class="input bg-surface-0 sm:flex-1" type="text" placeholder="匹配插件：* 或 a,b" />
                </div>
                <textarea v-model="draft.customCss" class="input bg-surface-0 font-mono" rows="2" placeholder="自定义 CSS（@import 会被清洗）"></textarea>
                <textarea v-model="draft.customHtml" class="input bg-surface-0 font-mono" rows="2" placeholder="自定义 HTML 片段"></textarea>
                <textarea v-model="draft.customJs" class="input bg-surface-0 font-mono" rows="2" placeholder="自定义 JS（仅信任时执行）"></textarea>
                <div class="flex items-center justify-end gap-2">
                  <button type="button" class="btn btn-secondary btn-xs" @click="cancelDraft()">取消</button>
                  <button type="button" class="btn btn-primary btn-xs" :disabled="!canSaveDraft" @click="saveDraft()">
                    <AppIcon name="save" :size="14" />
                    <span>保存方案</span>
                  </button>
                </div>
              </section>

              <section class="flex flex-wrap items-center justify-between gap-2 border-t border-line-subtle pt-2">
                <label class="flex items-center gap-2 text-xs text-fg-secondary min-w-0">
                  <input type="checkbox" class="accent-action shrink-0" :checked="trusted" @change="toggleTrust()" />
                  <span>信任插件自定义脚本</span>
                </label>
                <button type="button" class="btn btn-danger btn-xs shrink-0" @click="resetOff()">
                  <AppIcon name="rotateCcw" :size="14" />
                  <span>一键还原</span>
                </button>
              </section>
            </div>
          </div>
        </div>
      </Teleport>
    </div>
  `,
});
