/**
 * 全局快捷托盘「固定工具」桌面端左侧弹出子菜单 + 共享预加载状态。
 *
 * 独立于主托盘面板渲染，使主面板保持紧凑高度且展开/收起零抖动；
 * 模块级共享加载态与宿主预加载避免首次打开托盘时异步插入整行造成高度跳动。
 */
import { defineComponent, ref } from 'vue';
import AppIcon from './AppIcon.js';
import { http } from '../api/client.js';
import { API } from '../config.js';
import { auth } from '../store/auth.js';
import { loadPluginPreferences } from '../store/pluginPrefs.js';

export const quickPlugins = ref([]);
export const quickPluginsLoaded = ref(false);
let inFlightLoad = null;

export async function loadQuickTools() {
  if (!auth.authenticated) return quickPlugins.value;
  if (inFlightLoad) return inFlightLoad;
  inFlightLoad = (async () => {
    try {
      await loadPluginPreferences();
      const res = await http(API.plugins.list('all', ''), { method: 'GET', suppressErrorToast: true });
      if (res.ok && Array.isArray(res.data)) quickPlugins.value = res.data;
    } catch { /* ignore */ }
    finally {
      quickPluginsLoaded.value = true;
      inFlightLoad = null;
    }
    return quickPlugins.value;
  })();
  return inFlightLoad;
}

export default defineComponent({
  name: 'GlobalTrayPinnedFlyout',
  components: { AppIcon },
  props: {
    items: { type: Array, default: () => [] },
  },
  emits: ['launch', 'close'],
  template: `
    <div
      class="global-tray-pinned-flyout hidden md:flex flex-col panel panel-raised shadow-2xl"
      role="menu"
      aria-label="固定工具子菜单"
      data-tray-pinned-flyout="true"
    >
      <div class="flex items-center justify-between gap-2 px-3 py-2 border-b border-line-subtle shrink-0">
        <span class="text-xs font-semibold text-fg-primary truncate">固定工具 ({{ items.length }})</span>
        <button type="button" class="btn btn-ghost btn-xs hit-target shrink-0" aria-label="收起固定工具" @click="$emit('close')">
          <AppIcon name="close" :size="13" />
        </button>
      </div>
      <div class="global-tray-body flex-1 min-h-0 overflow-y-auto overscroll-contain p-2.5 grid grid-cols-2 gap-1.5 content-start">
        <button
          v-for="item in items"
          :key="item.plugin.id"
          type="button"
          role="menuitem"
          class="btn btn-xs hit-target justify-start gap-1.5 min-w-0 w-full"
          :title="item.visual.displayName"
          @click="$emit('launch', item)"
        >
          <span class="text-sm leading-none shrink-0">{{ item.visual.icon }}</span>
          <span class="truncate">{{ item.visual.displayName }}</span>
        </button>
      </div>
    </div>
  `,
});
