import { computed, defineComponent } from 'vue';
import { PluginStateMachine } from '../../utils/pluginStateMachine.js';
import { PluginUrlResolver } from '../../utils/pluginUrlResolver.js';
import { PluginVisualAdapter } from '../../utils/pluginVisualAdapter.js';
import { auth } from '../../store/auth.js';
import { toast } from '../../store/toast.js';

export default defineComponent({
  name: 'PluginCompactCard',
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
      if (hasHttpService.value && isRunning.value) {
        PluginUrlResolver.openPluginGateway(props.plugin, auth.token, toast);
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
    <div class="panel p-3 flex flex-col justify-between gap-2.5 border border-cyber-line/50 hover:border-cyan-500/40 transition-colors" :class="visual.accentBorderClass">
      <div class="flex items-start justify-between gap-2">
        <div class="flex items-center gap-2 min-w-0">
          <div class="w-8 h-8 rounded-md flex items-center justify-center text-base shrink-0 border" :class="visual.iconBoxClass">
            {{ visual.icon }}
          </div>
          <div class="min-w-0">
            <div class="text-xs font-semibold text-slate-100 truncate" :title="visual.rawName">{{ visual.displayName }}</div>
            <div class="text-[10px] text-slate-500 font-mono truncate">{{ plugin.allocatedPort ? ':' + plugin.allocatedPort : runtimeMeta.label }}</div>
          </div>
        </div>
        <div class="flex items-center gap-1 shrink-0">
          <button type="button" class="text-xs leading-none" :class="visual.isFavorite ? 'text-amber-400' : 'text-slate-600 hover:text-amber-300'" title="收藏" @click.stop="emit('toggle-favorite', plugin)">{{ visual.isFavorite ? '★' : '☆' }}</button>
          <span class="text-[9px] px-1.5 py-0.5 rounded-full font-medium" :class="stateMeta.color">{{ stateMeta.label }}</span>
        </div>
      </div>

      <div class="flex items-center justify-between gap-1.5 text-[10px]">
        <span v-if="visual.group" class="px-1.5 py-0.5 rounded border truncate max-w-[110px]" :class="visual.groupBadgeClass">{{ visual.group.icon }} {{ visual.group.name }}</span>
        <span v-else class="text-slate-500 truncate">{{ plugin.manifest?.category || 'General' }}</span>
        <span class="text-slate-500 font-mono shrink-0">{{ runtimeMeta.icon }}</span>
      </div>

      <div class="flex items-center justify-between gap-1 pt-2 border-t border-cyber-line/40">
        <button type="button" class="btn-primary text-[11px] py-1 px-2 flex-1 truncate" @click="handlePrimaryClick()">{{ primaryLabel }}</button>
        <button v-if="isServiceLike && isRunning && canStop" type="button" class="btn-ghost p-1 text-xs text-orange-400 hover:bg-orange-500/10 rounded" title="停止" @click="emit('stop', plugin)">⏹</button>
        <button v-else-if="isServiceLike && !isRunning && canStart" type="button" class="btn-ghost p-1 text-xs text-emerald-400 hover:bg-emerald-500/10 rounded" title="启动" @click="emit('start', plugin)">▶</button>
        <button type="button" class="btn-ghost p-1 text-xs text-slate-400 hover:text-cyan-300 rounded" title="日志" @click="emit('logs', plugin)">📜</button>
        <button type="button" class="btn-ghost p-1 text-xs text-slate-400 hover:text-violet-300 rounded" title="自定义样式/分组" @click="emit('customize', plugin)">🎨</button>
      </div>
    </div>
  `,
});
