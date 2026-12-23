import { defineComponent, computed } from 'vue';
import AppIcon from '../AppIcon.js';
import { resolveHostStatus, statusMeta, statusTextForHost } from '../../utils/remoteHostStatus.js';
import { hostTagList } from '../../utils/remoteHostFilters.js';
import { HARDWARE_STATUS_META } from '../../utils/hardwareHealth.js';
import { metricPercent, metricBadgeClass } from '../../utils/remoteMetrics.js';

export default defineComponent({
  name: 'RemoteHostCard',
  components: { AppIcon },
  props: {
    host: { type: Object, required: true },
    latency: { type: Object, default: null },
    testing: { type: Boolean, default: false },
    selected: { type: Boolean, default: false },
    groupName: { type: String, default: '' },
    health: { type: Object, default: null },
  },
  emits: ['terminal', 'exec', 'files', 'monitor', 'edit', 'delete', 'test', 'select', 'copy'],
  setup(props, { emit }) {
    const status = computed(() => resolveHostStatus(props.host, props.latency));
    const meta = computed(() => statusMeta(status.value));
    const statusText = computed(() => statusTextForHost(props.host, props.latency));
    const tags = computed(() => hostTagList(props.host));
    const disabled = computed(() => props.host.enabled === false);
    const healthMeta = computed(() => {
      const overall = props.health?.overall || 'unknown';
      return HARDWARE_STATUS_META[overall] || HARDWARE_STATUS_META.unknown;
    });
    const summary = computed(() => props.health?.summary || null);
    const cpuPercent = computed(() => metricPercent(summary.value?.cpu));
    const memPercent = computed(() => metricPercent(summary.value?.memory));
    const diskPercent = computed(() => metricPercent(summary.value?.maxDisk));
    const handshakeMs = computed(() => {
      const val = props.latency?.handshakeMs ?? props.host?.handshakeMs;
      return typeof val === 'number' ? val : null;
    });

    function onTerminal() { if (!disabled.value) emit('terminal'); }
    function onExec() { if (!disabled.value) emit('exec'); }
    function onFiles() { if (!disabled.value) emit('files'); }
    function onMonitor() { emit('monitor'); }
    function onEdit() { emit('edit'); }
    function onDelete() { emit('delete'); }
    function onTest() { emit('test'); }
    function onSelect() { emit('select'); }
    function onCopy() { emit('copy', props.host.host); }

    return {
      status, meta, statusText, tags, disabled, healthMeta, summary,
      cpuPercent, memPercent, diskPercent, handshakeMs, metricBadgeClass,
      onTerminal, onExec, onFiles, onMonitor, onEdit, onDelete, onTest, onSelect, onCopy,
    };
  },
  template: `
    <div class="panel p-4 flex flex-col justify-between gap-4 border-line-strong/80 hover:border-action/50 transition-colors" :class="{ 'opacity-70': disabled }">
      <div class="flex flex-col gap-2">
        <div class="flex items-center justify-between gap-2">
          <div class="flex items-center gap-2 min-w-0">
            <input
              type="checkbox"
              class="shrink-0"
              :checked="selected"
              :aria-label="'选择主机 ' + host.name"
              @change="onSelect()"
            />
            <span class="w-2.5 h-2.5 rounded-full shrink-0" :class="meta.dotClass"></span>
            <span class="font-semibold text-fg-primary text-sm truncate" :title="host.name">{{ host.name }}</span>
          </div>
          <div class="flex items-center gap-1 shrink-0">
            <span class="badge border-action/40 text-action-soft bg-action/15 text-xs uppercase font-mono">{{ host.protocol }}</span>
            <span class="badge border-line-strong text-fg-secondary text-xs">:{{ host.port }}</span>
          </div>
        </div>
        <div class="flex items-center justify-between text-xs text-fg-secondary bg-surface-1/50 px-2.5 py-1.5 rounded border border-line-subtle">
          <div class="flex items-center gap-1 font-mono text-fg-secondary truncate">
            <span class="text-action">@</span>
            <span>{{ host.username }}</span>
            <span class="text-fg-muted">·</span>
            <span class="truncate">{{ host.host }}</span>
          </div>
          <button class="text-xs text-action hover:text-action-soft ml-2 shrink-0 cursor-pointer" title="复制主机地址" @click="onCopy()">复制</button>
        </div>
        <div class="flex flex-wrap items-center gap-1.5 text-xs">
          <span class="badge" :class="meta.badgeClass">
            <span class="w-1.5 h-1.5 rounded-full" :class="meta.dotClass"></span>
            {{ meta.label }}
          </span>
          <span v-if="status === 'online'" class="badge border-success/40 text-success bg-success/10" title="网络延迟 (TCP RTT)">
            <AppIcon name="zap" :size="12" /> {{ statusText }}
          </span>
          <span v-if="status === 'online' && handshakeMs != null" class="badge border-line-strong text-fg-secondary bg-surface-1" title="SSH 握手与认证耗时">
            SSH {{ handshakeMs }} ms
          </span>
          <span v-else-if="latency && latency.error" class="badge border-danger/40 text-danger bg-danger/10 truncate max-w-[140px]" :title="latency.error">
            <AppIcon name="alert" :size="12" /> {{ statusText }}
          </span>
          <span v-if="groupName" class="badge border-info/40 text-info bg-info/10">{{ groupName }}</span>
          <span class="badge border-line-strong text-fg-secondary">
            <AppIcon :name="host.authType === 'PrivateKey' ? 'key' : 'lock'" :size="12" />
            {{ host.authType === 'PrivateKey' ? '密钥认证' : '密码认证' }}
          </span>
          <span v-if="host.hostKeyFingerprint" class="badge border-info/40 text-info bg-info/10 font-mono" :title="host.hostKeyFingerprint">
            <AppIcon name="check" :size="12" /> 指纹已存
          </span>
          <span v-if="host.enabled === false" class="badge border-line-strong text-fg-muted bg-surface-1">已停用</span>
          <span v-for="tag in tags" :key="tag" class="badge border-action/40 text-action">#{{ tag }}</span>
        </div>
        <div v-if="healthMeta && health && health.overall !== 'unknown'" class="flex items-center gap-1.5 text-xs overflow-x-auto no-scrollbar whitespace-nowrap">
          <span class="badge shrink-0" :class="healthMeta.badgeClass">健康: {{ healthMeta.label }}</span>
          <span v-if="health.stale" class="badge shrink-0 border-line-strong text-fg-muted">数据过期</span>
          <span v-if="cpuPercent != null" class="badge shrink-0 border-line-subtle" :class="metricBadgeClass(cpuPercent)">CPU {{ cpuPercent }}%</span>
          <span v-if="memPercent != null" class="badge shrink-0 border-line-subtle" :class="metricBadgeClass(memPercent)">内存 {{ memPercent }}%</span>
          <span v-if="diskPercent != null" class="badge shrink-0 border-line-subtle" :class="metricBadgeClass(diskPercent)">磁盘 {{ diskPercent }}%</span>
        </div>
        <p v-if="host.remark" class="text-xs text-fg-secondary line-clamp-2 mt-0.5">{{ host.remark }}</p>
      </div>
      <div class="flex flex-col gap-2 pt-2 border-t border-line-subtle/80">
        <div class="grid grid-cols-4 gap-1.5">
          <button class="btn btn-secondary btn-xs flex items-center justify-center gap-1 border-action/40 hover:bg-action/15 text-action-soft" :disabled="disabled" title="开启交互式 Web 终端" @click="onTerminal()">
            <AppIcon name="terminal" :size="14" /><span>终端</span>
          </button>
          <button class="btn btn-secondary btn-xs flex items-center justify-center gap-1 hover:text-fg-primary" :disabled="disabled" title="非交互式远程运行 Shell 指令" @click="onExec()">
            <AppIcon name="zap" :size="14" /><span>指令</span>
          </button>
          <button class="btn btn-secondary btn-xs flex items-center justify-center gap-1 hover:text-fg-primary" :disabled="disabled" title="浏览 SFTP 远程文件系统" @click="onFiles()">
            <AppIcon name="folder" :size="14" /><span>文件</span>
          </button>
          <button class="btn btn-secondary btn-xs flex items-center justify-center gap-1 hover:text-fg-primary" title="查看主机硬件监控" @click="onMonitor()">
            <AppIcon name="activity" :size="14" /><span>监控</span>
          </button>
        </div>
        <div class="card-actions">
          <button class="btn btn-xs hit-target inline-flex items-center gap-1" :disabled="testing" @click="onTest()">
            <span v-if="testing" class="animate-spin text-action"><AppIcon name="refresh" :size="14" /></span>
            <span v-else><AppIcon name="zap" :size="14" /></span>
            <span>测试连接</span>
          </button>
          <button class="btn btn-xs hit-target" @click="onEdit()">编辑</button>
          <button class="btn btn-xs hit-target btn-danger" @click="onDelete()">删除</button>
        </div>
      </div>
    </div>
  `,
});
