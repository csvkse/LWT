import { computed, defineComponent, onActivated, onMounted, reactive, ref } from 'vue';
import { http } from '../api/client.js';
import { API } from '../config.js';
import { toast } from '../store/toast.js';
import { formatTime } from '../utils/format.js';
import AppIcon from '../components/AppIcon.js';
import EmptyState from '../components/EmptyState.js';

export default defineComponent({
  name: 'GatewayView',
  components: { AppIcon, EmptyState },
  setup() {
    const currentTab = ref('websites'); // websites | routes | clusters | tcp
    const loading = ref(true);
    const showMobileTools = ref(false);
    const currentTabLabel = computed(() => ({ websites: '网站代理', routes: 'L7 路由', clusters: '上游集群', tcp: '端口转发' }[currentTab.value] || '网站代理'));

    // 网站代理
    const websites = ref([]);
    const showWebsiteModal = ref(false);
    const isEditWebsite = ref(false);
    const currentWebsiteId = ref(null);
    const websiteForm = reactive({
      name: '',
      alias: '',
      targetUrl: '',
      rewriteBody: true,
      rewriteCookie: true,
      isEnabled: true,
      authType: 'None',
      authUsername: '',
      authPassword: '',
    });

    // L7 路由
    const routes = ref([]);
    const showRouteModal = ref(false);
    const isEditRoute = ref(false);
    const currentRouteId = ref(null);
    const routeForm = reactive({
      routeId: '',
      clusterId: '',
      matchPath: '',
      matchHosts: '',
      orderNum: 0,
      isEnabled: true,
      metadata: '',
    });

    // L7 集群
    const clusters = ref([]);
    const showClusterModal = ref(false);
    const isEditCluster = ref(false);
    const currentClusterId = ref(null);
    const clusterForm = reactive({
      clusterId: '',
      loadBalancingPolicy: 'RoundRobin',
      destinations: '[{"Address":"http://127.0.0.1:8080"}]',
    });

    // L4 端口转发
    const tcpRoutes = ref([]);
    const showTcpModal = ref(false);
    const isEditTcp = ref(false);
    const currentTcpId = ref(null);
    const testingTarget = ref(false);
    const targetTestResult = ref(null);
    const tcpForm = reactive({
      name: '',
      protocol: 'TCP',
      listenPort: 10000,
      forwardHost: '127.0.0.1',
      forwardPort: 80,
      isEnabled: true,
    });

    async function loadWebsites() {
      const res = await http(API.gateway.websites, { method: 'GET' });
      if (res.ok) websites.value = res.data || [];
    }

    async function loadRoutes() {
      const res = await http(API.gateway.routes, { method: 'GET' });
      if (res.ok) routes.value = res.data || [];
    }

    async function loadClusters() {
      const res = await http(API.gateway.clusters, { method: 'GET' });
      if (res.ok) clusters.value = res.data || [];
    }

    async function loadTcpRoutes() {
      const res = await http(API.gateway.tcpRoutes, { method: 'GET' });
      if (res.ok) tcpRoutes.value = res.data || [];
    }

    async function loadCurrent() {
      loading.value = true;
      try {
        if (currentTab.value === 'websites') await loadWebsites();
        else if (currentTab.value === 'routes') { await loadRoutes(); await loadClusters(); }
        else if (currentTab.value === 'clusters') await loadClusters();
        else if (currentTab.value === 'tcp') await loadTcpRoutes();
      } finally {
        loading.value = false;
      }
    }

    // === 网站代理操作 ===
    function buildShortLink(w) {
      const alias = w.alias || (w.name ? w.name.trim().toLowerCase() : '');
      return alias ? `${window.location.origin}/s/${alias}/` : '';
    }

    function openCreateWebsite() {
      isEditWebsite.value = false;
      currentWebsiteId.value = null;
      Object.assign(websiteForm, {
        name: '',
        alias: '',
        targetUrl: 'http://192.168.1.1:80',
        rewriteBody: true,
        rewriteCookie: true,
        isEnabled: true,
        authType: 'None',
        authUsername: '',
        authPassword: '',
      });
      showWebsiteModal.value = true;
    }

    function openEditWebsite(w) {
      isEditWebsite.value = true;
      currentWebsiteId.value = w.id;
      let u = '', p = '';
      if (w.authSecret && w.authSecret.includes(':')) {
        const parts = w.authSecret.split(':');
        u = parts[0];
        p = parts.slice(1).join(':');
      }
      Object.assign(websiteForm, {
        name: w.name,
        alias: w.alias || '',
        targetUrl: w.targetUrl,
        rewriteBody: w.rewriteBody,
        rewriteCookie: w.rewriteCookie,
        isEnabled: w.isEnabled,
        authType: w.authType || 'None',
        authUsername: u,
        authPassword: p,
      });
      showWebsiteModal.value = true;
    }

    async function saveWebsite() {
      if (!websiteForm.name.trim()) return toast.error('请输入站点名称');
      if (!websiteForm.targetUrl.trim()) return toast.error('请输入目标地址');

      let cleanTarget = websiteForm.targetUrl.trim();
      if (!/^https?:\/\//i.test(cleanTarget)) {
        cleanTarget = 'http://' + cleanTarget;
      }

      let secret = null;
      if (websiteForm.authType === 'Basic') {
        const u = websiteForm.authUsername.trim();
        const p = websiteForm.authPassword.trim();
        if (!u || !p) return toast.error('Basic Auth 请输入用户名和密码');
        secret = `${u}:${p}`;
      }

      const body = {
        name: websiteForm.name.trim(),
        targetUrl: cleanTarget,
        rewriteBody: websiteForm.rewriteBody,
        rewriteCookie: websiteForm.rewriteCookie,
        isEnabled: websiteForm.isEnabled,
        alias: websiteForm.alias.trim() ? websiteForm.alias.trim().toLowerCase() : null,
        authType: websiteForm.authType,
        authSecret: secret,
      };

      const res = isEditWebsite.value
        ? await http(API.gateway.websiteItem(currentWebsiteId.value), { method: 'PUT', body })
        : await http(API.gateway.websites, { method: 'POST', body });

      if (res.ok) {
        toast.success(isEditWebsite.value ? '网站代理已更新' : '网站代理已添加');
        showWebsiteModal.value = false;
        loadWebsites();
      }
    }

    async function deleteWebsite(w) {
      if (!confirm(`确定删除网站代理 "${w.name}" 吗？`)) return;
      const res = await http(API.gateway.websiteItem(w.id), { method: 'DELETE' });
      if (res.ok) {
        toast.success('已删除');
        loadWebsites();
      }
    }

    // === L7 路由操作 ===
    function openCreateRoute() {
      isEditRoute.value = false;
      currentRouteId.value = null;
      Object.assign(routeForm, {
        routeId: 'route_' + Math.random().toString(36).substring(2, 7),
        clusterId: clusters.value[0]?.clusterId || 'default-cluster',
        matchPath: '/app-proxy/{**catch-all}',
        matchHosts: '',
        orderNum: 100,
        isEnabled: true,
        metadata: '{}',
      });
      showRouteModal.value = true;
    }

    function openEditRoute(r) {
      isEditRoute.value = true;
      currentRouteId.value = r.id;
      Object.assign(routeForm, {
        routeId: r.routeId,
        clusterId: r.clusterId,
        matchPath: r.matchPath,
        matchHosts: r.matchHosts || '',
        orderNum: r.orderNum,
        isEnabled: r.isEnabled,
        metadata: r.metadata || '',
      });
      showRouteModal.value = true;
    }

    async function saveRoute() {
      if (!routeForm.routeId.trim()) return toast.error('请输入路由ID');
      if (!routeForm.clusterId.trim()) return toast.error('请输入集群ID');
      if (!routeForm.matchPath.trim()) return toast.error('请输入匹配路径');

      const body = {
        routeId: routeForm.routeId.trim(),
        clusterId: routeForm.clusterId.trim(),
        matchPath: routeForm.matchPath.trim(),
        matchHosts: routeForm.matchHosts.trim() || null,
        orderNum: Number(routeForm.orderNum) || 0,
        isEnabled: routeForm.isEnabled,
        metadata: routeForm.metadata.trim() || null,
      };

      const res = isEditRoute.value
        ? await http(API.gateway.routeItem(currentRouteId.value), { method: 'PUT', body })
        : await http(API.gateway.routes, { method: 'POST', body });

      if (res.ok) {
        toast.success('路由已保存');
        showRouteModal.value = false;
        loadRoutes();
      }
    }

    async function deleteRoute(r) {
      if (!confirm(`确定删除路由 "${r.routeId}" 吗？`)) return;
      const res = await http(API.gateway.routeItem(r.id), { method: 'DELETE' });
      if (res.ok) {
        toast.success('已删除');
        loadRoutes();
      }
    }

    // === L7 集群操作 ===
    function openCreateCluster() {
      isEditCluster.value = false;
      currentClusterId.value = null;
      Object.assign(clusterForm, {
        clusterId: 'cluster_' + Math.random().toString(36).substring(2, 7),
        loadBalancingPolicy: 'RoundRobin',
        destinations: '[{"Address":"http://192.168.1.100:8080"}]',
      });
      showClusterModal.value = true;
    }

    function openEditCluster(c) {
      isEditCluster.value = true;
      currentClusterId.value = c.id;
      Object.assign(clusterForm, {
        clusterId: c.clusterId,
        loadBalancingPolicy: c.loadBalancingPolicy,
        destinations: c.destinations,
      });
      showClusterModal.value = true;
    }

    async function saveCluster() {
      if (!clusterForm.clusterId.trim()) return toast.error('请输入集群ID');

      const body = {
        clusterId: clusterForm.clusterId.trim(),
        loadBalancingPolicy: clusterForm.loadBalancingPolicy,
        destinations: clusterForm.destinations.trim(),
        healthCheckConfig: null,
      };

      const res = isEditCluster.value
        ? await http(API.gateway.clusterItem(currentClusterId.value), { method: 'PUT', body })
        : await http(API.gateway.clusters, { method: 'POST', body });

      if (res.ok) {
        toast.success('集群已保存');
        showClusterModal.value = false;
        loadClusters();
      }
    }

    async function deleteCluster(c) {
      if (!confirm(`确定删除集群 "${c.clusterId}" 吗？`)) return;
      const res = await http(API.gateway.clusterItem(c.id), { method: 'DELETE' });
      if (res.ok) {
        toast.success('已删除');
        loadClusters();
      }
    }

    // === L4 端口转发操作 ===
    function openCreateTcp() {
      isEditTcp.value = false;
      currentTcpId.value = null;
      testingTarget.value = false;
      targetTestResult.value = null;
      Object.assign(tcpForm, {
        name: '',
        protocol: 'TCP',
        listenPort: 10000,
        forwardHost: '192.168.1.100',
        forwardPort: 80,
        isEnabled: true,
      });
      showTcpModal.value = true;
    }

    function openEditTcp(t) {
      isEditTcp.value = true;
      currentTcpId.value = t.id;
      testingTarget.value = false;
      targetTestResult.value = null;
      Object.assign(tcpForm, {
        name: t.name,
        protocol: t.protocol,
        listenPort: t.listenPort,
        forwardHost: t.forwardHost,
        forwardPort: t.forwardPort,
        isEnabled: t.isEnabled,
      });
      showTcpModal.value = true;
    }

    async function testTargetConnection() {
      if (!tcpForm.forwardHost.trim()) return toast.error('请先输入转发目标主机');
      if (!tcpForm.forwardPort) return toast.error('请先输入目标端口');

      testingTarget.value = true;
      targetTestResult.value = null;
      try {
        const res = await http(API.gateway.testTarget, {
          method: 'POST',
          body: {
            protocol: tcpForm.protocol,
            host: tcpForm.forwardHost.trim(),
            port: Number(tcpForm.forwardPort),
            timeoutMs: 3000,
          },
        });
        if (res.ok && res.data) {
          targetTestResult.value = res.data;
          if (res.data.success) {
            toast.success(`目标连通性正常 (${res.data.latencyMs}ms)`);
          } else {
            toast.error(res.data.message);
          }
        } else {
          toast.error(res.message || '探测失败');
        }
      } catch (err) {
        toast.error('探测请求失败: ' + err.message);
      } finally {
        testingTarget.value = false;
      }
    }

    async function saveTcp() {
      if (!tcpForm.name.trim()) return toast.error('请输入规则名称');
      if (!tcpForm.listenPort || !tcpForm.forwardPort) return toast.error('端口无效');
      if (!tcpForm.forwardHost.trim()) return toast.error('请输入目标地址');

      const isLoopbackSelfConflict = Number(tcpForm.listenPort) === Number(tcpForm.forwardPort) &&
        (tcpForm.forwardHost.trim() === '127.0.0.1' || tcpForm.forwardHost.trim().toLowerCase() === 'localhost' || tcpForm.forwardHost.trim() === '0.0.0.0');
      if (isLoopbackSelfConflict) {
        if (!confirm(`警告：本地监听端口与目标端口相同 (均为 ${tcpForm.listenPort})。\n在 --net=host 模式下，网关与宿主机共享网络协议栈，若目标服务正在本机运行，网关监听同一端口将发生冲突 (Address in use) 导致监听失败。\n\n建议将本地监听端口改为不同端口（例如 ${Number(tcpForm.listenPort) + 1}）。确定仍要保存吗？`)) {
          return;
        }
      }

      const body = {
        name: tcpForm.name.trim(),
        protocol: tcpForm.protocol,
        listenPort: Number(tcpForm.listenPort),
        forwardHost: tcpForm.forwardHost.trim(),
        forwardPort: Number(tcpForm.forwardPort),
        isEnabled: tcpForm.isEnabled,
      };

      const res = isEditTcp.value
        ? await http(API.gateway.tcpRouteItem(currentTcpId.value), { method: 'PUT', body })
        : await http(API.gateway.tcpRoutes, { method: 'POST', body });

      if (res.ok) {
        toast.success('转发规则已保存');
        showTcpModal.value = false;
        loadTcpRoutes();
      }
    }

    async function deleteTcp(t) {
      if (!confirm(`确定删除端口转发规则 "${t.name}" 吗？`)) return;
      const res = await http(API.gateway.tcpRouteItem(t.id), { method: 'DELETE' });
      if (res.ok) {
        toast.success('已删除');
        loadTcpRoutes();
      }
    }

    function buildProxyLink(targetUrl) {
      try {
        const u = new URL(targetUrl.includes('://') ? targetUrl : 'https://' + targetUrl);
        const authority = u.port ? `${u.hostname}:${u.port}` : u.hostname;
        return `${window.location.origin}/proxy/${authority}/`;
      } catch {
        return '#';
      }
    }

    let mountedOnce = false;
    onMounted(() => {
      mountedOnce = true;
      loadCurrent();
    });

    // KeepAlive 重新激活时刷新当前 Tab 数据，避免缓存快照与后端漂移
    onActivated(() => {
      if (mountedOnce && !loading.value) loadCurrent();
    });

    return {
      currentTab,
      loading,
      showMobileTools,
      currentTabLabel,
      websites,
      showWebsiteModal,
      isEditWebsite,
      websiteForm,
      routes,
      showRouteModal,
      isEditRoute,
      routeForm,
      clusters,
      showClusterModal,
      isEditCluster,
      clusterForm,
      tcpRoutes,
      showTcpModal,
      isEditTcp,
      tcpForm,
      loadCurrent,
      openCreateWebsite,
      openEditWebsite,
      saveWebsite,
      deleteWebsite,
      openCreateRoute,
      openEditRoute,
      saveRoute,
      deleteRoute,
      openCreateCluster,
      openEditCluster,
      saveCluster,
      deleteCluster,
      openCreateTcp,
      openEditTcp,
      saveTcp,
      deleteTcp,
      testingTarget,
      targetTestResult,
      testTargetConnection,
      buildProxyLink, buildShortLink,
      formatTime,
    };
  },
  template: `
    <div class="flex flex-col gap-4">
      <!-- 移动端单行工具栏：当前 Tab + 新建 + 切换折叠 -->
      <div class="md:hidden panel mobile-toolbar" data-testid="gateway-mobile-toolbar">
        <span class="flex-1 min-w-0 text-xs font-medium text-fg-primary truncate">{{ currentTabLabel }}</span>
        <button v-if="currentTab === 'websites'" class="btn btn-xs btn-primary hit-target shrink-0 whitespace-nowrap" @click="openCreateWebsite()"><AppIcon name="plus" :size="14" /> 新建</button>
        <button v-else-if="currentTab === 'routes'" class="btn btn-xs btn-primary hit-target shrink-0 whitespace-nowrap" @click="openCreateRoute()"><AppIcon name="plus" :size="14" /> 新建</button>
        <button v-else-if="currentTab === 'clusters'" class="btn btn-xs btn-primary hit-target shrink-0 whitespace-nowrap" @click="openCreateCluster()"><AppIcon name="plus" :size="14" /> 新建</button>
        <button v-else-if="currentTab === 'tcp'" class="btn btn-xs btn-primary hit-target shrink-0 whitespace-nowrap" @click="openCreateTcp()"><AppIcon name="plus" :size="14" /> 新建</button>
        <button type="button" class="btn btn-xs hit-target shrink-0 inline-flex items-center gap-1 whitespace-nowrap" :class="showMobileTools ? '!border-action/50 text-action-soft bg-action/10' : ''" :aria-expanded="showMobileTools ? 'true' : 'false'" aria-controls="gateway-mobile-tabs" @click="showMobileTools = !showMobileTools">
          <AppIcon name="sliders" :size="14" /><span>切换</span>
          <AppIcon :name="showMobileTools ? 'chevron-up' : 'chevron-down'" :size="14" />
        </button>
      </div>
      <div v-if="showMobileTools" id="gateway-mobile-tabs" class="md:hidden panel p-2 flex flex-wrap gap-1.5">
        <button class="btn btn-xs hit-target" :class="currentTab === 'websites' ? 'btn-primary' : ''" @click="currentTab = 'websites'; loadCurrent(); showMobileTools = false">网站代理</button>
        <button class="btn btn-xs hit-target" :class="currentTab === 'routes' ? 'btn-primary' : ''" @click="currentTab = 'routes'; loadCurrent(); showMobileTools = false">L7 路由</button>
        <button class="btn btn-xs hit-target" :class="currentTab === 'clusters' ? 'btn-primary' : ''" @click="currentTab = 'clusters'; loadCurrent(); showMobileTools = false">上游集群</button>
        <button class="btn btn-xs hit-target" :class="currentTab === 'tcp' ? 'btn-primary' : ''" @click="currentTab = 'tcp'; loadCurrent(); showMobileTools = false">端口转发</button>
      </div>
      <div class="hidden md:flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3">
        <div>
          <h1 class="text-xl font-semibold text-fg-primary flex items-center gap-2">
            家庭智能网关
            <span class="badge border-action/40 text-action-soft bg-action/15">借鉴 ProxyYARP</span>
          </h1>
          <p class="text-xs text-fg-secondary mt-1">
            集成微软官方 YARP 2.3 高性能反向代理，支持即席网站代理（含 HTML/CSS 与 Cookie 隔离改写）以及 L4 TCP/UDP 端口转发。
          </p>
        </div>
        <div class="flex items-center gap-2">
          <button v-if="currentTab === 'websites'" class="btn btn-primary" @click="openCreateWebsite()">
            <AppIcon name="plus" :size="14" /><span>登记网站代理</span>
          </button>
          <button v-else-if="currentTab === 'routes'" class="btn btn-primary" @click="openCreateRoute()">
            <AppIcon name="plus" :size="14" /><span>新建 L7 路由</span>
          </button>
          <button v-else-if="currentTab === 'clusters'" class="btn btn-primary" @click="openCreateCluster()">
            <AppIcon name="plus" :size="14" /><span>新建集群</span>
          </button>
          <button v-else-if="currentTab === 'tcp'" class="btn btn-primary" @click="openCreateTcp()">
            <AppIcon name="plus" :size="14" /><span>新建端口转发</span>
          </button>
        </div>
      </div>

      <!-- Tab 切换（桌面端） -->
      <div class="hidden md:flex border-b border-line-strong/60 gap-1 text-xs font-medium">
        <button class="px-3.5 py-2 border-b-2 transition-colors cursor-pointer"
                :class="currentTab === 'websites' ? 'border-action-hover text-action-soft font-semibold' : 'border-transparent text-fg-secondary hover:text-fg-primary'"
                @click="currentTab = 'websites'; loadCurrent()">
          即席网站代理 (Websites)
        </button>
        <button class="px-3.5 py-2 border-b-2 transition-colors cursor-pointer"
                :class="currentTab === 'routes' ? 'border-action-hover text-action-soft font-semibold' : 'border-transparent text-fg-secondary hover:text-fg-primary'"
                @click="currentTab = 'routes'; loadCurrent()">
          L7 反向代理路由 (Routes)
        </button>
        <button class="px-3.5 py-2 border-b-2 transition-colors cursor-pointer"
                :class="currentTab === 'clusters' ? 'border-action-hover text-action-soft font-semibold' : 'border-transparent text-fg-secondary hover:text-fg-primary'"
                @click="currentTab = 'clusters'; loadCurrent()">
          上游集群 (Clusters)
        </button>
        <button class="px-3.5 py-2 border-b-2 transition-colors cursor-pointer"
                :class="currentTab === 'tcp' ? 'border-action-hover text-action-soft font-semibold' : 'border-transparent text-fg-secondary hover:text-fg-primary'"
                @click="currentTab = 'tcp'; loadCurrent()">
          L4 端口转发 (TCP/UDP)
        </button>
      </div>

      <!-- 1. 网站代理列表 -->
      <div v-if="currentTab === 'websites'" class="panel p-4 flex flex-col gap-3">
        <div v-if="loading && websites.length === 0" class="text-sm text-fg-secondary py-8 min-h-[12rem] flex items-center justify-center text-center animate-pulse">加载中...</div>
        <div v-else-if="websites.length === 0" class="w-full">
          <EmptyState
            icon="globe"
            title="暂未登记任何网站代理"
            description="点击右上角登记内网设备 Web 界面（如路由器、NAS、PVE、打印机等）。"
            action-label="登记网站代理"
            @action="openCreateWebsite()"
          />
        </div>
        <div v-else class="hidden md:block overflow-x-auto list-viewport">
          <table class="w-full text-left text-xs border-collapse min-w-[50rem]">
            <thead>
              <tr class="border-b border-line-strong/50 text-fg-secondary font-medium">
                <th class="py-2.5 px-3 whitespace-nowrap">名称与短链</th>
                <th class="py-2.5 px-3 whitespace-nowrap">内网目标地址</th>
                <th class="py-2.5 px-3 whitespace-nowrap">直通入口</th>
                <th class="py-2.5 px-3 whitespace-nowrap">安全与改写策略</th>
                <th class="py-2.5 px-3 whitespace-nowrap">状态</th>
                <th class="py-2.5 px-3 text-right whitespace-nowrap">操作</th>
              </tr>
            </thead>
            <tbody class="divide-y divide-line-subtle/40">
              <tr v-for="w in websites" :key="w.id" class="hover:bg-surface-2/20 transition-colors">
                <td class="py-3 px-3 font-medium text-fg-primary whitespace-nowrap">
                  <div class="flex flex-col">
                    <span>{{ w.name }}</span>
                    <span v-if="w.alias" class="text-xs text-action font-mono">/s/{{ w.alias }}/</span>
                  </div>
                </td>
                <td class="py-3 px-3">
                  <code class="px-1.5 py-0.5 rounded bg-surface-1 border border-line-strong font-mono text-fg-secondary">
                    {{ w.targetUrl }}
                  </code>
                </td>
                <td class="py-3 px-3 max-w-[18rem]">
                  <div class="flex flex-col gap-0.5 min-w-0">
                    <a v-if="buildShortLink(w)" :href="buildShortLink(w)" target="_blank"
                       :title="buildShortLink(w)"
                       class="text-action hover:underline font-mono font-medium inline-flex items-center gap-1 min-w-0 max-w-full">
                      <span class="truncate">{{ buildShortLink(w) }}</span>
                      <span class="shrink-0 text-xs"><AppIcon name="external" :size="16" /></span>
                    </a>
                    <a :href="buildProxyLink(w.targetUrl)" target="_blank"
                       :title="buildProxyLink(w.targetUrl)"
                       class="text-fg-secondary hover:text-fg-secondary font-mono text-xs inline-flex items-center gap-1 min-w-0 max-w-full">
                      <span class="truncate">{{ buildProxyLink(w.targetUrl) }}</span>
                      <span class="shrink-0 text-xs"><AppIcon name="external" :size="16" /></span>
                    </a>
                  </div>
                </td>
                <td class="py-3 px-3 whitespace-nowrap">
                  <div class="flex flex-wrap gap-1">
                    <span v-if="w.authType === 'Basic'" class="badge border-warning/40 text-warning bg-warning/10">Basic认证</span>
                    <span v-else-if="w.authType === 'Gateway'" class="badge border-info/40 text-info bg-info/10">网关保护/ApiKey</span>
                    <span v-else class="badge border-line-strong/60 text-fg-secondary bg-surface-1/40">公开</span>
                    <span v-if="w.rewriteBody" class="badge border-action/40 text-action-soft bg-action/15">HTML改写</span>
                    <span v-if="w.rewriteCookie" class="badge border-accent/40 text-accent bg-accent-surface20">Cookie隔离</span>
                  </div>
                </td>
                <td class="py-3 px-3 whitespace-nowrap">
                  <span class="badge" :class="w.isEnabled ? 'border-success/40 text-success bg-success/10' : 'border-line-strong text-fg-secondary bg-surface-1'">
                    {{ w.isEnabled ? '● 已启用' : '○ 已停用' }}
                  </span>
                </td>
                <td class="py-3 px-3 text-right whitespace-nowrap">
                  <div class="flex items-center justify-end gap-1.5">
                    <a :href="buildProxyLink(w.targetUrl)" target="_blank" class="btn btn-xs btn-primary">访问</a>
                    <button class="btn btn-xs" @click="openEditWebsite(w)">编辑</button>
                    <button class="btn btn-xs btn-danger" @click="deleteWebsite(w)">删除</button>
                  </div>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
        <!-- 移动端网站代理卡片 -->
        <div v-if="websites.length" class="md:hidden flex flex-col gap-2 list-viewport" data-testid="gateway-websites-mobile">
          <div v-for="w in websites" :key="w.id" class="panel p-3 flex flex-col gap-1.5 min-w-0">
            <div class="flex items-start justify-between gap-2 min-w-0">
              <div class="min-w-0 flex-1">
                <div class="font-medium text-fg-primary truncate">{{ w.name }}</div>
                <div v-if="w.alias" class="font-mono text-xs text-action">/s/{{ w.alias }}/</div>
              </div>
              <span class="badge shrink-0" :class="w.isEnabled ? 'border-success/40 text-success bg-success/10' : 'border-line-strong text-fg-secondary bg-surface-1'">{{ w.isEnabled ? '已启用' : '已停用' }}</span>
            </div>
            <code class="text-xs font-mono text-fg-secondary break-all">{{ w.targetUrl }}</code>
            <a v-if="buildShortLink(w)" :href="buildShortLink(w)" target="_blank" class="text-xs text-action break-all">{{ buildShortLink(w) }}</a>
            <div class="card-actions">
              <a :href="buildProxyLink(w.targetUrl)" target="_blank" class="btn btn-xs btn-primary hit-target">访问</a>
              <button class="btn btn-xs hit-target" @click="openEditWebsite(w)">编辑</button>
              <button class="btn btn-xs hit-target btn-danger" @click="deleteWebsite(w)">删除</button>
            </div>
          </div>
        </div>
      </div>

      <!-- 2. L7 路由列表 -->
      <div v-if="currentTab === 'routes'" class="panel p-4 flex flex-col gap-3">
        <div v-if="loading && routes.length === 0" class="text-sm text-fg-secondary py-8 min-h-[12rem] flex items-center justify-center text-center animate-pulse">加载中...</div>
        <div v-else-if="routes.length === 0" class="w-full">
          <EmptyState
            icon="link"
            title="暂无自定义 L7 路由规则"
            description="先创建上游集群，再添加按路径或域名匹配的反向代理路由。"
            action-label="新建 L7 路由"
            @action="openCreateRoute()"
          />
        </div>
        <div v-else class="hidden md:block overflow-x-auto list-viewport">
          <table class="w-full text-left text-xs border-collapse min-w-[54rem]">
            <thead>
              <tr class="border-b border-line-strong/50 text-fg-secondary font-medium">
                <th class="py-2.5 px-3 whitespace-nowrap">路由 ID</th>
                <th class="py-2.5 px-3 whitespace-nowrap">匹配路径</th>
                <th class="py-2.5 px-3 whitespace-nowrap">匹配域名 (Hosts)</th>
                <th class="py-2.5 px-3 whitespace-nowrap">目标集群 ID</th>
                <th class="py-2.5 px-3 whitespace-nowrap">优先级 (Order)</th>
                <th class="py-2.5 px-3 whitespace-nowrap">状态</th>
                <th class="py-2.5 px-3 text-right whitespace-nowrap">操作</th>
              </tr>
            </thead>
            <tbody class="divide-y divide-line-subtle/40">
              <tr v-for="r in routes" :key="r.id" class="hover:bg-surface-2/20 transition-colors">
                <td class="py-3 px-3 font-mono text-action-soft whitespace-nowrap">{{ r.routeId }}</td>
                <td class="py-3 px-3 font-mono text-fg-secondary">{{ r.matchPath }}</td>
                <td class="py-3 px-3 text-fg-secondary">{{ r.matchHosts || '*' }}</td>
                <td class="py-3 px-3 font-mono text-accent-soft whitespace-nowrap">{{ r.clusterId }}</td>
                <td class="py-3 px-3 text-fg-secondary whitespace-nowrap">{{ r.orderNum }}</td>
                <td class="py-3 px-3 whitespace-nowrap">
                  <span class="badge" :class="r.isEnabled ? 'border-success/40 text-success bg-success/10' : 'border-line-strong text-fg-secondary bg-surface-1'">
                    {{ r.isEnabled ? '● 启用' : '○ 停用' }}
                  </span>
                </td>
                <td class="py-3 px-3 text-right whitespace-nowrap">
                  <div class="flex items-center justify-end gap-1.5">
                    <button class="btn btn-xs" @click="openEditRoute(r)">编辑</button>
                    <button class="btn btn-xs btn-danger" @click="deleteRoute(r)">删除</button>
                  </div>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
        <!-- 移动端 L7 路由卡片 -->
        <div v-if="routes.length" class="md:hidden flex flex-col gap-2 list-viewport" data-testid="gateway-routes-mobile">
          <div v-for="r in routes" :key="r.id" class="panel p-3 flex flex-col gap-1.5 min-w-0">
            <div class="flex items-center justify-between gap-2 min-w-0">
              <span class="font-mono text-xs text-action-soft truncate">{{ r.routeId }}</span>
              <span class="badge shrink-0" :class="r.isEnabled ? 'border-success/40 text-success bg-success/10' : 'border-line-strong text-fg-secondary bg-surface-1'">{{ r.isEnabled ? '启用' : '停用' }}</span>
            </div>
            <div class="font-mono text-xs text-fg-secondary break-all">{{ r.matchHosts || '*' }} · {{ r.matchPath }}</div>
            <div class="text-xs text-fg-muted">集群 {{ r.clusterId }} · 优先级 {{ r.orderNum }}</div>
            <div class="card-actions">
              <button class="btn btn-xs hit-target" @click="openEditRoute(r)">编辑</button>
              <button class="btn btn-xs hit-target btn-danger" @click="deleteRoute(r)">删除</button>
            </div>
          </div>
        </div>
      </div>

      <!-- 3. 上游集群列表 -->
      <div v-if="currentTab === 'clusters'" class="panel p-4 flex flex-col gap-3">
        <div v-if="loading && clusters.length === 0" class="text-sm text-fg-secondary py-8 min-h-[12rem] flex items-center justify-center text-center animate-pulse">加载中...</div>
        <div v-else-if="clusters.length === 0" class="w-full">
          <EmptyState
            icon="server"
            title="暂无集群配置"
            description="添加一组上游节点并选择负载均衡策略，供 L7 路由转发使用。"
            action-label="新建集群"
            @action="openCreateCluster()"
          />
        </div>
        <div v-else class="hidden md:block overflow-x-auto list-viewport">
          <table class="w-full text-left text-xs border-collapse min-w-[48rem]">
            <thead>
              <tr class="border-b border-line-strong/50 text-fg-secondary font-medium">
                <th class="py-2.5 px-3 whitespace-nowrap">集群 ID</th>
                <th class="py-2.5 px-3 whitespace-nowrap">负载均衡策略</th>
                <th class="py-2.5 px-3 whitespace-nowrap">目标节点 (Destinations)</th>
                <th class="py-2.5 px-3 whitespace-nowrap">更新时间</th>
                <th class="py-2.5 px-3 text-right whitespace-nowrap">操作</th>
              </tr>
            </thead>
            <tbody class="divide-y divide-line-subtle/40">
              <tr v-for="c in clusters" :key="c.id" class="hover:bg-surface-2/20 transition-colors">
                <td class="py-3 px-3 font-mono text-accent-soft whitespace-nowrap">{{ c.clusterId }}</td>
                <td class="py-3 px-3 text-fg-secondary whitespace-nowrap">{{ c.loadBalancingPolicy }}</td>
                <td class="py-3 px-3 font-mono text-fg-secondary break-all">{{ c.destinations }}</td>
                <td class="py-3 px-3 text-fg-muted whitespace-nowrap">{{ formatTime(c.updateTime) }}</td>
                <td class="py-3 px-3 text-right whitespace-nowrap">
                  <div class="flex items-center justify-end gap-1.5">
                    <button class="btn btn-xs" @click="openEditCluster(c)">编辑</button>
                    <button class="btn btn-xs btn-danger" @click="deleteCluster(c)">删除</button>
                  </div>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
        <!-- 移动端上游集群卡片 -->
        <div v-if="clusters.length" class="md:hidden flex flex-col gap-2 list-viewport" data-testid="gateway-clusters-mobile">
          <div v-for="c in clusters" :key="c.id" class="panel p-3 flex flex-col gap-1.5 min-w-0">
            <div class="flex items-center justify-between gap-2 min-w-0">
              <span class="font-mono text-xs text-accent-soft truncate">{{ c.clusterId }}</span>
              <span class="badge shrink-0">{{ c.loadBalancingPolicy }}</span>
            </div>
            <div class="font-mono text-xs text-fg-secondary break-all">{{ c.destinations }}</div>
            <div class="text-xs text-fg-muted">更新 {{ formatTime(c.updateTime) }}</div>
            <div class="card-actions">
              <button class="btn btn-xs hit-target" @click="openEditCluster(c)">编辑</button>
              <button class="btn btn-xs hit-target btn-danger" @click="deleteCluster(c)">删除</button>
            </div>
          </div>
        </div>
      </div>

      <!-- 4. L4 端口转发列表 -->
      <div v-if="currentTab === 'tcp'" class="panel p-4 flex flex-col gap-3">
        <!-- 容器部署与防火墙放行引导提示（默认折叠为状态条） -->
        <details class="rounded-lg border border-action/40 bg-action/15 px-3 py-2 text-xs text-fg-secondary">
          <summary class="cursor-pointer flex items-center gap-1.5 text-action font-bold">
            <AppIcon name="info" :size="14" /> 容器部署与端口放行排查
            <span class="ml-auto shrink-0 inline-flex items-center gap-1 text-fg-muted font-normal"><span>详情</span><AppIcon name="chevron-down" :size="14" /></span>
          </summary>
          <div class="mt-2 pt-2 border-t border-action/25 space-y-1 text-fg-secondary">
            <div>• <b class="text-fg-primary">宿主网络模式 (--net=host)</b>：流量已直通物理主机。但若宿主机开启了 UFW/iptables，请务必执行 <code class="text-action-soft bg-surface-1 px-1 py-0.5 rounded font-mono">sudo ufw allow &lt;端口&gt;/tcp</code> 放行该端口，否则内核将直接拒连。</div>
            <div>• <b class="text-fg-primary">Docker Desktop / 桥接模式</b>：容器内动态新增的端口无法自动暴露到外部，建议采用 host 模式或在 docker run 中提前指定端口映射。</div>
          </div>
        </details>

        <div v-if="loading && tcpRoutes.length === 0" class="text-sm text-fg-secondary py-8 min-h-[12rem] flex items-center justify-center text-center animate-pulse">加载中...</div>
        <div v-else-if="tcpRoutes.length === 0" class="w-full">
          <EmptyState
            icon="plug"
            title="暂无端口转发规则"
            description="添加 TCP 或 UDP 四层端口转发规则，将本机端口映射到内网服务。"
            action-label="新建端口转发"
            @action="openCreateTcp()"
          />
        </div>
        <div v-else class="hidden md:block overflow-x-auto list-viewport">
          <table class="w-full text-left text-xs border-collapse min-w-[46rem]">
            <thead>
              <tr class="border-b border-line-strong/50 text-fg-secondary font-medium">
                <th class="py-2.5 px-3 whitespace-nowrap">规则名称</th>
                <th class="py-2.5 px-3 whitespace-nowrap">协议</th>
                <th class="py-2.5 px-3 whitespace-nowrap">监听端口</th>
                <th class="py-2.5 px-3 whitespace-nowrap">转发目标</th>
                <th class="py-2.5 px-3 whitespace-nowrap">状态</th>
                <th class="py-2.5 px-3 text-right whitespace-nowrap">操作</th>
              </tr>
            </thead>
            <tbody class="divide-y divide-line-subtle/40">
              <tr v-for="t in tcpRoutes" :key="t.id" class="hover:bg-surface-2/20 transition-colors">
                <td class="py-3 px-3 font-medium text-fg-primary whitespace-nowrap">{{ t.name }}</td>
                <td class="py-3 px-3 whitespace-nowrap">
                  <span class="badge" :class="t.protocol === 'UDP' ? 'border-warning/50 text-warning' : 'border-action/50 text-action-soft'">
                    {{ t.protocol }}
                  </span>
                </td>
                <td class="py-3 px-3 font-mono text-action-soft whitespace-nowrap">
                  :{{ t.listenPort }}
                  <span v-if="t.boundAddress" class="text-xs text-fg-secondary ml-1">({{ t.boundAddress }})</span>
                </td>
                <td class="py-3 px-3 font-mono text-fg-secondary whitespace-nowrap">{{ t.forwardHost }}:{{ t.forwardPort }}</td>
                <td class="py-3 px-3 whitespace-nowrap">
                  <span v-if="!t.isEnabled" class="badge border-line-strong text-fg-secondary bg-surface-1">
                    ○ 已停用
                  </span>
                  <span v-else-if="t.isRunning" class="badge border-success/40 text-success bg-success/10 flex items-center gap-1.5 w-fit">
                    <span class="inline-block w-1.5 h-1.5 rounded-full bg-success animate-pulse"></span>
                    监听中
                    <span v-if="t.activeConnections > 0" class="text-xs text-success font-mono">({{ t.activeConnections }}连接)</span>
                  </span>
                  <span v-else class="badge border-danger/50 text-danger bg-danger/10 cursor-help" :title="t.lastError || '套接字监听未就绪，请检查端口冲突或权限'">
                    ● 监听失败: {{ t.lastError || '未就绪' }}
                  </span>
                </td>
                <td class="py-3 px-3 text-right whitespace-nowrap">
                  <div class="flex items-center justify-end gap-1.5">
                    <button class="btn btn-xs" @click="openEditTcp(t)">编辑</button>
                    <button class="btn btn-xs btn-danger" @click="deleteTcp(t)">删除</button>
                  </div>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
        <!-- 移动端端口转发卡片 -->
        <div v-if="tcpRoutes.length" class="md:hidden flex flex-col gap-2 list-viewport" data-testid="gateway-tcp-mobile">
          <div v-for="t in tcpRoutes" :key="t.id" class="panel p-3 flex flex-col gap-1.5 min-w-0">
            <div class="flex items-center justify-between gap-2 min-w-0">
              <span class="font-medium text-fg-primary truncate">{{ t.name }}</span>
              <span class="badge shrink-0" :class="t.protocol === 'UDP' ? 'border-warning/50 text-warning' : 'border-action/50 text-action-soft'">{{ t.protocol }}</span>
            </div>
            <div class="font-mono text-xs text-action-soft break-all">:{{ t.listenPort }} → {{ t.forwardHost }}:{{ t.forwardPort }}</div>
            <div class="text-xs text-fg-muted">{{ !t.isEnabled ? '已停用' : (t.isRunning ? '监听中' : '监听失败') }}</div>
            <div class="card-actions">
              <button class="btn btn-xs hit-target" @click="openEditTcp(t)">编辑</button>
              <button class="btn btn-xs hit-target btn-danger" @click="deleteTcp(t)">删除</button>
            </div>
          </div>
        </div>
      </div>

      <!-- 模态框：网站代理 -->
      <div v-if="showWebsiteModal" class="fixed inset-0 z-dropdown flex items-center justify-center bg-scrim-strong backdrop-blur-sm p-4" role="dialog" aria-modal="true" aria-label="网关配置">
        <div class="panel w-full max-w-md p-5 flex flex-col gap-4 max-h-[90vh] overflow-y-auto">
          <div class="flex items-center justify-between border-b border-line-strong/60 pb-3">
            <h3 class="font-semibold text-fg-primary text-base">
              {{ isEditWebsite ? '编辑网站代理' : '登记网站代理' }}
            </h3>
            <button class="text-fg-secondary hover:text-fg-primary" @click="showWebsiteModal = false" aria-label="关闭"><AppIcon name="close" :size="16" /></button>
          </div>

          <div class="flex flex-col gap-3 text-xs">
            <div class="grid grid-cols-1 sm:grid-cols-2 gap-2">
              <div>
                <label class="block text-fg-secondary mb-1">站点名称 <span class="text-danger">*</span></label>
                <input v-model="websiteForm.name" class="input" placeholder="例如：CDP / NAS" />
              </div>
              <div>
                <label class="block text-fg-secondary mb-1">短链别名 (Alias)</label>
                <input v-model="websiteForm.alias" class="input font-mono" placeholder="留空默认使用名称小写" />
              </div>
            </div>

            <div>
              <label class="block text-fg-secondary mb-1">内网目标地址 (含端口) <span class="text-danger">*</span></label>
              <input v-model="websiteForm.targetUrl" class="input font-mono" placeholder="http://192.168.1.1:80" />
            </div>

            <div class="pt-1">
              <label class="block text-fg-secondary mb-1">访问安全认证</label>
              <select v-model="websiteForm.authType" class="input">
                <option value="None">公开访问 (无需认证)</option>
                <option value="Basic">HTTP Basic Auth (用户名与密码保护)</option>
                <option value="Gateway">网关安全保护 (支持控制台登录会话或具备网关权限的 API Key)</option>
              </select>
              <span v-if="websiteForm.authType === 'Gateway'" class="text-xs text-info mt-1 block">
                可通过已登录控制台会话访问，或在自动化脚本请求中携带具备「家庭网关与代理」权限的 API Key（支持请求头 X-Api-Key / Bearer，或 URL 参数 ?apiKey=...）
              </span>
            </div>

            <div v-if="websiteForm.authType === 'Basic'" class="grid grid-cols-1 sm:grid-cols-2 gap-2 p-2.5 rounded bg-warning/10 border border-warning/30">
              <div>
                <label class="block text-warning mb-1 text-xs">用户名 <span class="text-danger">*</span></label>
                <input v-model="websiteForm.authUsername" class="input font-mono" placeholder="admin" />
              </div>
              <div>
                <label class="block text-warning mb-1 text-xs">密码 <span class="text-danger">*</span></label>
                <input v-model="websiteForm.authPassword" type="password" class="input font-mono" placeholder="••••••" />
              </div>
            </div>

            <div class="grid grid-cols-1 sm:grid-cols-2 gap-2 pt-2">
              <label class="flex items-center gap-2 p-2 rounded bg-surface-1/60 border border-line-subtle cursor-pointer">
                <input type="checkbox" v-model="websiteForm.rewriteBody" class="accent-action" />
                <span class="text-fg-primary">改写HTML绝对路径</span>
              </label>
              <label class="flex items-center gap-2 p-2 rounded bg-surface-1/60 border border-line-subtle cursor-pointer">
                <input type="checkbox" v-model="websiteForm.rewriteCookie" class="accent-action" />
                <span class="text-fg-primary">隔离Cookie作用域</span>
              </label>
            </div>

            <div>
              <label class="flex items-center gap-2 p-2 rounded bg-surface-1/60 border border-line-subtle cursor-pointer">
                <input type="checkbox" v-model="websiteForm.isEnabled" class="accent-success" />
                <span class="text-fg-primary">立即启用该站点代理</span>
              </label>
            </div>
          </div>

          <div class="flex justify-end gap-2 border-t border-line-strong/60 pt-3">
            <button class="btn" @click="showWebsiteModal = false">取消</button>
            <button class="btn btn-primary" @click="saveWebsite()">保存</button>
          </div>
        </div>
      </div>

      <!-- 模态框：L7 路由 -->
      <div v-if="showRouteModal" class="fixed inset-0 z-dropdown flex items-center justify-center bg-scrim-strong backdrop-blur-sm p-4" role="dialog" aria-modal="true" aria-label="网关配置">
        <div class="panel w-full max-w-lg p-5 flex flex-col gap-4 max-h-[90vh] overflow-y-auto">
          <div class="flex items-center justify-between border-b border-line-strong/60 pb-3">
            <h3 class="font-semibold text-fg-primary text-base">
              {{ isEditRoute ? '编辑 L7 路由' : '新建 L7 路由' }}
            </h3>
            <button class="text-fg-secondary hover:text-fg-primary" @click="showRouteModal = false" aria-label="关闭"><AppIcon name="close" :size="16" /></button>
          </div>

          <div class="flex flex-col gap-3 text-xs">
            <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label class="block text-fg-secondary mb-1">路由 ID <span class="text-danger">*</span></label>
                <input v-model="routeForm.routeId" class="input font-mono" placeholder="my-api-route" />
              </div>
              <div>
                <label class="block text-fg-secondary mb-1">目标集群 ID <span class="text-danger">*</span></label>
                <input v-model="routeForm.clusterId" class="input font-mono" placeholder="my-cluster" />
              </div>
            </div>

            <div>
              <label class="block text-fg-secondary mb-1">匹配路径 (Route Match Path) <span class="text-danger">*</span></label>
              <input v-model="routeForm.matchPath" class="input font-mono" placeholder="/service/{**catch-all}" />
            </div>

            <div>
              <label class="block text-fg-secondary mb-1">匹配域名 (Hosts，英文逗号分隔，可选)</label>
              <input v-model="routeForm.matchHosts" class="input font-mono" placeholder="api.local, myhost.lan" />
            </div>

            <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label class="block text-fg-secondary mb-1">排序优先级 (OrderNum)</label>
                <input v-model.number="routeForm.orderNum" type="number" class="input font-mono" />
              </div>
              <div class="flex flex-col justify-end">
                <label class="flex items-center gap-2 p-2 rounded bg-surface-1/60 border border-line-subtle cursor-pointer">
                  <input type="checkbox" v-model="routeForm.isEnabled" class="accent-success" />
                  <span class="text-fg-primary">启用该路由</span>
                </label>
              </div>
            </div>
          </div>

          <div class="flex justify-end gap-2 border-t border-line-strong/60 pt-3">
            <button class="btn" @click="showRouteModal = false">取消</button>
            <button class="btn btn-primary" @click="saveRoute()">保存</button>
          </div>
        </div>
      </div>

      <!-- 模态框：集群 -->
      <div v-if="showClusterModal" class="fixed inset-0 z-dropdown flex items-center justify-center bg-scrim-strong backdrop-blur-sm p-4" role="dialog" aria-modal="true" aria-label="网关配置">
        <div class="panel w-full max-w-lg p-5 flex flex-col gap-4 max-h-[90vh] overflow-y-auto">
          <div class="flex items-center justify-between border-b border-line-strong/60 pb-3">
            <h3 class="font-semibold text-fg-primary text-base">
              {{ isEditCluster ? '编辑集群' : '新建集群' }}
            </h3>
            <button class="text-fg-secondary hover:text-fg-primary" @click="showClusterModal = false" aria-label="关闭"><AppIcon name="close" :size="16" /></button>
          </div>

          <div class="flex flex-col gap-3 text-xs">
            <div>
              <label class="block text-fg-secondary mb-1">集群 ID <span class="text-danger">*</span></label>
              <input v-model="clusterForm.clusterId" class="input font-mono" placeholder="my-cluster" />
            </div>

            <div>
              <label class="block text-fg-secondary mb-1">负载均衡算法</label>
              <select v-model="clusterForm.loadBalancingPolicy" class="input">
                <option value="RoundRobin">RoundRobin (轮询)</option>
                <option value="Random">Random (随机)</option>
                <option value="LeastRequests">LeastRequests (最少连接)</option>
                <option value="PowerOfTwoChoices">PowerOfTwoChoices (两选一最优)</option>
              </select>
            </div>

            <div>
              <label class="block text-fg-secondary mb-1">目标节点列表 (Destinations JSON) <span class="text-danger">*</span></label>
              <textarea v-model="clusterForm.destinations" rows="4" class="input font-mono" placeholder='[{"Address":"http://192.168.1.100:8080"}]'></textarea>
            </div>
          </div>

          <div class="flex justify-end gap-2 border-t border-line-strong/60 pt-3">
            <button class="btn" @click="showClusterModal = false">取消</button>
            <button class="btn btn-primary" @click="saveCluster()">保存</button>
          </div>
        </div>
      </div>

      <!-- 模态框：L4 端口转发 -->
      <div v-if="showTcpModal" class="fixed inset-0 z-dropdown flex items-center justify-center bg-scrim-strong backdrop-blur-sm p-4" role="dialog" aria-modal="true" aria-label="网关配置">
        <div class="panel w-full max-w-md p-5 flex flex-col gap-4 max-h-[90vh] overflow-y-auto">
          <div class="flex items-center justify-between border-b border-line-strong/60 pb-3">
            <h3 class="font-semibold text-fg-primary text-base">
              {{ isEditTcp ? '编辑端口转发' : '新建端口转发' }}
            </h3>
            <button class="text-fg-secondary hover:text-fg-primary" @click="showTcpModal = false" aria-label="关闭"><AppIcon name="close" :size="16" /></button>
          </div>

          <div class="flex flex-col gap-3 text-xs">
            <div>
              <label class="block text-fg-secondary mb-1">规则名称 <span class="text-danger">*</span></label>
              <input v-model="tcpForm.name" class="input" placeholder="例如：SSH中转 / Minecraft服务器" />
            </div>

            <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label class="block text-fg-secondary mb-1">传输协议</label>
                <select v-model="tcpForm.protocol" class="input">
                  <option value="TCP">TCP</option>
                  <option value="UDP">UDP</option>
                </select>
              </div>
              <div>
                <label class="block text-fg-secondary mb-1">本地监听端口 <span class="text-danger">*</span></label>
                <input v-model.number="tcpForm.listenPort" type="number" min="1" max="65535" class="input font-mono" />
              </div>
            </div>

            <div class="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <div class="sm:col-span-2">
                <label class="block text-fg-secondary mb-1">转发目标 IP / 域名 <span class="text-danger">*</span></label>
                <input v-model="tcpForm.forwardHost" class="input font-mono" placeholder="192.168.1.50" />
              </div>
              <div>
                <label class="block text-fg-secondary mb-1">目标端口 <span class="text-danger">*</span></label>
                <input v-model.number="tcpForm.forwardPort" type="number" min="1" max="65535" class="input font-mono" />
              </div>
            </div>

            <div class="flex items-center justify-between p-2.5 rounded bg-surface-1/60 border border-line-subtle">
              <div class="text-xs text-fg-secondary">
                <span>预检目标服务是否在线并可达</span>
                <div v-if="targetTestResult" class="font-mono mt-0.5 inline-flex items-center gap-1" :class="targetTestResult.success ? 'text-success' : 'text-danger'">
                  <AppIcon :name="targetTestResult.success ? 'checkCircle' : 'xCircle'" :size="14" />{{ targetTestResult.message }} ({{ targetTestResult.latencyMs }}ms)
                </div>
              </div>
              <button type="button" class="btn btn-xs btn-outline shrink-0" :disabled="testingTarget" @click="testTargetConnection()">
                {{ testingTarget ? '探测中...' : '测试目标连通性' }}
              </button>
            </div>

            <div v-if="Number(tcpForm.listenPort) === Number(tcpForm.forwardPort) && (tcpForm.forwardHost.trim() === '127.0.0.1' || tcpForm.forwardHost.trim().toLowerCase() === 'localhost')"
                 class="p-2.5 rounded bg-warning/10 border border-warning/40 text-xs text-warning leading-relaxed">
              <div class="flex items-start gap-1.5"><AppIcon class="shrink-0 mt-0.5" name="alert" :size="14" /><span><strong>端口自冲突提示</strong>：监听端口与目标端口相同 (均为 {{ tcpForm.listenPort }})。在 <code>--net=host</code> 模式下，网关与宿主机共享端口空间，若目标服务正在本机运行，网关监听同一端口将发生冲突 (Address in use)。建议将本地监听端口修改为其他端口（如 {{ (Number(tcpForm.listenPort) || 10000) + 1 }}）。</span></div>
            </div>

            <div class="pt-1">
              <label class="flex items-center gap-2 p-2 rounded bg-surface-1/60 border border-line-subtle cursor-pointer">
                <input type="checkbox" v-model="tcpForm.isEnabled" class="accent-success" />
                <span class="text-fg-primary">立即开启转发监听</span>
              </label>
            </div>
          </div>

          <div class="flex justify-end gap-2 border-t border-line-strong/60 pt-3">
            <button class="btn" @click="showTcpModal = false">取消</button>
            <button class="btn btn-primary" @click="saveTcp()">保存</button>
          </div>
        </div>
      </div>
    </div>
  `,
});
