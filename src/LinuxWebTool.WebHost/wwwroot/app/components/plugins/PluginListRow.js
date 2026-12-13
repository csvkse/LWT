import { computed, defineComponent } from 'vue';
import { PluginStateMachine } from '../../utils/pluginStateMachine.js';
import { PluginUrlResolver } from '../../utils/pluginUrlResolver.js';
import { PluginVisualAdapter } from '../../utils/pluginVisualAdapter.js';
import { auth } from '../../store/auth.js';
import { toast } from '../../store/toast.js';
import AppIcon from '../AppIcon.js';

export default defineComponent({
  name: 'PluginListRow',
  components: { AppIcon },
  props: {
    plugin: { type: Object, required: true },
    pref: { type: Object, default: null },
    groups: { type: Array, default: () => [] },
  },
  emits: ['start', 'stop', 'restart', 'action', 'code', 'logs', 'webview', 'delete', 'invoke', 'toggle-favorite', 'customize'],
  setup(props, { emit }) {
    const isServiceLike = computed(() => props.plugin.profile === 0 || props.plugin.profile === 2);
    const isRunning = computed(() => props.plugin.state === 2);
    const stateMeta = computed(() => PluginStateMachine.getStateMeta(props.plugin));
    const runtimeMeta = computed(() => PluginStateMachine.getRuntimeMeta(props.plugin.runtime));
    const visual = computed(() => PluginVisualAdapter.adapt(props.plugin, props.pref, props.groups));
    const canStart = computed(() => PluginStateMachine.canStart(props.plugin));
    const canStop = computed(() => PluginStateMachine.canStop(props.plugin));
    const canRestart = computed(() => PluginStateMachine.canRestart(props.plugin));
    const hasWebview = computed(() => PluginUrlResolver.hasWebview(props.plugin));
    const hasHttpService = computed(() => PluginUrlResolver.hasIndependentHttpGateway(props.plugin));
    const customActions = computed(() => props.plugin.manifest?.customActions || []);

    function handleExecute() {
      const act = customActions.value[0] || { action: 'default', label: props.plugin.name || '默认执行', icon: '⚡' };
      emit('action', { plugin: props.plugin, action: act });
    }
    function openGateway() { PluginUrlResolver.openPluginGateway(props.plugin, auth.token, toast); }

    return {
      isServiceLike, isRunning, stateMeta, runtimeMeta, visual, canStart, canStop, canRestart,
      hasWebview, hasHttpService, emit, handleExecute, openGateway,
    };
  },
  template: `
    <div class="panel px-3 py-2 flex flex-wrap md:flex-nowrap items-center justify-between gap-2.5 border border-line-subtle/50 hover:border-action/40 transition-colors" :class="visual.accentBorderClass">
      <div class="flex items-center gap-2.5 min-w-0 flex-1">
        <button type="button" class="text-sm leading-none shrink-0" :class="visual.isFavorite ? 'text-warning' : 'text-fg-muted hover:text-warning'" title="收藏置顶" @click.stop="emit('toggle-favorite', plugin)"><AppIcon name="star" :size="16" /></button>
        <div class="w-7 h-7 rounded flex items-center justify-center text-sm shrink-0 border" :class="visual.iconBoxClass">{{ visual.icon }}</div>
        <div class="min-w-0 flex-1">
          <div class="flex items-center gap-2 flex-wrap">
            <span class="text-xs font-semibold text-fg-primary truncate" :title="visual.rawName">{{ visual.displayName }}</span>
            <span class="text-xs text-fg-muted font-mono hidden sm:inline">{{ plugin.id }}</span>
            <span v-if="visual.group" class="text-xs px-1.5 py-0.2 rounded border" :class="visual.groupBadgeClass">{{ visual.group.icon }} {{ visual.group.name }}</span>
          </div>
          <div class="text-xs text-fg-secondary truncate hidden lg:block">{{ plugin.manifest?.description || '暂无描述' }}</div>
        </div>
      </div>

      <div class="flex items-center gap-2 shrink-0 text-xs">
        <span class="text-xs px-2 py-0.5 rounded-full font-medium" :class="stateMeta.color">{{ stateMeta.label }}</span>
        <span class="hidden sm:inline text-xs px-1.5 py-0.5 rounded border" :class="runtimeMeta.color">{{ runtimeMeta.icon }} {{ runtimeMeta.label }}</span>
        <span class="hidden md:inline font-mono text-action-soft w-14 text-right">{{ plugin.allocatedPort ? ':' + plugin.allocatedPort : '-' }}</span>
        <span class="hidden xl:inline font-mono text-fg-secondary w-14 text-right">{{ plugin.processId ? 'PID ' + plugin.processId : '-' }}</span>
      </div>

      <div class="flex items-center gap-1 shrink-0">
        <button v-if="hasWebview" type="button" class="btn-primary text-xs py-1 px-2" @click="emit('webview', plugin)"><AppIcon name="external" :size="14" /> 视图</button>
        <button v-if="hasHttpService && isRunning" type="button" class="btn-secondary text-xs py-1 px-2 text-action-soft" @click="openGateway()"><AppIcon name="globe" :size="14" /> 网关</button>
        <button v-if="isServiceLike && !isRunning" type="button" class="btn-ghost px-1.5 py-1 text-xs text-success hover:bg-success/10 rounded disabled:opacity-40" :disabled="!canStart" title="启动" @click="emit('start', plugin)"><AppIcon name="play" :size="16" /></button>
        <button v-if="isServiceLike && isRunning" type="button" class="btn-ghost px-1.5 py-1 text-xs text-warning hover:bg-warning/10 rounded disabled:opacity-40" :disabled="!canStop" title="停止" @click="emit('stop', plugin)"><AppIcon name="stop" :size="16" /></button>
        <button v-if="isServiceLike && isRunning" type="button" class="btn-ghost px-1.5 py-1 text-xs text-action-soft hover:bg-action/10 rounded disabled:opacity-40" :disabled="!canRestart" title="重启" @click="emit('restart', plugin)" aria-label="刷新"><AppIcon name="refresh" :size="16" /></button>
        <button v-if="!isServiceLike" type="button" class="btn-ghost px-1.5 py-1 text-xs text-success hover:bg-success/10 rounded" title="运行" @click="handleExecute()"><AppIcon name="play" :size="16" /></button>
        <button type="button" class="btn-ghost p-1 text-xs text-fg-secondary hover:text-action-soft rounded" title="透明互调" @click="emit('invoke', plugin)" aria-label="透明互调"><AppIcon name="wifi" :size="16" /></button>
        <button type="button" class="btn-ghost p-1 text-xs text-fg-secondary hover:text-action-soft rounded" title="日志" @click="emit('logs', plugin)" aria-label="日志"><AppIcon name="book" :size="16" /></button>
        <button type="button" class="btn-ghost p-1 text-xs text-fg-secondary hover:text-accent-soft rounded" title="自定义样式/分组" @click="emit('customize', plugin)" aria-label="自定义样式与分组"><AppIcon name="palette" :size="16" /></button>
        <button type="button" class="btn-ghost p-1 text-xs text-fg-secondary hover:text-info rounded" title="文件管理" @click="emit('code', plugin)" aria-label="编辑"><AppIcon name="edit" :size="16" /></button>
        <button type="button" class="btn-ghost p-1 text-xs text-fg-secondary hover:text-danger rounded" title="卸载" @click="emit('delete', plugin)" aria-label="删除"><AppIcon name="trash" :size="16" /></button>
      </div>
    </div>
  `,
});
