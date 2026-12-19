import { computed, defineComponent, nextTick, onActivated, onDeactivated, onMounted, onUnmounted, ref } from 'vue';
import { useRouter } from 'vue-router';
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
import { resolvePluginCapabilities } from '../utils/pluginCapabilities.js';
import { PLUGIN_BATCH_EXTRA_OPTIONS, executePluginBatchAction } from '../utils/pluginBatchActions.js';
import { ActiveFilterChipsAdapter, HeaderPanelFSM } from '../utils/pluginHeaderAdapter.js';
import {
  pluginPrefsStore,
  loadPluginPreferences,
  setUiPreference,
  updatePluginPreference,
  togglePluginFavorite,
  trackPluginUsage,
  batchAssignPluginGroup,
  isPluginArchived,
  archivePlugin,
  archivePlugins,
  unarchivePlugin,
  batchUnarchivePlugins,
  unarchiveAllPlugins,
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
import PluginConfigDrawer from '../components/plugins/PluginConfigDrawer.js';
import PluginCreateModal from '../components/plugins/PluginCreateModal.js';
import PluginInstallGuideModal from '../components/plugins/PluginInstallGuideModal.js';
import PluginPortSwitchModal from '../components/plugins/PluginPortSwitchModal.js';
import PluginInvokeDrawer from '../components/plugins/PluginInvokeDrawer.js';
import PluginEnvProfilesDrawer from '../components/plugins/PluginEnvProfilesDrawer.js';
import PluginInspectorSheet from '../components/plugins/PluginInspectorSheet.js';
import AppIcon from '../components/AppIcon.js';
import Fab from '../components/Fab.js';

export default defineComponent({
  name: 'PluginsView',  components: { AppIcon, Fab,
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
    PluginConfigDrawer,
    PluginCreateModal,
    PluginInstallGuideModal,
    PluginPortSwitchModal,
    PluginInvokeDrawer,
    PluginEnvProfilesDrawer,
    PluginInspectorSheet, },
  setup() {
    const router = useRouter();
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
    const mobileToolsOpen = ref(false);
    const isSafeMode = ref(false);
    const safeModeMessage = ref('');

    // 批量操作选择态
    const batchSelectMode = ref(false);
    const selectedPluginIds = ref([]);
    const batchTargetGroupId = ref('');
    const batchExtraAction = ref('');
    const batchSubmitting = ref(false);

    function toggleBatchSelectMode() {
      batchSelectMode.value = !batchSelectMode.value;
      if (!batchSelectMode.value) {
        selectedPluginIds.value = [];
      }
    }

    function isBatchSelected(pluginId) {
      return selectedPluginIds.value.includes(pluginId);
    }

    function toggleBatchSelect(pluginId) {
      if (isBatchSelected(pluginId)) {
        selectedPluginIds.value = selectedPluginIds.value.filter((id) => id !== pluginId);
      } else {
        selectedPluginIds.value = [...selectedPluginIds.value, pluginId];
      }
    }

    function selectAllFiltered() {
      const merged = new Set(selectedPluginIds.value);
      for (const p of filteredPlugins.value) merged.add(p.id);
      selectedPluginIds.value = [...merged];
    }

    function clearBatchSelection() {
      selectedPluginIds.value = [];
    }

    async function applyBatchGroup() {
      if (selectedPluginIds.value.length === 0 || batchSubmitting.value) return;
      batchSubmitting.value = true;
      try {
        const res = await batchAssignPluginGroup([...selectedPluginIds.value], batchTargetGroupId.value);
        if (res.failed > 0) {
          toast.error(`已更新 ${res.updated} 项，${res.failed} 项失败`);
        } else {
          toast.success(`已批量分组 ${res.updated} 项${res.skipped > 0 ? `（跳过 ${res.skipped} 项）` : ''}`);
        }
        selectedPluginIds.value = [];
      } catch {
        toast.error('批量分组失败');
      } finally {
        batchSubmitting.value = false;
      }
    }

    async function applyBatchArchive() {
      if (selectedPluginIds.value.length === 0 || batchSubmitting.value) return;
      batchSubmitting.value = true;
      try {
        const res = await archivePlugins([...selectedPluginIds.value]);
        if (!res.ok) {
          const partial = res.changed > 0 ? `已归档 ${res.changed} 项，` : '';
          toast.error(`批量归档失败：${partial}${res.error || '请稍后重试'}`);
        } else if (res.changed > 0) {
          toast.info(`已批量归档 ${res.changed} 个插件并停止运行，可在归档中心恢复`);
        }
        selectedPluginIds.value = [];
        await loadPlugins();
      } catch {
        toast.error('批量归档失败');
      } finally {
        batchSubmitting.value = false;
      }
    }

    async function applyBatchAction(actionKey) {
      if (!actionKey || selectedPluginIds.value.length === 0 || batchSubmitting.value) return;
      batchSubmitting.value = true;
      try {
        const selectedSet = new Set(selectedPluginIds.value);
        const targets = plugins.value.filter((p) => selectedSet.has(p.id));
        const res = await executePluginBatchAction(actionKey, targets, {
          http,
          API,
          prefsMap: pluginPrefsStore.prefsMap,
          isArchived: isPluginArchived,
          updatePluginPreference,
        });
        const skippedText = res.skipped > 0 ? `，跳过 ${res.skipped} 项` : '';
        if (res.failed > 0) {
          toast.error(`${res.label}完成：成功 ${res.succeeded} 项，失败 ${res.failed} 项${skippedText}`);
        } else if (res.succeeded === 0) {
          toast.info(`${res.label}：无符合条件的插件${skippedText}`);
        } else {
          toast.success(`${res.label}成功 ${res.succeeded} 项${skippedText}`);
        }
        selectedPluginIds.value = res.failedIds.length > 0 ? [...res.failedIds] : [];
        if (res.reloadPlugins) {
          await loadPlugins();
        }
      } catch {
        toast.error('批量操作失败');
      } finally {
        batchSubmitting.value = false;
        batchExtraAction.value = '';
      }
    }

    async function onBatchExtraActionChange(event) {
      const actionKey = event?.target?.value || '';
      batchExtraAction.value = '';
      if (!actionKey) return;
      await applyBatchAction(actionKey);
    }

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
    const showConfigDrawer = ref(false);
    const showGuideModal = ref(false);
    const showPortSwitchModal = ref(false);
    const showInvokeDrawer = ref(false);
    const showEnvProfilesDrawer = ref(false);
    const envProfilesInitialName = ref('');
    const openEnvProfilesDrawer = (name = '') => {
      envProfilesInitialName.value = typeof name === 'string' ? name : '';
      showEnvProfilesDrawer.value = true;
    };
    const showInspector = ref(false);
    const inspectorId = ref('');
    const showArchiveCenter = ref(false);
    const archiveSearchKeyword = ref('');
    const selectedGuidePlugin = ref(null);
    const selectedInvokePlugin = ref(null);
    const envInfo = ref({});

    // 保活视图的滚动位置记忆与陈旧数据静默刷新（不阻塞、不骨架屏）
    const rootEl = ref(null);
    const STALE_REFRESH_MS = 30_000;
    const CROSS_DEVICE_REFRESH_COOLDOWN_MS = 5_000;
    const savedScroll = { viewport: 0, window: 0 };
    let deactivatedAt = 0;
    let crossDeviceListenersBound = false;
    let lastCrossDeviceRefreshAt = 0;

    function refreshPrefsFromCrossDevice() {
      const now = Date.now();
      if (now - lastCrossDeviceRefreshAt < CROSS_DEVICE_REFRESH_COOLDOWN_MS) return;
      lastCrossDeviceRefreshAt = now;
      loadPluginPreferences(true);
    }

    function handleVisibilityChange() {
      if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
        refreshPrefsFromCrossDevice();
      }
    }

    function handleWindowFocus() {
      refreshPrefsFromCrossDevice();
    }

    function bindCrossDeviceListeners() {
      if (crossDeviceListenersBound) return;
      crossDeviceListenersBound = true;
      document.addEventListener('visibilitychange', handleVisibilityChange);
      window.addEventListener('focus', handleWindowFocus);
    }

    function unbindCrossDeviceListeners() {
      if (!crossDeviceListenersBound) return;
      crossDeviceListenersBound = false;
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('focus', handleWindowFocus);
    }

    function findListViewport() {
      return rootEl.value ? rootEl.value.querySelector('.list-viewport') : null;
    }

    // scroll 事件不冒泡，但捕获阶段可命中内层 .list-viewport
    function captureScroll(event) {
      const target = event.target;
      if (target instanceof Element && target.classList.contains('list-viewport')) {
        savedScroll.viewport = target.scrollTop;
      }
    }

    function captureWindowScroll() {
      savedScroll.window = window.scrollY || 0;
    }

    async function refreshPluginsSilently() {
      try {
        const res = await http(API.plugins.list('all', ''), { method: 'GET' });
        if (res.ok && Array.isArray(res.data)) {
          plugins.value = res.data;
        }
      } catch {
        // 静默保留缓存数据，不打断用户
      }
    }

    onActivated(async () => {
      await nextTick();
      bindCrossDeviceListeners();
      loadPluginPreferences(true);
      const viewport = findListViewport();
      if (viewport && savedScroll.viewport) viewport.scrollTop = savedScroll.viewport;
      if (savedScroll.window) window.scrollTo({ top: savedScroll.window });
      if (deactivatedAt && Date.now() - deactivatedAt > STALE_REFRESH_MS) {
        refreshPluginsSilently();
      }
      deactivatedAt = 0;
    });

    onDeactivated(() => {
      deactivatedAt = Date.now();
      unbindCrossDeviceListeners();
    });

    onUnmounted(() => {
      unbindCrossDeviceListeners();
      if (rootEl.value) rootEl.value.removeEventListener('scroll', captureScroll, true);
      window.removeEventListener('scroll', captureWindowScroll);
    });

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

    // 已归档插件集合（主列表默认隐藏，归档中心集中管理）
    const archivedPlugins = computed(() => {
      const ids = pluginPrefsStore.archivedIds || [];
      if (ids.length === 0) return [];
      return plugins.value.filter((p) => isPluginArchived(p.id));
    });

    const filteredArchivedPlugins = computed(() => {
      const matched = filterPlugins(plugins.value, {
        keyword: archiveSearchKeyword.value,
        prefsMap: pluginPrefsStore.prefsMap,
        archivedIds: pluginPrefsStore.archivedIds,
        archiveMode: 'archived',
      });
      return sortPluginsWithPrefs(matched, pluginPrefsStore.uiPrefs.sortMode, pluginPrefsStore.prefsMap);
    });

    const selectedArchivedIds = ref([]);
    const archiveBatchSubmitting = ref(false);

    function isArchivedSelected(pluginId) {
      return selectedArchivedIds.value.includes(pluginId);
    }

    function toggleArchivedSelect(pluginId) {
      if (isArchivedSelected(pluginId)) {
        selectedArchivedIds.value = selectedArchivedIds.value.filter((id) => id !== pluginId);
      } else {
        selectedArchivedIds.value = [...selectedArchivedIds.value, pluginId];
      }
    }

    function selectAllFilteredArchived() {
      const merged = new Set(selectedArchivedIds.value);
      for (const p of filteredArchivedPlugins.value) merged.add(p.id);
      selectedArchivedIds.value = [...merged];
    }

    function clearArchivedSelection() {
      selectedArchivedIds.value = [];
    }

    function openArchiveCenter() {
      archiveSearchKeyword.value = '';
      selectedArchivedIds.value = [];
      showArchiveCenter.value = true;
    }

    function closeArchiveCenter() {
      selectedArchivedIds.value = [];
      showArchiveCenter.value = false;
    }

    function resolveCapabilities(p) {
      const archived = Boolean(p?.id && isPluginArchived(p.id));
      return resolvePluginCapabilities(p, { archived });
    }

    function ensureCapability(p, capability) {
      const caps = resolveCapabilities(p);
      if (caps[capability]) return true;
      if (caps.blockReason) toast.warning(caps.blockReason);
      return false;
    }

    async function handleArchive(p) {
      if (!p?.id) return;
      const res = await archivePlugin(p.id);
      if (!res.ok) {
        toast.error(`插件 [${p.name || p.id}] 归档失败：${res.error || '请稍后重试'}`);
        return;
      }
      if (res.changed > 0) {
        toast.info(`插件 [${p.name || p.id}] 已归档并停止运行，可在归档中心恢复`);
      }
      await loadPlugins();
    }

    async function handleUnarchive(p) {
      if (!p?.id) return;
      const res = await unarchivePlugin(p.id);
      if (!res.ok) {
        toast.error(`插件 [${p.name || p.id}] 恢复失败：${res.error || '请稍后重试'}`);
        return;
      }
      selectedArchivedIds.value = selectedArchivedIds.value.filter((id) => id !== p.id);
      if (res.changed > 0) {
        toast.success(`插件 [${p.name || p.id}] 已恢复到主列表`);
      }
    }

    async function handleBatchRestoreArchived() {
      if (selectedArchivedIds.value.length === 0 || archiveBatchSubmitting.value) return;
      archiveBatchSubmitting.value = true;
      try {
        const targets = [...selectedArchivedIds.value];
        const res = await batchUnarchivePlugins(targets);
        if (!res.ok) {
          const partial = res.changed > 0 ? `已恢复 ${res.changed} 个，` : '';
          toast.error(`批量恢复失败：${partial}${res.error || '请稍后重试'}`);
        } else if (res.changed > 0) {
          toast.success(`已批量恢复 ${res.changed} 个归档插件`);
        }
        const failedSet = new Set(res.failedIds || []);
        selectedArchivedIds.value = targets.filter((id) => failedSet.has(id));
      } catch {
        toast.error('批量恢复失败');
      } finally {
        archiveBatchSubmitting.value = false;
      }
    }

    async function handleRestoreAllArchived() {
      const res = await unarchiveAllPlugins();
      if (!res.ok) {
        const partial = res.changed > 0 ? `已恢复 ${res.changed} 个，` : '';
        toast.error(`全部恢复失败：${partial}${res.error || '请稍后重试'}`);
        return;
      }
      selectedArchivedIds.value = [];
      if (res.changed > 0) {
        toast.success(`已恢复全部 ${res.changed} 个归档插件`);
      }
    }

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
        archivedIds: pluginPrefsStore.archivedIds,
        archiveMode: 'active',
      });
      return sortPluginsWithPrefs(matched, pluginPrefsStore.uiPrefs.sortMode, pluginPrefsStore.prefsMap);
    });

    const groupedSections = computed(() => {
      if (!pluginPrefsStore.uiPrefs.groupByCustom) return [];
      return groupPluginsForDisplay(filteredPlugins.value, pluginPrefsStore.groups, pluginPrefsStore.prefsMap);
    });

    const viewGridClass = computed(() => {
      const mode = pluginPrefsStore.uiPrefs.viewMode;
      if (mode === 'compact') return 'grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-3';
      if (mode === 'list') return 'panel divide-y divide-line-subtle/40 overflow-x-hidden';
      return 'grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3.5';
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
      if (!ensureCapability(p, 'canStart')) return;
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
      if (!ensureCapability(p, 'canRestart')) return;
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

    async function toggleAutoStart(p) {
      if (!p) return;
      if (!ensureCapability(p, 'canToggleAutoStart')) return;
      const nextAutoStart = p.autoStart === false;
      try {
        const res = await http(API.plugins.setAutoStart(p.id, nextAutoStart), {
          method: 'POST',
        });
        if (res.ok) {
          toast.info(`插件 [${p.name}] 已设为${nextAutoStart ? '开机自启' : '手动启动'}`);
          await loadPlugins();
        } else {
          toast.error(res.message || '更新自启模式失败');
        }
      } catch (err) {
        toast.error('更新自启模式异常: ' + (err.message || '操作失败'));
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
      if (!ensureCapability(plugin, 'canExecute')) return;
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

    function openConfig(p) {
      activePlugin.value = p;
      showConfigDrawer.value = true;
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

    function openInspector(p) {
      inspectorId.value = p?.id || '';
      showInspector.value = true;
      if (p?.id) trackPluginUsage(p.id);
    }

    function closeInspector() {
      showInspector.value = false;
    }

    function openWorkbench(p) {
      if (!p?.id) return;
      const target = p;
      showInspector.value = false;
      trackPluginUsage(target.id);
      router.push('/workbench/' + encodeURIComponent(target.id));
    }

    const inspectorPlugin = computed(() => plugins.value.find((p) => p.id === inspectorId.value) || null);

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
      bindCrossDeviceListeners();
      if (rootEl.value) rootEl.value.addEventListener('scroll', captureScroll, { capture: true, passive: true });
      window.addEventListener('scroll', captureWindowScroll, { passive: true });
    });

    return {
      rootEl,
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
      batchSelectMode,
      selectedPluginIds,
      batchTargetGroupId,
      batchExtraAction,
      batchSubmitting,
      PLUGIN_BATCH_EXTRA_OPTIONS,
      toggleBatchSelectMode,
      isBatchSelected,
      toggleBatchSelect,
      selectAllFiltered,
      clearBatchSelection,
      applyBatchGroup,
      applyBatchArchive,
      applyBatchAction,
      onBatchExtraActionChange,
      showCreateModal,
      showImportModal,
      showCustomizeModal,
      showGroupManagerModal,
      showActionModal,
      showWebviewModal,
      showCodeModal,
      showLogsDrawer,
      showKvDrawer,
      showConfigDrawer,
      showGuideModal,
      showPortSwitchModal,
      showInvokeDrawer,
      showEnvProfilesDrawer,
      envProfilesInitialName,
      openEnvProfilesDrawer,
      showInspector,
      inspectorPlugin,
      showArchiveCenter,
      archiveSearchKeyword,
      selectedArchivedIds,
      archiveBatchSubmitting,
      archivedPlugins,
      filteredArchivedPlugins,
      isPluginArchived,
      isArchivedSelected,
      toggleArchivedSelect,
      selectAllFilteredArchived,
      clearArchivedSelection,
      openArchiveCenter,
      closeArchiveCenter,
      handleArchive,
      handleUnarchive,
      handleBatchRestoreArchived,
      handleRestoreAllArchived,
      openInspector,
      closeInspector,
      openWorkbench,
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
      mobileToolsOpen,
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
      toggleAutoStart,
      deletePlugin,
      openAction,
      openWebview,
      openCustomize,
      handleToggleFavorite,
      openCode,
      openLogs,
      openKv,
      openConfig,
      openInstallGuide,
      openPortSwitch,
      openInvokeDrawer,
      handlePortSwitched,
    };
  },
  template: `
    <div ref="rootEl" class="space-y-2.5 sm:space-y-4">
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
        <!-- 简洁模式常驻顶行：移动端固定为 1 行「搜索框 + 紧凑筛选/工具开关」，桌面端保持 Mini KPI + 搜索 + 视图切换 + 刷新 -->
        <div class="flex items-center gap-2">
          <!-- Mini KPI 状态胶囊条（桌面端折叠态常驻；移动端收纳进按需展开面板） -->
          <div v-if="!isHeaderExpanded" class="hidden sm:flex items-center gap-1 flex-wrap text-xs bg-surface-1/80 px-2 py-1 rounded-lg border border-line-subtle/50 min-w-0 max-w-full">
            <button type="button" class="px-1.5 py-0.5 rounded hover:bg-surface-2 text-action-soft font-semibold" title="全部插件" @click="filterByTotal()"><AppIcon name="puzzle" :size="16" /> {{ stats.total }}</button>
            <span class="text-fg-muted">|</span>
            <button type="button" class="px-1.5 py-0.5 rounded hover:bg-surface-2 text-warning font-semibold" title="运行中常驻微服务" @click="filterByRunning()"><AppIcon name="globe" :size="16" /> {{ stats.running }}/{{ stats.service }}</button>
            <span class="text-fg-muted">|</span>
            <button type="button" class="px-1.5 py-0.5 rounded hover:bg-surface-2 text-accent-soft font-semibold" title="弹性微函数" @click="profileTab = 'function'"><AppIcon name="zap" :size="16" /> {{ stats.function }}</button>
            <span class="text-fg-muted hidden sm:inline">|</span>
            <button type="button" class="hidden sm:inline-flex px-1.5 py-0.5 rounded hover:bg-surface-2 text-info font-semibold" title="运维指令与任务" @click="filterByTask()"><AppIcon name="wrench" :size="16" /> {{ stats.task }}</button>
          </div>

          <!-- 全文检索输入框 (移动端与开关同行、桌面端 flex-1 弹性填补剩余空间) -->
          <div class="relative flex-1 min-w-0 sm:flex-1 sm:min-w-[180px]">
            <AppIcon class="absolute left-2.5 top-1/2 -translate-y-1/2 text-fg-muted pointer-events-none text-xs" name="search" :size="16" />
            <input
              v-model="searchKeyword"
              type="text"
              class="input pl-7 pr-7 w-full bg-surface-1/90 border border-line-subtle/80 focus:border-action-hover focus:ring-1 focus:ring-action-focus/30 text-fg-primary placeholder:text-fg-muted transition-colors"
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

          <!-- 右侧紧凑控制组：桌面端常驻；移动端只留单行「工具」开关，其余收纳到按需展开面板 -->
          <div class="hidden sm:flex items-center gap-1.5 flex-wrap min-w-0 max-w-full">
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

              <button
                type="button"
                class="px-2 py-1.5 rounded-md border text-xs flex items-center gap-1 transition-colors"
                :class="showArchiveCenter || archivedPlugins.length > 0 ? 'bg-action/15 border-action/40 text-action-soft' : 'bg-surface-1/80 border-line-subtle/60 text-fg-secondary hover:border-action/40'"
                title="打开归档中心查看或恢复已归档插件"
                @click="openArchiveCenter()"
              >
                <AppIcon name="box" :size="14" />
                <span>归档中心 ({{ archivedPlugins.length }})</span>
              </button>

              <select
                v-model="customGroupFilter"
                class="input select-compact bg-surface-1/90 border border-line-subtle/80 text-fg-primary focus:border-action-hover max-w-[116px]"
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
              class="btn btn-ghost btn-xs p-1.5 text-fg-secondary hover:text-fg-primary shrink-0"
              title="刷新列表"
              @click="loadPlugins()"
            >
              <span><AppIcon name="refresh" :size="16" /></span>
            </button>
          </div>

          <!-- 移动端单行工具开关：展开/收起 Mini KPI、分组、视图切换、刷新与高级筛选 -->
          <button
            type="button"
            class="sm:hidden rounded-lg border px-2.5 py-1.5 text-xs flex items-center gap-1 shrink-0 transition-colors"
            :class="mobileToolsOpen || activeFilterChips.length > 0 ? 'bg-action/15 border-action/40 text-action-soft' : 'bg-surface-1/80 border-line-subtle/60 text-fg-secondary'"
            title="展开/收起移动端工具面板"
            aria-label="展开或收起移动端工具面板"
            :aria-expanded="mobileToolsOpen ? 'true' : 'false'"
            data-testid="plugins-mobile-tools-toggle"
            aria-controls="plugins-mobile-tools-panel"
            @click="mobileToolsOpen = !mobileToolsOpen"
          >
            <AppIcon name="settings" :size="14" />
            <span v-if="activeFilterChips.length > 0" class="px-1.5 py-0.2 rounded-full bg-action/20 text-action-soft font-mono">{{ activeFilterChips.length }}</span>
            <AppIcon :name="mobileToolsOpen ? 'chevron-up' : 'chevron-down'" :size="14" />
          </button>
        </div>

        <!-- 移动端按需展开工具面板（默认收起，避免控制区常态占 4 行） -->
        <div
          v-if="mobileToolsOpen"
          id="plugins-mobile-tools-panel"
          class="sm:hidden border-t border-line-subtle/30 pt-2 flex flex-col gap-2 text-xs"
          data-testid="plugins-mobile-tools-panel"
        >
          <div class="flex items-center gap-1 flex-wrap">
            <span class="text-fg-muted">总览:</span>
            <button type="button" class="px-1.5 py-0.5 rounded-md border border-line-subtle/50 bg-surface-1/80 text-action-soft font-semibold" @click="filterByTotal()"><AppIcon name="puzzle" :size="14" /> {{ stats.total }}</button>
            <button type="button" class="px-1.5 py-0.5 rounded-md border border-line-subtle/50 bg-surface-1/80 text-warning font-semibold" @click="filterByRunning()"><AppIcon name="globe" :size="14" /> {{ stats.running }}/{{ stats.service }}</button>
            <button type="button" class="px-1.5 py-0.5 rounded-md border border-line-subtle/50 bg-surface-1/80 text-accent-soft font-semibold" @click="profileTab = 'function'"><AppIcon name="zap" :size="14" /> {{ stats.function }}</button>
            <button type="button" class="px-1.5 py-0.5 rounded-md border border-line-subtle/50 bg-surface-1/80 text-info font-semibold" @click="filterByTask()"><AppIcon name="wrench" :size="14" /> {{ stats.task }}</button>
          </div>

          <div class="flex items-center gap-1.5 flex-wrap min-w-0 max-w-full">
            <button
              type="button"
              class="px-2 py-1.5 rounded-lg border text-xs flex items-center gap-1 transition-colors"
              :class="onlyFavorites ? 'bg-warning/20 border-warning/40 text-warning' : 'bg-surface-1/80 border-line-subtle/60 text-fg-secondary'"
              @click="onlyFavorites = !onlyFavorites"
            >
              <AppIcon name="star" :size="14" /><span>收藏</span>
            </button>

            <button
              type="button"
              class="px-2 py-1.5 rounded-lg border text-xs flex items-center gap-1 transition-colors"
              :class="showArchiveCenter || archivedPlugins.length > 0 ? 'bg-action/15 border-action/40 text-action-soft' : 'bg-surface-1/80 border-line-subtle/60 text-fg-secondary'"
              title="打开归档中心查看或恢复已归档插件"
              @click="openArchiveCenter()"
            >
              <AppIcon name="box" :size="14" /><span>归档中心 ({{ archivedPlugins.length }})</span>
            </button>

            <select
              v-model="customGroupFilter"
              class="input select-compact bg-surface-1/90 border border-line-subtle/80 text-fg-primary focus:border-action-hover max-w-[116px]"
              title="按自定义分组筛选"
            >
              <option value="all">全部分组</option>
              <option v-for="g in pluginPrefsStore.groups" :key="'m-g-' + g.id" :value="g.id">{{ g.icon }} {{ g.name }}</option>
              <option value="__ungrouped__"> 未分组</option>
            </select>

            <div class="inline-flex items-center bg-surface-1/90 p-0.5 rounded-lg border border-line-subtle/60">
              <button
                v-for="vm in VIEW_MODE_OPTIONS"
                :key="'m-' + vm.key"
                type="button"
                class="px-2 py-1 rounded-md text-xs flex items-center gap-1 transition-colors"
                :class="pluginPrefsStore.uiPrefs.viewMode === vm.key ? 'bg-action/20 text-action-soft border border-action/40' : 'text-fg-secondary'"
                :title="vm.desc"
                @click="setUiPreference('viewMode', vm.key)"
              >
                <span>{{ vm.icon }}</span>
              </button>
            </div>

            <button
              type="button"
              class="px-2 py-1.5 rounded-lg border text-xs flex items-center gap-1 transition-colors"
              :class="isHeaderExpanded ? 'bg-action/15 border-action/40 text-action-soft' : 'bg-surface-1/80 border-line-subtle/60 text-fg-secondary'"
              @click="toggleHeaderMode()"
            >
              <AppIcon :name="isHeaderExpanded ? 'chevron-up' : 'chevron-down'" :size="14" /><span>{{ isHeaderExpanded ? '简洁' : '详情' }}</span>
            </button>

            <button
              type="button"
              class="btn btn-ghost btn-xs p-1.5 text-fg-secondary shrink-0"
              title="刷新列表"
              @click="loadPlugins()"
            >
              <AppIcon name="refresh" :size="16" />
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
          <div class="flex items-center gap-1.5 justify-end flex-wrap min-w-0 max-w-full">
            <button
              type="button"
              class="btn btn-secondary btn-xs flex items-center gap-1 shrink-0 whitespace-nowrap text-action-soft"
              title="打开归档中心查看或恢复已归档插件"
              @click="openArchiveCenter()"
            >
              <span><AppIcon name="box" :size="14" /></span>
              <span>归档中心 ({{ archivedPlugins.length }})</span>
            </button>
            <button
              type="button"
              class="btn btn-secondary btn-xs flex items-center gap-1 shrink-0 whitespace-nowrap"
              title="管理跨插件共享环境变量与加密密钥 (SharedEnvProfiles v2)"
              @click="openEnvProfilesDrawer('')"
            >
              <span><AppIcon name="key" :size="14" /></span>
              <span>共享环境</span>
            </button>
            <button
              type="button"
              class="btn btn-secondary btn-xs flex items-center gap-1 shrink-0 whitespace-nowrap text-action-soft"
              title="打开微服务与微函数透明反射互调网关"
              @click="openInvokeDrawer(null)"
            >
              <span><AppIcon name="wifi" :size="14" /></span>
              <span>透明互调</span>
            </button>
            <button
              type="button"
              class="btn btn-secondary btn-xs flex items-center gap-1 shrink-0 whitespace-nowrap"
              @click="showImportModal = true"
            >
              <span><AppIcon name="package" :size="14" /></span>
              <span>导入/扫描</span>
            </button>
            <button
              type="button"
              class="btn btn-primary btn-xs flex items-center gap-1 shrink-0 whitespace-nowrap"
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
          <div class="flex items-center gap-2 flex-wrap min-w-0 max-w-full">
            <!-- 生命周期切面 -->
            <select
              v-model="lifecycleFilter"
              class="input select-compact bg-surface-1/90 border border-line-subtle/80 text-fg-primary focus:border-action-hover shrink-0 w-24 sm:w-28"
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
              class="input select-compact bg-surface-1/90 border border-line-subtle/80 text-fg-primary focus:border-action-hover shrink-0 w-24 sm:w-28"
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
              class="input select-compact bg-surface-1/90 border border-line-subtle/80 text-fg-primary focus:border-action-hover shrink-0 w-24 sm:w-28"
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
              class="input select-compact bg-surface-1/90 border border-line-subtle/80 text-fg-primary focus:border-action-hover shrink-0 w-24 sm:w-28"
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
              class="btn btn-ghost btn-xs text-action-soft hover:text-action-soft hover:bg-action/15 flex items-center gap-1 transition-colors shrink-0"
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
              class="input select-compact bg-surface-1/90 border border-line-subtle/80 text-fg-primary focus:border-action-hover"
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
              class="btn btn-ghost btn-xs text-fg-secondary hover:text-action-soft border border-line-subtle/50"
              title="新建、编辑或删除自定义分组"
              @click="showGroupManagerModal = true"
            >
              <AppIcon name="settings" :size="14" /> 管理分组
            </button>

            <button
              type="button"
              class="px-2.5 py-1 rounded-md border transition-colors flex items-center gap-1"
              :class="batchSelectMode ? 'bg-action/20 border-action/40 text-action-soft' : 'bg-surface-1/80 border-line-subtle/60 text-fg-secondary hover:border-action/40'"
              title="多选插件并执行批量分组、启停、自启、收藏与归档"
              @click="toggleBatchSelectMode()"
            >
              <AppIcon name="layers" :size="14" /> 批量操作
            </button>
          </div>

          <div class="flex items-center gap-2 flex-wrap">
            <select
              :value="pluginPrefsStore.uiPrefs.sortMode"
              class="input select-compact bg-surface-1/90 border border-line-subtle/80 text-fg-primary focus:border-action-hover"
              title="排序方式"
              @change="setUiPreference('sortMode', $event.target.value)"
            >
              <option v-for="opt in SORT_MODE_OPTIONS" :key="opt.key" :value="opt.key">{{ opt.label }}</option>
            </select>
          </div>
        </div>

        <!-- 批量操作条 -->
        <div
          v-if="batchSelectMode"
          class="flex flex-wrap items-center gap-2 pt-2 border-t border-line-subtle/30 text-xs"
        >
          <span class="text-action-soft font-semibold">已选 {{ selectedPluginIds.length }} 项</span>
          <button
            type="button"
            class="btn btn-ghost btn-xs text-action-soft border border-line-subtle/50"
            @click="selectAllFiltered()"
          >
            全选当前
          </button>
          <button
            type="button"
            class="btn btn-ghost btn-xs text-fg-secondary border border-line-subtle/50"
            @click="clearBatchSelection()"
          >
            清空
          </button>
          <select
            v-model="batchTargetGroupId"
            class="input select-compact bg-surface-1/90 border border-line-subtle/80 text-fg-primary focus:border-action-hover"
            title="选择目标分组"
          >
            <option value="">移出分组（未分组）</option>
            <option v-for="g in pluginPrefsStore.groups" :key="'batch-g-' + g.id" :value="g.id">{{ g.icon }} {{ g.name }}</option>
          </select>
          <button
            type="button"
            class="btn btn-primary btn-xs"
            :disabled="selectedPluginIds.length === 0 || batchSubmitting"
            @click="applyBatchGroup()"
          >
            {{ batchSubmitting ? '提交中...' : '应用分组' }}
          </button>
          <div class="flex items-center gap-1">
            <button
              type="button"
              class="btn btn-secondary btn-xs"
              :disabled="selectedPluginIds.length === 0 || batchSubmitting"
              title="批量启动已选常驻插件"
              @click="applyBatchAction('start')"
            >
              启动
            </button>
            <button
              type="button"
              class="btn btn-secondary btn-xs"
              :disabled="selectedPluginIds.length === 0 || batchSubmitting"
              title="批量停止已选运行中插件"
              @click="applyBatchAction('stop')"
            >
              停止
            </button>
            <button
              type="button"
              class="btn btn-secondary btn-xs"
              :disabled="selectedPluginIds.length === 0 || batchSubmitting"
              title="批量重启已选运行中插件"
              @click="applyBatchAction('restart')"
            >
              重启
            </button>
          </div>
          <select
            :value="batchExtraAction"
            class="input select-compact bg-surface-1/90 border border-line-subtle/80 text-fg-primary focus:border-action-hover"
            :disabled="selectedPluginIds.length === 0 || batchSubmitting"
            title="更多批量操作"
            aria-label="更多批量操作"
            @change="onBatchExtraActionChange($event)"
          >
            <option value="">更多操作...</option>
            <option v-for="opt in PLUGIN_BATCH_EXTRA_OPTIONS" :key="'batch-extra-' + opt.key" :value="opt.key">{{ opt.label }}</option>
          </select>
          <button
            type="button"
            class="btn btn-secondary btn-xs flex items-center gap-1"
            :disabled="selectedPluginIds.length === 0 || batchSubmitting"
            title="批量归档已选插件并停止运行"
            @click="applyBatchArchive()"
          >
            <AppIcon name="box" :size="14" />
            <span>{{ batchSubmitting ? '提交中...' : '归档' }}</span>
          </button>
          <button
            type="button"
            class="btn btn-ghost btn-xs text-fg-secondary border border-line-subtle/50"
            @click="toggleBatchSelectMode()"
          >
            退出批量
          </button>
        </div>
          </div>
        </div>
      </div>

      <!-- 插件卡片网格列表 (加载占位具备视口保底高度与呼吸灯动画，杜绝布局高度断崖抖动) -->
      <div v-if="loading && plugins.length === 0" class="panel min-h-[45vh] flex flex-col items-center justify-center text-fg-secondary text-xs space-y-3">
        <div class="relative flex items-center justify-center">
          <div class="w-12 h-12 rounded-full border-2 border-action/20 border-t-action animate-spin"></div>
          <div class="absolute text-fg-secondary animate-pulse"><AppIcon name="puzzle" :size="20" /></div>
        </div>
        <div class="text-fg-secondary font-medium tracking-wide">加载插件中枢清单中...</div>
        <div class="text-fg-muted text-xs">正在探活微服务与解析拓扑网络...</div>
      </div>

      <div v-else-if="filteredPlugins.length === 0" class="panel py-16 text-center text-fg-secondary text-xs space-y-3">
        <div class="flex justify-center"><AppIcon class="text-fg-muted" name="puzzle" :size="36" /></div>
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
      <div v-else-if="pluginPrefsStore.uiPrefs.groupByCustom" class="space-y-5 list-viewport p-1 pb-16 sm:pb-1">
        <div v-for="sec in groupedSections" :key="sec.key" class="space-y-2.5">
          <div class="flex items-center gap-2 px-1">
            <span class="text-xs px-2 py-0.5 rounded border font-medium" :class="getColorTokenSpec(sec.colorToken).badge">
              {{ sec.icon }} {{ sec.title }}
            </span>
            <span class="text-xs text-fg-muted font-mono">({{ sec.items.length }})</span>
            <div class="flex-1 h-px bg-surface-3/40"></div>
          </div>
          <div :class="viewGridClass">
            <div
              v-for="p in sec.items"
              :key="sec.key + ':' + p.id"
              class="relative"
              :class="batchSelectMode && isBatchSelected(p.id) ? 'ring-2 ring-action rounded-xl' : ''"
            >
              <span
                v-if="batchSelectMode"
                class="absolute -top-1.5 -right-1.5 z-10 w-5 h-5 rounded-full border flex items-center justify-center pointer-events-none"
                :class="isBatchSelected(p.id) ? 'bg-action text-action-soft border-action' : 'bg-surface-2 border-line-subtle text-fg-muted'"
              >
                <AppIcon v-if="isBatchSelected(p.id)" name="check" :size="12" />
              </span>
              <div
                v-if="batchSelectMode"
                class="absolute inset-0 z-[1] cursor-pointer rounded-xl"
                @click="toggleBatchSelect(p.id)"
                role="button"
                :aria-label="isBatchSelected(p.id) ? '取消选择 ' + p.name : '选择 ' + p.name"
              ></div>
              <component
                :is="pluginPrefsStore.uiPrefs.viewMode === 'compact' ? 'PluginCompactCard' : (pluginPrefsStore.uiPrefs.viewMode === 'list' ? 'PluginListRow' : 'PluginCard')"
                :plugin="p"
                :pref="pluginPrefsStore.prefsMap[p.id]"
                :groups="pluginPrefsStore.groups"
                :archived="isPluginArchived(p.id)"
                @start="startPlugin(p)"
                @stop="stopPlugin(p)"
                @restart="restartPlugin(p)"
                @action="openAction($event)"
                @webview="openWebview(p)"
                @toggle-favorite="handleToggleFavorite(p)"
                @archive="handleArchive(p)"
                @unarchive="handleUnarchive(p)"
                @inspect="openInspector(p)"
                @open-workbench="openWorkbench(p)"
                @toggle-enabled="toggleEnabled(p)"
                @delete="deletePlugin(p)"
                @code="openCode(p)"
                @logs="openLogs(p)"
                @kv="openKv(p)"
                @install-guide="openInstallGuide(p)"
                @switch-port="openPortSwitch(p)"
                @invoke="openInvokeDrawer(p)"
                @customize="openCustomize(p)"
                @open-config="openConfig(p)"
              />
            </div>
          </div>
        </div>
      </div>

      <!-- 平铺多视图模式（卡片 / 紧凑瓷砖 / 高密度列表） -->
      <div v-else class="list-viewport pb-16 sm:pb-1" :class="[viewGridClass, pluginPrefsStore.uiPrefs.viewMode === 'list' ? 'p-0' : 'p-1']">
        <div
          v-for="p in filteredPlugins"
          :key="p.id"
          class="relative"
          :class="batchSelectMode && isBatchSelected(p.id) ? 'ring-2 ring-action rounded-xl' : ''"
        >
          <span
            v-if="batchSelectMode"
            class="absolute -top-1.5 -right-1.5 z-10 w-5 h-5 rounded-full border flex items-center justify-center pointer-events-none"
            :class="isBatchSelected(p.id) ? 'bg-action text-action-soft border-action' : 'bg-surface-2 border-line-subtle text-fg-muted'"
          >
            <AppIcon v-if="isBatchSelected(p.id)" name="check" :size="12" />
          </span>
          <div
            v-if="batchSelectMode"
            class="absolute inset-0 z-[1] cursor-pointer rounded-xl"
            @click="toggleBatchSelect(p.id)"
            role="button"
            :aria-label="isBatchSelected(p.id) ? '取消选择 ' + p.name : '选择 ' + p.name"
          ></div>
          <component
            :is="pluginPrefsStore.uiPrefs.viewMode === 'compact' ? 'PluginCompactCard' : (pluginPrefsStore.uiPrefs.viewMode === 'list' ? 'PluginListRow' : 'PluginCard')"
            :plugin="p"
            :pref="pluginPrefsStore.prefsMap[p.id]"
            :groups="pluginPrefsStore.groups"
            :archived="isPluginArchived(p.id)"
            @start="startPlugin(p)"
            @stop="stopPlugin(p)"
            @restart="restartPlugin(p)"
            @action="openAction($event)"
            @webview="openWebview(p)"
            @toggle-favorite="handleToggleFavorite(p)"
            @archive="handleArchive(p)"
            @unarchive="handleUnarchive(p)"
            @inspect="openInspector(p)"
            @open-workbench="openWorkbench(p)"
            @toggle-enabled="toggleEnabled(p)"
            @delete="deletePlugin(p)"
            @code="openCode(p)"
            @logs="openLogs(p)"
            @kv="openKv(p)"
            @install-guide="openInstallGuide(p)"
            @switch-port="openPortSwitch(p)"
            @invoke="openInvokeDrawer(p)"
            @customize="openCustomize(p)"
            @open-config="openConfig(p)"
          />
        </div>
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

      <PluginConfigDrawer
        :show="showConfigDrawer"
        :plugin="activePlugin"
        @close="showConfigDrawer = false"
        @saved="loadPlugins()"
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

      <!-- 平台级共享环境变量与加密密钥管理抽屉 -->
      <PluginEnvProfilesDrawer
        :show="showEnvProfilesDrawer"
        :plugins="plugins"
        :initial-profile="envProfilesInitialName"
        @close="showEnvProfilesDrawer = false"
        @changed="loadPlugins()"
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
        :plugins="plugins"
        @close="showGroupManagerModal = false"
      />

      <!-- 归档中心抽屉：集中查看、搜索、恢复已归档插件 -->
      <div
        v-if="showArchiveCenter"
        class="fixed inset-0 z-sheet flex items-end md:items-stretch md:justify-end bg-scrim-strong backdrop-blur-sm"
        role="dialog"
        aria-modal="true"
        aria-label="归档中心"
        @click.self="closeArchiveCenter()"
      >
        <div class="w-full h-auto max-h-[85dvh] md:h-full md:max-h-none md:max-w-[520px] bg-surface-1 border border-line-subtle md:border-l flex flex-col rounded-t-2xl md:rounded-none shadow-2xl overflow-hidden pb-[env(safe-area-inset-bottom,0px)]">
          <div class="md:hidden pt-2 pb-1 flex justify-center shrink-0">
            <div class="w-10 h-1 rounded-full bg-line-strong"></div>
          </div>
          <div class="px-4 pt-1 md:pt-4 pb-3 flex items-center gap-3 shrink-0 border-b border-line-subtle/50">
            <div class="w-9 h-9 rounded-lg flex items-center justify-center shrink-0 bg-surface-2/70 border border-line-subtle/40 text-action-soft">
              <AppIcon name="box" :size="18" />
            </div>
            <div class="min-w-0 flex-1">
              <div class="text-sm font-semibold text-fg-primary">归档中心</div>
              <div class="text-xs text-fg-muted mt-0.5">已收纳 {{ archivedPlugins.length }} 个插件，恢复后将重新显示在主列表</div>
            </div>
            <button
              type="button"
              class="btn btn-ghost p-1.5 text-fg-secondary hover:text-fg-primary shrink-0"
              title="关闭归档中心"
              aria-label="关闭归档中心"
              @click="closeArchiveCenter()"
            >
              <AppIcon name="close" :size="18" />
            </button>
          </div>

          <div class="px-4 py-3 flex items-center gap-2 shrink-0">
            <div class="relative flex-1 min-w-0">
              <AppIcon class="absolute left-2.5 top-1/2 -translate-y-1/2 text-fg-muted pointer-events-none text-xs" name="search" :size="16" />
              <input
                v-model="archiveSearchKeyword"
                type="text"
                class="input pl-7 pr-7 w-full bg-surface-1/90 border border-line-subtle/80 focus:border-action-hover focus:ring-1 focus:ring-action-focus/30 text-fg-primary placeholder:text-fg-muted transition-colors"
                placeholder="搜索已归档插件..."
                @keydown.esc="archiveSearchKeyword = ''"
              />
              <button
                v-if="archiveSearchKeyword"
                type="button"
                class="absolute right-2 top-1/2 -translate-y-1/2 text-fg-secondary hover:text-fg-primary text-xs p-0.5 rounded transition-colors"
                title="清空搜索"
                aria-label="清空归档搜索"
                @click="archiveSearchKeyword = ''"
              >
                <AppIcon name="close" :size="16" />
              </button>
            </div>
            <button
              type="button"
              class="btn btn-secondary btn-xs flex items-center gap-1 shrink-0"
              :disabled="archivedPlugins.length === 0 || archiveBatchSubmitting"
              title="恢复全部已归档插件到主列表"
              @click="handleRestoreAllArchived()"
            >
              <AppIcon name="rotateCcw" :size="14" />
              <span>全部恢复</span>
            </button>
          </div>

          <div
            v-if="filteredArchivedPlugins.length > 0"
            class="w-full px-4 pb-2.5 flex flex-wrap items-center gap-2 text-xs shrink-0 border-b border-line-subtle/40"
          >
            <button
              type="button"
              class="btn btn-ghost btn-xs text-action-soft border border-line-subtle/50"
              @click="selectAllFilteredArchived()"
            >
              全选当前
            </button>
            <button
              v-if="selectedArchivedIds.length > 0"
              type="button"
              class="btn btn-ghost btn-xs text-fg-secondary border border-line-subtle/50"
              @click="clearArchivedSelection()"
            >
              清空
            </button>
            <span v-if="selectedArchivedIds.length > 0" class="text-fg-muted">已选 {{ selectedArchivedIds.length }} 项</span>
            <button
              v-if="selectedArchivedIds.length > 0"
              type="button"
              class="btn btn-primary btn-xs flex items-center gap-1 ml-auto"
              :disabled="archiveBatchSubmitting"
              title="恢复已勾选的归档插件到主列表"
              @click="handleBatchRestoreArchived()"
            >
              <AppIcon name="rotateCcw" :size="14" />
              <span>{{ archiveBatchSubmitting ? '恢复中...' : '批量恢复 (' + selectedArchivedIds.length + ')' }}</span>
            </button>
          </div>

          <div class="flex-1 min-h-0 overflow-y-auto list-viewport px-3 pb-4 pt-2 space-y-2">
            <div
              v-if="filteredArchivedPlugins.length === 0"
              class="panel py-12 text-center text-fg-secondary text-xs space-y-2"
            >
              <div class="text-2xl flex justify-center"><AppIcon name="box" :size="24" /></div>
              <div class="text-fg-secondary font-medium">{{ archivedPlugins.length === 0 ? '归档中心为空' : '未找到匹配的归档插件' }}</div>
              <div class="text-fg-muted">
                {{ archivedPlugins.length === 0 ? '在插件卡片上点击归档按钮即可收纳不常用插件' : '尝试清空搜索关键词' }}
              </div>
            </div>
            <div
              v-for="p in filteredArchivedPlugins"
              :key="'archived-' + p.id"
              class="panel px-3 py-2.5 flex items-center gap-3 cursor-pointer hover:border-action/40 transition-colors"
              :class="isArchivedSelected(p.id) ? 'border-action/60 bg-action/5' : ''"
              role="button"
              :aria-label="'查看插件详情 ' + (p.name || p.id)"
              @click="openInspector(p)"
            >
              <input
                type="checkbox"
                class="w-4 h-4 rounded border-line-subtle accent-action shrink-0 cursor-pointer"
                :checked="isArchivedSelected(p.id)"
                :aria-label="'选择归档插件 ' + (p.name || p.id)"
                @click.stop
                @change="toggleArchivedSelect(p.id)"
              />
              <div class="w-8 h-8 rounded-md flex items-center justify-center shrink-0 bg-surface-2/70 border border-line-subtle/40 text-action-soft">
                <AppIcon name="puzzle" :size="16" />
              </div>
              <div class="min-w-0 flex-1">
                <div class="text-xs font-semibold text-fg-primary truncate" :title="p.name || p.id">{{ pluginPrefsStore.prefsMap[p.id]?.alias || p.name || p.id }}</div>
                <div class="text-xs text-fg-muted font-mono truncate mt-0.5">{{ p.id }} · {{ p.manifest?.category || 'General' }}</div>
              </div>
              <button
                type="button"
                class="btn btn-secondary btn-xs flex items-center gap-1 text-action-soft shrink-0"
                title="恢复插件到主列表"
                @click.stop="handleUnarchive(p)"
              >
                <AppIcon name="rotateCcw" :size="14" />
                <span>恢复</span>
              </button>
            </div>
          </div>
        </div>
      </div>

      <!-- 统一插件检查器：桌面右侧 Side-Sheet / 移动端 Bottom-Sheet（Rule of One 收口入口） -->
      <PluginInspectorSheet
        :show="showInspector"
        :plugin="inspectorPlugin"
        :archived="inspectorPlugin ? isPluginArchived(inspectorPlugin.id) : false"
        initial-tab="概览"
        @close="closeInspector()"
        @start="startPlugin($event)"
        @stop="stopPlugin($event)"
        @restart="restartPlugin($event)"
        @delete="deletePlugin($event)"
        @open-config="openConfig($event)"
        @open-logs="openLogs($event)"
        @open-code="openCode($event)"
        @open-kv="openKv($event)"
        @open-invoke="openInvokeDrawer($event)"
        @open-env-profiles="openEnvProfilesDrawer($event)"
        @open-customize="openCustomize($event)"
        @open-port-switch="openPortSwitch($event)"
        @open-workbench="openWorkbench($event)"
        @open-guide="openInstallGuide(inspectorPlugin)"
        @action="openAction($event)"
        @toggle-enabled="toggleEnabled(inspectorPlugin)"
        @toggle-auto-start="toggleAutoStart(inspectorPlugin)"
        @open-webview="openWebview(inspectorPlugin)"
        @archive="handleArchive($event)"
        @unarchive="handleUnarchive($event)"
      />

      <!-- 移动端拇指区 FAB：新建/导入应用（桌面端由 .fab 媒体查询隐藏） -->
      <Fab icon="plus" label="新建插件" @click="showCreateModal = true" />
    </div>
  `,
});
