import { computed, defineComponent, onMounted, reactive, ref } from 'vue';
import { http } from '../../api/client.js';
import { API } from '../../config.js';
import { toast } from '../../store/toast.js';

export default defineComponent({
  name: 'RemoteTranscodeConfigCard',
  emits: ['updated'],
  setup(_, { emit }) {
    const remoteForm = reactive({
      enabled: false, workerUrl: '', token: '', sourceBaseUrl: '', publicBaseUrl: '', playbackMode: 'auto', hasToken: false, source: 'none', clearToken: false, activeNodeId: '',
    });
    const remoteNodes = ref([]);
    const showAddNode = ref(false);
    const newNode = reactive({ name: '', workerUrl: '', token: '', publicBaseUrl: '' });
    const remoteSaving = ref(false);
    const remoteTesting = ref(false);
    const remoteTestResult = ref(null);
    const managedHosts = ref([]);
    const autoSetupForm = reactive({ remoteHostId: '', port: 18120 });
    const autoSettingUp = ref(false);
    const showManualConnection = ref(false);

    async function loadRemoteConfig() {
      const res = await http(API.transcode.remoteConfig, { method: 'GET' });
      if (res.ok && res.data) {
        remoteForm.enabled = Boolean(res.data.enabled);
        remoteForm.workerUrl = res.data.workerUrl || '';
        remoteForm.sourceBaseUrl = res.data.sourceBaseUrl || '';
        remoteForm.publicBaseUrl = res.data.publicBaseUrl || '';
        remoteForm.playbackMode = res.data.playbackMode || 'auto';
        remoteForm.hasToken = Boolean(res.data.hasToken);
        remoteForm.source = res.data.source || 'none';
        remoteForm.activeNodeId = res.data.activeNodeId || '';
        remoteNodes.value = Array.isArray(res.data.nodes) ? res.data.nodes : [];
        remoteForm.token = '';
        remoteForm.clearToken = false;
      }
    }

    async function loadManagedHosts() {
      const res = await http(API.remoteHosts.list, { method: 'GET' });
      if (res.ok && Array.isArray(res.data)) {
        managedHosts.value = res.data;
        if (!autoSetupForm.remoteHostId && res.data.length > 0) {
          autoSetupForm.remoteHostId = res.data[0].id;
        }
      }
    }

    function fillCurrentOrigin() {
      if (typeof window !== 'undefined' && window.location?.origin) {
        remoteForm.sourceBaseUrl = window.location.origin;
      }
    }

    async function autoSetupRemote() {
      if (!autoSetupForm.remoteHostId) return toast.error('请选择一个远程纳管节点');
      if (!remoteForm.sourceBaseUrl.trim()) fillCurrentOrigin();
      autoSettingUp.value = true;
      remoteTestResult.value = null;
      try {
        const res = await http(API.transcode.remoteConfigAutoSetup, {
          method: 'POST',
          body: {
            remoteHostId: autoSetupForm.remoteHostId,
            port: Number(autoSetupForm.port) || 18120,
            sourceBaseUrl: remoteForm.sourceBaseUrl.trim(),
          },
        });
        if (res.ok && res.data) {
          toast.success(res.data.message || '远程转码节点一键部署成功');
          if (res.data.test) remoteTestResult.value = res.data.test;
          await loadRemoteConfig();
          emit('updated');
        }
      } finally {
        autoSettingUp.value = false;
      }
    }

    async function saveRemoteConfig() {
      remoteSaving.value = true;
      try {
        const res = await http(API.transcode.remoteConfig, {
          method: 'PUT',
          body: {
            enabled: remoteForm.enabled,
            workerUrl: remoteForm.workerUrl.trim(),
            token: remoteForm.token.trim(),
            clearToken: remoteForm.clearToken,
            sourceBaseUrl: remoteForm.sourceBaseUrl.trim(),
            publicBaseUrl: remoteForm.publicBaseUrl.trim(),
            playbackMode: remoteForm.playbackMode || 'auto',
          },
        });
        if (res.ok) {
          toast.success(res.data?.message || '远程转码配置已保存并立即生效');
          await loadRemoteConfig();
          emit('updated');
        }
      } finally {
        remoteSaving.value = false;
      }
    }

    async function persistNodes(nodesList, nextActiveId) {
      remoteSaving.value = true;
      try {
        const res = await http(API.transcode.remoteConfig, {
          method: 'PUT',
          body: {
            enabled: remoteForm.enabled,
            sourceBaseUrl: remoteForm.sourceBaseUrl.trim(),
            playbackMode: remoteForm.playbackMode || 'auto',
            activeNodeId: nextActiveId ?? remoteForm.activeNodeId,
            nodes: nodesList,
          },
        });
        if (res.ok) {
          toast.success(res.data?.message || '远端节点池已更新');
          await loadRemoteConfig();
          emit('updated');
        }
      } finally {
        remoteSaving.value = false;
      }
    }

    async function setActiveNode(nodeId) {
      await persistNodes(remoteNodes.value, nodeId);
    }

    async function addRemoteNode() {
      const url = newNode.workerUrl.trim();
      if (!url) return toast.error('请填写远端节点地址');
      const id = `node-${Date.now().toString(36)}`;
      const next = [...remoteNodes.value, {
        id,
        name: newNode.name.trim() || url.replace(/^https?:\/\//, ''),
        workerUrl: url,
        token: newNode.token.trim(),
        publicBaseUrl: newNode.publicBaseUrl.trim(),
        enabled: true,
        priority: remoteNodes.value.length + 1,
      }];
      newNode.name = '';
      newNode.workerUrl = '';
      newNode.token = '';
      newNode.publicBaseUrl = '';
      showAddNode.value = false;
      await persistNodes(next, remoteForm.activeNodeId || id);
    }

    async function removeRemoteNode(nodeId) {
      const next = remoteNodes.value.filter(n => n.id !== nodeId);
      const nextActive = remoteForm.activeNodeId === nodeId ? (next[0]?.id || '') : remoteForm.activeNodeId;
      await persistNodes(next, nextActive);
    }

    async function testRemoteConfig(nodeId = '') {
      remoteTesting.value = true;
      remoteTestResult.value = null;
      try {
        const res = await http(API.transcode.remoteConfigTest, {
          method: 'POST',
          body: nodeId
            ? { nodeId, forceRefresh: true }
            : { workerUrl: remoteForm.workerUrl.trim(), token: remoteForm.token.trim(), forceRefresh: true },
        });
        if (res.ok && res.data) {
          remoteTestResult.value = res.data;
          if (res.data.ok) toast.success(`远端节点连接成功（${res.data.latencyMs} ms）`);
          else toast.error(res.data.message || '远端节点连接失败');
        }
      } finally {
        remoteTesting.value = false;
      }
    }

    const mixedContentWarning = computed(() => {
      if (remoteForm.playbackMode === 'proxy') return false;
      if (typeof window === 'undefined' || window.location?.protocol !== 'https:') return false;
      const target = (remoteForm.publicBaseUrl || remoteForm.workerUrl || '').trim();
      if (!target) return false;
      try {
        const u = new URL(target);
        return u.protocol === 'http:' && !['localhost', '127.0.0.1', '::1'].includes((u.hostname || '').toLowerCase());
      } catch { return false; }
    });

    onMounted(() => {
      loadRemoteConfig();
      loadManagedHosts();
    });

    return {
      remoteForm, remoteNodes, showAddNode, newNode, remoteSaving, remoteTesting, remoteTestResult, mixedContentWarning,
      managedHosts, autoSetupForm, autoSettingUp, showManualConnection,
      fillCurrentOrigin, autoSetupRemote, saveRemoteConfig, testRemoteConfig, setActiveNode, addRemoteNode, removeRemoteNode,
    };
  },
  template: `
    <div class="border-t border-line-subtle pt-4 flex flex-col gap-3">
      <div class="flex items-center justify-between gap-2">
        <div>
          <h3 class="text-sm font-semibold text-fg-primary">远程转码节点（实时播放 + 离线队列热生效）</h3>
          <p class="text-xs text-fg-muted mt-0.5">启用后自动将视频转码路由至远端硬编节点（如安卓 MediaCodec / 独立 GPU 主机），远端离线自动回退本地。</p>
        </div>
        <span class="badge shrink-0" :class="remoteForm.enabled ? 'border-success/50 text-success' : 'border-line-control/40 text-fg-muted'">
          {{ remoteForm.enabled ? '已启用' : '未启用' }}
        </span>
      </div>

      <div class="p-3 rounded-lg border border-action/30 bg-action/5 flex flex-col gap-2">
        <div class="text-xs font-medium text-action-soft">从远程纳管节点一键自动部署（自动同步 Worker、密钥与白名单）</div>
        <div class="flex flex-wrap items-center gap-2">
          <select class="input flex-1 min-w-44" v-model="autoSetupForm.remoteHostId">
            <option value="" disabled>{{ managedHosts.length ? '选择远程纳管节点…' : '暂无已纳管的远程节点' }}</option>
            <option v-for="h in managedHosts" :key="h.id" :value="h.id">{{ h.name }} ({{ h.host }})</option>
          </select>
          <input class="input w-24 font-mono" type="number" min="1024" max="65535" v-model="autoSetupForm.port" title="远端 Worker 端口" />
          <button type="button" class="btn btn-primary shrink-0" :disabled="autoSettingUp || !autoSetupForm.remoteHostId" @click="autoSetupRemote()">
            {{ autoSettingUp ? '自动部署中…' : '一键部署并启用' }}
          </button>
        </div>
      </div>

      <label class="flex items-center gap-2 text-sm text-fg-primary">
        <input type="checkbox" v-model="remoteForm.enabled" class="accent-action" />
        启用远程转码（保存后立即生效，无需重启容器）
      </label>

      <div class="grid gap-3 sm:grid-cols-2">
        <label class="block sm:col-span-2">
          <span class="text-xs text-fg-muted mb-1 block">远端播放路由模式（直连省一层中转）</span>
          <select class="input" v-model="remoteForm.playbackMode">
            <option value="auto">智能直连（优先直连远端，失败自动回退 LWT 代理）</option>
            <option value="direct">强制直连远端（仅在客户端可达 Worker 时使用）</option>
            <option value="proxy">仅 LWT 代理中转（兼容模式）</option>
          </select>
        </label>
        <div v-if="mixedContentWarning" class="sm:col-span-2 px-3 py-2 rounded-lg border border-warning/40 bg-warning/10 text-warning text-xs">
          当前页面为 HTTPS，直连目标为非本机 HTTP 地址，浏览器会拦截混合内容并自动回退为 LWT 代理；如需直连请为远端节点配置 HTTPS 反代地址。
        </div>
      </div>

      <div class="rounded-lg border border-line-subtle bg-surface-2/40 p-3 flex flex-col gap-2">
        <div class="flex items-center justify-between gap-2">
          <span class="text-xs font-medium text-fg-primary">多远端节点池（{{ remoteNodes.length }} 个节点）</span>
          <button type="button" class="text-xs text-action-soft hover:underline" @click="showAddNode = !showAddNode">
            {{ showAddNode ? '取消添加' : '+ 添加远端节点' }}
          </button>
        </div>
        <div v-if="remoteNodes.length" class="flex flex-col gap-1.5 max-h-60 overflow-y-auto">
          <div v-for="n in remoteNodes" :key="n.id" class="flex flex-wrap items-center justify-between gap-2 px-2.5 py-2 rounded border border-line-subtle bg-surface-1/60 text-xs">
            <div class="flex items-center gap-2 min-w-0">
              <span class="font-medium text-fg-primary truncate">{{ n.name }}</span>
              <span class="font-mono text-fg-muted truncate">{{ n.workerUrl }}</span>
              <span v-if="n.id === remoteForm.activeNodeId" class="badge border-success/50 text-success">当前主节点</span>
            </div>
            <div class="flex items-center gap-1.5 shrink-0">
              <button v-if="n.id !== remoteForm.activeNodeId" type="button" class="btn btn-xs" :disabled="remoteSaving" @click="setActiveNode(n.id)">设为主节点</button>
              <button type="button" class="btn btn-xs" :disabled="remoteTesting" @click="testRemoteConfig(n.id)">测试</button>
              <button v-if="remoteNodes.length > 1" type="button" class="btn btn-xs text-danger" :disabled="remoteSaving" @click="removeRemoteNode(n.id)">删除</button>
            </div>
          </div>
        </div>
        <div v-if="showAddNode" class="grid gap-2 sm:grid-cols-2 border-t border-line-subtle pt-2">
          <input class="input text-xs" v-model="newNode.name" placeholder="节点名称（如：S8 MobileTool GPU）" />
          <input class="input text-xs font-mono" v-model="newNode.workerUrl" placeholder="Worker URL（如：http://192.0.2.22:18121）" />
          <input class="input text-xs font-mono" type="password" v-model="newNode.token" placeholder="内部密钥（X-LWT-Internal-Secret）" />
          <div class="flex gap-2">
            <input class="input text-xs font-mono flex-1" v-model="newNode.publicBaseUrl" placeholder="客户端直连地址（可选）" />
            <button type="button" class="btn btn-primary btn-xs shrink-0" :disabled="remoteSaving" @click="addRemoteNode()">添加</button>
          </div>
        </div>
      </div>

      <div class="rounded-lg border border-line-subtle bg-surface-2/40 p-3 flex flex-col gap-3">
        <button type="button" class="flex flex-wrap items-center justify-between gap-2 text-left w-full" @click="showManualConnection = !showManualConnection">
          <span class="text-xs font-medium text-fg-primary">手动连接参数（Worker URL / 密钥 / 回调与直连地址）</span>
          <span class="text-xs text-fg-muted font-mono">{{ remoteForm.workerUrl || '未配置' }} · {{ showManualConnection ? '收起' : '展开' }}</span>
        </button>
        <div v-if="showManualConnection" class="grid gap-3 sm:grid-cols-2 border-t border-line-subtle pt-3">
          <label class="block">
            <span class="text-xs text-fg-muted mb-1 block">远程节点地址（Worker URL）</span>
            <input class="input font-mono" v-model="remoteForm.workerUrl" placeholder="例如：http://192.0.2.22:18120" />
          </label>
          <label class="block">
            <span class="text-xs text-fg-muted mb-1 block">内部密钥（X-LWT-Internal-Secret）</span>
            <input class="input font-mono" type="password" v-model="remoteForm.token"
                   :placeholder="remoteForm.hasToken ? '已保存密钥（留空保持不变）' : '填写远端节点密钥'" />
          </label>
          <label class="block sm:col-span-2">
            <span class="text-xs text-fg-muted mb-1 flex items-center justify-between">
              <span>本机回调地址（供远端拉取本地媒体文件）</span>
              <button type="button" class="text-action-soft hover:underline text-xs" @click="fillCurrentOrigin()">填入当前地址</button>
            </span>
            <input class="input font-mono" v-model="remoteForm.sourceBaseUrl" placeholder="例如：http://192.0.2.10:5270" />
          </label>
          <label class="block sm:col-span-2">
            <span class="text-xs text-fg-muted mb-1 block">客户端直连地址（可选，留空复用 Worker URL）</span>
            <input class="input font-mono" v-model="remoteForm.publicBaseUrl" placeholder="例如：http://192.0.2.22:18120 或 https://transcode.example.com" />
          </label>
        </div>
      </div>

      <div v-if="remoteTestResult" class="px-3 py-2 rounded-lg border text-xs flex flex-col gap-1"
           :class="remoteTestResult.ok ? 'border-success/40 bg-success/10 text-success' : 'border-danger/40 bg-danger/10 text-danger'">
        <div class="font-medium">{{ remoteTestResult.message }}（{{ remoteTestResult.latencyMs }} ms）</div>
        <div v-if="remoteTestResult.ok" class="text-fg-secondary font-mono">
          编码器：{{ remoteTestResult.hardwareEncoder }} · 后端：{{ remoteTestResult.hardwareBackend }} · {{ remoteTestResult.ffmpegVersion || (remoteTestResult.mediaCodecAvailable ? 'MediaCodec + EGL 零拷贝 (fMP4 / MPEG-TS)' : '原生转码节点') }}
        </div>
      </div>

      <div class="flex flex-wrap items-center gap-2 pt-1">
        <button type="button" class="btn btn-primary" :disabled="remoteSaving" @click="saveRemoteConfig()">
          {{ remoteSaving ? '保存中…' : '保存并立即生效' }}
        </button>
        <button type="button" class="btn" :disabled="remoteTesting || !remoteForm.workerUrl.trim()" @click="testRemoteConfig()">
          {{ remoteTesting ? '探测中…' : '测试连接与硬编能力' }}
        </button>
        <span class="text-xs text-fg-muted ml-auto">配置来源：{{ remoteForm.source === 'config' ? '页面持久化' : (remoteForm.source === 'env' ? '环境变量' : '未配置') }}</span>
      </div>
    </div>
  `,
});
