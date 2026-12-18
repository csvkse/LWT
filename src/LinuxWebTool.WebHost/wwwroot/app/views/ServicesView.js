import { computed, defineComponent, onActivated, onMounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { http } from '../api/client.js';
import { API } from '../config.js';
import { toast } from '../store/toast.js';

import EnvironmentBanner from '../components/services/EnvironmentBanner.js';
import SystemdSubmodule from '../components/services/SystemdSubmodule.js';
import DockerSubmodule from '../components/services/DockerSubmodule.js';
import SshSubmodule from '../components/services/SshSubmodule.js';
import SambaSubmodule from '../components/services/SambaSubmodule.js';
import NetworkFirewallSubmodule from '../components/services/NetworkFirewallSubmodule.js';
import HostKernelSubmodule from '../components/services/HostKernelSubmodule.js';
import ProcessManagerSubmodule from '../components/services/ProcessManagerSubmodule.js';
import MemoryCpuSubmodule from '../components/services/MemoryCpuSubmodule.js';
import GlobalProxySubmodule from '../components/services/GlobalProxySubmodule.js';
import DiskManagementSubmodule from '../components/services/DiskManagementSubmodule.js';
import PackageManagerSubmodule from '../components/services/PackageManagerSubmodule.js';
import AppIcon from '../components/AppIcon.js';

// 子模块元数据定义清单
const MODULE_CATALOG = [
  {
    group: '基础运行引擎',
    items: [
      { id: 'docker', name: 'Docker 容器服务', icon: 'box', desc: '容器生命周期、日志与本地镜像' },
      { id: 'systemd', name: 'Systemd 系统服务', icon: 'settings', desc: '系统服务单元控制与 journalctl 日志' },
    ],
  },
  {
    group: '主机与内核运维',
    items: [
      { id: 'host', name: '主机与内核', icon: 'server', desc: '主机名、时区与常用 sysctl 内核参数受控调优' },
      { id: 'process', name: '进程管理', icon: 'activity', desc: '实时进程搜索排序、详情抽屉、信号与优先级管控' },
      { id: 'memory-cpu', name: '内存 / Swap / CPU', icon: 'cpu', desc: '内存与 Swap 状态、Swapfile 管理、swappiness 与 CPU 调频' },
      { id: 'disk', name: '磁盘与分区', icon: 'disk', desc: '块设备拓扑、SMART 健康体检与安全挂载/卸载' },
      { id: 'packages', name: '系统软件管理', icon: 'package', desc: '宿主机软件包管理：搜索、升级、安装与卸载（L2/L3 确认）' },
    ],
  },
  {
    group: '系统与网络服务',
    items: [
      { id: 'ssh', name: 'OpenSSH 服务配置', icon: 'lock', desc: 'sshd 安全配置与 authorized_keys 维护' },
      { id: 'samba', name: 'Samba 共享管理', icon: 'folder', desc: 'smb.conf 局域网文件夹共享与权限' },
      { id: 'network', name: '网络网卡与防火墙', icon: 'globe', desc: 'IP 拓扑、DNS 与 UFW 端口规则放行' },
      { id: 'proxy', name: '全局代理', icon: 'link', desc: '系统/Docker/APT 分层代理配置与连通性测试' },
    ],
  },
];

const HOST_ONLY_MODULE_IDS = new Set(['docker', 'systemd', 'disk', 'ssh', 'samba']);

function normalizeScope(raw) {
  return raw === 'container' ? 'container' : 'host';
}

export default defineComponent({
  name: 'ServicesView',
  components: { AppIcon,
    EnvironmentBanner,
    SystemdSubmodule,
    DockerSubmodule,
    SshSubmodule,
    SambaSubmodule,
    NetworkFirewallSubmodule,
    HostKernelSubmodule,
    ProcessManagerSubmodule,
    MemoryCpuSubmodule,
    GlobalProxySubmodule,
    DiskManagementSubmodule,
    PackageManagerSubmodule, },
  setup() {
    const route = useRoute();
    const router = useRouter();

    const envLoading = ref(true);
    const envInfo = ref({});
    const activeModuleId = ref('docker');
    const targetScope = ref(normalizeScope(route.query?.scope));

    const visibleModuleCatalog = computed(() => {
      if (targetScope.value !== 'container') return MODULE_CATALOG;
      return MODULE_CATALOG
        .map((g) => ({
          ...g,
          items: g.items.filter((item) => !HOST_ONLY_MODULE_IDS.has(item.id)),
        }))
        .filter((g) => g.items.length > 0);
    });

    // 扁平化列表用于移动端胶囊导航与快速查找
    const allModules = computed(() => {
      const res = [];
      for (const g of visibleModuleCatalog.value) {
        for (const item of g.items) {
          res.push(item);
        }
      }
      return res;
    });

    const activeModuleMeta = computed(() => {
      return allModules.value.find(m => m.id === activeModuleId.value) || allModules.value[0];
    });

    function ensureVisibleModule(scope = targetScope.value) {
      if (scope === 'container' && HOST_ONLY_MODULE_IDS.has(activeModuleId.value)) {
        activeModuleId.value = 'host';
      }
    }

    async function loadEnvironment(scopeOverride) {
      envLoading.value = true;
      const scope = normalizeScope(scopeOverride ?? targetScope.value);
      try {
        const res = await http(API.services.environment, { params: { scope } });
        if (res.ok && res.data) {
          envInfo.value = res.data;
          // 环境自适应默认模块激活：如果是纯 Linux 且没有 Docker，默认切到 systemd
          if (scope === 'host' && res.data.operatingSystem === 'Linux' && !res.data.hasDockerSocket && res.data.hasSystemd) {
            if (!route.query.module) {
              activeModuleId.value = 'systemd';
            }
          }
        }
      } catch (err) {
        toast.error('探测系统环境失败: ' + err.message);
      } finally {
        envLoading.value = false;
      }
    }

    function selectModule(moduleId) {
      activeModuleId.value = moduleId;
      router.replace({ path: '/services', query: { ...(route.query || {}), module: moduleId, scope: targetScope.value } });
    }

    function setTargetScope(next) {
      const scope = normalizeScope(next);
      const changed = scope !== targetScope.value;
      targetScope.value = scope;
      ensureVisibleModule(scope);
      router.replace({
        path: '/services',
        query: { ...(route.query || {}), module: activeModuleId.value, scope },
      });
      if (changed) loadEnvironment(scope);
    }

    watch(
      () => route.query?.module,
      (newMod) => {
        if (typeof newMod === 'string' && newMod) {
          activeModuleId.value = newMod;
          ensureVisibleModule(targetScope.value);
        }
      },
      { immediate: true }
    );

    let mountedOnce = false;
    watch(
      () => route.query?.scope,
      (newScope) => {
        const normalized = normalizeScope(newScope);
        const changed = normalized !== targetScope.value;
        targetScope.value = normalized;
        ensureVisibleModule(targetScope.value);
        if (mountedOnce && changed) loadEnvironment(normalized);
      },
      { immediate: true }
    );

    onMounted(() => {
      mountedOnce = true;
      loadEnvironment();
    });

    // KeepAlive 重新激活时刷新宿主环境画像，避免容器能力/挂载状态陈旧
    onActivated(() => {
      if (mountedOnce && !envLoading.value) loadEnvironment();
    });

    return {
      envLoading,
      envInfo,
      activeModuleId,
      activeModuleMeta,
      targetScope,
      moduleCatalog: visibleModuleCatalog,
      allModules,
      loadEnvironment,
      selectModule,
      setTargetScope,
    };
  },
  template: `
    <div class="space-y-4">
      <!-- 宿主全景环境画像栏 -->
      <EnvironmentBanner
        :env="envInfo"
        :loading="envLoading"
        :target-scope="targetScope"
        @update:target-scope="setTargetScope"
        @refresh="loadEnvironment()"
      />

      <!-- 服务中枢主交互区 (桌面端分栏，移动端平铺) -->
      <div class="flex flex-col lg:flex-row gap-4 items-start">
        <!-- 左侧二级子模块导航栏 (桌面端) -->
        <div class="hidden lg:flex flex-col gap-3 w-64 shrink-0 panel p-3">
          <div class="font-display font-semibold text-xs text-fg-secondary uppercase tracking-wider pb-1 border-b border-line-subtle/50">
            服务中枢模块导航
          </div>

          <div v-for="grp in moduleCatalog" :key="grp.group" class="space-y-1">
            <div class="text-xs font-medium text-fg-muted px-2 pt-1">{{ grp.group }}</div>
            <button
              v-for="item in grp.items"
              :key="item.id"
              type="button"
              class="w-full text-left px-2.5 py-2 rounded text-xs flex items-center justify-between transition-colors group"
              :class="activeModuleId === item.id ? 'bg-action/15 border border-action/40 text-action-soft font-medium' : 'text-fg-secondary hover:bg-surface-2/60 hover:text-fg-primary'"
              @click="selectModule(item.id)"
            >
              <div class="flex items-center gap-2 min-w-0">
                <AppIcon :name="item.icon" :size="14" class="shrink-0" />
                <span class="truncate">{{ item.name }}</span>
              </div>
              <span v-if="activeModuleId === item.id" class="w-1.5 h-1.5 rounded-full bg-action shrink-0"></span>
            </button>
          </div>
        </div>

        <!-- 移动端顶部水平滚动胶囊菜单 -->
        <div class="lg:hidden flex items-center gap-1.5 overflow-x-auto no-scrollbar w-full pb-1 min-w-0">
          <button
            v-for="item in allModules"
            :key="item.id"
            type="button"
            class="badge text-xs py-1.5 px-3 whitespace-nowrap shrink-0 transition-colors"
            :class="activeModuleId === item.id ? 'border-action-hover bg-action/20 text-action-soft font-medium' : 'border-line-strong bg-surface-1/60 text-fg-secondary'"
            @click="selectModule(item.id)"
          >
            <AppIcon :name="item.icon" :size="12" /> {{ item.name }}
          </button>
        </div>

        <!-- 右侧子模块工作视窗 (Canvas) -->
        <div class="flex-1 w-full min-w-0">
          <!-- 子模块头部标题与描述 -->
          <div class="flex items-center justify-between gap-2 mb-3 min-w-0">
            <div class="flex items-center gap-2 min-w-0">
              <AppIcon :name="activeModuleMeta.icon" :size="22" />
              <div class="min-w-0">
                <h2 class="font-display font-semibold text-fg-primary text-sm tracking-wide">
                  {{ activeModuleMeta.name }}
                </h2>
                <div class="text-xs text-fg-secondary break-words">
                  {{ activeModuleMeta.desc }}
                </div>
              </div>
            </div>
          </div>

          <!-- 动态装配各子模块组件 -->
          <DockerSubmodule
            v-if="activeModuleId === 'docker'"
            :env="envInfo"
            :target-scope="targetScope"
          />

          <SystemdSubmodule
            v-else-if="activeModuleId === 'systemd'"
            :env="envInfo"
            :target-scope="targetScope"
          />

          <SshSubmodule
            v-else-if="activeModuleId === 'ssh'"
            :target-scope="targetScope"
          />

          <SambaSubmodule
            v-else-if="activeModuleId === 'samba'"
            :target-scope="targetScope"
          />

          <NetworkFirewallSubmodule
            v-else-if="activeModuleId === 'network'"
            :target-scope="targetScope"
          />

          <HostKernelSubmodule
            v-else-if="activeModuleId === 'host'"
            :target-scope="targetScope"
            @host-updated="loadEnvironment()"
          />

          <ProcessManagerSubmodule
            v-else-if="activeModuleId === 'process'"
            :target-scope="targetScope"
          />

          <MemoryCpuSubmodule
            v-else-if="activeModuleId === 'memory-cpu'"
            :target-scope="targetScope"
          />

          <GlobalProxySubmodule
            v-else-if="activeModuleId === 'proxy'"
            :target-scope="targetScope"
          />

          <DiskManagementSubmodule
            v-else-if="activeModuleId === 'disk'"
            :target-scope="targetScope"
          />

          <PackageManagerSubmodule
            v-else-if="activeModuleId === 'packages'"
            :target-scope="targetScope"
          />
        </div>
      </div>
    </div>
  `,
});
