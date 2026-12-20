import { computed, defineComponent, onMounted, onUnmounted, ref, watch } from 'vue';
import { useRouter } from 'vue-router';
import { http } from '../../api/client.js';
import { API } from '../../config.js';
import { auth } from '../../store/auth.js';
import { toast } from '../../store/toast.js';
import AppIcon from '../AppIcon.js';
import { loadPluginPreferences, pluginPrefsStore, trackPluginUsage } from '../../store/pluginPrefs.js';
import { PluginUrlResolver } from '../../utils/pluginUrlResolver.js';
import { PluginVisualAdapter } from '../../utils/pluginVisualAdapter.js';
import PluginWebviewModal from './PluginWebviewModal.js';

export default defineComponent({
  name: 'PluginQuickDock',
  components: { AppIcon, PluginWebviewModal },
  setup() {
    const router = useRouter();
    const dockRef = ref(null);
    const open = ref(false);
    const loading = ref(false);
    const plugins = ref([]);
    const webviewPlugin = ref(null);
    const showWebview = ref(false);

    function handleOutsideClick(e) {
      if (!open.value) return;
      if (dockRef.value && !dockRef.value.contains(e.target)) {
        open.value = false;
      }
    }

    function handleEsc(e) {
      if (open.value && e.key === 'Escape') {
        open.value = false;
      }
    }

    async function refresh() {
      if (!auth.authenticated) return;
      const isCold = plugins.value.length === 0;
      if (isCold) loading.value = true;
      try {
        await loadPluginPreferences();
        const res = await http(API.plugins.list('all', ''), { method: 'GET' });
        if (res.ok && Array.isArray(res.data)) {
          plugins.value = res.data;
        }
      } finally {
        loading.value = false;
      }
    }

    onMounted(() => {
      if (auth.authenticated) {
        refresh();
      }
      window.addEventListener('click', handleOutsideClick, true);
      window.addEventListener('keydown', handleEsc);
    });

    watch(() => auth.authenticated, (authenticated) => {
      if (authenticated && plugins.value.length === 0) {
        refresh();
      }
    });

    onUnmounted(() => {
      window.removeEventListener('click', handleOutsideClick, true);
      window.removeEventListener('keydown', handleEsc);
    });

    function toggleDock() {
      open.value = !open.value;
      if (open.value) {
        refresh();
      }
    }

    const dockedItems = computed(() => {
      const pinned = [];
      const favs = [];
      for (const p of plugins.value) {
        const pref = pluginPrefsStore.prefsMap[p.id];
        if (!pref) continue;
        const visual = PluginVisualAdapter.adapt(p, pref, pluginPrefsStore.groups);
        if (pref.pinToDock) pinned.push({ plugin: p, visual });
        else if (pref.isFavorite) favs.push({ plugin: p, visual });
      }
      return pinned.length > 0 ? pinned : favs.slice(0, 6);
    });

    function launch(item) {
      const p = item.plugin;
      open.value = false;
      trackPluginUsage(p.id);
      if (PluginUrlResolver.hasWebview(p)) {
        webviewPlugin.value = p;
        showWebview.value = true;
        return;
      }
      if (PluginUrlResolver.hasIndependentHttpGateway(p) && p.state === 2) { PluginUrlResolver.openPluginGateway(p, '', toast);
        return;
      }
      router.push('/plugins');
    }

    function goPlugins() {
      open.value = false;
      router.push('/plugins');
    }

    return { dockRef, open, loading, dockedItems, webviewPlugin, showWebview, toggleDock, refresh, launch, goPlugins };
  },
  template: `
    <div ref="dockRef" class="relative shrink-0">
      <button type="button" class="btn btn-xs hit-target flex items-center gap-1" title="常用固定工具快速启动" aria-label="快捷启动" @click.stop="toggleDock()">
        <AppIcon name="star" :size="16" />
        <span class="hidden xl:inline">快捷</span>
      </button>

      <div v-if="open" class="absolute right-0 top-full mt-1.5 w-64 rounded-xl bg-surface-0 border border-line-strong shadow-2xl p-2 z-dropdown space-y-1">
        <div class="flex items-center justify-between px-2 py-1 text-xs text-fg-secondary border-b border-line-subtle/40">
          <span>快速启动工具</span>
          <button type="button" class="text-action hover:text-action-soft" @click="refresh()">刷新</button>
        </div>
        <div v-if="loading && dockedItems.length === 0" class="py-4 px-2 text-center text-xs text-fg-secondary">
          加载固定工具中…
        </div>
        <div v-else-if="dockedItems.length === 0" class="py-4 px-2 text-center text-xs text-fg-muted">
          暂无固定工具，可在插件中心「自定义」中勾选「固定到顶部快速栏」
        </div>
        <button
          v-for="item in dockedItems"
          :key="item.plugin.id"
          type="button"
          class="w-full flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg hover:bg-surface-2/80 text-left text-xs text-fg-primary transition-colors"
          @click="launch(item)"
        >
          <span class="flex items-center gap-2 min-w-0">
            <span>{{ item.visual.icon }}</span>
            <span class="truncate">{{ item.visual.displayName }}</span>
          </span>
          <span class="text-xs text-action shrink-0">打开</span>
        </button>
        <div class="pt-1 border-t border-line-subtle/40">
          <button type="button" class="w-full text-center text-xs text-fg-secondary hover:text-action-soft py-1" @click="goPlugins()">前往插件中心 </button>
        </div>
      </div>

      <PluginWebviewModal :show="showWebview" :plugin="webviewPlugin" @close="showWebview = false" />
    </div>
  `,
});
