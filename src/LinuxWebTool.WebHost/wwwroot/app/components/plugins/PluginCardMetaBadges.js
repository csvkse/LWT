import { computed, defineComponent } from 'vue';
import AppIcon from '../AppIcon.js';

export default defineComponent({
  name: 'PluginCardMetaBadges',
  components: { AppIcon },
  props: {
    plugin: {
      type: Object,
      required: true,
    },
  },
  setup(props) {
    // 生命周期 Lifecycle
    const lifecycleMeta = computed(() => {
      const build = props.plugin.manifest?.build;
      const strategy = build?.strategy || (build?.buildCommand ? 'SourceCompiled' : null);
      if (strategy === 'SourceCompiled' || build?.buildCommand) {
        return {
          label: '源码构建',
          icon: 'wrench',
          badgeClass: 'bg-accent/10 border-accent/30 text-accent-soft',
          title: '支持热重载与在线源码构建',
        };
      }
      if (strategy === 'Precompiled' || props.plugin.manifest?.entry?.endsWith('.so') || props.plugin.manifest?.entry?.endsWith('.wasm')) {
        return {
          label: '预编译',
          icon: 'package',
          badgeClass: 'bg-info/10 border-info/30 text-info',
          title: '预构建 Native ELF / Wasm 二进制模块',
        };
      }
      return {
        label: '解释执行',
        icon: 'zap',
        badgeClass: 'bg-success/10 border-success/30 text-success',
        title: '脚本解释执行模式',
      };
    });

    // 协议 Protocol
    const protocolMeta = computed(() => {
      const iface = props.plugin.manifest?.interface;
      const proto = iface?.protocol || (props.plugin.profile === 3 ? 'WasmAbi' : (props.plugin.manifest?.network?.port ? 'Http' : 'Cli'));
      switch (proto) {
        case 'Http':
        case 'HTTP':
          return {
            label: 'HTTP',
            icon: 'globe',
            badgeClass: 'bg-action/10 border-action/30 text-action-soft',
            detail: props.plugin.allocatedPort ? `:${props.plugin.allocatedPort}` : '',
          };
        case 'Uds':
        case 'UDS':
          return {
            label: 'UDS',
            icon: 'plug',
            badgeClass: 'bg-warning/10 border-warning/30 text-warning',
            detail: 'IPC',
          };
        case 'WasmAbi':
          return {
            label: 'WasmAbi',
            icon: 'zap',
            badgeClass: 'bg-accent/10 border-accent/30 text-accent-soft',
            detail: 'In-Proc',
          };
        case 'Cli':
        default:
          return {
            label: 'CLI',
            icon: 'terminal',
            badgeClass: 'bg-surface-2 border-line-strong text-fg-secondary',
            detail: '',
          };
      }
    });

    const isServiceOrFunction = computed(() => props.plugin.profile === 0 || props.plugin.profile === 2 || props.plugin.profile === 3);

    return {
      lifecycleMeta,
      protocolMeta,
      isServiceOrFunction,
    };
  },
  template: `
    <div class="flex items-center gap-1.5 flex-wrap">
      <!-- 生命周期徽标 -->
      <span
        class="text-xs px-1.5 py-0.5 rounded border flex items-center gap-1 shrink-0 select-none font-mono"
        :class="lifecycleMeta.badgeClass"
        :title="lifecycleMeta.title"
      >
        <AppIcon :name="lifecycleMeta.icon" :size="12" />
        <span>{{ lifecycleMeta.label }}</span>
      </span>

      <!-- 接入协议徽标 -->
      <span
        class="text-xs px-1.5 py-0.5 rounded border flex items-center gap-1 shrink-0 select-none font-mono"
        :class="protocolMeta.badgeClass"
        :title="'接入协议: ' + protocolMeta.label"
      >
        <AppIcon :name="protocolMeta.icon" :size="12" />
        <span>{{ protocolMeta.label }}</span>
        <span v-if="protocolMeta.detail" class="opacity-80">{{ protocolMeta.detail }}</span>
      </span>
    </div>
  `,
});
