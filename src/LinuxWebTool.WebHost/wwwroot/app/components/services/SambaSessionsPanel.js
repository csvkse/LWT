import { defineComponent } from 'vue';
import AppIcon from '../AppIcon.js';

export default defineComponent({
  name: 'SambaSessionsPanel',
  components: { AppIcon },
  props: {
    sessions: { type: Array, default: () => [] },
    loading: { type: Boolean, default: false },
  },
  emits: ['refresh'],
  setup() {
    return {};
  },
  template: `
    <div>
      <div v-if="loading" class="panel p-8 text-center text-fg-muted text-xs">
        正在读取局域网 SMB 活跃会话与连接状态 (smbstatus)...
      </div>
      <div v-else-if="sessions.length === 0" class="panel p-8 text-center text-fg-muted text-xs">
        当前暂无局域网客户端正在连接 Samba 共享 (smbstatus 监测正常)。
      </div>
      <template v-else>
      <div class="hidden md:block panel overflow-x-auto list-viewport">
        <table class="data-table min-w-[48rem]">
          <thead>
            <tr>
              <th>服务 PID</th>
              <th>认证用户</th>
              <th>客户端机器 / IP</th>
              <th>挂载共享</th>
              <th>SMB 协议版本</th>
              <th>连接建立时间</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="s in sessions" :key="s.pid + '_' + s.shareName">
              <td class="font-mono text-xs text-fg-secondary">
                #{{ s.pid }}
              </td>
              <td class="font-semibold text-xs text-action-soft">
                <AppIcon name="users" :size="12" /> {{ s.username }}
              </td>
              <td class="font-mono text-xs text-fg-primary">
                {{ s.clientIp || s.machine || '-' }}
              </td>
              <td>
                <span class="badge border-action/40 text-action-soft text-xs">
                  [{{ s.shareName || 'IPC$' }}]
                </span>
              </td>
              <td>
                <span class="badge text-xs border-success/40 text-success">
                  {{ s.protocolVersion || 'SMB3_11' }}
                </span>
              </td>
              <td class="text-xs text-fg-secondary">
                {{ s.connectedAt || '近期活跃' }}
              </td>
            </tr>
          </tbody>
        </table>
      </div>
      <div class="md:hidden flex flex-col gap-2 list-viewport" data-testid="samba-sessions-mobile-list">
        <div v-for="s in sessions" :key="'m-' + s.pid + '_' + s.shareName" class="panel p-3 flex flex-col gap-1.5 min-w-0">
          <div class="flex items-center justify-between gap-2 min-w-0">
            <span class="font-semibold text-xs text-action-soft truncate min-w-0"><AppIcon name="users" :size="12" /> {{ s.username }}</span>
            <span class="badge text-xs border-success/40 text-success shrink-0">{{ s.protocolVersion || 'SMB3_11' }}</span>
          </div>
          <div class="font-mono text-xs text-fg-primary break-all">{{ s.clientIp || s.machine || '-' }}</div>
          <div class="flex flex-wrap items-center gap-1.5 text-xs text-fg-secondary">
            <span class="badge border-action/40 text-action-soft text-xs">[{{ s.shareName || 'IPC$' }}]</span>
            <span class="font-mono text-fg-muted">#{{ s.pid }}</span>
            <span class="text-fg-muted break-words">{{ s.connectedAt || '近期活跃' }}</span>
          </div>
        </div>
      </div>
      </template>
    </div>
  `,
});
