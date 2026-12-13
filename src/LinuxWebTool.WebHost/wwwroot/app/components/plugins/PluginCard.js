import { computed, defineComponent } from 'vue';
import { PluginStateMachine } from '../../utils/pluginStateMachine.js';
import { PluginUrlResolver } from '../../utils/pluginUrlResolver.js';
import { PluginVisualAdapter } from '../../utils/pluginVisualAdapter.js';
import { auth } from '../../store/auth.js';
import { toast } from '../../store/toast.js';
import PluginCardMetaBadges from './PluginCardMetaBadges.js';
import AppIcon from '../AppIcon.js';

export default defineComponent({
  name: 'PluginCard',
  components: { AppIcon, PluginCardMetaBadges },
  props: {
    plugin: { type: Object, required: true },
    pref: { type: Object, default: null },
    groups: { type: Array, default: () => [] },
  },
  emits: ['start', 'stop', 'restart', 'action', 'code', 'logs', 'kv', 'webview', 'delete', 'toggle-enabled', 'install-guide', 'switch-port', 'invoke', 'toggle-favorite', 'customize'],
  setup(props, { emit }) {
    const isResident = computed(() => props.plugin.profile === 0);
    const isServiceLike = computed(() => props.plugin.profile === 0 || props.plugin.profile === 2);
    const profileLabel = computed(() => ['常驻微服务', '一次性脚本', '按需 FaaS', 'Wasm 微函数'][props.plugin.profile] || '一次性脚本');
    const isRunning = computed(() => props.plugin.state === 2);
    const isProbing = computed(() => props.plugin.state === 9);
    const isDegradedOrError = computed(() => [3, 4, 5].includes(props.plugin.state));
    const hasMissingPrerequisites = computed(() => Boolean(props.plugin.isMissingRuntime || props.plugin.isMissingDependencies || props.plugin.state === 7 || props.plugin.state === 8));
    const missingMessage = computed(() => props.plugin.missingDependenciesMessage || props.plugin.missingRuntimeMessage || '缺少运行环境或必要依赖');
    const isAutoStart = computed(() => props.plugin.autoStart !== false);

    const runtimeMeta = computed(() => PluginStateMachine.getRuntimeMeta(props.plugin.runtime));
    const stateMeta = computed(() => PluginStateMachine.getStateMeta(props.plugin));
    const visual = computed(() => PluginVisualAdapter.adapt(props.plugin, props.pref, props.groups));
    const canStart = computed(() => PluginStateMachine.canStart(props.plugin));
    const canStop = computed(() => PluginStateMachine.canStop(props.plugin));
    const canRestart = computed(() => PluginStateMachine.canRestart(props.plugin));

    const hasWebview = computed(() => PluginUrlResolver.hasWebview(props.plugin));
    const hasHttpService = computed(() => PluginUrlResolver.hasIndependentHttpGateway(props.plugin));
    const customActions = computed(() => props.plugin.manifest?.customActions || []);
    const canInvoke = computed(() => Boolean(props.plugin.manifest?.interface?.services?.length > 0 || [0, 2, 3].includes(props.plugin.profile)));

    function handleAction(act) { emit('action', { plugin: props.plugin, action: act }); }
    function handleSwitchPort() { emit('switch-port', props.plugin); }
    function handleExecute() {
      const act = customActions.value[0] || { action: 'default', label: props.plugin.name || '默认执行', icon: '⚡' };
      emit('action', { plugin: props.plugin, action: act });
    }
    function openGateway() { PluginUrlResolver.openPluginGateway(props.plugin, auth.token, toast); }

    return {
      isResident, isServiceLike, profileLabel, isRunning, isProbing, isDegradedOrError, hasMissingPrerequisites, missingMessage,
      isAutoStart, runtimeMeta, stateMeta, visual, canStart, canStop, canRestart, hasWebview, hasHttpService, customActions, canInvoke,
      emit, handleAction, handleSwitchPort, handleExecute, openGateway,
    };
  },
  template: `
    <div class="panel p-4 flex flex-col justify-between h-full border border-line-subtle/50 hover:border-action/40 transition-colors" :class="visual.accentBorderClass">
      <div>
        <div class="flex items-start justify-between gap-3">
          <div class="flex items-center gap-2.5 min-w-0">
            <div class="w-10 h-10 rounded-lg flex items-center justify-center text-xl shrink-0 border"
              :class="visual.iconBoxClass">
              {{ visual.icon }}
            </div>
            <div class="min-w-0">
              <div class="flex items-center gap-1.5 flex-wrap">
                <span class="font-display font-semibold text-fg-primary text-sm truncate" :title="visual.rawName">{{ visual.displayName }}</span>
                <span class="text-xs text-fg-secondary font-mono">v{{ plugin.manifest?.version || '1.0.0' }}</span>
                <button type="button" class="text-xs leading-none transition-transform hover:scale-110" :class="visual.isFavorite ? 'text-warning' : 'text-fg-muted hover:text-warning'" :title="visual.isFavorite ? '取消收藏' : '收藏置顶'" @click.stop="emit('toggle-favorite', plugin)"><AppIcon name="star" :size="16" /></button>
                <span v-if="visual.group" class="text-xs px-1.5 py-0.2 rounded border" :class="visual.groupBadgeClass">{{ visual.group.icon }} {{ visual.group.name }}</span>
              </div>
              <div class="text-xs text-fg-secondary font-mono truncate" :title="plugin.id">{{ plugin.id }}</div>
            </div>
          </div>
          <div class="flex flex-col items-end gap-1 shrink-0">
            <span class="text-xs px-2 py-0.5 rounded-full font-medium" :class="stateMeta.color">{{ stateMeta.label }}</span>
            <div class="flex items-center gap-1">
              <span v-if="isServiceLike" class="text-xs px-1.5 py-0.5 rounded border"
                :class="isAutoStart ? 'bg-success/10 border-success/30 text-success' : 'bg-surface-2 border-line-strong text-fg-secondary'">
                {{ isAutoStart ? '⚡ 自启' : '⏸ 手动' }}
              </span>
              <span class="text-xs px-1.5 py-0.5 rounded border" :class="runtimeMeta.color">{{ runtimeMeta.icon }} {{ runtimeMeta.label }}</span>
            </div>
          </div>
        </div>

        <p class="text-xs text-fg-secondary mt-2.5 line-clamp-2 min-h-[2rem]" :title="plugin.manifest?.description">{{ plugin.manifest?.description || '暂无描述' }}</p>
        <div class="mt-2.5"><PluginCardMetaBadges :plugin="plugin" /></div>

        <div class="mt-3 pt-2 border-t border-line-subtle/40 grid grid-cols-2 gap-2 text-xs">
          <div class="text-fg-secondary truncate">类型: <span class="text-fg-primary font-medium">{{ profileLabel }}</span></div>
          <div class="text-fg-secondary truncate">分类: <span class="text-fg-primary">{{ plugin.manifest?.category || '默认' }}</span></div>
          <div v-if="isServiceLike" class="text-fg-secondary truncate flex items-center gap-1">
            <span>端口:</span>
            <span v-if="plugin.allocatedPort" class="font-mono font-medium inline-flex items-center gap-1 cursor-pointer hover:underline"
              :class="plugin.isPortAvoided ? 'text-warning' : 'text-action-soft'" @click="handleSwitchPort()">
              :{{ plugin.allocatedPort }}
              <span v-if="plugin.isPortAvoided" class="text-xs px-1 py-0.2 rounded bg-warning/20 text-warning">避让</span>
              <AppIcon class="text-xs opacity-60" name="shuffle" :size="16" />
            </span>
            <span v-else-if="plugin.manifest?.network?.port" class="font-mono text-fg-secondary inline-flex items-center gap-1 cursor-pointer hover:underline" @click="handleSwitchPort()">
              :{{ plugin.manifest.network.port }}<AppIcon class="text-xs opacity-60" name="settings" :size="16" />
            </span>
            <span v-else class="text-fg-muted">未分配</span>
          </div>
          <div v-if="isResident" class="text-fg-secondary truncate">PID: <span class="text-fg-primary font-mono">{{ plugin.processId || '-' }}</span></div>
        </div>

        <div v-if="isDegradedOrError && (plugin.statusMessage || plugin.lastError)" class="mt-2.5 p-2 rounded bg-warning/10 border border-warning/30 text-xs text-warning">
          <div class="font-semibold text-warning mb-0.5">⚠️ {{ plugin.state === 5 ? '服务已降级（熔断保护）' : (plugin.state === 3 ? '服务异常崩溃' : '重试等待中') }}</div>
          <div class="font-mono break-all opacity-90">{{ plugin.statusMessage || plugin.lastError }}</div>
        </div>
        <div v-if="hasMissingPrerequisites" class="mt-2.5 p-2 rounded bg-warning/10 border border-warning/30 flex items-center justify-between gap-2">
          <div class="text-xs text-warning font-mono truncate">⚠️ {{ missingMessage }}</div>
          <button type="button" class="text-xs text-action hover:text-action-soft font-medium shrink-0 underline" @click="emit('install-guide', plugin)"><AppIcon name="wrench" :size="14" /> 安装引导</button>
        </div>

        <div class="mt-3 space-y-2">
          <button v-if="hasWebview" type="button" class="btn-primary w-full py-1.5 text-xs flex items-center justify-center gap-1.5 bg-gradient-to-r from-action to-info text-fg-primary font-medium" @click="emit('webview', plugin)">
            <span><AppIcon name="server" :size="14" /> 打开 Webview 扩展视图</span>
          </button>
          <button v-if="hasHttpService && isRunning" type="button" class="btn-secondary w-full py-1.5 text-xs flex items-center justify-center gap-1.5 text-action-soft hover:bg-action/10 border-action/30" @click="openGateway()">
            <span><AppIcon name="globe" :size="14" /> 访问微服务网页 / 接口 <AppIcon name="external" :size="14" /></span>
          </button>
          <div v-if="customActions.length > 0" class="flex flex-wrap gap-1.5">
            <button v-for="act in customActions" :key="act.action || act.name" type="button" class="btn-ghost py-1 px-2 text-xs rounded border border-line-subtle hover:border-action/40 text-fg-primary" @click="handleAction(act)">
              <span><AppIcon name="zap" :size="16" />{{ act.icon || '' }} {{ act.label || act.name || act.action }}</span>
            </button>
          </div>
        </div>
      </div>

      <div class="mt-4 pt-3 border-t border-line-subtle/50 flex items-center justify-between gap-1 text-xs">
        <div v-if="isServiceLike" class="flex items-center gap-1">
          <button v-if="isProbing" type="button" class="btn-ghost px-2 py-1 text-xs text-info bg-info/10 rounded cursor-wait" disabled>
            <span><AppIcon name="clock" :size="14" /> 探测中…</span>
          </button>
          <button v-else-if="!isRunning" type="button" class="btn-ghost px-2 py-1 text-xs text-success hover:bg-success/10 rounded disabled:opacity-40" :disabled="!canStart" @click="emit('start', plugin)">
            <span><AppIcon :name="isDegradedOrError ? 'refresh' : 'play'" :size="16" /></span>
            <span>{{ isDegradedOrError ? '重新拉起' : '启动' }}</span>
          </button>
          <button v-if="canStop && (isRunning || isDegradedOrError || isProbing)" type="button" class="btn-ghost px-2 py-1 text-xs text-warning hover:bg-warning/10 rounded disabled:opacity-40" :disabled="!canStop" @click="emit('stop', plugin)">
            <span><AppIcon name="stop" :size="14" /> 停止</span>
          </button>
          <button v-if="isRunning" type="button" class="btn-ghost px-2 py-1 text-xs text-action-soft hover:bg-action/10 rounded disabled:opacity-40" :disabled="!canRestart" @click="emit('restart', plugin)">
            <span><AppIcon name="refresh" :size="14" /> 重启</span>
          </button>
        </div>
        <div v-else class="flex items-center gap-1">
          <button type="button" class="btn-ghost px-2 py-1 text-xs text-success hover:bg-success/10 rounded disabled:opacity-40" :disabled="plugin.manifest?.enabled === false" @click="handleExecute()">
            <span><AppIcon name="play" :size="14" /></span>
            <span>运行</span>
          </button>
          <button type="button" class="btn-ghost px-2 py-1 text-xs text-fg-secondary hover:bg-surface-2 rounded" @click="emit('toggle-enabled', plugin)">
            <span><AppIcon name="dot" :size="16" />{{ plugin.manifest?.enabled !== false ? ' 已启用' : ' 已禁用' }}</span>
          </button>
        </div>
        <div class="flex items-center gap-1 ml-auto">
          <button v-if="canInvoke" type="button" class="btn-ghost px-1.5 py-1 text-action-soft hover:bg-action/10 rounded text-xs" title="透明反射调用该插件服务" @click="emit('invoke', plugin)">
            <span><AppIcon name="wifi" :size="14" /> 调用</span>
          </button>
          <button type="button" class="btn-ghost p-1 text-fg-secondary hover:text-warning rounded" title="环境依赖与安装指引" @click="emit('install-guide', plugin)"><span><AppIcon name="wrench" :size="16" /></span></button>
          <button type="button" class="btn-ghost p-1 text-fg-secondary hover:text-action-soft rounded" title="查看实时运行日志" @click="emit('logs', plugin)"><span><AppIcon name="book" :size="16" /></span></button>
          <button type="button" class="btn-ghost p-1 text-fg-secondary hover:text-accent-soft rounded" title="自定义分组、颜色与样式" @click="emit('customize', plugin)"><span><AppIcon name="palette" :size="16" /></span></button>
          <button v-if="plugin.manifest?.storage?.enableKv" type="button" class="btn-ghost p-1 text-fg-secondary hover:text-warning rounded" title="KV 存储空间" @click="emit('kv', plugin)"><span><AppIcon name="database" :size="16" /></span></button>
          <button type="button" class="btn-ghost p-1 text-fg-secondary hover:text-info rounded" title="在线文件管理与代码编辑" @click="emit('code', plugin)"><span><AppIcon name="edit" :size="16" /></span></button>
          <button type="button" class="btn-ghost p-1 text-fg-secondary hover:text-danger rounded" title="卸载插件" @click="emit('delete', plugin)"><span><AppIcon name="trash" :size="16" /></span></button>
        </div>
      </div>
    </div>
  `,
});
