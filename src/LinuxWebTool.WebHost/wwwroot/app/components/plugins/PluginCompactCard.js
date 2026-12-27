import { computed, defineComponent } from 'vue';
import { PluginStateMachine } from '../../utils/pluginStateMachine.js';
import { PluginUrlResolver } from '../../utils/pluginUrlResolver.js';
import { PluginVisualAdapter } from '../../utils/pluginVisualAdapter.js';
import { auth } from '../../store/auth.js';
import { toast } from '../../store/toast.js';
import AppIcon from '../AppIcon.js';

export default defineComponent({
  name: 'PluginCompactCard',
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
    const canOpen = computed(() => isRunning.value && (hasWebview.value || hasHttpService.value));
    const customActions = computed(() => props.plugin.manifest?.customActions || []);

    const primaryLabel = computed(() => {
      if (canOpen.value) return '打开';
      if (isServiceLike.value) return '启动';
      return '运行';
    });
    const primaryDisabled = computed(() => !canOpen.value && isServiceLike.value && !canStart.value);
    const primaryCtaClass = computed(() => (canOpen.value
      ? 'bg-action/12 text-action-soft border border-action/25 hover:bg-action/20 hover:border-action/40'
      : 'bg-surface-2/80 text-fg-secondary border border-line-subtle/60 hover:bg-surface-3/70 hover:text-fg-primary hover:border-line-control/70'));

    function handlePrimary() {
      if (canOpen.value) {
        if (hasWebview.value) {
          emit('webview', props.plugin);
          return;
        }
        PluginUrlResolver.openPluginGateway(props.plugin, '', toast);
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
    <div data-assistant-card="plugin" :data-assistant-title="plugin.name || plugin.id" :data-plugin-id="plugin.id" class="panel p-3 flex flex-col justify-between gap-2.5 border border-line-subtle/45 hover:border-line-control/80 transition-colors" :class="visual.accentBorderClass">
      <div class="flex items-center justify-between gap-2 cursor-pointer min-w-0" @click="emit('inspect', plugin)">
        <div class="flex items-center gap-2 min-w-0 flex-1">
          <div class="w-7 h-7 rounded-md flex items-center justify-center text-sm shrink-0 bg-surface-2/70 border border-line-subtle/40">
            {{ visual.icon }}
          </div>
          <div class="text-xs font-semibold text-fg-primary truncate min-w-0" :title="visual.rawName">{{ visual.displayName }}</div>
        </div>
        <div class="flex items-center gap-1.5 shrink-0">
          <span class="hidden md:inline-flex items-center gap-1 text-xs font-medium" :class="stateMeta.textClass || 'text-fg-secondary'">
            <span class="w-1.5 h-1.5 rounded-full shrink-0" :class="[stateMeta.dotClass || 'bg-fg-muted', stateMeta.isAnimated ? 'animate-pulse' : '']"></span>
            <span>{{ stateMeta.label }}</span>
          </span>
          <button type="button" class="hidden md:inline-flex text-xs leading-none transition-colors" :class="archived ? 'text-action-soft' : 'text-fg-muted hover:text-fg-primary'" :title="archived ? '取消归档' : '归档到归档中心'" :aria-label="archived ? '取消归档' : '归档'" @click.stop="emit(archived ? 'unarchive' : 'archive', plugin)"><AppIcon :name="archived ? 'rotateCcw' : 'box'" :size="14" /></button>
          <button type="button" class="hidden md:inline-flex text-xs leading-none transition-colors" :class="visual.isFavorite ? 'text-warning' : 'text-fg-muted hover:text-warning'" title="收藏" @click.stop="emit('toggle-favorite', plugin)"><AppIcon name="star" :size="14" /></button>
        </div>
      </div>

      <div class="hidden md:flex items-center justify-between gap-2 text-xs text-fg-muted min-w-0">
        <span class="truncate">
          <template v-if="visual.group">{{ visual.group.icon }} {{ visual.group.name }}</template>
          <template v-else>{{ plugin.manifest?.category || 'General' }}</template>
          <span v-if="plugin.allocatedPort" class="font-mono text-fg-secondary ml-1">· :{{ plugin.allocatedPort }}</span>
        </span>
        <span class="inline-flex items-center gap-1 font-mono shrink-0"><AppIcon :name="runtimeMeta.icon" :size="12" />{{ runtimeMeta.label }}</span>
      </div>

      <div class="flex items-center justify-between gap-1.5 pt-2 border-t border-line-subtle/40">
        <button type="button" class="min-h-[44px] md:min-h-0 rounded-md text-xs font-medium py-1 px-2 flex-1 truncate transition-colors disabled:opacity-40" :class="primaryCtaClass" :disabled="primaryDisabled" @click="handlePrimary()">{{ primaryLabel }}</button>
        <button type="button" class="btn btn-ghost min-h-[44px] min-w-[44px] md:min-h-0 md:min-w-0 md:p-1 flex items-center justify-center text-fg-muted hover:text-fg-primary" title="查看详情" aria-label="查看插件详情" @click="emit('inspect', plugin)"><AppIcon name="more" :size="16" /></button>
      </div>
    </div>
  `,
});
