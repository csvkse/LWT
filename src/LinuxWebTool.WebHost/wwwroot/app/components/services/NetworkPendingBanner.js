import { defineComponent } from 'vue';
import AppIcon from '../AppIcon.js';

export default defineComponent({
  name: 'NetworkPendingBanner',
  components: { AppIcon },
  props: {
    pending: { type: Object, default: null },
    remaining: { type: Number, default: 0 },
  },
  emits: ['confirm', 'revert'],
  setup(_props, { emit }) {
    return {
      confirm: () => emit('confirm'),
      revert: () => emit('revert'),
    };
  },
  template: `
    <div v-if="pending" class="panel p-3.5 border-warning/50 bg-warning/10 flex flex-col gap-2" role="alert">
      <div class="flex items-center justify-between gap-2 flex-wrap">
        <div class="flex items-center gap-2 min-w-0">
          <AppIcon class="text-warning shrink-0" name="clock" :size="16" />
          <div class="min-w-0">
            <div class="font-display font-semibold text-warning text-sm">网络配置待确认 · 60 秒倒计时确认</div>
            <div class="text-xs text-fg-secondary break-words">
              网卡 <span class="font-mono text-fg-primary">{{ pending.interface }}</span> 已应用
              <span class="font-mono text-fg-primary">{{ pending.action }}</span>，到期未确认将自动回滚旧配置。
            </div>
          </div>
        </div>
        <div class="flex items-center gap-2 shrink-0">
          <span class="font-mono text-warning text-lg font-semibold">{{ remaining }}s</span>
          <button type="button" class="btn btn-xs btn-primary" @click="confirm()">
            <AppIcon name="check" :size="12" /> 确认保留配置
          </button>
          <button type="button" class="btn btn-xs btn-danger" @click="revert()">
            <AppIcon name="close" :size="12" /> 立即回滚
          </button>
        </div>
      </div>
    </div>
  `,
});
