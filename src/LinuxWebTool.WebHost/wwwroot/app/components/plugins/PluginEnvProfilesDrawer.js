import { computed, defineComponent, ref, watch } from 'vue';
import { http } from '../../api/client.js';
import { API } from '../../config.js';
import { toast } from '../../store/toast.js';
import AppIcon from '../AppIcon.js';

const newEntry = () => ({ key: '', kind: 'secret', valueType: 'string', value: '', isSet: false, isExisting: false, keepExisting: false, description: '', decryptHealthy: true });
const isProtected = (kind) => kind === 'secret' || kind === 'connection';

export default defineComponent({
  name: 'PluginEnvProfilesDrawer',
  components: { AppIcon },
  props: {
    show: { type: Boolean, default: false },
    plugins: { type: Array, default: () => [] },
    initialProfile: { type: String, default: '' },
    closeOnBackdrop: { type: Boolean, default: true },
  },
  emits: ['close', 'changed'],
  setup(props, { emit }) {
    const loading = ref(false);
    const saving = ref(false);
    const restarting = ref(false);
    const profiles = ref([]);
    const selectedName = ref('');
    const isCreating = ref(false);
    const consumers = ref([]);
    const formName = ref('');
    const formDescription = ref('');
    const formAllowed = ref([]);
    const formEntries = ref([]);

    const allowAllWarning = computed(() => formAllowed.value.includes('*'));
    const pluginOptions = computed(() =>
      (props.plugins || []).map((p) => ({ id: p.id, name: p.name || p.id })).sort((a, b) => a.id.localeCompare(b.id))
    );
    const hasRestartableConsumers = computed(() =>
      consumers.value.some((c) => c.isRunning && c.isAuthorized && c.needsRestart)
    );

    async function loadConsumers(name) {
      if (!name) { consumers.value = []; return; }
      try {
        const res = await http(API.plugins.envProfileConsumers(name));
        consumers.value = Array.isArray(res) ? res : [];
      } catch { consumers.value = []; }
    }

    function selectProfile(profile) {
      if (!profile) return;
      isCreating.value = false;
      selectedName.value = profile.name;
      formName.value = profile.name;
      formDescription.value = profile.description || '';
      formAllowed.value = [...(profile.allowedPlugins || [])];
      const list = Array.isArray(profile.entries) && profile.entries.length > 0
        ? profile.entries
        : (profile.keys || []).map((k) => ({ key: k, kind: 'secret', valueType: 'string', displayValue: null, isSet: true, decryptHealthy: true }));
      formEntries.value = list.map((e) => {
        const prot = isProtected(e.kind);
        return {
          key: e.key, kind: e.kind || 'secret', valueType: e.valueType || 'string',
          value: prot ? '' : (e.displayValue || ''), isSet: Boolean(e.isSet), isExisting: true,
          keepExisting: prot && Boolean(e.isSet), description: e.description || '', decryptHealthy: e.decryptHealthy !== false,
        };
      });
      loadConsumers(profile.name);
    }

    function startCreate() {
      isCreating.value = true;
      selectedName.value = '';
      formName.value = '';
      formDescription.value = '';
      formAllowed.value = [];
      formEntries.value = [newEntry()];
      consumers.value = [];
    }

    async function loadProfiles(preferName = '') {
      loading.value = true;
      try {
        const res = await http(API.plugins.envProfiles);
        profiles.value = Array.isArray(res) ? res : [];
        const target = preferName || selectedName.value || props.initialProfile;
        if (target && profiles.value.some((p) => p.name === target)) {
          selectProfile(profiles.value.find((p) => p.name === target));
        } else if (profiles.value.length > 0 && !isCreating.value) {
          selectProfile(profiles.value[0]);
        } else if (profiles.value.length === 0) {
          startCreate();
        }
      } catch (err) {
        toast.error(err?.message || '加载共享环境配置失败');
      } finally { loading.value = false; }
    }

    function onEntryValueInput(entry) {
      if (entry.isExisting && isProtected(entry.kind)) entry.keepExisting = entry.value === '';
    }
    function toggleAllowedPlugin(id) {
      const idx = formAllowed.value.indexOf(id);
      if (idx >= 0) formAllowed.value.splice(idx, 1);
      else formAllowed.value.push(id);
    }

    async function handleSave() {
      const name = (formName.value || '').trim();
      if (!/^[A-Za-z0-9_-]{1,64}$/.test(name)) {
        toast.warning('配置集名称仅允许字母、数字、短横线与下划线（1~64 位）');
        return;
      }
      const entriesPayload = {};
      for (const e of formEntries.value) {
        const k = (e.key || '').trim();
        if (!k) continue;
        const keep = isProtected(e.kind) && e.isExisting && e.value === '' && e.keepExisting;
        entriesPayload[k] = {
          kind: e.kind || 'secret', valueType: e.valueType || 'string',
          value: keep ? null : (e.value ?? ''), keepExisting: keep,
          description: (e.description || '').trim() || null,
        };
      }
      saving.value = true;
      try {
        await http(API.plugins.envProfile(name), {
          method: 'PUT',
          body: { description: (formDescription.value || '').trim(), allowedPlugins: [...formAllowed.value], entries: entriesPayload },
        });
        toast.success(`已保存「${name}」（敏感值已 AES-256-GCM 加密落盘）`);
        emit('changed');
        await loadProfiles(name);
      } catch (err) {
        toast.error(err?.message || '保存共享环境配置失败');
      } finally { saving.value = false; }
    }

    async function handleDelete() {
      const name = selectedName.value;
      if (!name || !confirm(`确定删除共享环境配置集「${name}」？`)) return;
      saving.value = true;
      try {
        await http(API.plugins.envProfile(name), { method: 'DELETE' });
        toast.success(`已删除「${name}」`);
        selectedName.value = '';
        isCreating.value = false;
        emit('changed');
        await loadProfiles();
      } catch (err) { toast.error(err?.message || '删除失败'); }
      finally { saving.value = false; }
    }

    async function handleRestartConsumers() {
      const name = selectedName.value;
      if (!name) return;
      restarting.value = true;
      try {
        const res = await http(API.plugins.envProfileRestartConsumers(name), { method: 'POST' });
        const okCount = res?.restarted?.length || 0;
        const failCount = res?.failed?.length || 0;
        toast[failCount > 0 ? 'warning' : 'success'](failCount > 0 ? `已重启 ${okCount} 个，失败 ${failCount} 个` : `已重启 ${okCount} 个受影响插件`);
        emit('changed');
        await loadConsumers(name);
      } catch (err) { toast.error(err?.message || '重启受影响插件失败'); }
      finally { restarting.value = false; }
    }

    const handleClose = () => { if (!saving.value && !restarting.value) emit('close'); };
    const handleBackdropClick = () => { if (props.closeOnBackdrop) handleClose(); };
    watch(() => props.show, (v) => { if (v) loadProfiles(props.initialProfile); });

    return {
      loading, saving, restarting, profiles, selectedName, isCreating, consumers,
      formName, formDescription, formAllowed, formEntries, allowAllWarning, pluginOptions, hasRestartableConsumers,
      isProtected, selectProfile, startCreate, addEntry: () => formEntries.value.push(newEntry()),
      removeEntry: (i) => formEntries.value.splice(i, 1), onEntryValueInput, toggleAllowedPlugin,
      handleSave, handleDelete, handleRestartConsumers, handleClose, handleBackdropClick,
    };
  },
  template: `
    <Teleport to="body">
      <div v-if="show" class="fixed inset-0 z-sheet pointer-events-auto flex items-center justify-end bg-scrim backdrop-blur-sm" role="dialog" aria-modal="true" aria-label="共享环境变量与密钥" @click.self="handleBackdropClick()">
        <div class="panel w-full max-w-4xl h-full p-0 flex flex-col border-l border-line-subtle rounded-none shadow-2xl">
          <div class="px-4 py-3 bg-surface-1 border-b border-line-subtle/60 flex items-center justify-between shrink-0">
            <div class="flex items-center gap-2 min-w-0">
              <AppIcon name="key" :size="16" class="text-action-soft" />
              <div class="min-w-0">
                <div class="font-display font-semibold text-fg-primary text-sm truncate">共享环境变量与密钥 (SharedEnvProfiles v2)</div>
                <div class="text-xs text-fg-secondary truncate">敏感值采用 AES-256-GCM 加密落盘（只写不回显），按插件白名单最小权限注入</div>
              </div>
            </div>
            <button type="button" class="btn btn-ghost btn-xs p-1 text-fg-secondary hover:text-fg-primary" aria-label="关闭" @click="handleClose()"><AppIcon name="close" :size="16" /></button>
          </div>

          <div class="flex-1 min-h-0 flex flex-col sm:flex-row bg-surface-0 overflow-hidden">
            <div class="w-full sm:w-56 shrink-0 border-b sm:border-b-0 sm:border-r border-line-subtle/50 bg-surface-1/50 flex flex-col max-h-40 sm:max-h-full">
              <div class="p-2 flex items-center justify-between border-b border-line-subtle/40 shrink-0">
                <span class="text-xs font-medium text-fg-secondary">配置集 ({{ profiles.length }})</span>
                <button type="button" class="btn btn-primary btn-xs px-2" @click="startCreate()">+ 新建</button>
              </div>
              <div class="flex-1 overflow-y-auto p-1.5 space-y-1">
                <div v-if="loading" class="text-xs text-fg-muted italic p-2 text-center">加载中...</div>
                <button v-for="p in profiles" :key="p.name" type="button" class="w-full text-left px-2.5 py-2 rounded border transition-colors text-xs space-y-0.5"
                  :class="selectedName === p.name && !isCreating ? 'bg-action/15 border-action/50 text-fg-primary' : 'bg-surface-1/60 border-transparent text-fg-secondary hover:bg-surface-2'"
                  @click="selectProfile(p)">
                  <div class="flex items-center justify-between gap-1">
                    <span class="font-mono font-semibold truncate">{{ p.name }}</span>
                    <span v-if="p.legacyOpenRef" class="text-xs px-1 rounded bg-warning/20 text-warning shrink-0" title="旧版 v1 未设白名单，保存后升级为 v2">v1</span>
                    <span v-else-if="!p.decryptHealthy" class="text-xs px-1 rounded bg-danger/20 text-danger shrink-0" title="主密钥不匹配，部分密文无法解密">异常</span>
                  </div>
                  <div class="text-xs text-fg-muted flex items-center justify-between">
                    <span>{{ (p.entries?.length || p.keys?.length || 0) }} 项</span>
                    <span>授权 {{ (p.allowedPlugins || []).length }}</span>
                  </div>
                </button>
              </div>
            </div>

            <div class="flex-1 min-w-0 overflow-y-auto p-3 space-y-3 select-text">
              <div class="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                <div class="space-y-1">
                  <label class="text-xs text-fg-secondary">配置集名称（envRefs 引用名）</label>
                  <input v-model="formName" :disabled="!isCreating" type="text" class="input w-full text-xs font-mono" placeholder="例如: notify-default" />
                </div>
                <div class="space-y-1">
                  <label class="text-xs text-fg-secondary">用途说明（可选）</label>
                  <input v-model="formDescription" type="text" class="input w-full text-xs" placeholder="例如: 通知插件共享 PushPlus / MQTT 凭据" />
                </div>
              </div>

              <div class="p-2.5 rounded bg-surface-1/70 border border-line-subtle/40 space-y-2 text-xs">
                <div class="flex items-center justify-between gap-2 flex-wrap">
                  <span class="font-semibold text-fg-primary">授权插件白名单（allowedPlugins）</span>
                  <span class="text-xs text-fg-muted">空 = 仅宿主可用；AI 插件禁读密钥明文</span>
                </div>
                <div v-if="allowAllWarning" class="px-2 py-1 rounded bg-warning/15 border border-warning/40 text-warning text-xs">
                  警告：已勾选「*」，建议仅勾选具体插件 ID。
                </div>
                <div class="flex flex-wrap gap-1.5 max-h-28 overflow-y-auto">
                  <label class="inline-flex items-center gap-1 px-2 py-1 rounded border border-warning/40 bg-warning/5 cursor-pointer font-mono text-xs">
                    <input type="checkbox" :checked="formAllowed.includes('*')" @change="toggleAllowedPlugin('*')" /><span>* (全授权)</span>
                  </label>
                  <label v-for="opt in pluginOptions" :key="'allow-' + opt.id" class="inline-flex items-center gap-1 px-2 py-1 rounded border border-line-subtle/60 bg-surface-0/70 cursor-pointer text-xs"
                    :class="formAllowed.includes(opt.id) ? 'border-action/60 text-action-soft' : 'text-fg-secondary'">
                    <input type="checkbox" :checked="formAllowed.includes(opt.id)" @change="toggleAllowedPlugin(opt.id)" /><span class="font-mono">{{ opt.id }}</span>
                  </label>
                </div>
              </div>

              <div class="space-y-2">
                <div class="flex items-center justify-between">
                  <span class="text-xs font-semibold text-fg-primary">变量与密钥条目 ({{ formEntries.length }})</span>
                  <button type="button" class="btn btn-secondary btn-xs" @click="addEntry()">+ 添加条目</button>
                </div>
                <div v-if="formEntries.length === 0" class="text-xs text-fg-muted italic py-3 text-center border border-dashed border-line-subtle/50 rounded">暂无条目</div>
                <div class="space-y-1.5 max-h-72 overflow-y-auto">
                  <div v-for="(entry, idx) in formEntries" :key="'ent-' + idx" class="p-2 rounded bg-surface-1/70 border border-line-subtle/40 space-y-1 text-xs">
                    <div class="grid grid-cols-1 sm:grid-cols-12 gap-1.5 items-center">
                      <input v-model="entry.key" type="text" class="input sm:col-span-4 text-xs font-mono" placeholder="KEY_NAME" />
                      <select v-model="entry.kind" class="input sm:col-span-2 text-xs">
                        <option value="secret">密钥</option>
                        <option value="variable">变量</option>
                        <option value="connection">连接</option>
                      </select>
                      <input v-model="entry.value" :type="isProtected(entry.kind) ? 'password' : 'text'" class="input sm:col-span-5 text-xs font-mono"
                        :placeholder="isProtected(entry.kind) && entry.isExisting && entry.isSet ? '已加密保存（留空保留）' : '请输入值'"
                        autocomplete="new-password" @input="onEntryValueInput(entry)" />
                      <button type="button" class="btn btn-ghost btn-xs sm:col-span-1 text-danger" title="移除" @click="removeEntry(idx)"><AppIcon name="trash" :size="14" /></button>
                    </div>
                    <div v-if="!entry.decryptHealthy" class="text-xs text-danger">解密失败（master.key 可能变更），请重填保存。</div>
                  </div>
                </div>
              </div>

              <div v-if="!isCreating && selectedName" class="p-2.5 rounded bg-surface-1/60 border border-line-subtle/40 space-y-2 text-xs">
                <div class="flex items-center justify-between gap-2 flex-wrap">
                  <span class="font-semibold text-fg-primary">引用此配置集的插件 ({{ consumers.length }})</span>
                  <button v-if="hasRestartableConsumers" type="button" class="btn btn-secondary btn-xs text-warning" :disabled="restarting" @click="handleRestartConsumers()">
                    {{ restarting ? '正在重启...' : '一键重启受影响插件' }}
                  </button>
                </div>
                <div v-if="consumers.length === 0" class="text-xs text-fg-muted">暂无插件声明 envRefs: ["{{ selectedName }}"]</div>
                <div v-else class="space-y-1 max-h-48 overflow-y-auto">
                  <div v-for="c in consumers" :key="c.pluginId" class="flex items-center justify-between gap-2 px-2 py-1 rounded bg-surface-0/70 border border-line-subtle/30">
                    <span class="font-mono text-fg-primary truncate">{{ c.pluginId }}</span>
                    <div class="flex items-center gap-1.5 shrink-0 text-xs">
                      <span :class="c.isAuthorized ? 'text-success' : 'text-danger'">{{ c.isAuthorized ? '已授权' : '未授权' }}</span>
                      <span :class="c.isRunning ? 'text-action-soft' : 'text-fg-muted'">{{ c.isRunning ? '运行中' : '已停止' }}</span>
                      <span v-if="c.needsRestart" class="px-1 rounded bg-warning/20 text-warning">待重启</span>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </div>

          <div class="px-4 py-2.5 bg-surface-1 border-t border-line-subtle/60 flex items-center justify-between gap-2 shrink-0">
            <div><button v-if="!isCreating && selectedName" type="button" class="btn btn-secondary btn-xs text-danger" :disabled="saving" @click="handleDelete()">删除配置集</button></div>
            <div class="flex items-center gap-2">
              <button type="button" class="btn btn-secondary btn-xs" :disabled="saving" @click="handleClose()">关闭</button>
              <button type="button" class="btn btn-primary btn-xs" :disabled="saving" @click="handleSave()">{{ saving ? '保存中...' : '保存配置集' }}</button>
            </div>
          </div>
        </div>
      </div>
    </Teleport>
  `,
});
