import { computed, defineComponent } from 'vue';
import AppIcon from '../AppIcon.js';

// 宿主环境画像与特权穿透引导条
export default defineComponent({
  name: 'EnvironmentBanner',
  components: { AppIcon },
  props: {
    env: { type: Object, default: () => ({}) },
    loading: { type: Boolean, default: false },
    targetScope: { type: String, default: 'host' },
  },
  emits: ['refresh', 'update:targetScope'],
  setup(props, { emit }) {
    const effectiveScope = computed(() => (props.targetScope === 'container' ? 'container' : 'host'));

    function onRefresh() {
      emit('refresh');
    }

    function setTargetScope(scope) {
      const next = scope === 'container' ? 'container' : 'host';
      emit('update:targetScope', next);
    }

    return { effectiveScope, onRefresh, setTargetScope };
  },
  template: `
    <div class="panel p-2.5 sm:p-3.5 flex flex-col gap-2 sm:gap-2.5 bg-gradient-to-r from-surface-1/90 via-surface-1/70 to-surface-0/20 border-action/20">
      <!-- 移动端：紧凑单行状态条（主机 + 核心状态 + 刷新） -->
      <div class="sm:hidden flex items-center gap-2 min-w-0">
        <div class="w-8 h-8 rounded-lg bg-action/10 border border-action/30 flex items-center justify-center text-action-soft shrink-0">
          <AppIcon name="server" :size="16" />
        </div>
        <span class="font-display font-semibold text-fg-primary text-xs tracking-wide truncate flex-1 min-w-0">{{ loading && !env.hostname ? '环境探测中…' : (env.hostname || 'LocalHost') }}</span>
        <span v-if="effectiveScope !== 'container'" class="badge px-1.5 shrink-0" :class="env.hasSystemd ? 'border-success/30 bg-success/10 text-success' : 'border-line-strong bg-surface-1 text-fg-muted'"
              :title="'Systemd ' + (env.systemdPierced ? '(宿主穿透)' : (env.hasSystemd ? '(原生)' : '(不可用)'))">
          <AppIcon name="settings" :size="12" />
        </span>
        <span v-if="effectiveScope !== 'container'" class="badge px-1.5 shrink-0" :class="env.hasDockerSocket ? 'border-action/30 bg-action/10 text-action-soft' : 'border-line-strong bg-surface-1 text-fg-muted'"
              :title="'Docker ' + (env.hasDockerSocket ? '在线' : '未挂载')">
          <AppIcon name="box" :size="12" />
        </span>
        <button type="button" class="btn btn-xs hit-target shrink-0" :disabled="loading" @click="onRefresh()" title="重新探测环境" aria-label="刷新环境">
          <AppIcon name="refresh" :size="14" />
        </button>
      </div>

      <!-- 移动端：容器/宿主作用域分段切换（仅容器环境展示） -->
      <div v-if="env.isDockerContainer" class="sm:hidden flex items-center gap-2 min-w-0 overflow-x-auto no-scrollbar" role="group" aria-label="服务管理目标作用域">
        <div class="flex items-center bg-surface-1/80 border border-line-strong/60 rounded-lg p-0.5 text-xs shrink-0">
          <button
            type="button"
            class="px-2 py-1 rounded-md transition-colors font-medium whitespace-nowrap"
            :class="effectiveScope === 'host' ? 'bg-warning/20 text-warning border border-warning/40' : 'text-fg-secondary hover:text-fg-primary border border-transparent'"
            @click="setTargetScope('host')"
            title="管理宿主机系统能力"
          >宿主主机</button>
          <button
            type="button"
            class="px-2 py-1 rounded-md transition-colors font-medium whitespace-nowrap"
            :class="effectiveScope === 'container' ? 'bg-action/20 text-action-soft border border-action/40' : 'text-fg-secondary hover:text-fg-primary border border-transparent'"
            @click="setTargetScope('container')"
            title="仅管理当前容器自身"
          >当前容器</button>
        </div>
        <span v-if="effectiveScope === 'container'" class="badge border-action/50 bg-action/10 text-action-soft text-xs whitespace-nowrap shrink-0">当前作用域：容器自身</span>
      </div>

      <!-- 桌面端：完整主机画像与基础设施状态 -->
      <div class="hidden sm:flex flex-wrap items-center justify-between gap-3">
        <!-- 主机与操作系统信息 -->
        <div class="flex items-center gap-3 min-w-0">
          <div class="w-9 h-9 rounded-lg bg-action/10 border border-action/30 flex items-center justify-center text-action-soft shrink-0">
            <AppIcon name="server" :size="18" />
          </div>
          <div class="min-w-0">
            <div class="flex flex-wrap items-center gap-2">
              <span class="font-display font-semibold text-fg-primary text-sm tracking-wide">{{ loading && !env.hostname ? '环境探测中…' : (env.hostname || 'LocalHost') }}</span>
              <span v-if="!loading && env.operatingSystem" class="badge border-action/40 text-action-soft text-xs">{{ env.operatingSystem }} ({{ env.is64Bit ? '64-bit' : '32-bit' }})</span>
              <span v-if="env.isDockerContainer" class="badge" :class="env.isPrivilegedContainer ? 'border-success/40 text-success' : 'border-warning/40 text-warning'">
                {{ env.isPrivilegedContainer ? 'Docker 特权容器 (PID1穿透)' : 'Docker 普通容器' }}
              </span>
              <span v-else class="badge border-line-strong/60 text-fg-secondary">物理裸机/虚机</span>
            </div>
            <div class="text-xs text-fg-secondary mt-0.5 truncate max-w-[28rem]" :class="loading && !env.hostname ? 'animate-pulse' : ''" :title="env.platform || env.kernelVersion">
              <template v-if="loading && !env.hostname">正在采集主机与运行时能力…</template>
              <template v-else-if="effectiveScope === 'container'">内核: {{ env.kernelVersion || '未知' }} · 容器自身视图</template>
              <template v-else>内核: {{ env.kernelVersion || '未知' }} · 协议栈: {{ env.networkStack || '标准网络' }}</template>
            </div>
          </div>
        </div>

        <!-- 关键基础设施状态徽标与刷新按钮 -->
        <div class="flex flex-wrap items-center gap-2 ml-auto">
          <!-- 容器/宿主作用域分段切换（仅容器环境展示） -->
          <div v-if="env.isDockerContainer" class="flex items-center bg-surface-1/80 border border-line-strong/60 rounded-lg p-0.5 text-xs" role="group" aria-label="服务管理目标作用域">
            <button
              type="button"
              class="px-2 py-1 rounded-md transition-colors font-medium whitespace-nowrap"
              :class="effectiveScope === 'host' ? 'bg-warning/20 text-warning border border-warning/40' : 'text-fg-secondary hover:text-fg-primary border border-transparent'"
              @click="setTargetScope('host')"
              title="管理宿主机系统能力"
            >宿主主机</button>
            <button
              type="button"
              class="px-2 py-1 rounded-md transition-colors font-medium whitespace-nowrap"
              :class="effectiveScope === 'container' ? 'bg-action/20 text-action-soft border border-action/40' : 'text-fg-secondary hover:text-fg-primary border border-transparent'"
              @click="setTargetScope('container')"
              title="仅管理当前容器自身"
            >当前容器</button>
          </div>
          <span v-if="env.isDockerContainer && effectiveScope === 'container'" class="badge border-action/50 bg-action/10 text-action-soft text-xs whitespace-nowrap">当前作用域：容器自身</span>

          <!-- Systemd 状态（宿主作用域） -->
          <span v-if="effectiveScope !== 'container'" class="badge py-1 px-2" :class="env.hasSystemd ? 'border-success/30 bg-success/10 text-success' : 'border-line-strong bg-surface-1 text-fg-muted'">
            <AppIcon name="settings" :size="12" /> Systemd {{ env.systemdPierced ? '(宿主穿透)' : (env.hasSystemd ? '(原生)' : '(不可用)') }}
          </span>

          <!-- Docker Daemon 状态（宿主作用域） -->
          <span v-if="effectiveScope !== 'container'" class="badge py-1 px-2" :class="env.hasDockerSocket ? 'border-action/30 bg-action/10 text-action-soft' : 'border-line-strong bg-surface-1 text-fg-muted'">
            <AppIcon name="box" :size="12" /> Docker {{ env.hasDockerSocket ? '在线' : '未挂载' }}
          </span>

          <!-- 刷新按钮 -->
          <button
            type="button"
            class="btn btn-xs hover:border-action/40"
            :disabled="loading"
            @click="onRefresh()"
            title="重新探测环境"
          >
            <AppIcon name="refresh" :size="14" /> 刷新环境
          </button>
        </div>
      </div>

      <!-- Docker 容器普通模式引导提示（未挂载特权或 Socket） -->
      <div v-if="effectiveScope !== 'container' && env.isDockerContainer && (!env.isPrivilegedContainer || !env.hasDockerSocket)" class="bg-warning/10 border border-warning/30 rounded p-2.5 text-xs text-warning flex items-start gap-2">
        <AppIcon class="text-base shrink-0" name="bulb" :size="16" />
        <div class="space-y-1">
          <div class="font-medium text-warning">宿主穿透提示：</div>
          <div v-if="!env.hasDockerSocket">
            • 若需在容器内管理宿主机 Docker，请在启动时挂载 Unix Socket:
            <code class="px-1 py-0.5 rounded bg-surface-sunken font-mono text-xs text-action-soft">-v /var/run/docker.sock:/var/run/docker.sock</code>
          </div>
          <div v-if="!env.isPrivilegedContainer">
            • 若需在容器内透明管理宿主机 systemctl 服务，请开启特权并共享 PID 命名空间:
            <code class="px-1 py-0.5 rounded bg-surface-sunken font-mono text-xs text-action-soft">--privileged --pid=host</code>
          </div>
        </div>
      </div>
    </div>
  `,
});
