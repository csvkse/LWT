import { computed, defineComponent, onMounted, ref } from 'vue';
import { http } from '../api/client.js';
import { API } from '../config.js';
import { toast } from '../store/toast.js';
import { filterPlugins } from '../utils/pluginFilterStrategies.js';
import { VIEW_MODE_OPTIONS,
  SORT_MODE_OPTIONS,
  sortPluginsWithPrefs,
  groupPluginsForDisplay,
} from '../utils/pluginViewStrategies.js';
import { getColorTokenSpec } from '../utils/pluginVisualAdapter.js';
import { ActiveFilterChipsAdapter, HeaderPanelFSM } from '../utils/pluginHeaderAdapter.js';
import {
  pluginPrefsStore,
  loadPluginPreferences,
  setUiPreference,
  togglePluginFavorite,
  trackPluginUsage,
} from '../store/pluginPrefs.js';

import PluginCard from '../components/plugins/PluginCard.js';
import PluginCompactCard from '../components/plugins/PluginCompactCard.js';
import PluginListRow from '../components/plugins/PluginListRow.js';
import PluginCustomizeModal from '../components/plugins/PluginCustomizeModal.js';
import PluginGroupManagerModal from '../components/plugins/PluginGroupManagerModal.js';
import PluginActionModal from '../components/plugins/PluginActionModal.js';
import PluginWebviewModal from '../components/plugins/PluginWebviewModal.js';
import PluginCodeModal from '../components/plugins/PluginCodeModal.js';
import PluginImportModal from '../components/plugins/PluginImportModal.js';
import PluginLogsDrawer from '../components/plugins/PluginLogsDrawer.js';
import PluginKvDrawer from '../components/plugins/PluginKvDrawer.js';
import PluginCreateModal from '../components/plugins/PluginCreateModal.js';
import PluginInstallGuideModal from '../components/plugins/PluginInstallGuideModal.js';
import PluginPortSwitchModal from '../components/plugins/PluginPortSwitchModal.js';
import PluginInvokeDrawer from '../components/plugins/PluginInvokeDrawer.js';
import AppIcon from '../components/AppIcon.js';

export default defineComponent({
  name: 'PluginsView',
  components: { AppIcon,
    PluginCard,
    PluginCompactCard,
    PluginListRow,
    PluginCustomizeModal,
    PluginGroupManagerModal,
    PluginActionModal,
    PluginWebviewModal,
    PluginCodeModal,
    PluginImportModal,
    PluginLogsDrawer,
    PluginKvDrawer,
    PluginCreateModal,
    PluginInstallGuideModal,
    PluginPortSwitchModal,
    PluginInvokeDrawer, },
  setup() {
    const plugins = ref([]);
    const loading = ref(false);
    const profileTab = ref('all'); // 'all' | 'service' | 'function' | 'task'
    const categoryFilter = ref('all');
    const stateFilter = ref('all'); // 'all' | 'running' | 'degraded' | 'missing' | 'stopped'
    const lifecycleFilter = ref('all'); // 'all' | 'interpreted' | 'precompiled' | 'sourcecompiled'
    const protocolFilter = ref('all'); // 'all' | 'http' | 'uds' | 'wasmabi' | 'cli'
    const onlyFavorites = ref(false);
    const customGroupFilter = ref('all');
    const searchKeyword = ref('');
    const filterDrawerOpen = ref(false);
    const isSafeMode = ref(false);
    const safeModeMessage = ref('');

    // 模态弹窗与抽屉状态
    const showCreateModal = ref(false);
    const showImportModal = ref(false);
    const showCustomizeModal = ref(false);
    const showGroupManagerModal = ref(false);
    const showActionModal = ref(false);
    const showWebviewModal = ref(false);
    const showCodeModal = ref(false);
    const showLogsDrawer = ref(false);
    const showKvDrawer = ref(false);
    const showGuideModal = ref(false);
    const showPortSwitchModal = ref(false);
    const showInvokeDrawer = ref(false);
    const selectedGuidePlugin = ref(null);
    const selectedInvokePlugin = ref(null);
    const envInfo = ref({});

    const activePlugin = ref(null);
    const activeActionDef = ref(null);

    // 三大正交计算工作负载统计指标 (MECE 架构)
    const stats = computed(() => {
      const list = plugins.value;
      const total = list.length;
      const service = list.filter((p) => p.profile === 0).length;
      const task = list.filter((p) => p.profile === 1).length;
      const func = list.filter((p) => p.profile === 2 || p.profile === 3).length;
      const running = list.filter((p) => (p.profile === 0 || p.profile === 2) && p.state === 2).length;
      const degraded = list.filter((p) => p.state === 3 || p.state === 4 || p.state === 5).length;
      return { total, service, task, function: func, running, degraded };
    });

    // 业务分类清单
    const categories = computed(() => {
      const set = new Set();
      for (const p of plugins.value) {
        if (p.manifest?.category) {
          set.add(p.manifest.category);
        }
      }
      return Array.from(set);
    });

    // 多维策略过滤 + 偏好排序 + 分组聚合
    const filteredPlugins = computed(() => {
      const matched = filterPlugins(plugins.value, {
        profile: profileTab.value,
        category: categoryFilter.value,
        keyword: searchKeyword.value,
        state: stateFilter.value,
        lifecycle: lifecycleFilter.value,
        protocol: protocolFilter.value,
        onlyFavorites: onlyFavorites.value,
        customGroupId: customGroupFilter.value,
        prefsMap: pluginPrefsStore.prefsMap,
      });
      return sortPluginsWithPrefs(matched, pluginPrefsStore.uiPrefs.sortMode, pluginPrefsStore.prefsMap);
    });

    const groupedSections = computed(() => {
      if (!pluginPrefsStore.uiPrefs.groupByCustom) return [];
      return groupPluginsForDisplay(filteredPlugins.value, pluginPrefsStore.groups, pluginPrefsStore.prefsMap);
    });

    const viewGridClass = computed(() => {
      const mode = pluginPrefsStore.uiPrefs.viewMode;
      if (mode === 'compact') return 'grid grid-cols-2 md:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5 gap-3';
      if (mode === 'list') return 'flex flex-col gap-2';
      return 'grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4';
    });

    const isHeaderExpanded = computed(() => HeaderPanelFSM.isExpanded(pluginPrefsStore.uiPrefs.headerMode));
    const showAdvancedFilters = computed(() => HeaderPanelFSM.showAdvancedFilters(pluginPrefsStore.uiPrefs.headerMode, filterDrawerOpen.value));
    const activeFilterChips = computed(() => ActiveFilterChipsAdapter.adapt({
      profileTab: profileTab.value,
      onlyFavorites: onlyFavorites.value,
      customGroupFilter: customGroupFilter.value,
      lifecycleFilter: lifecycleFilter.value,
      protocolFilter: protocolFilter.value,
      stateFilter: stateFilter.value,
      categoryFilter: categoryFilter.value,
      searchKeyword: searchKeyword.value,
    }, pluginPrefsStore.groups));

    function toggleHeaderMode() {
      const next = isHeaderExpanded.value ? 'compact' : 'expanded';
      if (next === 'expanded') filterDrawerOpen.value = false;
      setUiPreference('headerMode', next);
    }

    function toggleFilterDrawer() {
      filterDrawerOpen.value = !filterDrawerOpen.value;
    }

    function clearFilterChip(key) {
      if (key === 'profileTab') profileTab.value = 'all';
      else if (key === 'onlyFavorites') onlyFavorites.value = false;
      else if (key === 'customGroupFilter') customGroupFilter.value = 'all';
      else if (key === 'lifecycleFilter') lifecycleFilter.value = 'all';
      else if (key === 'protocolFilter') protocolFilter.value = 'all';
      else if (key === 'stateFilter') stateFilter.value = 'all';
      else if (key === 'categoryFilter') categoryFilter.value = 'all';
      else if (key === 'searchKeyword') searchKeyword.value = '';
    }

    async function loadPlugins() {
      loading.value = true;
      try {
        const res = await http(API.plugins.list('all', ''), { method: 'GET' });
        if (res.ok && Array.isArray(res.data)) {
          plugins.value = res.data;
        } else {
          toast.error(res.message || '获取插件列表失败');
        }
      } catch (err) {
        toast.error('请求插件数据异常: ' + err.message);
      } finally {
        loading.value = false;
      }
    }

    function resetFilters() {
      profileTab.value = 'all';
      categoryFilter.value = 'all';
      stateFilter.value = 'all';
      lifecycleFilter.value = 'all';
      protocolFilter.value = 'all';
      onlyFavorites.value = false;
      customGroupFilter.value = 'all';
      searchKeyword.value = '';
    }

    function filterByTotal() {
      profileTab.value = 'all';
      stateFilter.value = 'all';
    }

    function filterByRunning() {
      profileTab.value = 'service';
      stateFilter.value = 'running';
    }

    function filterByTask() {
      profileTab.value = 'task';
      stateFilter.value = 'all';
    }

    function filterByDegraded() {
      profileTab.value = 'all';
      stateFilter.value = 'degraded';
    }

    async function startPlugin(p) {
      try {
        const res = await http(API.plugins.start(p.id), { method: 'POST' });
        if (res.ok) {
          toast.success(`插件 [${p.name}] 正在启动`);
          await loadPlugins();
        } else {
          toast.error(res.message || '启动插件失败');
        }
      } catch (err) {
        toast.error('启动插件异常: ' + err.message);
      }
    }

    async function stopPlugin(p) {
      try {
        const res = await http(API.plugins.stop(p.id), { method: 'POST' });
        if (res.ok) {
          toast.info(`插件 [${p.name}] 已停止`);
          await loadPlugins();
        } else {
          toast.error(res.message || '停止插件失败');
        }
      } catch (err) {
        toast.error('停止插件异常: ' + err.message);
      }
    }

    async function restartPlugin(p) {
      try {
        const res = await http(API.plugins.restart(p.id), { method: 'POST' });
        if (res.ok) {
          toast.success(`插件 [${p.name}] 重启成功`);
          await loadPlugins();
        } else {
          toast.error(res.message || '重启插件失败');
        }
      } catch (err) {
        toast.error('重启插件异常: ' + err.message);
      }
    }

    async function toggleEnabled(p) {
      const nextEnabled = p.manifest?.enabled === false;
      try {
        const res = await http(API.plugins.setEnabled(p.id, nextEnabled), {
          method: 'POST',
        });
        if (res.ok) {
          toast.info(`插件 [${p.name}] 已${nextEnabled ? '启用' : '禁用'}`);
          await loadPlugins();
        } else {
          toast.error(res.message || '切换状态失败');
        }
      } catch (err) {
        toast.error('切换插件状态异常: ' + (err.message || '操作失败'));
      }
    }

    async function deletePlugin(p) {
      if (!window.confirm(`确定要彻底卸载插件 [${p.name}] 吗？对应的数据目录也将被移除。`)) {
        return;
      }
      try {
        const res = await http(API.plugins.delete(p.id), { method: 'DELETE' });
        if (res.ok) {
          toast.success(`插件 [${p.name}] 已成功卸载`);
          await loadPlugins();
        } else {
          toast.error(res.message || '卸载插件失败');
        }
      } catch (err) {
        toast.error('卸载插件异常: ' + err.message);
      }
    }

    function openAction({ plugin, action }) {
      activePlugin.value = plugin;
      activeActionDef.value = action;
      showActionModal.value = true;
      trackPluginUsage(plugin?.id);
    }

    function openWebview(p) {
      activePlugin.value = p;
      showWebviewModal.value = true;
      trackPluginUsage(p?.id);
    }

    function openCustomize(p) {
      activePlugin.value = p;
      showCustomizeModal.value = true;
    }

    async function handleToggleFavorite(p) {
      const res = await togglePluginFavorite(p.id);
      if (!res?.ok) {
        toast.error(res?.message || '更新收藏状态失败');
      }
    }

    function openCode(p) {
      activePlugin.value = p;
      showCodeModal.value = true;
    }

    function openLogs(p) {
      activePlugin.value = p;
      showLogsDrawer.value = true;
    }

    function openKv(p) {
      activePlugin.value = p;
      showKvDrawer.value = true;
    }

    function openInstallGuide(p) {
      selectedGuidePlugin.value = p;
      showGuideModal.value = true;
    }

    function openPortSwitch(p) {
      activePlugin.value = p;
      showPortSwitchModal.value = true;
    }

    function openInvokeDrawer(p) {
      selectedInvokePlugin.value = p;
      showInvokeDrawer.value = true;
      if (p?.id) trackPluginUsage(p.id);
    }

    async function handlePortSwitched() {
      await loadPlugins();
    }

    async function loadEnvironment() {
      try {
        const res = await http(API.services.environment, { method: 'GET' });
        if (res && res.ok && res.data) {
          envInfo.value = res.data;
        }
      } catch {
        envInfo.value = {};
      }
    }

    async function loadSystemMode() {
      try {
        const res = await http(API.plugins.systemMode, { method: 'GET' });
        if (res && res.ok && res.data) {
          isSafeMode.value = Boolean(res.data.isSafeMode || res.data.isAutoStartDisabled);
          safeModeMessage.value = res.data.message || '';
        }
      } catch {
        // 静默降级
      }
    }

    onMounted(() => {
      loadPlugins();
      loadPluginPreferences();
      loadSystemMode();
      loadEnvironment();
    });

    return {
      plugins,
      loading,
      profileTab,
      categoryFilter,
      stateFilter,
      lifecycleFilter,
      protocolFilter,
      onlyFavorites,
      customGroupFilter,
      searchKeyword,
      pluginPrefsStore,
      VIEW_MODE_OPTIONS,
      SORT_MODE_OPTIONS,
      getColorTokenSpec,
      setUiPreference,
      isSafeMode,
      safeModeMessage,
      showCreateModal,
      showImportModal,
      showCustomizeModal,
      showGroupManagerModal,
      showActionModal,
      showWebviewModal,
      showCodeModal,
      showLogsDrawer,
      showKvDrawer,
      showGuideModal,
      showPortSwitchModal,
      showInvokeDrawer,
      selectedGuidePlugin,
      selectedInvokePlugin,
      envInfo,
      activePlugin,
      activeActionDef,
      stats,
      categories,
      filteredPlugins,
      groupedSections,
      viewGridClass,
      filterDrawerOpen,
      isHeaderExpanded,
      showAdvancedFilters,
      activeFilterChips,
      toggleHeaderMode,
      toggleFilterDrawer,
      clearFilterChip,
      filterByTotal,
      filterByRunning,
      filterByTask,
      filterByDegraded,
      resetFilters,
      loadPlugins,
      startPlugin,
      stopPlugin,
      restartPlugin,
      toggleEnabled,
      deletePlugin,
      openAction,
      openWebview,
      openCustomize,
      handleToggleFavorite,
      openCode,
      openLogs,
      openKv,
      openInstallGuide,
      openPortSwitch,
      openInvokeDrawer,
      handlePortSwitched,
    };
  },
  template: `
    <div class="space-y-4">
      <!-- 纯净/安全模式通告 -->
      <div
        v-if="isSafeMode"
        class="panel p-3 border-l-4 border-l-warning bg-warning/10 border border-warning/30 rounded-lg flex items-start justify-between gap-3 text-xs"
      >
        <div class="flex items-start gap-2 text-warning">
          <AppIcon class="text-base leading-none" name="shield" :size="16" />
          <div>
            <div class="font-bold text-warning">系统已进入纯净安全模式 (Safe Mode)</div>
            <div class="text-fg-secondary mt-0.5">
              {{ safeModeMessage || '已通过环境变量 (LWT_SAFE_MODE / LWT_PLUGINS_SAFE_MODE) 禁用微服务开机自启与崩溃自愈。' }}
            </div>
          </div>
        </div>
        <span class="px-2 py-0.5 rounded text-xs font-mono font-semibold bg-warning/20 text-warning border border-warning/40 shrink-0">
          SAFE_MODE_ACTIVE
        </span>
      </div>

      <!-- 顶部三大正交工作负载统计全景卡片 (展开详情模式下呈现，CSS Grid 平滑折叠) -->
      <div class="lwt-collapse-grid" :class="{ 'is-open': isHeaderExpanded }">
        <div class="lwt-collapse-inner">
          <div class="grid grid-cols-2 md:grid-cols-4 gap-3 pb-1">
        <div
          class="panel p-3 border-l-4 border-l-action flex items-center justify-between cursor-pointer hover:border-action-hover/60 transition-colors select-none"
          title="点击展示全部插件"
          @click="filterByTotal()"
        >
          <div>
            <div class="text-xs text-fg-secondary font-medium">全部插件总数</div>
            <div class="text-xl font-bold text-fg-primary mt-0.5">{{ stats.total }}</div>
          </div>
          <AppIcon class="text-2xl text-action" name="puzzle" :size="16" />
        </div>

        <div
          class="panel p-3 border-l-4 border-l-warning flex items-center justify-between cursor-pointer hover:border-warning/60 transition-colors select-none"
          title="点击展示常驻微服务与守护"
          @click="filterByRunning()"
        >
          <div>
            <div class="text-xs text-fg-secondary font-medium">常驻微服务 (运行中)</div>
            <div class="text-xl font-bold text-warning mt-0.5">
              {{ stats.running }} / <span class="text-fg-secondary text-sm">{{ stats.service }}</span>
            </div>
          </div>
          <AppIcon class="text-2xl text-warning" name="globe" :size="16" />
        </div>

        <div
          class="panel p-3 border-l-4 border-l-accent flex items-center justify-between cursor-pointer hover:border-accent/60 transition-colors select-none"
          title="点击展示弹性微函数与计算"
          @click="profileTab = 'function'"
        >
          <div>
            <div class="text-xs text-fg-secondary font-medium">弹性微函数 (FaaS+Wasm)</div>
            <div class="text-xl font-bold text-accent-soft mt-0.5">{{ stats.function }}</div>
          </div>
          <AppIcon class="text-2xl text-accent" name="zap" :size="16" />
        </div>

        <div
          class="panel p-3 border-l-4 border-l-action flex items-center justify-between cursor-pointer hover:border-info/60 transition-colors select-none"
          title="点击展示运维指令与单次任务"
          @click="filterByTask()"
        >
          <div>
            <div class="text-xs text-fg-secondary font-medium">运维指令与任务</div>
            <div class="text-xl font-bold text-info mt-0.5">{{ stats.task }}</div>
          </div>
          <AppIcon class="text-2xl text-info" name="wrench" :size="16" />
        </div>
          </div>
        </div>
      </div>

      <!-- 核心控制区：支持折叠简洁模式（Mini KPI + 单行快搜 + 活跃条件胶囊）与展开详情模式（双层语义解耦控制台） -->
      <div class="panel p-2.5 sm:p-3 flex flex-col gap-2.5">
        <!-- 简洁模式常驻顶行：Mini KPI 状态条 + 弹性搜索框 + 筛选抽屉开关 + 视图切换 + 展开/收起 -->
        <div class="flex flex-wrap items-center justify-between gap-2">
          <!-- Mini KPI 状态胶囊条（仅在折叠简洁模式下显示，替代 4 张大卡片） -->
          <div v-if="!isHeaderExpanded" class="flex items-center gap-1 flex-wrap text-xs bg-surface-1/80 px-2 py-1 rounded-lg border border-line-subtle/50 shrink-0">
            <button type="button" class="px-1.5 py-0.5 rounded hover:bg-surface-2 text-action-soft font-semibold" title="全部插件" @click="filterByTotal()"><AppIcon name="puzzle" :size="16" /> {{ stats.total }}</button>
            <span class="text-fg-muted">|</span>
            <button type="button" class="px-1.5 py-0.5 rounded hover:bg-surface-2 text-warning font-semibold" title="运行中常驻微服务" @click="filterByRunning()"><AppIcon name="globe" :size="16" /> {{ stats.running }}/{{ stats.service }}</button>
            <span class="text-fg-muted">|</span>
            <button type="button" class="px-1.5 py-0.5 rounded hover:bg-surface-2 text-accent-soft font-semibold" title="弹性微函数" @click="profileTab = 'function'"><AppIcon name="zap" :size="16" /> {{ stats.function }}</button>
            <span class="text-fg-muted hidden sm:inline">|</span>
            <button type="button" class="hidden sm:inline-flex px-1.5 py-0.5 rounded hover:bg-surface-2 text-info font-semibold" title="运维指令与任务" @click="filterByTask()"><AppIcon name="wrench" :size="16" /> {{ stats.task }}</button>
          </div>

          <!-- 全文检索输入框 (flex-1 弹性填补剩余空间，告别原本拥挤狭窄的固定宽度) -->
          <div class="relative flex-1 min-w-[180px]">
            <AppIcon class="absolute left-2.5 top-1/2 -translate-y-1/2 text-fg-muted pointer-events-none text-xs" name="search" :size="16" />
            <input
              v-model="searchKeyword"
              type="text"
              class="input text-xs py-1.5 pl-7 pr-7 w-full bg-surface-1/90 border border-line-subtle/80 focus:border-action-hover focus:ring-1 focus:ring-action-focus/30 text-fg-primary placeholder:text-fg-muted rounded-md transition-colors"
              placeholder="搜索插件名称、别名、描述、ID 或分类..."
              @keydown.esc="searchKeyword = ''"
            />
            <button
              v-if="searchKeyword"
              type="button"
              class="absolute right-2 top-1/2 -translate-y-1/2 text-fg-secondary hover:text-fg-primary text-xs p-0.5 rounded transition-colors"
              title="清空搜索"
              @click="searchKeyword = ''"
             aria-label="关闭"><AppIcon name="close" :size="16" /></button>
          </div>

          <!-- 右侧紧凑控制组：收藏/分组快捷直达 + 筛选抽屉开关 + 视图模式切换 + 展开/简洁切换 + 刷新 -->
          <div class="flex items-center gap-1.5 shrink-0 flex-wrap">
            <template v-if="!isHeaderExpanded">
              <button
                type="button"
                class="px-2 py-1.5 rounded-md border text-xs flex items-center gap-1 transition-colors"
                :class="onlyFavorites ? 'bg-warning/20 border-warning/40 text-warning' : 'bg-surface-1/80 border-line-subtle/60 text-fg-secondary hover:border-warning/40'"
                title="仅看收藏"
                @click="onlyFavorites = !onlyFavorites"
              >
                <span><AppIcon name="star" :size="14" /></span>
                <span class="hidden sm:inline">收藏</span>
              </button>

              <select
                v-model="customGroupFilter"
                class="input select-compact text-xs py-1.5 px-2 bg-surface-1/90 border border-line-subtle/80 text-fg-primary focus:border-action-hover rounded-md max-w-[116px]"
                title="按自定义分组筛选"
              >
                <option value="all">全部分组</option>
                <option v-for="g in pluginPrefsStore.groups" :key="'top-g-' + g.id" :value="g.id">{{ g.icon }} {{ g.name }}</option>
                <option value="__ungrouped__"> 未分组</option>
              </select>

              <button
                type="button"
                class="px-2 py-1.5 rounded-md border text-xs flex items-center gap-1 transition-colors"
                :class="pluginPrefsStore.uiPrefs.groupByCustom ? 'bg-action/20 border-action/40 text-action-soft' : 'bg-surface-1/80 border-line-subtle/60 text-fg-secondary hover:border-action/40'"
                title="按自定义分组分段展示"
                @click="setUiPreference('groupByCustom', !pluginPrefsStore.uiPrefs.groupByCustom)"
              >
                <span><AppIcon name="folder" :size="14" /></span>
                <span class="hidden xl:inline">分组</span>
              </button>

              <button
                type="button"
                class="px-2.5 py-1.5 rounded-md border text-xs flex items-center gap-1 transition-colors"
                :class="filterDrawerOpen || activeFilterChips.length > 0 ? 'bg-action/15 border-action/40 text-action-soft' : 'bg-surface-1/80 border-line-subtle/60 text-fg-secondary hover:border-action/40'"
                title="展开/收起多维筛选、分组与排序面板"
                @click="toggleFilterDrawer()"
              >
                <AppIcon name="settings" :size="14" />
                <span>筛选</span>
                <span v-if="activeFilterChips.length > 0" class="px-1.5 py-0.2 rounded-full bg-action/20 text-action-soft text-xs font-mono">{{ activeFilterChips.length }}</span>
              </button>
            </template>

            <div class="inline-flex items-center bg-surface-1/90 p-0.5 rounded-lg border border-line-subtle/60">
              <button
                v-for="vm in VIEW_MODE_OPTIONS"
                :key="'top-' + vm.key"
                type="button"
                class="px-2 py-1 rounded text-xs transition-colors flex items-center gap-1"
                :class="pluginPrefsStore.uiPrefs.viewMode === vm.key ? 'bg-action/20 text-action-soft border border-action/40' : 'text-fg-secondary hover:text-fg-primary'"
                :title="vm.desc"
                @click="setUiPreference('viewMode', vm.key)"
              >
                <span>{{ vm.icon }}</span>
                <span class="hidden md:inline">{{ vm.label }}</span>
              </button>
            </div>

            <button
              type="button"
              class="px-2.5 py-1.5 rounded-md border text-xs flex items-center gap-1 transition-colors"
              :class="isHeaderExpanded ? 'bg-action/15 border-action/40 text-action-soft' : 'bg-surface-1/80 border-line-subtle/60 text-fg-secondary hover:border-action/40'"
              :title="isHeaderExpanded ? '收起顶部状态卡片与高级过滤区' : '展开顶部状态卡片与完整控制台'"
              @click="toggleHeaderMode()"
            >
              <span><AppIcon :name="isHeaderExpanded ? 'chevron-up' : 'chevron-down'" :size="16" />{{ isHeaderExpanded ? ' 简洁' : ' 详情' }}</span>
            </button>

            <button
              type="button"
              class="btn-ghost text-xs p-1.5 text-fg-secondary hover:text-fg-primary shrink-0"
              title="刷新列表"
              @click="loadPlugins()"
            >
              <span><AppIcon name="refresh" :size="16" /></span>
            </button>
          </div>
        </div>

        <!-- 活跃过滤条件胶囊条（折叠态下防静默过滤陷阱） -->
        <div v-if="!showAdvancedFilters && activeFilterChips.length > 0" class="flex items-center gap-1.5 flex-wrap text-xs pt-1 border-t border-line-subtle/30">
          <span class="text-fg-muted">已选条件:</span>
          <button
            v-for="chip in activeFilterChips"
            :key="chip.key"
            type="button"
            class="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-action/15 border border-action/30 text-action-soft hover:bg-danger/20 hover:border-danger/40 hover:text-danger transition-colors"
            title="点击移除该筛选"
            @click="clearFilterChip(chip.key)"
          >
            <span>{{ chip.label }}: {{ chip.valueText }}</span>
            <span class="opacity-70"><AppIcon name="close" :size="14" /></span>
          </button>
          <button
            type="button"
            class="text-action hover:text-action-soft underline ml-1"
            @click="resetFilters()"
          >
            清空全部
          </button>
        </div>

        <!-- 可折叠高级控制面板（CSS Grid 0fr -> 1fr 平滑过渡；保留双层语义解耦控制台） -->
        <div class="lwt-collapse-grid" :class="{ 'is-open': showAdvancedFilters }">
          <div class="lwt-collapse-inner flex flex-col gap-3 pt-1">
            <!-- 双层语义解耦控制台：第 1 层：三大正交工作负载范式 Tabs + 全局管理核心动作组 -->
            <div class="flex flex-col lg:flex-row items-stretch lg:items-center justify-between gap-2.5 pt-2 border-t border-line-subtle/30">
          <!-- 标签导航切换：三大正交工作负载范式 (自动折行，杜绝小屏横向截断) -->
          <div class="flex flex-wrap items-center gap-1 bg-surface-1/80 p-1 rounded-lg border border-line-subtle/50">
            <button
              type="button"
              class="px-2.5 py-1.5 rounded text-xs font-medium transition-colors whitespace-nowrap"
              :class="profileTab === 'all' ? 'bg-action/20 text-action-soft border border-action/40' : 'text-fg-secondary hover:text-fg-primary'"
              @click="profileTab = 'all'"
            >
              <AppIcon name="puzzle" :size="14" /> 全部 ({{ stats.total }})
            </button>
            <button
              type="button"
              class="px-2.5 py-1.5 rounded text-xs font-medium transition-colors whitespace-nowrap"
              :class="profileTab === 'service' ? 'bg-warning/20 text-warning border border-warning/40' : 'text-fg-secondary hover:text-fg-primary'"
              @click="profileTab = 'service'"
            >
              <AppIcon name="globe" :size="14" /> 常驻微服务与网关 ({{ stats.service }})
            </button>
            <button
              type="button"
              class="px-2.5 py-1.5 rounded text-xs font-medium transition-colors whitespace-nowrap"
              :class="profileTab === 'function' ? 'bg-accent/20 text-accent-soft border border-accent/40' : 'text-fg-secondary hover:text-fg-primary'"
              @click="profileTab = 'function'"
            >
              <AppIcon name="zap" :size="14" /> 弹性微函数与计算 ({{ stats.function }})
            </button>
            <button
              type="button"
              class="px-2.5 py-1.5 rounded text-xs font-medium transition-colors whitespace-nowrap"
              :class="profileTab === 'task' ? 'bg-info/20 text-info border border-info/40' : 'text-fg-secondary hover:text-fg-primary'"
              @click="profileTab = 'task'"
            >
              <AppIcon name="wrench" :size="14" /> 运维指令与单次任务 ({{ stats.task }})
            </button>
          </div>

          <!-- 全局操作动作组：透明互调、导入、新建 (自动折行且保留文字标签) -->
          <div class="flex items-center gap-1.5 shrink-0 justify-end flex-wrap">
            <button
              type="button"
              class="btn-secondary text-xs sm:text-xs py-1.5 px-2.5 flex items-center gap-1 shrink-0 whitespace-nowrap text-action-soft"
              title="打开微服务与微函数透明反射互调网关"
              @click="openInvokeDrawer(null)"
            >
              <span><AppIcon name="wifi" :size="14" /></span>
              <span>透明互调</span>
            </button>
            <button
              type="button"
              class="btn-secondary text-xs sm:text-xs py-1.5 px-2.5 flex items-center gap-1 shrink-0 whitespace-nowrap"
              @click="showImportModal = true"
            >
              <span><AppIcon name="package" :size="14" /></span>
              <span>导入/扫描</span>
            </button>
            <button
              type="button"
              class="btn-primary text-xs sm:text-xs py-1.5 px-2.5 flex items-center gap-1 shrink-0 whitespace-nowrap"
              @click="showCreateModal = true"
            >
              <span>+</span>
              <span>新建插件</span>
            </button>
          </div>
        </div>

        <!-- 第 2 层：全文检索与多维切面过滤工具栏 (多维切面过滤下拉选择组：生命周期、协议、状态、分类 + 重置按钮) -->
        <div class="flex flex-col md:flex-row items-stretch md:items-center justify-between gap-2.5 pt-2 border-t border-line-subtle/30">
          <!-- 多维切面过滤下拉选择组 (生命周期、协议、状态、分类) + 重置按钮 -->
          <div class="flex items-center gap-2 flex-wrap shrink-0">
            <!-- 生命周期切面 -->
            <select
              v-model="lifecycleFilter"
              class="input select-compact text-xs py-1.5 px-2 bg-surface-1/90 border border-line-subtle/80 text-fg-primary focus:border-action-hover rounded-md shrink-0 w-24 sm:w-28"
              title="按生命周期（解释型/预编译/源码构建）过滤"
            >
              <option value="all">全生命周期</option>
              <option value="interpreted"> 解释执行</option>
              <option value="precompiled"> 预编译模块</option>
              <option value="sourcecompiled"> 源码构建</option>
            </select>

            <!-- 协议切面 -->
            <select
              v-model="protocolFilter"
              class="input select-compact text-xs py-1.5 px-2 bg-surface-1/90 border border-line-subtle/80 text-fg-primary focus:border-action-hover rounded-md shrink-0 w-24 sm:w-28"
              title="按通讯协议过滤"
            >
              <option value="all">全通讯协议</option>
              <option value="http"> HTTP</option>
              <option value="uds"> UDS</option>
              <option value="wasmabi"> WasmAbi</option>
              <option value="cli"> CLI</option>
            </select>

            <!-- 运行状态过滤 -->
            <select
              v-model="stateFilter"
              class="input select-compact text-xs py-1.5 px-2 bg-surface-1/90 border border-line-subtle/80 text-fg-primary focus:border-action-hover rounded-md shrink-0 w-24 sm:w-28"
              title="按插件当前运行状态过滤"
            >
              <option value="all">全部状态</option>
              <option value="running"> 运行中</option>
              <option value="ready"> 待命/就绪</option>
              <option value="stopped"> 已停止</option>
              <option value="disabled"> 已禁用</option>
              <option value="degraded"> 异常/降级</option>
              <option value="missing"> 缺少依赖</option>
            </select>

            <!-- 领域分类筛选 -->
            <select
              v-if="categories.length > 0"
              v-model="categoryFilter"
              class="input select-compact text-xs py-1.5 px-2 bg-surface-1/90 border border-line-subtle/80 text-fg-primary focus:border-action-hover rounded-md shrink-0 w-24 sm:w-28"
              title="按领域分类筛选"
            >
              <option value="all">全部分类</option>
              <option v-for="cat in categories" :key="cat" :value="cat">
                {{ cat }}
              </option>
            </select>

            <!-- 一键重置全部过滤条件按钮 (仅在存在活跃筛选时高亮显示) -->
            <button
              v-if="profileTab !== 'all' || lifecycleFilter !== 'all' || protocolFilter !== 'all' || stateFilter !== 'all' || categoryFilter !== 'all' || onlyFavorites || customGroupFilter !== 'all' || searchKeyword"
              type="button"
              class="btn-ghost text-xs py-1 px-2 text-action-soft hover:text-action-soft hover:bg-action/15 rounded flex items-center gap-1 transition-colors shrink-0"
              title="重置所有筛选条件"
              @click="resetFilters()"
            >
              <span><AppIcon name="rotateCcw" :size="14" /></span>
              <span class="hidden sm:inline">重置</span>
            </button>
          </div>
        </div>

        <!-- 第 3 层：个性化视图切换、收藏/分组过滤与排序工具栏 -->
        <div class="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-line-subtle/30 text-xs">
          <div class="flex items-center gap-2 flex-wrap">
            <button
              type="button"
              class="px-2.5 py-1 rounded-md border transition-colors flex items-center gap-1"
              :class="onlyFavorites ? 'bg-warning/20 border-warning/40 text-warning' : 'bg-surface-1/80 border-line-subtle/60 text-fg-secondary hover:border-warning/40'"
              @click="onlyFavorites = !onlyFavorites"
            >
              <span><AppIcon name="star" :size="14" /></span>
              <span>仅看收藏</span>
            </button>

            <select
              v-model="customGroupFilter"
              class="input select-compact text-xs py-1 px-2 bg-surface-1/90 border border-line-subtle/80 text-fg-primary focus:border-action-hover rounded-md"
              title="按自定义分组筛选"
            >
              <option value="all">全部分组</option>
              <option v-for="g in pluginPrefsStore.groups" :key="g.id" :value="g.id">{{ g.icon }} {{ g.name }}</option>
              <option value="__ungrouped__"> 未分组</option>
            </select>

            <button
              type="button"
              class="px-2.5 py-1 rounded-md border transition-colors flex items-center gap-1"
              :class="pluginPrefsStore.uiPrefs.groupByCustom ? 'bg-action/20 border-action/40 text-action-soft' : 'bg-surface-1/80 border-line-subtle/60 text-fg-secondary hover:border-action/40'"
              title="按自定义分组分段折叠展示"
              @click="setUiPreference('groupByCustom', !pluginPrefsStore.uiPrefs.groupByCustom)"
            >
              <span><AppIcon name="folder" :size="14" /></span>
              <span>按分组展示</span>
            </button>

            <button
              type="button"
              class="btn-ghost text-xs py-1 px-2 text-fg-secondary hover:text-action-soft border border-line-subtle/50 rounded-md"
              title="新建、编辑或删除自定义分组"
              @click="showGroupManagerModal = true"
            >
              <AppIcon name="settings" :size="14" /> 管理分组
            </button>
          </div>

          <div class="flex items-center gap-2 flex-wrap">
            <select
              :value="pluginPrefsStore.uiPrefs.sortMode"
              class="input select-compact text-xs py-1 px-2 bg-surface-1/90 border border-line-subtle/80 text-fg-primary focus:border-action-hover rounded-md"
              title="排序方式"
              @change="setUiPreference('sortMode', $event.target.value)"
            >
              <option v-for="opt in SORT_MODE_OPTIONS" :key="opt.key" :value="opt.key">{{ opt.label }}</option>
            </select>
          </div>
        </div>
          </div>
        </div>
      </div>

      <!-- 插件卡片网格列表 (加载占位具备视口保底高度与呼吸灯动画，杜绝布局高度断崖抖动) -->
      <div v-if="loading && plugins.length === 0" class="panel min-h-[45vh] flex flex-col items-center justify-center text-fg-secondary text-xs space-y-3">
        <div class="relative flex items-center justify-center">
          <div class="w-12 h-12 rounded-full border-2 border-action/20 border-t-action animate-spin"></div>
          <div class="absolute text-lg animate-pulse">🧩</div>
        </div>
        <div class="text-fg-secondary font-medium tracking-wide">加载插件中枢清单中...</div>
        <div class="text-fg-muted text-xs">正在探活微服务与解析拓扑网络...</div>
      </div>

      <div v-else-if="filteredPlugins.length === 0" class="panel py-16 text-center text-fg-secondary text-xs space-y-3">
        <div class="text-3xl">🧩</div>
        <div class="text-fg-secondary font-medium">未找到符合条件的插件</div>
        <div class="text-fg-muted">
          当前检索条件无匹配项，可尝试
          <button
            type="button"
            class="text-action hover:text-action-soft underline ml-1 cursor-pointer"
            @click="resetFilters()"
          >
            重置所有筛选
          </button>
          或点击“导入/扫描”添加官方与社区插件
        </div>
      </div>

      <!-- 分组折叠模式 -->
      <div v-else-if="pluginPrefsStore.uiPrefs.groupByCustom" class="space-y-5 list-viewport p-1">
        <div v-for="sec in groupedSections" :key="sec.key" class="space-y-2.5">
          <div class="flex items-center gap-2 px-1">
            <span class="text-xs px-2 py-0.5 rounded border font-medium" :class="getColorTokenSpec(sec.colorToken).badge">
              {{ sec.icon }} {{ sec.title }}
            </span>
            <span class="text-xs text-fg-muted font-mono">({{ sec.items.length }})</span>
            <div class="flex-1 h-px bg-surface-3/40"></div>
          </div>
          <div :class="viewGridClass">
            <component
              :is="pluginPrefsStore.uiPrefs.viewMode === 'compact' ? 'PluginCompactCard' : (pluginPrefsStore.uiPrefs.viewMode === 'list' ? 'PluginListRow' : 'PluginCard')"
              v-for="p in sec.items"
              :key="sec.key + ':' + p.id"
              :plugin="p"
              :pref="pluginPrefsStore.prefsMap[p.id]"
              :groups="pluginPrefsStore.groups"
              @start="startPlugin(p)"
              @stop="stopPlugin(p)"
              @restart="restartPlugin(p)"
              @toggle-enabled="toggleEnabled(p)"
              @delete="deletePlugin(p)"
              @action="openAction($event)"
              @webview="openWebview(p)"
              @code="openCode(p)"
              @logs="openLogs(p)"
              @kv="openKv(p)"
              @install-guide="openInstallGuide(p)"
              @switch-port="openPortSwitch(p)"
              @invoke="openInvokeDrawer(p)"
              @toggle-favorite="handleToggleFavorite(p)"
              @customize="openCustomize(p)"
            />
          </div>
        </div>
      </div>

      <!-- 平铺多视图模式（卡片 / 紧凑瓷砖 / 高密度列表） -->
      <div v-else class="list-viewport p-1" :class="viewGridClass">
        <component
          :is="pluginPrefsStore.uiPrefs.viewMode === 'compact' ? 'PluginCompactCard' : (pluginPrefsStore.uiPrefs.viewMode === 'list' ? 'PluginListRow' : 'PluginCard')"
          v-for="p in filteredPlugins"
          :key="p.id"
          :plugin="p"
          :pref="pluginPrefsStore.prefsMap[p.id]"
          :groups="pluginPrefsStore.groups"
          @start="startPlugin(p)"
          @stop="stopPlugin(p)"
          @restart="restartPlugin(p)"
          @toggle-enabled="toggleEnabled(p)"
          @delete="deletePlugin(p)"
          @action="openAction($event)"
          @webview="openWebview(p)"
          @code="openCode(p)"
          @logs="openLogs(p)"
          @kv="openKv(p)"
          @install-guide="openInstallGuide(p)"
          @switch-port="openPortSwitch(p)"
          @invoke="openInvokeDrawer(p)"
          @toggle-favorite="handleToggleFavorite(p)"
          @customize="openCustomize(p)"
        />
      </div>

      <!-- 弹出模态层 -->
      <PluginInstallGuideModal
        :show="showGuideModal"
        :plugin="selectedGuidePlugin"
        :env="envInfo"
        @close="showGuideModal = false"
      />

      <PluginActionModal
        :show="showActionModal"
        :plugin="activePlugin"
        :action-def="activeActionDef"
        @close="showActionModal = false"
        @refresh="loadPlugins()"
      />

      <PluginWebviewModal
        :show="showWebviewModal"
        :plugin="activePlugin"
        @close="showWebviewModal = false"
      />

      <PluginPortSwitchModal
        :show="showPortSwitchModal"
        :plugin="activePlugin"
        @close="showPortSwitchModal = false"
        @switched="handlePortSwitched"
      />

      <PluginCodeModal
        :show="showCodeModal"
        :plugin="activePlugin"
        @close="showCodeModal = false"
        @saved="loadPlugins()"
      />

      <PluginImportModal
        :show="showImportModal"
        @close="showImportModal = false"
        @imported="loadPlugins()"
      />

      <PluginLogsDrawer
        :show="showLogsDrawer"
        :plugin="activePlugin"
        @close="showLogsDrawer = false"
      />

      <PluginKvDrawer
        :show="showKvDrawer"
        :plugin="activePlugin"
        @close="showKvDrawer = false"
      />

      <PluginCreateModal
        :show="showCreateModal"
        @close="showCreateModal = false"
        @created="loadPlugins()"
      />

      <!-- 微服务与微函数动态发现与透明调用抽屉 -->
      <PluginInvokeDrawer
        :show="showInvokeDrawer"
        :plugin="selectedInvokePlugin"
        @close="showInvokeDrawer = false"
      />

      <!-- 个性化样式/分组定制弹窗 -->
      <PluginCustomizeModal
        :show="showCustomizeModal"
        :plugin="activePlugin"
        :pref="activePlugin ? pluginPrefsStore.prefsMap[activePlugin.id] : null"
        :groups="pluginPrefsStore.groups"
        @close="showCustomizeModal = false"
      />

      <!-- 自定义分组管理弹窗 -->
      <PluginGroupManagerModal
        :show="showGroupManagerModal"
        @close="showGroupManagerModal = false"
      />
    </div>
  `,
});
