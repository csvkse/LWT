import { defineComponent, reactive, ref, computed, watch } from 'vue';
import { http } from '../../api/client.js';
import { API } from '../../config.js';
import { toast } from '../../store/toast.js';
import AppIcon from '../AppIcon.js';
import { PROTOCOL_OPTIONS, emptyHostForm } from '../../utils/remoteHostFilters.js';

export default defineComponent({
  name: 'RemoteHostEditorModal',
  components: { AppIcon },
  props: {
    host: { type: Object, default: null },
    groups: { type: Array, default: () => [] },
    saving: { type: Boolean, default: false },
  },
  emits: ['close', 'save'],
  setup(props, { emit }) {
    const isEdit = computed(() => Boolean(props.host?.id));
    const form = reactive(emptyHostForm());
    const probingKey = ref(false);
    const testingForm = ref(false);
    const formTestResult = ref(null);
    const showPassword = ref(false);

    function resetForm() {
      Object.assign(form, emptyHostForm());
      if (props.host) {
        Object.assign(form, {
          name: props.host.name || '',
          protocol: props.host.protocol || 'ssh',
          host: props.host.host || '',
          port: props.host.port || 22,
          authType: props.host.authType || 'Password',
          username: props.host.username || 'root',
          credential: '',
          passphrase: '',
          hostKeyFingerprint: props.host.hostKeyFingerprint || '',
          tags: props.host.tags || '',
          remark: props.host.remark || '',
          sortOrder: props.host.sortOrder || 0,
          groupId: props.host.groupId || '',
          enabled: props.host.enabled !== false,
          monitorEnabled: props.host.monitorEnabled !== false,
        });
      }
      formTestResult.value = null;
      showPassword.value = false;
    }

    watch(() => props.host, resetForm, { immediate: true });

    async function probeFingerprint() {
      if (!form.host?.trim()) { toast.error('请先输入主机地址'); return; }
      probingKey.value = true;
      try {
        const res = await http(API.remoteHosts.probeKey, {
          method: 'POST',
          body: { host: form.host.trim(), port: Number(form.port) || 22 },
        });
        if (res.ok && res.data?.success) {
          form.hostKeyFingerprint = res.data.fingerprint;
          toast.success(`探测成功 (${res.data.keyType || 'SSH'})`);
        } else {
          toast.error(res.data?.errorMessage || res.message || '探测指纹失败');
        }
      } catch (err) {
        toast.error(err?.message || '探测指纹网络异常');
      } finally {
        probingKey.value = false;
      }
    }

    async function testFormConnection() {
      if (!form.host?.trim()) { toast.error('请先输入主机地址'); return; }
      testingForm.value = true;
      formTestResult.value = null;
      try {
        const res = await http(API.remoteHosts.test, {
          method: 'POST',
          body: {
            id: isEdit.value ? props.host.id : undefined,
            host: form.host.trim(),
            port: Number(form.port) || 22,
            protocol: form.protocol,
            authType: form.authType,
            username: form.username.trim(),
            credential: form.credential || undefined,
            passphrase: form.passphrase || undefined,
          },
          timeoutMs: 15000,
        });
        if (res.ok && res.data?.success) {
          formTestResult.value = { success: true, latencyMs: res.data.latencyMs };
          toast.success(`连接成功，耗时 ${res.data.latencyMs} ms`);
        } else {
          formTestResult.value = { success: false, error: res.data?.errorMessage || res.message || '连接失败，请检查配置' };
          toast.error(formTestResult.value.error);
        }
      } catch (err) {
        formTestResult.value = { success: false, error: err?.message || '网络请求异常' };
        toast.error(formTestResult.value.error);
      } finally {
        testingForm.value = false;
      }
    }

    function submit() {
      if (!form.name?.trim() || !form.host?.trim()) { toast.error('请填写主机名称与主机地址'); return; }
      if (!isEdit.value && !form.credential?.trim()) { toast.error('请填写访问凭据（密码或私钥）'); return; }
      emit('save', {
        editingId: isEdit.value ? props.host.id : null,
        payload: {
          name: form.name.trim(),
          protocol: form.protocol,
          host: form.host.trim(),
          port: Number(form.port) || 22,
          authType: form.authType,
          username: form.username.trim() || 'root',
          credential: form.credential ? form.credential.trim() : undefined,
          passphrase: form.passphrase ? form.passphrase.trim() : undefined,
          hostKeyFingerprint: form.hostKeyFingerprint?.trim() || '',
          tags: form.tags?.trim() || undefined,
          remark: form.remark?.trim() || undefined,
          sortOrder: Number(form.sortOrder) || 0,
          groupId: form.groupId || '',
          enabled: form.enabled !== false,
          monitorEnabled: form.monitorEnabled !== false,
        },
      });
    }

    function close() { emit('close'); }

    return {
      isEdit, form, probingKey, testingForm, formTestResult, showPassword,
      PROTOCOL_OPTIONS, probeFingerprint, testFormConnection, submit, close,
    };
  },
  template: `
    <div class="fixed inset-0 z-dropdown flex items-center justify-center bg-scrim-strong backdrop-blur-sm p-4" role="dialog" aria-modal="true" aria-label="远程主机配置" data-backdrop-dismiss="locked">
      <div class="panel w-full max-w-xl p-5 flex flex-col gap-4 border-line-strong max-h-[90vh] overflow-y-auto">
        <div class="flex items-center justify-between border-b border-line-strong/60 pb-3">
          <h3 class="font-semibold text-fg-primary text-base flex items-center gap-2">
            <span>{{ isEdit ? '编辑远程主机配置' : '添加新的远程主机' }}</span>
            <span class="badge border-action/50 text-action-soft text-xs">AES-256-GCM 保护</span>
          </h3>
          <button type="button" class="text-fg-secondary hover:text-fg-primary text-lg" aria-label="关闭" @click="close()">×</button>
        </div>
        <form class="flex flex-col gap-4 text-xs" @submit.prevent="submit()">
          <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label class="block text-fg-secondary mb-1 font-medium">主机名称 *</label>
              <input v-model="form.name" type="text" required class="input" placeholder="例如: 生产网关 / 备份机器" />
            </div>
            <div>
              <label class="block text-fg-secondary mb-1 font-medium">连接协议</label>
              <select v-model="form.protocol" class="input">
                <option v-for="opt in PROTOCOL_OPTIONS" :key="opt.value" :value="opt.value" :disabled="!opt.available">{{ opt.label }}</option>
              </select>
            </div>
          </div>
          <div class="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div class="sm:col-span-2">
              <label class="block text-fg-secondary mb-1 font-medium">主机 IP / 域名 *</label>
              <input v-model="form.host" type="text" required class="input font-mono" placeholder="192.168.1.100 或 server.internal" />
            </div>
            <div>
              <label class="block text-fg-secondary mb-1 font-medium">端口号</label>
              <input v-model.number="form.port" type="number" min="1" max="65535" class="input font-mono" placeholder="22" />
            </div>
          </div>
          <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label class="block text-fg-secondary mb-1 font-medium">登录用户名 *</label>
              <input v-model="form.username" type="text" required class="input font-mono" placeholder="root" />
            </div>
            <div>
              <label class="block text-fg-secondary mb-1 font-medium">认证方式</label>
              <select v-model="form.authType" class="input">
                <option value="Password">密码认证 (Password)</option>
                <option value="PrivateKey">SSH 私钥认证 (Private Key)</option>
              </select>
            </div>
          </div>
          <div v-if="form.authType === 'Password'" class="flex flex-col gap-1">
            <div class="flex items-center justify-between">
              <label class="text-fg-secondary font-medium">登录密码 {{ isEdit ? '(留空保留原有密码)' : '*' }}</label>
              <button type="button" class="text-action hover:text-action-soft text-xs" @click="showPassword = !showPassword">{{ showPassword ? '隐藏密码' : '显示密码' }}</button>
            </div>
            <input v-model="form.credential" :type="showPassword ? 'text' : 'password'" class="input font-mono" :required="!isEdit" placeholder="请输入服务器远程密码" />
          </div>
          <div v-else class="flex flex-col gap-3">
            <div>
              <label class="block text-fg-secondary mb-1 font-medium">SSH 私钥内容 {{ isEdit ? '(留空保留原有私钥)' : '*' }}</label>
              <textarea v-model="form.credential" rows="4" class="input font-mono leading-tight" :required="!isEdit" placeholder="-----BEGIN OPENSSH PRIVATE KEY----- 或 -----BEGIN RSA PRIVATE KEY-----"></textarea>
            </div>
            <div>
              <label class="block text-fg-secondary mb-1 font-medium">私钥口令 Passphrase (若私钥加密请输入)</label>
              <input v-model="form.passphrase" type="password" class="input font-mono" placeholder="无口令可留空" />
            </div>
          </div>
          <div>
            <div class="flex items-center justify-between mb-1">
              <label class="text-fg-secondary font-medium">主机公钥指纹 (MITM 防护，可选)</label>
              <button type="button" class="text-action hover:text-action-soft text-xs flex items-center gap-1 cursor-pointer" :disabled="probingKey" @click="probeFingerprint()">
                <span v-if="probingKey" class="animate-spin"><AppIcon name="refresh" :size="14" /></span>
                <span>探测指纹</span>
              </button>
            </div>
            <input v-model="form.hostKeyFingerprint" type="text" class="input font-mono" placeholder="SHA256:4x9j... (支持一键探测自动填充)" />
          </div>
          <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label class="block text-fg-secondary mb-1 font-medium">所属分组</label>
              <select v-model="form.groupId" class="input">
                <option value="">未分组</option>
                <option v-for="g in groups" :key="g.id" :value="g.id">{{ g.name }}</option>
              </select>
            </div>
            <div>
              <label class="block text-fg-secondary mb-1 font-medium">标签 (以逗号分隔)</label>
              <input v-model="form.tags" type="text" class="input" placeholder="例如: prod, web, k8s" />
            </div>
          </div>
          <div class="flex flex-wrap items-center gap-4 text-xs">
            <label class="inline-flex items-center gap-1.5 cursor-pointer">
              <input v-model="form.enabled" type="checkbox" /> 启用主机（停用后禁止连接）
            </label>
            <label class="inline-flex items-center gap-1.5 cursor-pointer">
              <input v-model="form.monitorEnabled" type="checkbox" /> 启用监控采集
            </label>
            <div class="flex items-center gap-2">
              <span class="text-fg-secondary">排序权重</span>
              <input v-model.number="form.sortOrder" type="number" class="input w-24" placeholder="0" />
            </div>
          </div>
          <div>
            <label class="block text-fg-secondary mb-1 font-medium">备注说明</label>
            <input v-model="form.remark" type="text" class="input" placeholder="例如: 机房 3 号机架物理机" />
          </div>
          <div v-if="formTestResult" class="p-2.5 rounded text-xs border" :class="formTestResult.success ? 'bg-success/10 border-success/40 text-success' : 'bg-danger/10 border-danger/40 text-danger'">
            <span v-if="formTestResult.success" class="inline-flex items-center gap-1"><AppIcon name="checkCircle" :size="14" /> 测试连通正常，响应延迟: {{ formTestResult.latencyMs }} ms</span>
            <span v-else><AppIcon name="xCircle" :size="14" /> 测试连接失败: {{ formTestResult.error }}</span>
          </div>
          <div class="flex items-center justify-between pt-3 border-t border-line-strong/60 mt-1">
            <button type="button" class="btn btn-secondary btn-xs flex items-center gap-1" :disabled="testingForm" @click="testFormConnection()">
              <span v-if="testingForm" class="animate-spin"><AppIcon name="refresh" :size="14" /></span>
              <span v-else><AppIcon name="zap" :size="14" /></span>
              <span>测试连接</span>
            </button>
            <div class="flex items-center gap-2">
              <button type="button" class="btn btn-secondary btn-xs" @click="close()">取消</button>
              <button type="submit" class="btn btn-primary btn-xs" :disabled="saving">{{ saving ? '保存中...' : '保存配置' }}</button>
            </div>
          </div>
        </form>
      </div>
    </div>
  `,
});
