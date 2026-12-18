import { defineComponent, ref } from 'vue';
import AppIcon from '../AppIcon.js';

// Docker 镜像更新扫描状态条：桌面端单行紧凑排布，移动端折叠定时计划释放首屏空间
export default defineComponent({
  name: 'DockerScanBar',
  components: { AppIcon },
  props: {
    report: { type: Object, default: null },
    scanning: { type: Boolean, default: false },
    saving: { type: Boolean, default: false },
    schedule: { type: Object, required: true },
  },
  emits: ['scan', 'save'],
  setup(props, { emit }) {
    const scheduleOpen = ref(false);
    function formatCheckTime(value) {
      if (!value) return '尚未扫描';
      const d = new Date(value);
      return Number.isNaN(d.getTime()) ? String(value) : d.toLocaleString();
    }
    return {
      scheduleOpen,
      formatCheckTime,
      onScan: () => emit('scan'),
      onSave: () => emit('save'),
    };
  },
  template: `
    <div class="panel p-2 md:p-2.5 flex flex-col gap-2" data-testid="docker-scan-bar">
      <div class="flex flex-wrap items-center gap-1.5 md:gap-2">
        <button type="button" class="btn btn-xs hit-target border-action/40 text-action-soft whitespace-nowrap shrink-0" :disabled="scanning" @click="onScan()">
          <AppIcon name="refresh" :size="14" /> {{ scanning ? '扫描中…' : '扫描更新' }}
        </button>
        <span class="badge text-xs shrink-0" :class="(report?.updateAvailableCount || 0) > 0 ? 'border-warning/50 text-warning bg-warning/10' : 'border-line-strong text-fg-muted'">
          可升级 {{ report?.updateAvailableCount || 0 }}
        </span>
        <span class="hidden sm:inline text-xs text-fg-muted truncate">上次扫描：{{ formatCheckTime(report?.lastCheckedAt) }}</span>
        <span v-if="report?.scanning" class="text-xs text-action-soft">后台扫描中</span>
        <div class="hidden md:flex items-center gap-2 ml-auto text-xs text-fg-secondary">
          <label class="flex items-center gap-1.5 cursor-pointer select-none whitespace-nowrap">
            <input v-model="schedule.enabled" type="checkbox" />
            <span>每日定时</span>
          </label>
          <input v-model="schedule.dailyTime" type="time" class="input w-28" :disabled="!schedule.enabled" aria-label="每日扫描时间" />
          <button type="button" class="btn btn-xs whitespace-nowrap" :disabled="saving" @click="onSave()">{{ saving ? '保存中…' : '保存计划' }}</button>
        </div>
        <button
          type="button"
          class="md:hidden btn btn-xs hit-target ml-auto whitespace-nowrap shrink-0"
          :aria-expanded="String(scheduleOpen)"
          aria-controls="docker-scan-schedule-mobile"
          @click="scheduleOpen = !scheduleOpen"
        >
          <AppIcon name="clock" :size="14" /> 定时 <AppIcon :name="scheduleOpen ? 'chevron-up' : 'chevron-down'" :size="12" />
        </button>
      </div>
      <div v-if="scheduleOpen" id="docker-scan-schedule-mobile" class="md:hidden pt-1.5 border-t border-line-subtle/50 flex flex-col gap-2 text-xs text-fg-secondary">
        <div class="text-fg-muted">上次扫描：{{ formatCheckTime(report?.lastCheckedAt) }}</div>
        <div class="flex flex-wrap items-center gap-2">
          <label class="flex items-center gap-1.5 cursor-pointer select-none whitespace-nowrap">
            <input v-model="schedule.enabled" type="checkbox" />
            <span>每日定时扫描</span>
          </label>
          <input v-model="schedule.dailyTime" type="time" class="input flex-1 min-w-[7rem]" :disabled="!schedule.enabled" aria-label="每日扫描时间" />
          <button type="button" class="btn btn-xs hit-target whitespace-nowrap" :disabled="saving" @click="onSave()">{{ saving ? '保存中…' : '保存计划' }}</button>
        </div>
      </div>
      <div v-if="report?.error" class="text-xs text-warning break-all">{{ report.error }}</div>
    </div>
  `,
});
