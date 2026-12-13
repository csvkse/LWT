import { computed, defineComponent, ref, onMounted, onBeforeUnmount } from 'vue';
import { useRouter } from 'vue-router';
import { PluginUrlResolver } from '../../utils/pluginUrlResolver.js';
import { auth } from '../../store/auth.js';
import AppIcon from '../AppIcon.js';

export default defineComponent({
  name: 'PluginWebviewModal',
  components: { AppIcon },
  props: {
    show: {
      type: Boolean,
      default: false,
    },
    plugin: {
      type: Object,
      default: null,
    },
  },
  emits: ['close'],
  setup(props, { emit }) {
    const router = useRouter();
    const iframeRef = ref(null);
    const iframeKey = ref(0);

    const assetUrl = computed(() => {
      if (!props.plugin) return '';
      // Webview 路由通过 PluginUrlResolver 统一解析，涵盖常驻微服务网关与静态资产端点
      return PluginUrlResolver.getWebviewUrl(props.plugin, auth.token);
    });

    const displayUrl = computed(() => {
      if (!assetUrl.value) return '';
      return assetUrl.value.replace(/([?&]token=)[^&]+/, '$1***');
    });

    function handleClose() {
      emit('close');
    }

    function handleMessage(event) {
      if (event.data?.type === 'LWT_NAVIGATE') {
        handleClose();
        if (event.data.path) {
          router.push({ path: event.data.path, query: event.data.query || {} });
        }
      }
    }

    onMounted(() => {
      window.addEventListener('message', handleMessage);
    });

    onBeforeUnmount(() => {
      window.removeEventListener('message', handleMessage);
    });

    function handleReload() {
      iframeKey.value++;
    }

    function handleOpenTab() {
      if (assetUrl.value) {
        window.open(assetUrl.value, '_blank');
      }
    }

    function handleIframeLoad() {
      try {
        if (iframeRef.value?.contentWindow && props.plugin) {
          iframeRef.value.contentWindow.postMessage({
            type: 'LWT_PLUGIN_ENV',
            pluginId: props.plugin.id,
            allocatedPort: props.plugin.allocatedPort,
            configuredPort: props.plugin.configuredPort || props.plugin.manifest?.network?.port,
            isPortAvoided: Boolean(props.plugin.isPortAvoided),
            portConflictReason: props.plugin.portConflictReason,
            token: auth.token || '',
            hostname: window.location.hostname || '127.0.0.1'
          }, '*');
        }
      } catch {
        // Cross-origin fallback
      }
    }

    return {
      iframeRef,
      iframeKey,
      assetUrl,
      displayUrl,
      handleClose,
      handleReload,
      handleOpenTab,
      handleIframeLoad,
    };
  },
  template: `
    <div v-if="show && plugin" class="fixed inset-0 z-dropdown flex items-center justify-center p-3 bg-scrim-strong backdrop-blur-sm" role="dialog" aria-modal="true" aria-label="插件 Webview 视图">
      <div class="panel w-full max-w-5xl h-[88vh] p-0 flex flex-col border border-action/40 overflow-hidden shadow-2xl">
        <!-- 头部导航与操作栏 (支持防变形与 Token 安全脱敏) -->
        <div class="px-4 py-2.5 bg-surface-1 border-b border-line-subtle/60 flex items-center justify-between gap-3 shrink-0">
          <div class="flex items-center gap-2.5 min-w-0 flex-1">
            <AppIcon class="text-lg shrink-0" name="server" :size="16" />
            <div class="min-w-0 flex-1">
              <div class="font-display font-semibold text-fg-primary text-sm truncate">
                {{ plugin.name }} - Webview 视图
              </div>
              <div class="text-xs text-fg-secondary font-mono truncate max-w-[360px] sm:max-w-lg md:max-w-xl" :title="displayUrl">
                {{ displayUrl }}
              </div>
            </div>
          </div>

          <div class="flex items-center gap-1.5 sm:gap-2 shrink-0 flex-nowrap">
            <button
              type="button"
              class="btn-ghost text-xs px-2 sm:px-2.5 py-1 text-fg-secondary hover:text-fg-primary flex items-center gap-1 shrink-0 whitespace-nowrap"
              title="重新加载页面"
              @click="handleReload()"
            >
              <span class="shrink-0"><AppIcon name="refresh" :size="14" /></span>
              <span class="shrink-0 whitespace-nowrap">刷新</span>
            </button>
            <button
              type="button"
              class="btn-ghost text-xs px-2 sm:px-2.5 py-1 text-fg-secondary hover:text-action-soft flex items-center gap-1 shrink-0 whitespace-nowrap"
              title="在新标签页中打开"
              @click="handleOpenTab()"
            >
              <span class="shrink-0"><AppIcon name="external" :size="14" /></span>
              <span class="shrink-0 whitespace-nowrap">新标签页</span>
            </button>
            <button
              type="button"
              class="btn-ghost text-xs p-1 text-fg-secondary hover:text-fg-primary shrink-0"
              title="关闭"
              @click="handleClose()"
             aria-label="关闭"><AppIcon name="close" :size="16" /></button>
          </div>
        </div>

        <!-- Webview 沙箱 IFrame -->
        <div class="flex-1 w-full bg-surface-0 relative">
          <iframe
            :key="iframeKey"
            ref="iframeRef"
            :src="assetUrl"
            class="w-full h-full border-0"
            sandbox="allow-scripts allow-forms allow-same-origin allow-downloads allow-modals"
            @load="handleIframeLoad()"
          ></iframe>
        </div>
      </div>
    </div>
  `,
});
