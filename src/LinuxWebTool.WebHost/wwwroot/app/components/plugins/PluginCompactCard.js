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
  },
  emits: ['start', 'stop', 'restart', 'action', 'logs', 'webview', 'invoke', 'toggle-favorite', 'customize'],
  setup(props, { emit }) {
    const isServiceLike = computed(() => props.plugin.profile === 0 || props.plugin.profile === 2);
    const isRunning = computed(() => props.plugin.state === 2);
    const stateMeta = computed(() => PluginStateMachine.getStateMeta(props.plugin));
    const runtimeMeta = computed(() => PluginStateMachine.getRuntimeMeta(props.plugin.runtime));
    const visual = computed(() => PluginVisualAdapter.adapt(props.plugin, props.pref, props.groups));
    const canStart = computed(() => PluginStateMachine.canStart(props.plugin));
    const canStop = computed(() => PluginStateMachine.canStop(props.plugin));
    const hasWebview = computed(() => PluginUrlResolver.hasWebview(props.plugin));
    const hasHttpService = computed(() => PluginUrlResolver.hasIndependentHttpGateway(props.plugin));
    const customActions = computed(() => props.plugin.manifest?.customActions || []);

    function handlePrimaryClick() {
      if (hasWebview.value) {
        emit('webview', props.plugin);
        return;
      }
      if (hasHttpService.value && isRunning.value) { PluginUrlResolver.openPluginGateway(props.plugin, auth.token, toast);
        return;
      }
      if (isServiceLike.value) {
        if (isRunning.value) {
          emit('invoke', props.plugin);
        } else if (canStart.value) {
          emit('start', props.plugin);
        }
        return;
      }
      const act = customActions.value[0] || { action: 'default', label: props.plugin.name || '默认执行', icon: '⚡' };
      emit('action', { plugin: props.plugin, action: act });
    }

    const primaryLabel = computed(() => {
      if (hasWebview.value) return '🖥️ 打开视图';
      if (hasHttpService.value && isRunning.value) return '🌐 访问服务';
      if (isServiceLike.value) return isRunning.value ? '📡 调用' : '▶ 启动';
      return '▶ 运行';
    });

    return {
      isServiceLike, isRunning, stateMeta, runtimeMeta, visual, canStart, canStop,
      emit, handlePrimaryClick, primaryLabel,
    };
  },
  template: `
    <div class="panel p-3 flex flex-col justify-between gap-2.5 border border-line-subtle/50 hover:border-action/40 transition-colors" :class="visual.accentBorderClass">
      <div class="flex items-start justify-between gap-2">
        <div class="flex items-center gap-2 min-w-0">
          <div class="w-8 h-8 rounded-md flex items-center justify-center text-base shrink-0 border" :class="visual.iconBoxClass">
            {{ visual.icon }}
          </div>
          <div class="min-w-0">
            <div class="text-xs font-semibold text-fg-primary truncate" :title="visual.rawName">{{ visual.displayName }}</div>
            <div class="text-xs text-fg-muted font-mono truncate">{{ plugin.allocatedPort ? ':' + plugin.allocatedPort : runtimeMeta.label }}</div>
          </div>
        </div>
        <div class="flex items-center gap-1 shrink-0">
          <button type="button" class="text-xs leading-none" :class="visual.isFavorite ? 'text-warning' : 'text-fg-muted hover:text-warning'" title="收藏" @click.stop="emit('toggle-favorite', plugin)"><AppIcon name="star" :size="16" /></button>
          <span class="text-xs px-1.5 py-0.5 rounded-full font-medium" :class="stateMeta.color">{{ stateMeta.label }}</span>
        </div>
      </div>

      <div class="flex items-center justify-between gap-1.5 text-xs">
        <span v-if="visual.group" class="px-1.5 py-0.5 rounded border truncate max-w-[110px]" :class="visual.groupBadgeClass">{{ visual.group.icon }} {{ visual.group.name }}</span>
        <span v-else class="text-fg-muted truncate">{{ plugin.manifest?.category || 'General' }}</span>
        <span class="text-fg-muted font-mono shrink-0">{{ runtimeMeta.icon }}</span>
      </div>

      <div class="flex items-center justify-between gap-1 pt-2 border-t border-line-subtle/40">
        <button type="button" class="btn-primary text-xs py-1 px-2 flex-1 truncate" @click="handlePrimaryClick()">{{ primaryLabel }}</button>
        <button v-if="isServiceLike && isRunning && canStop" type="button" class="btn-ghost p-1 text-xs text-warning hover:bg-warning/10 rounded" title="停止" @click="emit('stop', plugin)"><AppIcon name="stop" :size="16" /></button>
        <button v-else-if="isServiceLike && !isRunning && canStart" type="button" class="btn-ghost p-1 text-xs text-success hover:bg-success/10 rounded" title="启动" @click="emit('start', plugin)"><AppIcon name="play" :size="16" /></button>
        <button type="button" class="btn-ghost p-1 text-xs text-fg-secondary hover:text-action-soft rounded" title="日志" @click="emit('logs', plugin)" aria-label="日志"><AppIcon name="book" :size="16" /></button>
        <button type="button" class="btn-ghost p-1 text-xs text-fg-secondary hover:text-accent-soft rounded" title="自定义样式/分组" @click="emit('customize', plugin)" aria-label="自定义样式与分组"><AppIcon name="palette" :size="16" /></button>
      </div>
    </div>
  `,
});
