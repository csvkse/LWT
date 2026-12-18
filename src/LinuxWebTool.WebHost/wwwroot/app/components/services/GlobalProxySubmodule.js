import { computed, defineComponent, onMounted, reactive, ref, watch } from 'vue';
import { http } from '../../api/client.js';
import { API } from '../../config.js';
import { toast } from '../../store/toast.js';
import AppIcon from '../AppIcon.js';
import DangerConfirmModal from './DangerConfirmModal.js';

export default defineComponent({
  name: 'GlobalProxySubmodule',
  components: { AppIcon, DangerConfirmModal },
  props: {
    targetScope: { type: String, default: 'host' },
  },
  setup(props) {
    const effectiveScope = computed(() => (props.targetScope === 'container' ? 'container' : 'host'));
    const isContainer = computed(() => effectiveScope.value === 'container');
    const loading = ref(false);
    const testing = ref(false);
    const config = ref({ systemEnabled: false, dockerEnabled: false, aptEnabled: false, hasPassword: false, isSupported: false });
    const form = reactive({
      enabled: true,
      httpProxy: '',
      httpsProxy: '',
      noProxy: '',
      username: '',
      password: '',
      applySystem: true,
      applyDocker: true,
      applyApt: false,
      reloadDocker: false,
    });
    const testUrl = ref('');
    const testResult = ref(null);
    const showDanger = ref(false);
    const pendingPayload = ref(null);

    async function loadConfig() {
      loading.value = true;
      try {
        const res = await http(API.services.proxyConfig, { method: 'GET', params: { scope: effectiveScope.value } });
        if (res.ok && res.data) {
          const d = res.data;
          config.value = d;
          form.enabled = d.enabled !== false;
          form.httpProxy = d.httpProxy || '';
          form.httpsProxy = d.httpsProxy || '';
          form.noProxy = d.noProxy || '';
          form.username = d.username || '';
          form.password = '';
          form.applySystem = d.systemEnabled !== false;
          form.applyDocker = d.dockerEnabled !== false;
          form.applyApt = d.aptEnabled === true;
          form.reloadDocker = false;
        } else if (res.message) toast.error(res.message);
      } catch (err) {
        toast.error('加载全局代理配置失败: ' + err.message);
      } finally { loading.value = false; }
    }

    function buildPayload() {
      return {
        enabled: Boolean(form.enabled),
        httpProxy: String(form.httpProxy || '').trim(),
        httpsProxy: String(form.httpsProxy || '').trim(),
        noProxy: String(form.noProxy || '').trim(),
        username: String(form.username || '').trim(),
        password: String(form.password || ''),
        applySystem: Boolean(form.applySystem),
        applyDocker: !isContainer.value && Boolean(form.applyDocker),
        applyApt: Boolean(form.applyApt),
        reloadDocker: !isContainer.value && Boolean(form.reloadDocker),
      };
    }

    function openProxyConfirm() {
      const payload = buildPayload();
      if (payload.enabled && !payload.httpProxy && !payload.httpsProxy) {
        toast.error('启用代理时至少需要填写 HTTP 或 HTTPS 代理地址');
        return;
      }
      pendingPayload.value = payload;
      showDanger.value = true;
    }

    async function onDangerConfirm(confirm) {
      showDanger.value = false;
      if (!pendingPayload.value) return;
      try {
        const res = await http(API.services.proxyConfig, {
          method: 'PUT',
          params: { scope: effectiveScope.value },
          body: { ...pendingPayload.value, confirmToken: confirm.confirmToken, typedTarget: confirm.typedTarget },
        });
        if (res.ok && res.data?.success) {
          toast.success(res.data.message || '全局代理配置已下发');
          await loadConfig();
        } else toast.error(res.data?.message || res.message || '更新全局代理失败');
      } catch (err) { toast.error('更新全局代理异常: ' + err.message); }
    }

    async function testProxy() {
      if (testing.value) return;
      testing.value = true;
      testResult.value = null;
      try {
        const res = await http(API.services.proxyTest, { method: 'POST', params: { scope: effectiveScope.value }, body: { url: String(testUrl.value || '').trim() || null } });
        if (res.ok && res.data) {
          testResult.value = res.data;
          if (res.data.success) toast.success('代理连通性测试成功');
          else toast.warning(res.data.message || '代理连通性测试未通过');
        } else toast.error(res.message || '连通性测试请求失败');
      } catch (err) {
        toast.error('连通性测试异常: ' + err.message);
      } finally { testing.value = false; }
    }

    onMounted(() => loadConfig());
    watch(() => props.targetScope, () => { loadConfig(); });

    return {
      loading, testing, config, form, testUrl, testResult, showDanger, pendingPayload,
      effectiveScope, isContainer,
      loadConfig, openProxyConfirm, onDangerConfirm, testProxy,
      closeDanger: () => { showDanger.value = false; },
    };
  },
  template: `
    <div class="flex flex-col gap-3">
      <div v-if="loading" class="panel p-6 text-center text-xs text-fg-muted">正在读取全局代理配置...</div>
      <template v-else>
        <div v-if="config.isSupported === false" class="panel p-3 border-warning/50 bg-warning/10 text-warning text-xs">当前宿主环境不支持写入系统级代理配置（仅支持 Linux 宿主穿透环境）。</div>

        <div class="panel p-3 flex flex-col gap-2">
          <div class="flex flex-wrap items-center gap-2">
            <span class="text-xs font-medium text-fg-secondary">当前分层生效状态</span>
            <span class="badge text-xs" :class="config.systemEnabled ? 'border-success/50 text-success bg-success/10' : 'border-line-strong text-fg-muted'">系统环境 {{ config.systemEnabled ? '已下发' : '未下发' }}</span>
            <span v-if="!isContainer" class="badge text-xs" :class="config.dockerEnabled ? 'border-action/40 text-action-soft bg-action/10' : 'border-line-strong text-fg-muted'">Docker {{ config.dockerEnabled ? '已下发' : '未下发' }}</span>
            <span class="badge text-xs" :class="config.aptEnabled ? 'border-info/50 text-info bg-info/10' : 'border-line-strong text-fg-muted'">APT {{ config.aptEnabled ? '已下发' : '未下发' }}</span>
          </div>
          <div class="text-xs text-fg-muted">密码仅保存在数据卷内部状态文件，接口不回显；留空保存将保留原密码。</div>
        </div>

        <div class="panel p-3 flex flex-col gap-2.5">
          <div class="text-xs font-medium text-fg-secondary">代理地址与凭据</div>
          <label class="flex items-center gap-2 text-xs text-fg-primary cursor-pointer select-none">
            <input v-model="form.enabled" type="checkbox" />
            <span>启用全局代理</span>
          </label>
          <div class="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
            <label class="flex flex-col gap-1 text-xs text-fg-secondary">
              <span>HTTP 代理地址</span>
              <input v-model="form.httpProxy" type="text" class="input font-mono w-full" placeholder="http://127.0.0.1:7890" autocomplete="off" />
            </label>
            <label class="flex flex-col gap-1 text-xs text-fg-secondary">
              <span>HTTPS 代理地址</span>
              <input v-model="form.httpsProxy" type="text" class="input font-mono w-full" placeholder="http://127.0.0.1:7890" autocomplete="off" />
            </label>
            <label class="flex flex-col gap-1 text-xs text-fg-secondary sm:col-span-2">
              <span>NoProxy 排除列表</span>
              <input v-model="form.noProxy" type="text" class="input font-mono w-full" placeholder="localhost,127.0.0.1,.internal" autocomplete="off" />
            </label>
            <label class="flex flex-col gap-1 text-xs text-fg-secondary">
              <span>认证用户名（可选）</span>
              <input v-model="form.username" type="text" class="input font-mono w-full" placeholder="username" autocomplete="off" />
            </label>
            <label class="flex flex-col gap-1 text-xs text-fg-secondary">
              <span>认证密码（留空保留原密码）</span>
              <input v-model="form.password" type="password" class="input font-mono w-full" :placeholder="config.hasPassword ? '已保存，留空保留原密码' : '可选'" autocomplete="new-password" />
            </label>
          </div>
          <div class="flex flex-wrap gap-3 text-xs text-fg-secondary">
            <label class="flex items-center gap-1.5 cursor-pointer select-none"><input v-model="form.applySystem" type="checkbox" /><span>写入系统环境变量 (/etc/profile.d)</span></label>
            <label v-if="!isContainer" class="flex items-center gap-1.5 cursor-pointer select-none"><input v-model="form.applyDocker" type="checkbox" /><span>写入 Docker systemd drop-in</span></label>
            <label class="flex items-center gap-1.5 cursor-pointer select-none"><input v-model="form.applyApt" type="checkbox" /><span>写入 APT 配置</span></label>
            <label v-if="!isContainer" class="flex items-center gap-1.5 cursor-pointer select-none"><input v-model="form.reloadDocker" type="checkbox" /><span>下发后重载 Docker</span></label>
          </div>
          <div class="flex justify-end">
            <button type="button" class="btn btn-danger" :disabled="config.isSupported === false" @click="openProxyConfirm()"><AppIcon name="globe" :size="14" /> 预览并下发代理配置</button>
          </div>
        </div>

        <div class="panel p-3 flex flex-col gap-2">
          <div class="text-xs font-medium text-fg-secondary">代理连通性测试</div>
          <div class="flex flex-col sm:flex-row gap-2">
            <input v-model="testUrl" type="text" class="input font-mono flex-1 min-w-0" placeholder="测试地址（可留空使用默认）" autocomplete="off" aria-label="代理测试地址" />
            <button type="button" class="btn btn-primary" :disabled="testing" @click="testProxy()"><AppIcon name="zap" :size="14" /> {{ testing ? '测试中...' : '测试连通性' }}</button>
          </div>
          <div v-if="testResult" class="panel p-2.5 text-xs break-words" :class="testResult.success ? 'border-success/50 text-success bg-success/10' : 'border-danger/50 text-danger bg-danger/10'">
            {{ testResult.success ? '连通成功' : '连通失败' }} · {{ testResult.message || '-' }}<span v-if="testResult.success"> · 耗时 {{ testResult.latencyMs }} ms<template v-if="testResult.statusCode"> · HTTP {{ testResult.statusCode }}</template></span>
          </div>
        </div>
      </template>

      <DangerConfirmModal
        :open="showDanger"
        :scope="effectiveScope"
        action="proxy.update"
        target="proxy"
        :params="pendingPayload || {}"
        title="确认下发全局代理配置"
        @close="closeDanger()"
        @confirm="onDangerConfirm"
      />
    </div>
  `,
});
