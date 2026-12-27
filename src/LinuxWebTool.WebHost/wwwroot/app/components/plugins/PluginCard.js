import { computed, defineComponent } from 'vue';
import { PluginStateMachine } from '../../utils/pluginStateMachine.js';
import { PluginUrlResolver } from '../../utils/pluginUrlResolver.js';
import { PluginVisualAdapter } from '../../utils/pluginVisualAdapter.js';
import AppIcon from '../AppIcon.js';

export default defineComponent({
  name: 'PluginCard',
  components: { AppIcon },
  props: {
    plugin: { type: Object, required: true },
    pref: { type: Object, default: null },
    groups: { type: Array, default: () => [] },
    archived: { type: Boolean, default: false },
  },
  emits: ['start', 'stop', 'restart', 'action', 'webview', 'toggle-enabled', 'install-guide',
    'switch-port', 'toggle-favorite', 'inspect', 'open-workbench', 'archive', 'unarchive'],
  setup(props, { emit }) {
    const isResident = computed(() => props.plugin.profile === 0);
    const isServiceLike = computed(() => props.plugin.profile === 0 || props.plugin.profile === 2);
    const isOneShot = computed(() => props.plugin.profile === 1);
    const isRunning = computed(() => props.plugin.state === 2);
    const isProbing = computed(() => props.plugin.state === 9);
    const isDegradedOrError = computed(() => [3, 4, 5].includes(props.plugin.state));
    const hasMissingPrerequisites = computed(() => Boolean(props.plugin.isMissingRuntime
      || props.plugin.isMissingDependencies || props.plugin.state === 7 || props.plugin.state === 8));
    const missingMessage = computed(() => props.plugin.missingDependenciesMessage
      || props.plugin.missingRuntimeMessage || '缺少运行环境或必要依赖');
    const isAutoStart = computed(() => props.plugin.autoStart !== false);
    const isEnabled = computed(() => props.plugin.manifest?.enabled !== false);

    const runtimeMeta = computed(() => PluginStateMachine.getRuntimeMeta(props.plugin.runtime));
    const stateMeta = computed(() => PluginStateMachine.getStateMeta(props.plugin));
    const visual = computed(() => PluginVisualAdapter.adapt(props.plugin, props.pref, props.groups));
    const canStart = computed(() => PluginStateMachine.canStart(props.plugin));
    const canStop = computed(() => PluginStateMachine.canStop(props.plugin));
    const canRestart = computed(() => PluginStateMachine.canRestart(props.plugin));
    const hasWebview = computed(() => PluginUrlResolver.hasWebview(props.plugin));
    const hasHttpService = computed(() => PluginUrlResolver.hasIndependentHttpGateway(props.plugin));
    const customActions = computed(() => props.plugin.manifest?.customActions || []);
    const portLabel = computed(() => props.plugin.allocatedPort || props.plugin.manifest?.network?.port || '');

    const mainCta = computed(() => {
      if (isRunning.value && hasHttpService.value) return { label: '打开工作台', icon: 'external', kind: 'open-workbench', tone: 'active' };
      if (isProbing.value) return { label: '探测中', icon: 'clock', kind: 'none', tone: 'muted' };
      if (isRunning.value && hasWebview.value) return { label: '打开视图', icon: 'server', kind: 'webview', tone: 'active' };
      if (isOneShot.value) return { label: '运行', icon: 'play', kind: 'run', tone: 'neutral' };
      if (canStart.value) {
        return { label: isDegradedOrError.value ? '重新拉起' : '启动', icon: isDegradedOrError.value ? 'refresh' : 'play', kind: 'start', tone: 'neutral' };
      }
      if (hasWebview.value) return { label: '打开视图', icon: 'server', kind: 'webview', tone: 'neutral' };
      return { label: '详情', icon: 'info', kind: 'inspect', tone: 'neutral' };
    });

    const mainCtaClass = computed(() => {
      if (mainCta.value.tone === 'active') {
        return 'bg-action/12 text-action-soft border border-action/25 hover:bg-action/20 hover:border-action/40';
      }
      if (mainCta.value.tone === 'muted') {
        return 'bg-surface-2/60 text-fg-muted border border-line-subtle/40 cursor-wait';
      }
      return 'bg-surface-2/80 text-fg-secondary border border-line-subtle/60 hover:bg-surface-3/70 hover:text-fg-primary hover:border-line-control/70';
    });

    function handleMain() {
      const kind = mainCta.value.kind;
      if (kind === 'open-workbench') emit('open-workbench', props.plugin);
      else if (kind === 'webview') emit('webview', props.plugin);
      else if (kind === 'start') emit('start', props.plugin);
      else if (kind === 'run') {
        const act = customActions.value[0] || { action: 'default', label: props.plugin.name || '默认执行' };
        emit('action', { plugin: props.plugin, action: act });
      } else if (kind === 'inspect') emit('inspect', props.plugin);
    }

    return {
      isResident, isServiceLike, isOneShot, isRunning, isProbing, isDegradedOrError,
      hasMissingPrerequisites, missingMessage, isAutoStart, isEnabled, runtimeMeta, stateMeta,
      visual, canStart, canStop, canRestart, hasWebview, hasHttpService, portLabel, mainCta, mainCtaClass, handleMain,
      emit,
    };
  },
  template: `
    <div
      data-assistant-card="plugin"
      :data-assistant-title="plugin.name || plugin.id"
      :data-plugin-id="plugin.id"
      class="panel p-3.5 flex flex-col justify-between h-full border border-line-subtle/45 hover:border-line-control/80 transition-colors cursor-pointer"
      :class="visual.accentBorderClass"
      @click="emit('inspect', plugin)"
    >
      <div>
        <div class="flex items-center gap-2.5 min-w-0">
          <div class="w-8 h-8 rounded-lg flex items-center justify-center text-base shrink-0 bg-surface-2/70 border border-line-subtle/40">{{ visual.icon }}</div>
          <span class="font-display font-semibold text-fg-primary text-sm truncate min-w-0 flex-1" :title="visual.rawName">{{ visual.displayName }}</span>
          <span v-if="!isEnabled" class="text-xs text-fg-muted shrink-0">已禁用</span>
          <span class="inline-flex items-center gap-1.5 text-xs font-medium shrink-0" :class="stateMeta.textClass || 'text-fg-secondary'">
            <span class="w-1.5 h-1.5 rounded-full shrink-0" :class="[stateMeta.dotClass || 'bg-fg-muted', stateMeta.isAnimated ? 'animate-pulse' : '']"></span>
            <span>{{ stateMeta.label }}</span>
          </span>
          <button type="button" class="shrink-0 transition-colors" :class="archived ? 'text-action-soft' : 'text-fg-muted hover:text-fg-primary'" :title="archived ? '取消归档' : '归档到归档中心'" :aria-label="archived ? '取消归档' : '归档'" @click.stop="emit(archived ? 'unarchive' : 'archive', plugin)"><AppIcon :name="archived ? 'rotateCcw' : 'box'" :size="15" /></button>
          <button type="button" class="shrink-0 transition-colors" :class="visual.isFavorite ? 'text-warning' : 'text-fg-muted hover:text-warning'" :title="visual.isFavorite ? '取消收藏' : '收藏置顶'" @click.stop="emit('toggle-favorite', plugin)"><AppIcon name="star" :size="15" /></button>
        </div>

        <p class="text-xs text-fg-secondary mt-2 line-clamp-2 min-h-[2rem]" :title="plugin.manifest?.description">{{ plugin.manifest?.description || '暂无描述' }}</p>

        <div class="mt-2 flex items-center gap-1.5 text-xs text-fg-muted min-w-0">
          <span class="inline-flex items-center gap-1 shrink-0"><AppIcon :name="runtimeMeta.icon" :size="12" />{{ runtimeMeta.label }}</span>
          <span v-if="portLabel" class="shrink-0 opacity-50">·</span>
          <button v-if="portLabel" type="button" class="font-mono truncate transition-colors" :class="plugin.isPortAvoided ? 'text-warning' : 'text-fg-secondary hover:text-fg-primary'" title="切换监听端口" @click.stop="emit('switch-port', plugin)">:{{ portLabel }}</button>
          <span v-if="isResident && plugin.processId" class="shrink-0 opacity-50">·</span>
          <span v-if="isResident && plugin.processId" class="font-mono shrink-0">PID {{ plugin.processId }}</span>
          <span v-if="isServiceLike" class="shrink-0 opacity-50">·</span>
          <span v-if="isServiceLike" class="shrink-0">{{ isAutoStart ? '自启' : '手动' }}</span>
        </div>

        <div v-if="hasMissingPrerequisites" class="mt-2 flex items-center gap-1.5 text-xs text-warning min-w-0">
          <AppIcon name="alert" :size="14" />
          <span class="truncate flex-1 font-mono" :title="missingMessage">{{ missingMessage }}</span>
          <button type="button" class="shrink-0 text-action-soft hover:underline" @click.stop="emit('install-guide', plugin)">安装指引</button>
        </div>
        <div v-else-if="isDegradedOrError && (plugin.statusMessage || plugin.lastError)" class="mt-2 flex items-center gap-1.5 text-xs text-warning min-w-0">
          <AppIcon name="alert" :size="14" />
          <span class="truncate flex-1 min-w-0" :title="plugin.statusMessage || plugin.lastError"><span class="shrink-0 font-medium">服务已降级（熔断保护）</span><span class="font-mono opacity-80"> · {{ plugin.statusMessage || plugin.lastError }}</span></span>
        </div>
      </div>

      <div class="mt-3 pt-2.5 border-t border-line-subtle/40 flex flex-wrap items-center justify-between">
        <div class="flex w-full flex-nowrap items-center gap-1.5 min-w-0">
          <button
            type="button"
            class="flex-1 min-w-0 py-1.5 px-2.5 rounded-md text-xs font-medium flex items-center justify-center gap-1.5 transition-colors"
            :class="mainCtaClass"
            :disabled="mainCta.kind === 'none'"
            @click.stop="handleMain()"
          >
            <AppIcon :name="mainCta.icon" :size="14" /><span class="truncate">{{ mainCta.label }}</span>
          </button>
          <button v-if="canStop && (isRunning || isDegradedOrError || isProbing)" type="button" class="btn btn-ghost btn-xs min-h-[30px] text-fg-muted hover:text-warning hover:bg-warning/10 shrink-0" title="停止" @click.stop="emit('stop', plugin)"><AppIcon name="stop" :size="15" /></button>
          <button v-if="isRunning" type="button" class="btn btn-ghost btn-xs min-h-[30px] text-fg-muted hover:text-fg-primary hover:bg-surface-2 disabled:opacity-40 shrink-0" :disabled="!canRestart" title="重启" @click.stop="emit('restart', plugin)"><AppIcon name="refresh" :size="15" /></button>
          <button type="button" class="btn btn-ghost btn-xs min-h-[30px] text-fg-secondary hover:text-fg-primary flex items-center gap-1 shrink-0 hover:bg-surface-2" title="打开详情检查器" @click.stop="emit('inspect', plugin)"><AppIcon name="info" :size="14" /><span>详情</span></button>
        </div>
      </div>
    </div>
  `,
});
