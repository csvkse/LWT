import { computed, defineComponent, onMounted, onUnmounted, ref } from 'vue';
import { http } from '../api/client.js';
import { API } from '../config.js';
import AppIcon from './AppIcon.js';
import {
  applyMountOption, defaultOptionsForBackend, getFallbackSchema, isRcloneBackend,
  parseMountOptions, serializeMountOptions, validateMountOptions,
} from './MountOptionsCore.js';

export {
  applyMountOption, defaultOptionsForBackend, isRcloneBackend,
  parseMountOptions, serializeMountOptions, validateMountOptions,
};

const PRIMARY_KEYS = {
  smb: ['vers', 'uid', 'gid'],
  webdav: ['--vfs-cache-mode', '--dir-cache-time', '--timeout'],
  sftp: ['--vfs-cache-mode', '--sftp-concurrency', '--dir-cache-time'],
  s3: ['--vfs-cache-mode', '--s3-chunk-size', '--dir-cache-time'],
};

function pick(source, camel, pascal) {
  if (!source) return undefined;
  return source[camel] !== undefined ? source[camel] : source[pascal];
}

function normalizeRemoteSchema(raw, fallbackBackend) {
  const fields = (pick(raw, 'fields', 'Fields') || []).map((f) => {
    const validation = pick(f, 'validation', 'Validation');
    return {
      Key: pick(f, 'key', 'Key'),
      Label: pick(f, 'label', 'Label'),
      Type: pick(f, 'type', 'Type') || 'text',
      DefaultValue: pick(f, 'defaultValue', 'DefaultValue') ?? null,
      Help: pick(f, 'help', 'Help') || '',
      Group: pick(f, 'group', 'Group') || '',
      Options: (pick(f, 'options', 'Options') || []).map((o) => ({ Value: pick(o, 'value', 'Value'), Label: pick(o, 'label', 'Label') })),
      Validation: validation ? {
        Pattern: pick(validation, 'pattern', 'Pattern'),
        Min: pick(validation, 'min', 'Min'),
        Max: pick(validation, 'max', 'Max'),
        Message: pick(validation, 'message', 'Message'),
      } : null,
    };
  }).filter((f) => f.Key);
  return {
    backend: pick(raw, 'backend', 'Backend') || fallbackBackend,
    label: pick(raw, 'label', 'Label') || '',
    fields,
  };
}

let cachedSchemas = null;

export default defineComponent({
  name: 'MountOptionsEditor',
  props: {
    modelValue: { type: String, default: '' },
    backend: { type: String, default: 'smb' },
  },
  emits: ['update:modelValue'],
  components: { AppIcon },
  setup(props, { emit }) {
    const remoteSchemas = ref([]);
    const loading = ref(false);
    const rawOpen = ref(false);
    let disposed = false;

    onMounted(async () => {
      if (cachedSchemas) { remoteSchemas.value = cachedSchemas; return; }
      loading.value = true;
      try {
        const result = await http(API.mounts.optionSchemas, { method: 'GET' });
        if (result.ok && Array.isArray(result.data)) {
          cachedSchemas = result.data;
          if (!disposed) remoteSchemas.value = result.data;
        }
      } catch { /* 网络异常时回退本地默认 schema */ } finally {
        if (!disposed) loading.value = false;
      }
    });
    onUnmounted(() => { disposed = true; });

    const schema = computed(() => {
      const backend = String(props.backend || 'smb').toLowerCase();
      const remote = remoteSchemas.value.find((s) => String(pick(s, 'backend', 'Backend') || '').toLowerCase() === backend);
      if (remote) return normalizeRemoteSchema(remote, backend);
      return getFallbackSchema(backend);
    });

    const tokens = computed(() => parseMountOptions(props.backend, props.modelValue));
    const analysis = computed(() => validateMountOptions(props.backend, props.modelValue));
    const separatorHint = computed(() => (isRcloneBackend(props.backend)
      ? '空格分隔的 rclone CLI 标志，例如 --vfs-cache-mode=writes --allow-other'
      : '逗号分隔的挂载选项，例如 vers=3.0,uid=1001,gid=1001,ro'));

    function fieldValue(field) {
      const token = tokens.value.find((t) => t.key === String(field.Key).toLowerCase());
      if (!token) return field.Type === 'checkbox' ? false : '';
      if (field.Type === 'checkbox') return token.value === null ? true : ['true', '1', 'yes', 'on'].includes(String(token.value).trim().toLowerCase());
      return token.value ?? '';
    }

    const primaryKeys = computed(() => {
      const keys = PRIMARY_KEYS[String(props.backend || 'smb').toLowerCase()] || [];
      const nonBool = schema.value.fields.filter((f) => f.Type !== 'checkbox');
      const ordered = keys.filter((key) => nonBool.some((f) => String(f.Key).toLowerCase() === key));
      for (const field of nonBool) {
        if (ordered.length < 3 && !ordered.includes(String(field.Key).toLowerCase())) ordered.push(String(field.Key).toLowerCase());
      }
      return ordered;
    });
    function isPrimary(field) {
      return primaryKeys.value.includes(String(field.Key).toLowerCase());
    }
    const enabledCount = computed(() => schema.value.fields.filter((f) => {
      const token = tokens.value.find((t) => t.key === String(f.Key).toLowerCase());
      if (!token) return false;
      return f.Type === 'checkbox' ? (token.value === null || String(token.value).trim().toLowerCase() !== 'false') : true;
    }).length);

    function applyAndEmit(field, value) {
      emit('update:modelValue', applyMountOption(props.backend, props.modelValue, field, value));
    }
    function onFieldInput(field, event) { applyAndEmit(field, event.target.value); }
    function onCheckboxChange(field, event) { applyAndEmit(field, event.target.checked); }
    function onRawInput(event) { emit('update:modelValue', event.target.value); }
    function resetDefaults() { emit('update:modelValue', defaultOptionsForBackend(props.backend)); }
    function onRawToggle(event) { rawOpen.value = event.target.open; }

    return {
      schema, analysis, loading, separatorHint, rawOpen, fieldValue,
      primaryKeys, isPrimary, enabledCount,
      onFieldInput, onCheckboxChange, onRawInput, onRawToggle, resetDefaults,
    };
  },
  computed: {
    isRclone() { return isRcloneBackend(this.backend); },
  },
  template: `
    <section class="rounded-lg border border-line-subtle bg-surface-2/40 p-3 flex flex-col gap-3">
      <div class="flex items-center justify-between gap-2 flex-wrap">
        <div class="flex items-center gap-2 min-w-0">
          <span class="text-xs font-medium text-fg-secondary truncate" :title="schema.label || '协议挂载选项'">{{ schema.label || '协议挂载选项' }}</span>
          <span class="badge" :class="enabledCount ? 'badge-action' : ''">{{ enabledCount }} 项已配置</span>
          <span v-if="loading" class="text-xs text-fg-muted">加载中…</span>
          <span v-if="analysis.invalid.length" class="badge badge-warning">{{ analysis.invalid.length }} 项告警</span>
        </div>
        <button type="button" class="btn btn-xs btn-ghost" @click="resetDefaults()">
          <AppIcon name="rotateCcw" :size="12" /> 恢复默认
        </button>
      </div>

      <div v-if="schema.fields.some((f) => f.Type === 'checkbox')" class="flex flex-wrap gap-2">
        <template v-for="field in schema.fields" :key="field.Key">
        <label v-if="field.Type === 'checkbox'"
          class="inline-flex items-center gap-2 rounded-md border px-2.5 py-1.5 text-xs cursor-pointer transition-colors"
          :class="fieldValue(field)
            ? 'border-action/50 bg-action/10 text-action-soft'
            : 'border-line-subtle bg-surface-2 text-fg-secondary hover:border-line-default'"
          :title="field.Help">
          <input type="checkbox" class="accent-action" :checked="fieldValue(field)" @change="onCheckboxChange(field, $event)" />
          <span class="whitespace-nowrap">{{ field.Label }}</span>
        </label>
        </template>
      </div>

      <div v-if="primaryKeys.length" class="grid grid-cols-1 sm:grid-cols-3 gap-2">
        <template v-for="field in schema.fields" :key="'p-' + field.Key">
        <label v-if="field.Type !== 'checkbox' && isPrimary(field)" class="block min-w-0">
          <span class="mb-1 flex items-center gap-1 text-xs text-fg-muted">
            <span class="truncate">{{ field.Label }}</span>
            <span v-if="field.Help" class="cursor-help text-fg-muted" :title="field.Help">?</span>
          </span>
          <select v-if="field.Type === 'select'" class="input font-mono" :value="fieldValue(field)" @change="onFieldInput(field, $event)">
            <option value="">（默认 / 不指定）</option>
            <option v-for="opt in field.Options" :key="opt.Value" :value="opt.Value">{{ opt.Label }}</option>
          </select>
          <input v-else class="input font-mono" :type="field.Type === 'number' ? 'number' : 'text'" :value="fieldValue(field)" :placeholder="field.DefaultValue ?? ''" @input="onFieldInput(field, $event)" />
        </label>
        </template>
      </div>

      <div v-if="schema.fields.some((f) => f.Type !== 'checkbox' && !isPrimary(f))" class="grid grid-cols-2 sm:grid-cols-3 gap-2">
        <template v-for="field in schema.fields" :key="'s-' + field.Key">
        <label v-if="field.Type !== 'checkbox' && !isPrimary(field)" class="block min-w-0">
          <span class="mb-1 flex items-center gap-1 text-xs text-fg-muted">
            <span class="truncate">{{ field.Label }}</span>
            <span v-if="field.Help" class="cursor-help text-fg-muted" :title="field.Help">?</span>
          </span>
          <select v-if="field.Type === 'select'" class="input font-mono" :value="fieldValue(field)" @change="onFieldInput(field, $event)">
            <option value="">（默认 / 不指定）</option>
            <option v-for="opt in field.Options" :key="opt.Value" :value="opt.Value">{{ opt.Label }}</option>
          </select>
          <input v-else class="input font-mono" :type="field.Type === 'number' ? 'number' : 'text'" :value="fieldValue(field)" :placeholder="field.DefaultValue ?? ''" @input="onFieldInput(field, $event)" />
        </label>
        </template>
      </div>

      <details class="rounded-md border border-line-subtle bg-surface-1/60 px-3 py-2" @toggle="onRawToggle($event)">
        <summary class="flex cursor-pointer list-none items-center gap-2 text-xs text-fg-secondary hover:text-fg-primary">
          <span class="inline-block transition-transform" :class="rawOpen ? 'rotate-90' : ''"><AppIcon name="back" :size="12" /></span>
          <span class="whitespace-nowrap">高级设置（手写原始挂载选项）</span>
          <code class="min-w-0 flex-1 truncate font-mono text-fg-muted" :title="modelValue">{{ modelValue || '未配置自定义选项' }}</code>
        </summary>
        <div class="mt-2 flex flex-col gap-2">
          <input class="input font-mono" :value="modelValue" @input="onRawInput($event)" :placeholder="separatorHint" />
          <p class="text-xs text-fg-muted leading-relaxed">{{ separatorHint }}。上方 GUI 只更新对应选项，手写的未知选项与顺序会完整保留。</p>
          <div v-if="analysis.unknown.length" class="rounded border border-line-subtle bg-surface-2/60 px-2 py-1.5 text-xs text-fg-secondary">
            已保留未知选项：<code class="font-mono text-action-soft">{{ analysis.unknown.join(isRclone ? ' ' : ',') }}</code>
          </div>
          <div v-if="analysis.invalid.length" class="rounded border border-warning/40 bg-warning/5 px-2 py-1.5 text-xs text-warning leading-relaxed">
            校验提示：{{ analysis.invalid.join('；') }}
          </div>
        </div>
      </details>
    </section>
  `,
});
