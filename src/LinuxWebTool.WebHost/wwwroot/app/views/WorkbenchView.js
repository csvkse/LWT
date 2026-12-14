import { computed, defineComponent, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { http } from '../api/client.js';
import { API } from '../config.js';
import { PluginUrlResolver } from '../utils/pluginUrlResolver.js';
import { auth } from '../store/auth.js';
import { toast } from '../store/toast.js';
import { applyWorkbenchEnhancers } from '../utils/workbenchEnhancer.js';
import { usePluginIframeBridge } from '../composables/usePluginIframeBridge.js';
import AppIcon from '../components/AppIcon.js';
import PluginConfigDrawer from '../components/plugins/PluginConfigDrawer.js';
import WorkbenchEnhancePopover from '../components/plugins/WorkbenchEnhancePopover.js';

const STATE_TEXT = { 1: '就绪', 2: '运行中', 3: '异常/降级', 4: '异常/降级', 5: '异常/降级' };

export default defineComponent({
  name: 'WorkbenchView',
  components: { AppIcon, PluginConfigDrawer, WorkbenchEnhancePopover },
  setup() {
    const route = useRoute();
    const router = useRouter();

    const plugin = ref(null);
    const loading = ref(false);
    const loadError = ref('');
    const collapsed = ref(false);
    const showConfigDrawer = ref(false);
    const iframeRef = ref(null);
    const iframeKey = ref(0);
    const overrideUrl = ref('');
    const overrideTitle = ref('');
    const enhanceStatus = ref({ status: 'idle' });

    let enhanceCleanup = null;

    const pluginId = computed(() => String(route.params.id || ''));

    const consoleUrl = computed(() => {
      if (!plugin.value) return '';
      // 同时具备 Webview 控制台与独立网关（如 dsh / web-vscode）时，优先进入控制台，
      // 避免新卷尚未安装/启动内层服务时直连网关报 502；控制台内可一键切入业务工作台。
      if (PluginUrlResolver.hasWebview(plugin.value)) {
        return PluginUrlResolver.getWebviewUrl(plugin.value, auth.token);
      }
      if (PluginUrlResolver.hasIndependentHttpGateway(plugin.value)) {
        return PluginUrlResolver.getGatewayUrl(plugin.value);
      }
      return '';
    });
    const iframeUrl = computed(() => overrideUrl.value || consoleUrl.value);

    const stateLabel = computed(() => STATE_TEXT[plugin.value?.state] || '未运行');
    const stateDotClass = computed(() => (
      plugin.value?.state === 2 ? 'bg-success' : (plugin.value?.state >= 3 ? 'bg-danger' : 'bg-fg-muted')
    ));

    async function loadPlugin() {
      const id = pluginId.value;
      if (!id) {
        loadError.value = '缺少插件 ID';
        return;
      }
      loading.value = true;
      loadError.value = '';
      try {
        const res = await http(API.plugins.item(id), { method: 'GET' });
        if (res.ok && res.data) {
          plugin.value = res.data;
        } else {
          plugin.value = null;
          loadError.value = res.message || `未找到插件: ${id}`;
        }
      } catch (err) {
        plugin.value = null;
        loadError.value = '加载插件异常: ' + (err.message || '请求失败');
      } finally {
        loading.value = false;
      }
    }

    function handleBack() {
      router.push('/plugins');
    }

    function handleConfig() {
      if (plugin.value) showConfigDrawer.value = true;
    }

    async function handleConfigSaved() {
      showConfigDrawer.value = false;
      await loadPlugin();
      iframeKey.value++;
    }

    function handleReload() {
      iframeKey.value++;
    }

    function handleOpenTab() {
      if (iframeUrl.value) window.open(iframeUrl.value, '_blank');
    }

    function toggleCollapsed() {
      collapsed.value = !collapsed.value;
    }

    function disposeEnhancers() {
      if (typeof enhanceCleanup === 'function') {
        try { enhanceCleanup(); } catch { /* ignore */ }
      }
      enhanceCleanup = null;
    }

    async function applyEnhance() {
      disposeEnhancers();
      if (!iframeRef.value || !plugin.value) {
        enhanceStatus.value = { status: 'idle' };
        return;
      }
      const result = await applyWorkbenchEnhancers(iframeRef.value, plugin.value, iframeUrl.value);
      enhanceStatus.value = result;
      enhanceCleanup = result.cleanup;
    }

    function closeWorkbench() {
      overrideUrl.value = '';
      overrideTitle.value = '';
      iframeKey.value++;
    }

    const isActiveRef = computed(() => Boolean(iframeUrl.value));

    const { postPluginEnv } = usePluginIframeBridge({
      iframeRef,
      pluginRef: plugin,
      isActiveRef,
      onOpenWorkbench: ({ url, title }) => {
        overrideUrl.value = url;
        overrideTitle.value = title;
        iframeKey.value++;
      },
      onNavigate: ({ path, query }) => {
        if (path) router.push({ path, query });
      },
    });

    function handleIframeLoad() {
      postPluginEnv(auth.token || '');
      applyEnhance();
    }

    watch(pluginId, async (nextId, prevId) => {
      if (!nextId || nextId === prevId) return;
      overrideUrl.value = '';
      overrideTitle.value = '';
      disposeEnhancers();
      enhanceStatus.value = { status: 'idle' };
      await loadPlugin();
      if (loadError.value) toast.error(loadError.value);
    });

    onMounted(async () => {
      await loadPlugin();
      if (loadError.value) toast.error(loadError.value);
    });

    onBeforeUnmount(() => {
      disposeEnhancers();
    });

    return {
      plugin, loading, loadError, collapsed, showConfigDrawer,
      iframeRef, iframeKey, iframeUrl, overrideUrl, overrideTitle, enhanceStatus,
      stateLabel, stateDotClass, loadPlugin, handleBack, handleConfig, handleConfigSaved,
      handleReload, handleOpenTab, toggleCollapsed, handleIframeLoad, applyEnhance, closeWorkbench,
    };
  },
  template: `
    <div :class="'fixed inset-0 z-modal bg-surface-0 flex flex-col'" role="region" aria-label="应用工作台">
      <header v-if="!collapsed" class="h-11 shrink-0 px-2 sm:px-2.5 flex items-center justify-between gap-1.5 sm:gap-2 bg-surface-1 border-b border-line-subtle/70">
        <div class="flex items-center gap-1.5 sm:gap-2 min-w-0 flex-1">
          <button v-if="overrideUrl" type="button" class="btn-ghost text-xs p-1 sm:px-2 text-fg-secondary hover:text-action-soft flex items-center gap-1 shrink-0" title="返回插件控制台" aria-label="返回插件控制台" @click="closeWorkbench()">
            <AppIcon name="back" :size="14" /><span class="hidden sm:inline whitespace-nowrap">返回控制台</span>
          </button>
          <button v-else type="button" class="btn-ghost text-xs p-1 sm:px-2 text-fg-secondary hover:text-action-soft flex items-center gap-1 shrink-0" title="返回插件中心" aria-label="返回插件中心" @click="handleBack()">
            <AppIcon name="back" :size="14" /><span class="hidden sm:inline whitespace-nowrap">返回应用</span>
          </button>
          <span class="hidden sm:block w-px h-3.5 bg-line-subtle/80 shrink-0" aria-hidden="true"></span>
          <h1 class="text-xs sm:text-sm font-semibold text-fg-primary truncate min-w-0 flex-1">
            {{ overrideTitle || (plugin ? plugin.name : '应用工作台') }}
          </h1>
          <span class="hidden sm:inline-flex items-center gap-1 px-1.5 py-0.5 rounded border border-line-subtle/60 bg-surface-2/60 text-xs text-fg-secondary shrink-0">
            <span class="w-1.5 h-1.5 rounded-full shrink-0" :class="stateDotClass" aria-hidden="true"></span>
            <span class="whitespace-nowrap">{{ stateLabel }}</span>
          </span>
          <span class="sm:hidden w-1.5 h-1.5 rounded-full shrink-0" :class="stateDotClass" :title="stateLabel" :aria-label="stateLabel" role="img"></span>
        </div>
        <div class="flex items-center gap-0.5 sm:gap-1 shrink-0">
          <WorkbenchEnhancePopover :plugin="plugin" :status-info="enhanceStatus" @apply="applyEnhance()" />
          <button type="button" class="btn-ghost text-xs p-1 sm:px-2 sm:py-1 flex items-center gap-1 text-fg-secondary hover:text-action-soft shrink-0" title="打开插件配置" aria-label="打开插件配置" @click="handleConfig()">
            <AppIcon name="settings" :size="14" /><span class="hidden sm:inline whitespace-nowrap">配置</span>
          </button>
          <button type="button" class="btn-ghost text-xs p-1 sm:px-2 sm:py-1 flex items-center gap-1 text-fg-secondary hover:text-fg-primary shrink-0" title="重新加载工作台" aria-label="重新加载工作台" @click="handleReload()">
            <AppIcon name="refresh" :size="14" /><span class="hidden sm:inline whitespace-nowrap">刷新</span>
          </button>
          <button type="button" class="btn-ghost text-xs p-1 sm:px-2 sm:py-1 flex items-center gap-1 text-fg-secondary hover:text-action-soft shrink-0" title="在新标签页中打开" aria-label="在新标签页中打开" @click="handleOpenTab()">
            <AppIcon name="external" :size="14" /><span class="hidden sm:inline whitespace-nowrap">新标签页</span>
          </button>
          <button type="button" class="btn-ghost text-xs p-1 sm:px-2 sm:py-1 flex items-center gap-1 text-fg-secondary hover:text-fg-primary shrink-0" title="收起工具条 (全屏沉浸)" aria-label="收起工具条" @click="toggleCollapsed()">
            <AppIcon name="minimize" :size="14" /><span class="hidden sm:inline whitespace-nowrap">收起</span>
          </button>
        </div>
      </header>

      <button v-if="collapsed" type="button" class="fixed top-2 right-2 z-toast btn-ghost text-xs px-2 py-1 flex items-center gap-1 rounded-full bg-surface-1/85 border border-line-strong/70 shadow-xl text-fg-primary" title="展开工作台工具条" @click="toggleCollapsed()">
        <AppIcon name="maximize" :size="14" /><span class="whitespace-nowrap">展开</span>
      </button>

      <div class="flex-1 min-h-0 w-full relative bg-surface-0">
        <iframe
          v-if="iframeUrl"
          ref="iframeRef"
          :key="iframeKey"
          :src="iframeUrl"
          class="w-full h-full border-0"
          sandbox="allow-scripts allow-forms allow-same-origin allow-downloads allow-modals allow-popups"
          @load="handleIframeLoad()"
        ></iframe>

        <div v-else-if="loading" class="absolute inset-0 flex flex-col items-center justify-center gap-2 text-fg-secondary text-xs">
          <div class="w-10 h-10 rounded-full border-2 border-action/20 border-t-action animate-spin"></div>
          <div>正在加载应用工作台...</div>
        </div>

        <div v-else class="absolute inset-0 flex flex-col items-center justify-center gap-3 text-xs text-fg-secondary">
          <AppIcon name="alert" :size="24" />
          <div class="font-medium text-fg-primary">{{ loadError || '该插件没有可用的工作台页面' }}</div>
          <button type="button" class="btn-secondary text-xs px-3 py-1.5" @click="handleBack()">返回插件中心</button>
        </div>
      </div>

      <PluginConfigDrawer :show="showConfigDrawer" :plugin="plugin" @close="showConfigDrawer = false" @saved="handleConfigSaved()" />
    </div>
  `,
});
