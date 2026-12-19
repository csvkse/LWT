import { computed, defineComponent, ref, watch } from 'vue';
import { http } from '../../api/client.js';
import { API } from '../../config.js';
import { toast } from '../../store/toast.js';
import AppIcon from '../AppIcon.js';

export default defineComponent({
  name: 'PluginConfigDrawer',
  components: { AppIcon },
  props: {
    closeOnBackdrop: { type: Boolean, default: true },
    show: {
      type: Boolean,
      default: false,
    },
    plugin: {
      type: Object,
      default: null,
    },
  },
  emits: ['close', 'saved'],
  setup(props, { emit }) {
    const loading = ref(false);
    const saving = ref(false);
    const hasSchema = ref(false);
    const autoRestart = ref(true);
    const values = ref({});
    const secretSet = ref({});

    const schemaProperties = computed(() => {
      const declared = props.plugin?.manifest?.configSchema?.properties;
      return declared && typeof declared === 'object' && !Array.isArray(declared) ? declared : {};
    });

    const fields = computed(() => {
      return Object.entries(schemaProperties.value).map(([key, prop]) => {
        const definition = prop && typeof prop === 'object' ? prop : {};
        const isSecret = definition['x-secret'] === true;
        const restart = definition['x-restart-required'] === true;
        const enumOptions = Array.isArray(definition.enum)
          ? definition.enum.map((item) => ({ value: JSON.stringify(item), label: String(item) }))
          : null;

        let kind = 'text';
        if (isSecret) kind = 'secret';
        else if (definition.type === 'boolean') kind = 'boolean';
        else if (enumOptions) kind = 'enum';
        else if (definition.type === 'number' || definition.type === 'integer') kind = 'number';

        return {
          key,
          label: definition.title || key,
          description: definition.description || '',
          required: definition.required === true,
          restart,
          kind,
          enumOptions,
          placeholder: definition['x-placeholder'] || definition.placeholder || '',
        };
      });
    });

    watch(
      () => [props.show, props.plugin],
      ([show, p]) => {
        if (show && p) {
          autoRestart.value = true;
          loadConfig();
        }
      },
      { immediate: true }
    );

    function initValues(config, secrets) {
      const next = {};
      for (const field of fields.value) {
        const raw = config && Object.prototype.hasOwnProperty.call(config, field.key) ? config[field.key] : undefined;
        if (field.kind === 'secret') {
          next[field.key] = '';
        } else if (field.kind === 'boolean') {
          next[field.key] = raw === true;
        } else if (field.kind === 'enum') {
          const rendered = raw === undefined ? '' : JSON.stringify(raw);
          next[field.key] = field.enumOptions.some((option) => option.value === rendered) ? rendered : '';
        } else if (field.kind === 'number') {
          next[field.key] = raw === undefined || raw === null ? '' : raw;
        } else {
          next[field.key] = raw === undefined || raw === null ? '' : String(raw);
        }
      }
      values.value = next;
      secretSet.value = secrets && typeof secrets === 'object' ? { ...secrets } : {};
    }

    async function loadConfig() {
      if (!props.plugin) return;
      loading.value = true;
      try {
        const res = await http(API.plugins.config(props.plugin.id), { method: 'GET' });
        if (res.ok && res.data) {
          hasSchema.value = Boolean(res.data.hasSchema);
          initValues(res.data.config || {}, res.data.secrets || {});
        } else {
          toast.error(res.message || '获取插件配置失败');
        }
      } catch (err) {
        toast.error('请求插件配置异常: ' + err.message);
      } finally {
        loading.value = false;
      }
    }

    function buildPayload() {
      const config = {};
      const secrets = {};
      for (const field of fields.value) {
        const value = values.value[field.key];
        if (field.kind === 'secret') {
          // 留空表示不覆盖已保存的密钥。
          if (typeof value === 'string' && value.length > 0) secrets[field.key] = value;
          continue;
        }
        if (field.kind === 'enum') {
          if (value === '') continue;
          try { config[field.key] = JSON.parse(value); } catch { continue; }
        } else if (field.kind === 'number') {
          if (value === '' || value === null || value === undefined) continue;
          config[field.key] = Number(value);
        } else if (field.kind === 'boolean') {
          config[field.key] = Boolean(value);
        } else if (value !== null && value !== undefined) {
          config[field.key] = String(value);
        }
      }
      return { config, secrets, autoRestart: autoRestart.value };
    }

    async function handleSave() {
      if (!props.plugin) return;
      saving.value = true;
      try {
        const res = await http(API.plugins.config(props.plugin.id), {
          method: 'PUT',
          body: buildPayload(),
        });
        if (!res.ok) {
          toast.error(res.message || '保存插件配置失败');
          return;
        }
        const data = res.data || {};
        if (data.ok === false) {
          toast.error(data.error || '保存插件配置失败');
          return;
        }
        if (data.restartTriggered) {
          toast.success('配置已保存，插件已自动重启');
        } else if (data.restartRecommended) {
          toast.warning('配置已保存，需重启插件后生效');
        } else {
          toast.success('配置已保存');
        }
        emit('saved');
      } catch (err) {
        toast.error('保存插件配置异常: ' + err.message);
      } finally {
        saving.value = false;
      }
    }

    function handleClose() {
      emit('close');
    }

    function handleBackdropClick() {
      if (!props.closeOnBackdrop) return;
      if (!saving.value) handleClose();
    }

    return {
      handleBackdropClick,
      loading,
      saving,
      hasSchema,
      autoRestart,
      values,
      secretSet,
      fields,
      handleSave,
      handleClose,
    };
  },
  template: `
    <Teleport to="body">
    <div v-if="show && plugin" class="fixed inset-0 z-sheet pointer-events-auto flex items-center justify-end bg-scrim backdrop-blur-sm" role="dialog" aria-modal="true" aria-label="插件配置中心" @click.self="handleBackdropClick()">
      <div class="panel w-full max-w-xl h-full p-0 flex flex-col border-l border-warning/40 rounded-none shadow-2xl">
        <!-- 抽屉头部 -->
        <div class="px-4 py-3 bg-surface-1 border-b border-line-subtle/60 flex items-center justify-between shrink-0">
          <div class="flex items-center gap-2 min-w-0">
            <AppIcon class="text-lg" name="settings" :size="16" />
            <div class="min-w-0">
              <div class="font-display font-semibold text-fg-primary text-sm truncate">
                插件配置中心 - {{ plugin.name }}
              </div>
              <div class="text-xs text-fg-secondary font-mono truncate">
                ID: {{ plugin.id }} (共 {{ fields.length }} 个配置项)
              </div>
            </div>
          </div>
          <button
            type="button"
            class="btn btn-ghost btn-xs p-1 text-fg-secondary hover:text-fg-primary"
            @click="handleClose()"
           aria-label="关闭"><AppIcon name="close" :size="16" /></button>
        </div>

        <!-- 配置表单 -->
        <div class="flex-1 p-3 bg-surface-0 overflow-y-auto space-y-3 select-text">
          <div v-if="loading" class="text-fg-muted italic py-4 text-center text-xs">
            加载插件配置中...
          </div>
          <div v-else-if="!hasSchema || fields.length === 0" class="text-fg-muted italic py-4 text-center text-xs">
            该插件未声明 configSchema，暂无可视化配置项
          </div>
          <div
            v-for="field in fields"
            :key="field.key"
            class="p-2.5 rounded bg-surface-1/70 border border-line-subtle/40 space-y-1.5 text-xs"
          >
            <div class="flex items-center gap-2 flex-wrap">
              <label class="font-semibold text-fg-primary font-mono break-all" :for="'plugin-config-' + field.key">
                {{ field.label }}
                <span v-if="field.required" class="text-danger">*</span>
              </label>
              <span v-if="field.restart" class="text-xs px-1.5 py-0.2 rounded border bg-warning/10 border-warning/30 text-warning">需重启</span>
              <span v-if="field.kind === 'secret'" class="text-xs px-1.5 py-0.2 rounded border bg-info/10 border-info/30 text-info">密钥</span>
            </div>
            <div v-if="field.description" class="text-fg-muted leading-relaxed">{{ field.description }}</div>

            <label v-if="field.kind === 'boolean'" class="flex items-center gap-2 cursor-pointer">
              <input :id="'plugin-config-' + field.key" v-model="values[field.key]" type="checkbox" class="accent-action" />
              <span class="text-fg-secondary">{{ values[field.key] ? '已启用' : '未启用' }}</span>
            </label>

            <select
              v-else-if="field.kind === 'enum'"
              :id="'plugin-config-' + field.key"
              v-model="values[field.key]"
              class="input-base font-mono w-full"
            >
              <option value="">（未设置）</option>
              <option v-for="option in field.enumOptions" :key="option.value" :value="option.value">{{ option.label }}</option>
            </select>

            <input
              v-else-if="field.kind === 'number'"
              :id="'plugin-config-' + field.key"
              v-model="values[field.key]"
              type="number"
              class="input-base font-mono w-full"
              :placeholder="field.placeholder || '请输入数值'"
            />

            <input
              v-else-if="field.kind === 'secret'"
              :id="'plugin-config-' + field.key"
              v-model="values[field.key]"
              type="password"
              autocomplete="new-password"
              class="input-base font-mono w-full"
              :placeholder="secretSet[field.key] ? '已设置，留空保持不变' : '请输入密钥'"
            />

            <input
              v-else
              :id="'plugin-config-' + field.key"
              v-model="values[field.key]"
              type="text"
              class="input-base font-mono w-full"
              :placeholder="field.placeholder || '请输入配置值'"
            />
          </div>
        </div>

        <!-- 底部操作区 -->
        <div class="p-3 bg-surface-1 border-t border-line-subtle/60 flex flex-wrap items-center justify-between gap-2 min-w-0 max-w-full">
          <label class="flex items-center gap-2 text-xs cursor-pointer select-none">
            <input v-model="autoRestart" type="checkbox" class="accent-action" />
            <span class="text-fg-secondary">保存并在需要时自动重启</span>
          </label>
          <div class="flex items-center gap-2">
            <button type="button" class="btn btn-ghost btn-xs" @click="handleClose()">取消</button>
            <button
              type="button"
              class="btn btn-primary btn-xs flex items-center gap-1.5"
              :disabled="saving || loading || !hasSchema"
              @click="handleSave()"
            >
              <span>{{ saving ? '保存中...' : '保存配置' }}</span>
            </button>
          </div>
        </div>
      </div>
    </div>
    </Teleport>
  `,
});
