import { computed, defineComponent, nextTick, onMounted, onUnmounted, ref, watch } from 'vue';
import { useRouter } from 'vue-router';
import { http } from '../api/client.js';
import { API } from '../config.js';
import { auth } from '../store/auth.js';
import { activeNode, nodes, refreshNodes, resetToLocal, setActiveNode } from '../store/activeNode.js';
import { toast } from '../store/toast.js';
import { loadPluginPreferences, pluginPrefsStore, trackPluginUsage } from '../store/pluginPrefs.js';
import { getShortcutHint } from '../store/shortcuts.js';
import { PluginStateMachine } from '../utils/pluginStateMachine.js';
import { PluginUrlResolver } from '../utils/pluginUrlResolver.js';
import { PluginVisualAdapter } from '../utils/pluginVisualAdapter.js';
import { computeFrecencyScore } from '../utils/pluginViewStrategies.js';
import PluginWebviewModal from './plugins/PluginWebviewModal.js';
import AppIcon from './AppIcon.js';

export default defineComponent({
  name: 'CommandPalette',
  components: { AppIcon, PluginWebviewModal },
  props: {
    show: { type: Boolean, default: false },
    navGroups: { type: Array, default: () => [] },
  },
  emits: ['close'],
  setup(props, { emit }) {
    const router = useRouter();
    const inputRef = ref(null);
    const query = ref('');
    const scope = ref('all'); // 'all' | 'plugin' | 'route'
    const selectedIndex = ref(0);
    const plugins = ref([]);
    const loading = ref(false);
    // PaletteFSM: 'ROOT_SEARCH' | 'PLUGIN_SUB_ACTIONS'
    const fsmState = ref('ROOT_SEARCH');
    const selectedPluginItem = ref(null);
    const webviewPlugin = ref(null);
    const showWebview = ref(false);

    async function loadSources() {
      if (!auth.token) return;
      const isColdLoad = plugins.value.length === 0;
      if (isColdLoad) loading.value = true;
      try {
        await Promise.all([
          loadPluginPreferences(),
          refreshNodes({ silent: true }),
          http(API.plugins.list('all', ''), { method: 'GET' }).then((res) => {
            if (res.ok && Array.isArray(res.data)) {
              plugins.value = res.data;
            }
          }),
        ]);
      } finally {
        loading.value = false;
      }
    }

    watch(() => props.show, (open) => {
      if (open) {
        fsmState.value = 'ROOT_SEARCH';
        selectedPluginItem.value = null;
        scope.value = 'all';
        query.value = '';
        selectedIndex.value = 0;
        loadSources();
        nextTick(() => inputRef.value?.focus());
      }
    });

    const allItems = computed(() => {
      const items = [];
      for (const p of plugins.value) {
        const pref = pluginPrefsStore.prefsMap[p.id];
        const visual = PluginVisualAdapter.adapt(p, pref, pluginPrefsStore.groups);
        const stateMeta = PluginStateMachine.getStateMeta(p);
        const hasWebview = PluginUrlResolver.hasWebview(p);
        const hasHttp = PluginUrlResolver.hasIndependentHttpGateway(p);
        const isRunning = p.state === 2;
        const score = computeFrecencyScore(pref);

        items.push({
          id: 'plugin:' + p.id,
          kind: 'plugin',
          section: visual.isFavorite ? '常用收藏' : '插件与工具',
          title: visual.displayName,
          subtitle: `${p.id} · ${stateMeta.label}${p.allocatedPort ? ' · :' + p.allocatedPort : ''}`,
          icon: visual.icon,
          badgeText: stateMeta.label,
          badgeClass: stateMeta.color,
          score,
          searchText: `${visual.displayName} ${p.name} ${p.id} ${p.manifest?.description || ''} ${visual.group?.name || ''}`.toLowerCase(),
          plugin: p,
          hasWebview,
          hasHttp,
          isRunning,
        });
      }

      for (const grp of props.navGroups) {
        if (grp.isDirect) {
          items.push({
            id: 'nav:' + grp.path,
            kind: 'route',
            section: '页面导航',
            title: grp.label,
            subtitle: grp.path,
            icon: 'compass',
            score: -10,
            searchText: `${grp.label} ${grp.path}`.toLowerCase(),
            path: grp.path,
          });
        } else if (Array.isArray(grp.children)) {
          for (const sub of grp.children) {
            items.push({
              id: 'nav:' + sub.path,
              kind: 'route',
              section: '页面导航',
              title: sub.label,
              subtitle: sub.desc || sub.path,
              icon: 'compass',
              score: -10,
              searchText: `${grp.label} ${sub.label} ${sub.desc || ''} ${sub.path}`.toLowerCase(),
              path: sub.path,
            });
          }
        }
      }
      items.push({
        id: 'node:local',
        kind: 'node',
        section: '操作节点',
        title: '本机节点',
        subtitle: '当前主控实例',
        icon: 'server',
        badgeText: !activeNode.value ? '当前' : '',
        badgeClass: !activeNode.value ? 'bg-success/20 text-success' : '',
        score: -5,
        searchText: '本机节点 local 主控 切回本机 节点'.toLowerCase(),
        isLocal: true,
      });
      for (const n of nodes.value) {
        const isCurrent = activeNode.value?.id === n.id;
        const st = String(n.lastStatus || '').toLowerCase();
        const stLabel = st === 'online' ? '在线' : (st === 'auth_failed' ? '鉴权失败' : (st === 'offline' ? '离线' : '未探测'));
        items.push({
          id: 'node:' + n.id,
          kind: 'node',
          section: '操作节点',
          title: n.name || n.id,
          subtitle: `${n.endpoint || ''} · ${stLabel}`,
          icon: 'server',
          badgeText: isCurrent ? '当前' : stLabel,
          badgeClass: isCurrent ? 'bg-warning/20 text-warning' : (st === 'online' ? 'bg-success/20 text-success' : 'bg-surface-2 text-fg-muted'),
          score: -5,
          searchText: `节点 remote 远程 ${n.name || ''} ${n.id || ''} ${n.endpoint || ''} ${n.tags || ''}`.toLowerCase(),
          node: n,
        });
      }
      return items;
    });

    const subActionItems = computed(() => {
      const item = selectedPluginItem.value;
      if (!item || !item.plugin) return [];
      const p = item.plugin;
      const list = [];
      if (item.hasWebview) {
        list.push({ id: 'act:webview', icon: 'layers', title: '打开 Webview 扩展视图', subtitle: '在当前窗口直接加载插件界面', run: () => openPluginWebview(p) });
      }
      if (item.hasHttp && item.isRunning) {
        list.push({ id: 'act:gateway', icon: 'globe', title: '打开独立 HTTP 网关', subtitle: `访问 :${p.allocatedPort || p.port || ''}`, run: () => { trackPluginUsage(p.id); PluginUrlResolver.openPluginGateway(p, auth.token, toast); emit('close'); } });
      }
      if (PluginStateMachine.canStart(p)) {
        list.push({ id: 'act:start', icon: 'play', title: p.profile === 0 || p.profile === 2 ? '启动微服务' : '执行一次', subtitle: p.id, run: () => triggerLifecycle(p, 'start') });
      }
      if (PluginStateMachine.canStop(p)) {
        list.push({ id: 'act:stop', icon: 'stop', title: '停止服务', subtitle: p.id, run: () => triggerLifecycle(p, 'stop') });
      }
      if (PluginStateMachine.canRestart(p)) {
        list.push({ id: 'act:restart', icon: 'refresh', title: '重启服务', subtitle: p.id, run: () => triggerLifecycle(p, 'restart') });
      }
      list.push({ id: 'act:goto', icon: 'puzzle', title: '前往插件中心管理', subtitle: '/plugins', run: () => { router.push('/plugins'); emit('close'); } });
      return list;
    });

    const visibleItems = computed(() => {
      const raw = query.value.trim().toLowerCase();
      if (fsmState.value === 'PLUGIN_SUB_ACTIONS') {
        if (!raw) return subActionItems.value;
        return subActionItems.value.filter((a) => a.title.toLowerCase().includes(raw));
      }

      // 支持 `/` 前缀快捷锁定系统功能页面
      const routeOnlyByPrefix = raw.startsWith('/') && raw.length > 1;
      const effectiveScope = routeOnlyByPrefix ? 'route' : scope.value;
      const q = routeOnlyByPrefix ? raw.slice(1).trim() : raw;
      const scoped = effectiveScope === 'all'
        ? allItems.value
        : allItems.value.filter((it) => it.kind === effectiveScope);

      if (!q) {
        if (effectiveScope === 'all') {
          const allPlugins = scoped.filter((it) => it.kind === 'plugin').sort((a, b) => b.score - a.score);
          const allRoutes = scoped.filter((it) => it.kind === 'route');
          const allNodes = scoped.filter((it) => it.kind === 'node');
          return [...allNodes, ...allPlugins, ...allRoutes];
        }
        if (effectiveScope === 'route' || effectiveScope === 'node') {
          return scoped;
        }
        return scoped.sort((a, b) => b.score - a.score);
      }
      const tokens = q.split(/\s+/).filter(Boolean);
      return scoped
        .filter((it) => tokens.every((t) => it.searchText.includes(t)))
        .sort((a, b) => {
          const aPrefix = a.title.toLowerCase().startsWith(q) ? 500 : 0;
          const bPrefix = b.title.toLowerCase().startsWith(q) ? 500 : 0;
          return (b.score + bPrefix) - (a.score + aPrefix);
        });
    });

    watch(visibleItems, (list) => {
      if (selectedIndex.value >= list.length) {
        selectedIndex.value = Math.max(0, list.length - 1);
      }
    });

    function openPluginWebview(p) {
      trackPluginUsage(p.id);
      webviewPlugin.value = p;
      showWebview.value = true;
      emit('close');
    }

    async function triggerLifecycle(p, action) {
      trackPluginUsage(p.id);
      const url = action === 'start' ? API.plugins.start(p.id) : (action === 'stop' ? API.plugins.stop(p.id) : API.plugins.restart(p.id));
      const res = await http(url, { method: 'POST' });
      if (res.ok) toast.success(`插件 [${p.name}] 操作成功`);
      else toast.error(res.message || '操作失败');
      emit('close');
    }

    function executeItem(item) {
      if (!item) return;
      if (fsmState.value === 'PLUGIN_SUB_ACTIONS') {
        item.run?.();
        return;
      }
      if (item.kind === 'node') {
        if (item.isLocal) {
          resetToLocal();
          toast.success('已切回本机节点');
        } else if (item.node) {
          setActiveNode(item.node);
          toast.success(`已切换至远程节点「${item.node.name || item.node.id}」`);
        }
        emit('close');
        return;
      }
      if (item.kind === 'route') {
        router.push(item.path);
        emit('close');
        return;
      }
      if (item.kind === 'plugin') {
        const p = item.plugin;
        if (item.hasWebview) {
          openPluginWebview(p);
        } else if (item.hasHttp && item.isRunning) {
          trackPluginUsage(p.id);
          PluginUrlResolver.openPluginGateway(p, auth.token, toast);
          emit('close');
        } else {
          enterSubActions(item);
        }
      }
    }

    function enterSubActions(item) {
      if (!item || item.kind !== 'plugin') return;
      selectedPluginItem.value = item;
      fsmState.value = 'PLUGIN_SUB_ACTIONS';
      query.value = '';
      selectedIndex.value = 0;
    }

    function onKeyDown(e) {
      if (!props.show) return;
      const list = visibleItems.value;
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        if (list.length > 0) selectedIndex.value = (selectedIndex.value + 1) % list.length;
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        if (list.length > 0) selectedIndex.value = (selectedIndex.value - 1 + list.length) % list.length;
      } else if (e.key === 'Enter') {
        e.preventDefault();
        executeItem(list[selectedIndex.value]);
      } else if ((e.key === 'Tab' || e.key === 'ArrowRight') && fsmState.value === 'ROOT_SEARCH') {
        const cur = list[selectedIndex.value];
        if (cur?.kind === 'plugin') {
          e.preventDefault();
          enterSubActions(cur);
        }
      } else if (e.key === 'Backspace' && !query.value && fsmState.value === 'PLUGIN_SUB_ACTIONS') {
        e.preventDefault();
        fsmState.value = 'ROOT_SEARCH';
        selectedPluginItem.value = null;
        selectedIndex.value = 0;
      } else if (e.key === 'Escape') {
        e.preventDefault();
        if (fsmState.value === 'PLUGIN_SUB_ACTIONS') {
          fsmState.value = 'ROOT_SEARCH';
          selectedPluginItem.value = null;
        } else {
          emit('close');
        }
      }
    }

    onMounted(() => { window.addEventListener('keydown', onKeyDown); if (auth.token) loadSources(); });
    onUnmounted(() => window.removeEventListener('keydown', onKeyDown));
    const paletteHint = computed(() => getShortcutHint('palette') || '未绑定');
    return { inputRef, query, scope, selectedIndex, loading, fsmState, selectedPluginItem, visibleItems, webviewPlugin, showWebview, executeItem, enterSubActions, emit, paletteHint };
  },
  template: `
    <div>
      <div v-if="show" data-scroll-lock="true" class="fixed inset-0 z-toast flex items-start justify-center pt-[2dvh] sm:pt-[12dvh] bg-scrim-strong backdrop-blur-sm p-2.5 sm:p-4 overflow-hidden" @click.self="emit('close')" role="dialog" aria-modal="true" aria-label="全局命令面板">
        <div class="panel w-full max-w-xl max-h-[86dvh] flex flex-col overflow-hidden bg-surface-0/95 border border-action/40 shadow-2xl">
          <div class="flex items-center gap-2 px-3 py-2 border-b border-line-subtle/60 shrink-0">
            <AppIcon class="text-action shrink-0" name="command" :size="16" />
            <span v-if="fsmState === 'PLUGIN_SUB_ACTIONS' && selectedPluginItem" class="text-xs px-2 py-0.5 rounded bg-action/20 text-action-soft border border-action/30 shrink-0">
              {{ selectedPluginItem.title }} ›
            </span>
            <input
              ref="inputRef"
              v-model="query"
              type="text"
              class="w-full min-w-0 bg-transparent text-base sm:text-sm text-fg-primary placeholder:text-fg-muted outline-none"
              :placeholder="fsmState === 'PLUGIN_SUB_ACTIONS' ? '选择操作（Backspace 返回）...' : '搜索插件、别名、分组或页面路由...'"
            />
            <span v-if="loading" class="text-xs text-fg-muted shrink-0">加载中…</span>
            <button type="button" class="text-xs px-1.5 py-0.5 rounded border border-line-subtle text-fg-secondary hover:text-fg-primary" @click="emit('close')">ESC</button>
          </div>

          <div v-if="fsmState === 'ROOT_SEARCH'" class="flex items-center gap-1.5 px-3 py-1.5 border-b border-line-subtle/40 bg-surface-1/50 text-xs overflow-x-auto no-scrollbar whitespace-nowrap shrink-0">
            <button type="button" class="px-2 py-0.5 rounded border transition-colors shrink-0" :class="scope === 'all' ? 'bg-action/20 border-action/40 text-action-soft' : 'border-transparent text-fg-secondary hover:text-fg-primary'" @click="scope = 'all'; selectedIndex = 0">全部</button>
            <button type="button" class="px-2 py-0.5 rounded border transition-colors shrink-0 inline-flex items-center gap-1" :class="scope === 'plugin' ? 'bg-action/20 border-action/40 text-action-soft' : 'border-transparent text-fg-secondary hover:text-fg-primary'" @click="scope = 'plugin'; selectedIndex = 0"><AppIcon name="puzzle" :size="14" />扩展工具</button>
            <button type="button" class="px-2 py-0.5 rounded border transition-colors shrink-0 inline-flex items-center gap-1" :class="scope === 'route' ? 'bg-action/20 border-action/40 text-action-soft' : 'border-transparent text-fg-secondary hover:text-fg-primary'" @click="scope = 'route'; selectedIndex = 0"><AppIcon name="compass" :size="14" />系统页面</button>
            <button type="button" class="px-2 py-0.5 rounded border transition-colors shrink-0 inline-flex items-center gap-1" :class="scope === 'node' ? 'bg-action/20 border-action/40 text-action-soft' : 'border-transparent text-fg-secondary hover:text-fg-primary'" @click="scope = 'node'; selectedIndex = 0"><AppIcon name="server" :size="14" />节点</button>
            <span class="ml-auto text-xs text-fg-muted hidden sm:inline">提示: 输入 / 可直搜页面</span>
          </div>

          <div class="flex-1 min-h-0 max-h-[60dvh] sm:max-h-[52dvh] overflow-y-auto overscroll-contain no-scrollbar p-2 space-y-1">
            <div v-if="visibleItems.length === 0" class="py-10 text-center text-xs text-fg-muted">未找到匹配的工具或页面</div>
            <template v-for="(item, idx) in visibleItems" :key="item.id">
              <div v-if="item.section && (idx === 0 || item.section !== visibleItems[idx - 1].section)" class="px-2 pt-1.5 pb-0.5 text-xs font-semibold text-fg-muted tracking-wide">
                {{ item.section }}
              </div>
              <div
                class="flex items-center justify-between gap-2.5 px-3 py-2 rounded-lg cursor-pointer transition-colors text-xs"
                :class="idx === selectedIndex ? 'bg-action/20 border border-action/40 text-fg-primary' : 'border border-transparent hover:bg-surface-2/70 text-fg-secondary'"
                @mouseenter="selectedIndex = idx"
                @click="executeItem(item)"
              >
                <div class="flex items-center gap-2.5 min-w-0">
                  <AppIcon v-if="item.kind !== 'plugin'" :name="item.icon" :size="16" class="shrink-0" /><span v-else class="text-base shrink-0">{{ item.icon }}</span>
                  <div class="min-w-0">
                    <div class="font-medium truncate">{{ item.title }}</div>
                    <div class="text-xs text-fg-secondary truncate">{{ item.subtitle }}</div>
                  </div>
                </div>
                <div class="flex items-center gap-1.5 shrink-0">
                  <span v-if="item.badgeText" class="text-xs px-1.5 py-0.5 rounded-full" :class="item.badgeClass">{{ item.badgeText }}</span>
                  <span v-else-if="item.kind === 'route'" class="text-xs px-1.5 py-0.5 rounded bg-surface-2 text-fg-secondary border border-line-strong">页面</span>
                  <button v-if="item.kind === 'plugin' && fsmState === 'ROOT_SEARCH'" type="button" class="text-xs px-1.5 py-0.5 rounded border border-line-subtle/60 text-fg-secondary hover:text-action-soft" title="更多动作 (Tab)" @click.stop="enterSubActions(item)">动作 </button>
                </div>
              </div>
            </template>
          </div>

          <div class="hidden sm:flex items-center justify-between px-3.5 py-2 border-t border-line-subtle/50 bg-surface-1/60 text-xs text-fg-muted shrink-0">
            <span>↑↓ 选择 · Enter 直达 · Tab 展开二级动作</span>
            <span>{{ paletteHint }}</span>
          </div>
        </div>
      </div>

      <PluginWebviewModal :show="showWebview" :plugin="webviewPlugin" @close="showWebview = false" />
    </div>
  `,
});
