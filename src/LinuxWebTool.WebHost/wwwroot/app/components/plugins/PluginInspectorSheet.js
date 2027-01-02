import { computed, defineComponent, ref, watch } from 'vue';
import { http } from '../../api/client.js';
import { API } from '../../config.js';
import { pluginPrefsStore, updatePluginPreference } from '../../store/pluginPrefs.js';
import { toast } from '../../store/toast.js';
import { PluginStateMachine } from '../../utils/pluginStateMachine.js';
import { resolvePluginCapabilities } from '../../utils/pluginCapabilities.js';
import { PluginUrlResolver } from '../../utils/pluginUrlResolver.js';
import { PluginVisualAdapter } from '../../utils/pluginVisualAdapter.js';
import AppIcon from '../AppIcon.js';
import PluginVersionPanel from './PluginVersionPanel.js';

const TABS = [
  { key: '概览', icon: 'info' },
  { key: '配置', icon: 'settings' },
  { key: '日志', icon: 'book' },
  { key: '运维', icon: 'wrench' },
];

const OPS = [
  { event: 'open-code', title: '代码与文件管理', desc: '文件树、在线编辑与构建产物', icon: 'edit' },
  { event: 'open-kv', title: 'KV / SQLite 存储', desc: '键值对与本地数据查看', icon: 'database' },
  { event: 'open-invoke', title: '透明互调', desc: '反射调用微服务与微函数', icon: 'wifi' },
  { event: 'open-port-switch', title: '端口切换', desc: '快速调整微服务监听端口', icon: 'plug' },
];

export default defineComponent({
  name: 'PluginInspectorSheet',
  components: { AppIcon, PluginVersionPanel },
  props: {
    show: { type: Boolean, default: false },
    plugin: { type: Object, default: null },
    initialTab: { type: String, default: '概览' },
    archived: { type: Boolean, default: false },
  },
  emits: ['close', 'start', 'stop', 'restart', 'delete', 'open-config', 'open-logs', 'open-code',
    'open-kv', 'open-invoke', 'open-customize', 'open-port-switch', 'open-workbench',
    'open-guide', 'action', 'toggle-enabled', 'toggle-auto-start', 'open-webview', 'archive', 'unarchive',
    'open-env-profiles'],
  setup(props, { emit }) {
    const activeTab = ref('概览');
    const logs = ref([]);
    const logsLoading = ref(false);

    const capabilities = computed(() => resolvePluginCapabilities(props.plugin, { archived: Boolean(props.archived) }));
    const isArchived = computed(() => capabilities.value.archived);
    const pinSaving = ref(false);
    const pinned = computed(() => Boolean(pluginPrefsStore.prefsMap[props.plugin?.id]?.pinToDock));

    async function togglePin() {
      if (!props.plugin || isArchived.value || pinSaving.value) return;
      pinSaving.value = true;
      const pinToDock = !pinned.value;
      try {
        const res = await updatePluginPreference(props.plugin.id, { pinToDock }, { suppressErrorToast: true });
        if (!res.ok || !res.data) toast.error('快捷栏设置保存失败');
        else toast.success(pinToDock ? '已固定到快捷栏' : '已取消固定');
      } catch {
        toast.error('快捷栏设置保存失败');
      } finally {
        pinSaving.value = false;
      }
    }

    const isRunning = computed(() => props.plugin?.state === 2);
    const canStart = computed(() => capabilities.value.canStart);
    const canStop = computed(() => PluginStateMachine.canStop(props.plugin));
    const canRestart = computed(() => capabilities.value.canRestart);
    const canToggleAutoStart = computed(() => capabilities.value.canToggleAutoStart);
    const canExecute = computed(() => capabilities.value.canExecute);
    const canOpenWorkbench = computed(() => capabilities.value.canOpenWorkbench);
    const stateMeta = computed(() => PluginStateMachine.getStateMeta(props.plugin));
    const runtimeMeta = computed(() => PluginStateMachine.getRuntimeMeta(props.plugin?.runtime));
    const visual = computed(() => PluginVisualAdapter.adapt(props.plugin, null, []));
    const hasWebview = computed(() => PluginUrlResolver.hasWebview(props.plugin));
    const hasHttpService = computed(() => PluginUrlResolver.hasIndependentHttpGateway(props.plugin));
    const hasDualEntry = computed(() => hasWebview.value && hasHttpService.value);
    const customActions = computed(() => props.plugin?.manifest?.customActions || []);
    const isEnabled = computed(() => props.plugin?.manifest?.enabled !== false);
    const isAutoStart = computed(() => props.plugin?.autoStart !== false);
    const hasMissingPrerequisites = computed(() => Boolean(props.plugin?.isMissingRuntime
      || props.plugin?.isMissingDependencies || props.plugin?.state === 7 || props.plugin?.state === 8));
    const missingMessage = computed(() => props.plugin?.missingDependenciesMessage
      || props.plugin?.missingRuntimeMessage || '缺少运行环境或必要依赖');
    const configFields = computed(() => {
      const schema = props.plugin?.manifest?.configSchema?.properties;
      if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return [];
      return Object.entries(schema).map(([key, def]) => ({
        key,
        label: (def && def.title) || key,
        secret: Boolean(def && def['x-secret'] === true),
        restart: Boolean(def && def['x-restart-required'] === true),
      }));
    });
    const hasConfigSchema = computed(() => configFields.value.length > 0);
    const envRefs = computed(() => props.plugin?.manifest?.envRefs || []);
    const extraPortEntries = computed(() => {
      const allocated = props.plugin?.allocatedExtraPorts || {};
      return Object.entries(allocated).map(([name, port]) => ({ name, port }));
    });
    const primaryLabel = computed(() => {
      if (capabilities.value.archived) return '已归档，无法运行';
      if (isRunning.value && (hasWebview.value || hasHttpService.value)) return '打开工作台';
      if (canStart.value) return '启动服务';
      return '打开工作台';
    });
    const primaryIcon = computed(() => {
      if (capabilities.value.archived) return 'box';
      return primaryLabel.value === '启动服务' ? 'play' : 'external';
    });

    function handlePrimary() {
      const caps = capabilities.value;
      if (!caps.canOpenWorkbench && !caps.canStart) {
        if (caps.blockReason) toast.warning(caps.blockReason);
        return;
      }
      if (isRunning.value && (hasWebview.value || hasHttpService.value)) {
        emit('open-workbench', props.plugin);
        return;
      }
      if (caps.canStart) {
        emit('start', props.plugin);
        return;
      }
      emit('open-workbench', props.plugin);
    }

    function handleAction(action) {
      if (!capabilities.value.canExecute) {
        if (capabilities.value.blockReason) toast.warning(capabilities.value.blockReason);
        return;
      }
      emit('action', { plugin: props.plugin, action });
    }

    async function loadLogs(spinner = true) {
      if (!props.plugin) return;
      if (spinner) logsLoading.value = true;
      try {
        const res = await http(API.plugins.logs(props.plugin.id, 80));
        if (res.ok && Array.isArray(res.data)) {
          logs.value = res.data;
        }
      } catch (err) {
        toast.error('获取日志异常: ' + err.message);
      } finally {
        if (spinner) logsLoading.value = false;
      }
    }

    watch(
      () => [props.show, props.plugin?.id],
      ([show]) => {
        if (!show) return;
        activeTab.value = TABS.some((tab) => tab.key === props.initialTab) ? props.initialTab : '概览';
        logs.value = [];
        if (activeTab.value === '日志') loadLogs();
      },
      { immediate: true }
    );

    watch(activeTab, (tab) => {
      if (props.show && props.plugin && tab === '日志') loadLogs();
    });

    return {
      pinned, pinSaving, togglePin,
      TABS, OPS, activeTab, logs, logsLoading, canStart, canStop, canRestart,
      capabilities, canToggleAutoStart, canExecute, canOpenWorkbench,
      stateMeta, runtimeMeta, visual, hasConfigSchema, configFields, envRefs, extraPortEntries,
      primaryLabel, primaryIcon, handlePrimary, loadLogs, handleAction,
      hasWebview, hasDualEntry, customActions, isEnabled, isAutoStart, isArchived,
      hasMissingPrerequisites, missingMessage,
    };
  },
  template: `
    <div
      v-if="show && plugin"
      class="fixed inset-0 z-sheet flex items-end md:items-stretch md:justify-end bg-scrim-strong backdrop-blur-sm"
      role="dialog"
      aria-modal="true"
      :aria-label="'插件检查器：' + (plugin.name || plugin.id)"
      @click.self="$emit('close')"
    >
      <div class="w-full h-auto max-h-[85dvh] md:h-full md:max-h-none md:max-w-[480px] bg-surface-1 border border-line-subtle md:border-l flex flex-col rounded-t-2xl md:rounded-none shadow-2xl overflow-hidden pb-[env(safe-area-inset-bottom,0px)]">
        <div class="md:hidden pt-2 pb-1 flex justify-center shrink-0">
          <div class="w-10 h-1 rounded-full bg-line-strong"></div>
        </div>

        <div class="px-4 pt-1 md:pt-4 pb-3 flex items-start gap-3 shrink-0">
          <div class="w-10 h-10 rounded-md flex items-center justify-center text-lg shrink-0 border" :class="visual.iconBoxClass">{{ visual.icon }}</div>
          <div class="min-w-0 flex-1">
            <div class="flex items-center gap-2 flex-wrap">
              <span class="text-sm font-semibold text-fg-primary truncate">{{ visual.displayName }}</span>
              <span class="text-xs px-2 py-0.5 rounded-full font-medium" :class="stateMeta.color">{{ stateMeta.label }}</span>
            </div>
            <div class="text-xs text-fg-muted font-mono truncate mt-0.5">{{ plugin.id }} · {{ runtimeMeta.label }}</div>
            <div class="text-xs text-action-soft font-mono truncate mt-0.5">
              {{ plugin.allocatedPort ? '端口 :' + plugin.allocatedPort : '未分配端口' }}
              <span v-for="entry in extraPortEntries" :key="'hp-' + entry.name" class="ml-1">{{ entry.name }}:{{ entry.port }}</span>
            </div>
          </div>
          <button type="button" class="btn btn-ghost p-1.5 text-fg-secondary hover:text-fg-primary shrink-0" title="关闭检查器" aria-label="关闭检查器" @click="$emit('close')"><AppIcon name="close" :size="18" /></button>
        </div>

        <div class="px-4 pb-3 flex items-center gap-2 shrink-0">
          <button type="button" class="btn btn-primary btn-xs flex-1 min-h-[40px] flex items-center justify-center gap-1.5 disabled:opacity-50" :disabled="!canOpenWorkbench" @click="handlePrimary()">
            <AppIcon :name="primaryIcon" :size="16" /><span>{{ primaryLabel }}</span>
          </button>
          <button v-if="hasDualEntry" type="button" class="btn btn-secondary btn-xs min-h-[40px] flex items-center gap-1.5 text-action-soft" title="打开插件自带的静态控制台视图" @click="$emit('open-webview', plugin)">
            <AppIcon name="server" :size="16" /><span>控制台视图</span>
          </button>
          <button v-if="canStop" type="button" class="btn btn-secondary btn-xs min-h-[40px] text-warning" title="停止" @click="$emit('stop', plugin)"><AppIcon name="stop" :size="16" /></button>
          <button v-if="canRestart" type="button" class="btn btn-secondary btn-xs min-h-[40px] text-action-soft" title="重启" @click="$emit('restart', plugin)"><AppIcon name="refresh" :size="16" /></button>
        </div>

        <div class="flex items-center gap-1 px-3 pb-2 border-b border-line-subtle shrink-0">
          <button
            v-for="tab in TABS"
            :key="'itab-' + tab.key"
            type="button"
            class="flex-1 min-h-[40px] px-2 rounded-lg border border-transparent text-xs flex items-center justify-center gap-1.5 transition-colors focus:outline-none focus-visible:ring-1 focus-visible:ring-action-focus/40"
            :class="activeTab === tab.key ? 'bg-action/10 text-action-soft border-action/25' : 'text-fg-secondary hover:text-fg-primary hover:bg-surface-2/60'"
            @click="activeTab = tab.key"
          >
            <AppIcon :name="tab.icon" :size="14" /><span>{{ tab.key }}</span>
          </button>
        </div>

        <div class="flex-1 min-h-0 overflow-y-auto p-3 space-y-3">
          <template v-if="activeTab === '概览'">
            <button v-if="!isArchived" type="button" class="btn btn-secondary btn-xs min-h-[38px] flex items-center justify-center gap-1.5"
              :disabled="pinSaving" :aria-pressed="pinned" @click="togglePin()">
              <AppIcon name="star" :size="16" />
              {{ pinSaving ? '保存中…' : pinned ? '取消固定' : '固定到快捷栏' }}
            </button>
            <div
              v-if="isArchived"
              class="panel p-3 border border-warning/40 bg-warning/10 text-xs text-warning flex items-start gap-2"
            >
              <AppIcon name="box" :size="14" class="mt-0.5 shrink-0" />
              <div class="min-w-0">
                <div class="font-semibold">已归档，无法运行</div>
                <div class="text-fg-secondary mt-0.5">请先取消归档，再启动服务、重启或执行动作。</div>
              </div>
            </div>
            <div
              v-if="hasMissingPrerequisites"
              class="panel p-3 border border-warning/40 bg-warning/10 flex items-start justify-between gap-2"
            >
              <div class="min-w-0 text-xs">
                <div class="font-semibold text-warning flex items-center gap-1"><AppIcon name="alert" :size="14" /><span>依赖状态异常</span></div>
                <div class="text-warning font-mono break-all mt-0.5">{{ missingMessage }}</div>
              </div>
              <button type="button" class="btn btn-secondary btn-xs min-h-[38px] text-warning flex items-center gap-1 shrink-0" @click="$emit('open-guide', plugin)">
                <AppIcon name="wrench" :size="14" /><span>依赖与安装指引</span>
              </button>
            </div>
            <button
              v-else
              type="button"
              class="panel w-full rounded-lg min-h-[38px] px-3 text-xs flex items-center justify-between gap-2 text-left"
              @click="$emit('open-guide', plugin)"
            >
              <span class="flex items-center gap-1.5 text-fg-secondary"><AppIcon name="wrench" :size="14" /><span>依赖状态</span></span>
              <span class="flex items-center gap-1.5 text-success"><AppIcon name="check" :size="14" /><span>已满足，查看安装指引</span></span>
            </button>

            <div class="panel p-3 space-y-2 text-xs">
              <div class="flex items-center justify-between gap-2"><span class="text-fg-secondary">运行状态</span><span class="px-2 py-0.5 rounded-full font-medium" :class="stateMeta.color">{{ stateMeta.label }}</span></div>
              <div class="flex items-center justify-between gap-2">
                <span class="text-fg-secondary">自启模式</span>
                <span class="flex items-center gap-1.5">
                  <span class="px-2 py-0.5 rounded border font-medium" :class="isAutoStart ? 'bg-success/10 border-success/30 text-success' : 'bg-surface-2 border-line-strong text-fg-secondary'">{{ isAutoStart ? '自启' : '手动' }}</span>
                  <button type="button" class="btn btn-ghost btn-xs border border-line-subtle text-action-soft disabled:opacity-40" :disabled="!canToggleAutoStart" :title="!canToggleAutoStart ? '已归档，无法开启自启' : (isAutoStart ? '改为手动启动' : '改为开机自启')" @click="$emit('toggle-auto-start', plugin)">{{ isAutoStart ? '设为手动' : '设为自启' }}</button>
                </span>
              </div>
              <div class="flex items-center justify-between gap-2">
                <span class="text-fg-secondary">启用状态</span>
                <span class="flex items-center gap-1.5">
                  <span class="px-2 py-0.5 rounded border font-medium" :class="isEnabled ? 'bg-success/10 border-success/30 text-success' : 'bg-surface-2 border-line-strong text-fg-secondary'">{{ isEnabled ? '已启用' : '已禁用' }}</span>
                  <button type="button" class="btn btn-ghost btn-xs border border-line-subtle text-action-soft" :title="isEnabled ? '禁用该插件' : '启用该插件'" @click="$emit('toggle-enabled', plugin)">{{ isEnabled ? '禁用' : '启用' }}</button>
                </span>
              </div>
              <div class="flex items-center justify-between gap-2"><span class="text-fg-secondary">分配端口</span><span class="font-mono text-action-soft">{{ plugin.allocatedPort || '-' }}</span></div>
              <span v-for="entry in extraPortEntries" :key="'op-' + entry.name" class="flex items-center justify-between gap-2"><span class="text-fg-secondary">附加端口 {{ entry.name }}</span><span class="font-mono text-action-soft">{{ entry.port }}</span></span>
              <div class="flex items-center justify-between gap-2"><span class="text-fg-secondary">进程 PID</span><span class="font-mono text-fg-primary">{{ plugin.processId || '-' }}</span></div>
              <div class="flex items-center justify-between gap-2"><span class="text-fg-secondary">运行时</span><span class="text-fg-primary">{{ runtimeMeta.label }}</span></div>
            </div>

            <PluginVersionPanel :plugin="plugin" :visible="show && activeTab === '概览'" />

            <div v-if="customActions.length" class="panel p-3 space-y-2 text-xs">
              <div class="text-fg-secondary">自定义动作</div>
              <div class="flex flex-wrap gap-1.5">
                <button
                  v-for="act in customActions"
                  :key="act.action || act.name || act.label"
                  type="button"
                  class="btn btn-secondary btn-xs flex items-center gap-1.5 disabled:opacity-40"
                  :disabled="!canExecute"
                  @click="handleAction(act)"
                >
                  <AppIcon name="zap" :size="14" /><span>{{ act.label || act.name || act.action }}</span>
                </button>
              </div>
            </div>

            <div v-if="envRefs.length" class="panel p-3 space-y-1.5 text-xs">
              <div class="flex items-center justify-between gap-2">
                <span class="text-fg-secondary">共享环境注入 (envRefs)</span>
                <button type="button" class="text-action-soft hover:underline text-xs" @click="$emit('open-env-profiles', envRefs[0])">管理授权</button>
              </div>
              <span v-for="ref in envRefs" :key="'env-' + ref" class="inline-block mr-1.5 px-2 py-0.5 rounded border border-line-subtle text-action-soft font-mono cursor-pointer hover:border-action/60" @click="$emit('open-env-profiles', ref)">{{ ref }}</span>
            </div>
            <div class="grid grid-cols-1 sm:grid-cols-2 gap-2">
              <button v-if="canStart" type="button" class="btn btn-secondary btn-xs min-h-[38px] flex items-center justify-center gap-1.5 text-success" @click="$emit('start', plugin)"><AppIcon name="play" :size="16" /><span>启动服务</span></button>
              <button v-if="canStop" type="button" class="btn btn-secondary btn-xs min-h-[38px] flex items-center justify-center gap-1.5 text-warning" @click="$emit('stop', plugin)"><AppIcon name="stop" :size="16" /><span>停止服务</span></button>
              <button v-if="canRestart" type="button" class="btn btn-secondary btn-xs min-h-[38px] flex items-center justify-center gap-1.5 text-action-soft" @click="$emit('restart', plugin)"><AppIcon name="refresh" :size="16" /><span>重启服务</span></button>
              <button type="button" class="btn btn-secondary btn-xs min-h-[38px] flex items-center justify-center gap-1.5" @click="$emit('open-customize', plugin)"><AppIcon name="palette" :size="16" /><span>自定义样式</span></button>
              <button type="button" class="btn btn-secondary btn-xs min-h-[38px] flex items-center justify-center gap-1.5" :class="archived ? 'text-action-soft' : ''" @click="$emit(archived ? 'unarchive' : 'archive', plugin)"><AppIcon :name="archived ? 'rotateCcw' : 'box'" :size="16" /><span>{{ archived ? '取消归档' : '归档插件' }}</span></button>
              <button type="button" class="btn btn-secondary btn-xs min-h-[38px] flex items-center justify-center gap-1.5 text-danger" @click="$emit('delete', plugin)"><AppIcon name="trash" :size="16" /><span>卸载插件</span></button>
            </div>
          </template>

          <template v-else-if="activeTab === '配置'">
            <div class="panel p-3 space-y-2 text-xs">
              <div class="flex items-center justify-between gap-2"><span class="text-fg-secondary">配置声明</span><span class="text-fg-primary">{{ hasConfigSchema ? '已声明 configSchema' : '未声明 configSchema' }}</span></div>
              <div class="flex items-center justify-between gap-2"><span class="text-fg-secondary">配置项数量</span><span class="font-mono text-action-soft">{{ configFields.length }}</span></div>
            </div>
            <div v-if="hasConfigSchema" class="panel p-3 space-y-1.5 text-xs max-h-[40vh] overflow-y-auto">
              <div v-for="field in configFields" :key="'cf-' + field.key" class="flex items-center justify-between gap-2 border-b border-line-subtle/40 pb-1">
                <span class="text-fg-primary truncate">{{ field.label }}</span>
                <span class="flex items-center gap-1 shrink-0">
                  <span v-if="field.secret" class="px-1.5 py-0.5 rounded border border-warning/40 text-warning">密钥</span>
                  <span v-if="field.restart" class="px-1.5 py-0.5 rounded border border-info/40 text-info">需重启</span>
                </span>
              </div>
            </div>
            <button
              v-if="hasConfigSchema"
              type="button"
              class="btn btn-primary btn-xs w-full min-h-[38px] flex items-center justify-center gap-1.5"
              @click="$emit('open-config', plugin)"
            ><AppIcon name="settings" :size="16" /><span>打开配置抽屉</span></button>
            <div v-else class="panel rounded-lg p-3 text-xs text-fg-muted flex items-center gap-1.5">
              <AppIcon name="info" :size="14" />
              <span>该插件未声明可编辑配置项，无需打开配置抽屉。</span>
            </div>
          </template>

          <template v-else-if="activeTab === '日志'">
            <div class="flex items-center gap-2">
              <button type="button" class="btn btn-secondary btn-xs min-h-[38px] flex items-center gap-1.5" @click="loadLogs(true)"><AppIcon name="refresh" :size="16" /><span>刷新</span></button>
              <button type="button" class="btn btn-secondary btn-xs min-h-[38px] flex items-center justify-center gap-1.5 flex-1" @click="$emit('open-logs', plugin)"><AppIcon name="book" :size="16" /><span>展开完整日志</span></button>
            </div>
            <div class="panel p-2 max-h-[52vh] overflow-y-auto font-mono text-xs space-y-1 select-text">
              <div v-if="logsLoading" class="text-fg-muted italic py-4 text-center">正在读取日志...</div>
              <div v-else-if="logs.length === 0" class="text-fg-muted italic py-4 text-center">暂无日志输出记录</div>
              <div v-for="(line, idx) in logs" :key="'lg-' + idx" class="text-fg-secondary leading-relaxed break-all border-b border-line-subtle/50 pb-0.5">{{ line }}</div>
            </div>
          </template>

          <template v-else>
            <button
              v-for="op in OPS"
              :key="'op-' + op.event"
              type="button"
              class="panel w-full rounded-lg min-h-[46px] px-3 py-2 flex items-center gap-3 text-left transition-colors hover:border-action/40"
              @click="$emit(op.event, plugin)"
            >
              <AppIcon :name="op.icon" :size="18" />
              <span class="min-w-0 flex-1">
                <span class="block text-xs font-medium text-fg-primary">{{ op.title }}</span>
                <span class="block text-xs text-fg-muted truncate">{{ op.desc }}</span>
              </span>
              <AppIcon name="chevron-right" :size="16" />
            </button>
          </template>
        </div>
      </div>
    </div>
  `,
});
