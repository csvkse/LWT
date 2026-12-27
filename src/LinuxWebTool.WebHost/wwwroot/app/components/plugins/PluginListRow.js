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
    archived: { type: Boolean, default: false },
  },
  emits: ['start', 'stop', 'restart', 'action', 'webview', 'toggle-favorite', 'inspect', 'archive', 'unarchive'],
  setup(props, { emit }) {
    const isServiceLike = computed(() => props.plugin.profile === 0 || props.plugin.profile === 2);
    const isRunning = computed(() => props.plugin.state === 2);
    const stateMeta = computed(() => PluginStateMachine.getStateMeta(props.plugin));
    const runtimeMeta = computed(() => PluginStateMachine.getRuntimeMeta(props.plugin.runtime));
    const visual = computed(() => PluginVisualAdapter.adapt(props.plugin, props.pref, props.groups));
    const canStart = computed(() => PluginStateMachine.canStart(props.plugin));
    const hasWebview = computed(() => PluginUrlResolver.hasWebview(props.plugin));
    const hasHttpService = computed(() => PluginUrlResolver.hasIndependentHttpGateway(props.plugin));
    const hasWorkbench = computed(() => hasWebview.value || hasHttpService.value);
    const canOpen = computed(() => isRunning.value && hasWorkbench.value);
    const primaryLabel = computed(() => {
      if (canOpen.value) return '打开';
      if (isServiceLike.value) return '启动';
      return '运行';
    });
    const primaryDisabled = computed(() => !canOpen.value && isServiceLike.value && !canStart.value);
    const primaryCtaClass = computed(() => (canOpen.value
      ? 'bg-action/12 text-action-soft border border-action/25 hover:bg-action/20 hover:border-action/40'
      : 'bg-surface-2/80 text-fg-secondary border border-line-subtle/60 hover:bg-surface-3/70 hover:text-fg-primary hover:border-line-control/70'));
    const customActions = computed(() => props.plugin.manifest?.customActions || []);

    function openGateway() { PluginUrlResolver.openPluginGateway(props.plugin, '', toast); }

    function handlePrimary() {
      if (canOpen.value) {
        if (hasWebview.value) {
          emit('webview', props.plugin);
          return;
        }
        openGateway();
        return;
      }
      if (isServiceLike.value) {
        if (canStart.value) emit('start', props.plugin);
        return;
      }
      const act = customActions.value[0] || { action: 'default', label: props.plugin.name || '默认执行', icon: 'zap' };
      emit('action', { plugin: props.plugin, action: act });
    }

    return {
      stateMeta, runtimeMeta, visual, primaryLabel, primaryDisabled, primaryCtaClass,
      emit, handlePrimary,
    };
  },
  template: `
    <div data-assistant-card="plugin" :data-assistant-title="plugin.name || plugin.id" :data-plugin-id="plugin.id" class="px-3.5 py-2.5 flex flex-wrap md:flex-nowrap items-center justify-between gap-3 hover:bg-surface-2/40 transition-colors">
      <div class="flex items-center gap-2.5 min-w-0 flex-1 cursor-pointer" @click="emit('inspect', plugin)">
        <button type="button" class="hidden md:inline-flex text-sm leading-none shrink-0 transition-colors" :class="visual.isFavorite ? 'text-warning' : 'text-fg-muted hover:text-warning'" title="收藏置顶" @click.stop="emit('toggle-favorite', plugin)"><AppIcon name="star" :size="15" /></button>
        <div class="w-7 h-7 rounded-md flex items-center justify-center text-sm shrink-0 bg-surface-2/70 border border-line-subtle/40">{{ visual.icon }}</div>
        <div class="min-w-0 flex-1">
          <div class="flex items-center gap-2 flex-wrap">
            <span class="text-xs font-semibold text-fg-primary truncate" :title="visual.rawName">{{ visual.displayName }}</span>
            <span class="text-xs text-fg-muted font-mono hidden sm:inline">{{ plugin.id }}</span>
            <span v-if="visual.group" class="hidden md:inline text-xs px-1.5 py-0.2 rounded border" :class="visual.groupBadgeClass">{{ visual.group.icon }} {{ visual.group.name }}</span>
          </div>
          <div class="text-xs text-fg-secondary truncate hidden lg:block mt-0.5">{{ plugin.manifest?.description || '暂无描述' }}</div>
        </div>
      </div>

      <div class="hidden md:flex items-center gap-4 shrink-0 text-xs">
        <span class="inline-flex items-center gap-1.5 font-medium w-16" :class="stateMeta.textClass || 'text-fg-secondary'">
          <span class="w-1.5 h-1.5 rounded-full shrink-0" :class="[stateMeta.dotClass || 'bg-fg-muted', stateMeta.isAnimated ? 'animate-pulse' : '']"></span>
          <span class="truncate">{{ stateMeta.label }}</span>
        </span>
        <span class="inline-flex items-center gap-1 text-fg-muted font-mono w-20 justify-end"><AppIcon :name="runtimeMeta.icon" :size="12" />{{ runtimeMeta.label }}</span>
        <span class="font-mono text-fg-secondary w-14 text-right">{{ plugin.allocatedPort ? ':' + plugin.allocatedPort : '-' }}</span>
      </div>

      <div class="flex items-center gap-1.5 shrink-0">
        <button type="button" class="btn btn-ghost h-9 w-9 md:h-auto md:w-auto md:p-1.5 flex items-center justify-center" :class="archived ? 'text-action-soft' : 'text-fg-muted hover:text-fg-primary'" :title="archived ? '取消归档' : '归档到归档中心'" :aria-label="archived ? '取消归档' : '归档'" @click.stop="emit(archived ? 'unarchive' : 'archive', plugin)"><AppIcon :name="archived ? 'rotateCcw' : 'box'" :size="16" /></button>
        <button type="button" class="rounded-lg px-3 py-1.5 text-xs min-h-[34px] md:min-h-0 md:py-1 font-medium flex items-center gap-1 transition-colors disabled:opacity-40" :class="primaryCtaClass" :disabled="primaryDisabled" @click="handlePrimary()">{{ primaryLabel }}</button>
        <button type="button" class="btn btn-ghost h-9 w-9 md:h-auto md:w-auto md:p-1.5 flex items-center justify-center text-fg-muted hover:text-fg-primary" title="查看详情" aria-label="查看插件详情" @click="emit('inspect', plugin)"><AppIcon name="more" :size="16" /></button>
      </div>
    </div>
  `,
});
