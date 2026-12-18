import { defineComponent, reactive, ref, watch } from 'vue';
import { CYBER_COLOR_PALETTE } from '../../utils/pluginVisualAdapter.js';
import { updatePluginPreference } from '../../store/pluginPrefs.js';
import { toast } from '../../store/toast.js';
import AppIcon from '../AppIcon.js';

const PRESET_ICONS = ['⚡', '🔌', '🧩', '🚀', '🛡️', '🐳', '📦', '🌐', '🤖', '🗄️', '🔍', '⚙️', '🔧', '📡'];

export default defineComponent({
  name: 'PluginCustomizeModal',
  components: { AppIcon },
  props: {
    show: { type: Boolean, default: false },
    plugin: { type: Object, default: null },
    pref: { type: Object, default: null },
    groups: { type: Array, default: () => [] },
  },
  emits: ['close'],
  setup(props, { emit }) {
    const saving = ref(false);
    const form = reactive({
      alias: '',
      customIcon: '',
      colorToken: '',
      groupId: '',
      isFavorite: false,
      pinToDock: false,
    });

    watch(() => [props.show, props.plugin, props.pref], ([visible]) => {
      if (!visible || !props.plugin) return;
      form.alias = props.pref?.alias || '';
      form.customIcon = props.pref?.customIcon || '';
      form.colorToken = props.pref?.colorToken || '';
      form.groupId = props.pref?.groupId || '';
      form.isFavorite = Boolean(props.pref?.isFavorite);
      form.pinToDock = Boolean(props.pref?.pinToDock);
    }, { immediate: true });

    async function save() {
      if (!props.plugin) return;
      saving.value = true;
      try {
        const res = await updatePluginPreference(props.plugin.id, {
          alias: form.alias.trim(),
          customIcon: form.customIcon.trim(),
          colorToken: form.colorToken || null,
          clearColor: !form.colorToken,
          groupId: form.groupId || null,
          clearGroup: !form.groupId,
          isFavorite: form.isFavorite,
          pinToDock: form.pinToDock,
        });
        if (res.ok) {
          toast.success(`已保存 [${props.plugin.name}] 个性化设置`);
          emit('close');
        } else {
          toast.error(res.message || '保存失败');
        }
      } catch (err) {
        toast.error('保存异常: ' + (err.message || '未知错误'));
      } finally {
        saving.value = false;
      }
    }

    return { CYBER_COLOR_PALETTE, PRESET_ICONS, saving, form, save, emit };
  },
  template: `
    <div v-if="show && plugin" class="fixed inset-0 z-modal flex items-center justify-center bg-scrim-strong backdrop-blur-sm p-4" @click.self="emit('close')" role="dialog" aria-modal="true" aria-label="自定义工具样式与分组">
      <div class="panel w-full max-w-md p-5 space-y-4 bg-surface-0/95 border border-line-subtle">
        <div class="flex items-center justify-between border-b border-line-subtle/50 pb-2.5">
          <div>
            <h3 class="text-sm font-semibold text-fg-primary flex items-center gap-1.5"><AppIcon name="palette" :size="16" /> 自定义工具样式与分组</h3>
            <p class="text-xs text-fg-secondary font-mono mt-0.5">{{ plugin.name }} ({{ plugin.id }})</p>
          </div>
          <button type="button" class="text-fg-secondary hover:text-fg-primary text-sm" @click="emit('close')" aria-label="关闭"><AppIcon name="close" :size="16" /></button>
        </div>

        <div class="space-y-3 text-xs">
          <label class="block">
            <span class="text-fg-secondary mb-1 block">自定义显示别名（留空使用原名）</span>
            <input v-model="form.alias" type="text" class="input bg-surface-1/90 border-line-subtle text-fg-primary" placeholder="例如：本地 AI 网关" />
          </label>

          <div>
            <span class="text-fg-secondary mb-1 block">自定义图标（Emoji）</span>
            <div class="flex items-center gap-2">
              <input v-model="form.customIcon" type="text" class="input w-20 text-center bg-surface-1/90 border-line-subtle text-fg-primary" placeholder="默认" />
              <div class="flex flex-wrap gap-1 flex-1">
                <button v-for="ic in PRESET_ICONS" :key="ic" type="button" class="px-1.5 py-1 rounded border border-line-subtle/60 bg-surface-1/80 hover:border-action-hover text-xs" @click="form.customIcon = ic">{{ ic }}</button>
                <button v-if="form.customIcon" type="button" class="px-1.5 py-1 rounded border border-line-subtle/60 text-xs text-fg-secondary hover:text-fg-primary" @click="form.customIcon = ''">默认</button>
              </div>
            </div>
          </div>

          <div>
            <span class="text-fg-secondary mb-1.5 block">强调色板（暗黑主题安全对比度）</span>
            <div class="flex flex-wrap items-center gap-2">
              <button
                v-for="c in CYBER_COLOR_PALETTE"
                :key="c.key"
                type="button"
                class="flex items-center gap-1.5 px-2 py-1 rounded border text-xs transition-colors"
                :class="form.colorToken === c.key ? 'border-action-hover bg-surface-2 text-fg-primary' : 'border-line-subtle/60 bg-surface-1/70 text-fg-secondary hover:border-line-control'"
                @click="form.colorToken = c.key"
              >
                <span class="w-2.5 h-2.5 rounded-full" :class="c.swatch"></span>
                <span>{{ c.label }}</span>
              </button>
              <button v-if="form.colorToken" type="button" class="text-xs text-fg-secondary hover:text-fg-primary underline ml-1" @click="form.colorToken = ''">恢复默认</button>
            </div>
          </div>

          <label class="block">
            <span class="text-fg-secondary mb-1 block">所属自定义分组</span>
            <select v-model="form.groupId" class="input bg-surface-1/90 border-line-subtle text-fg-primary">
              <option value="">未分组</option>
              <option v-for="g in groups" :key="g.id" :value="g.id">{{ g.icon }} {{ g.name }}</option>
            </select>
          </label>

          <div class="flex items-center gap-4 pt-1">
            <label class="flex items-center gap-2 cursor-pointer text-fg-primary">
              <input v-model="form.isFavorite" type="checkbox" class="rounded border-line-subtle bg-surface-1 text-warning" />
              <span>⭐ 收藏置顶</span>
            </label>
            <label class="flex items-center gap-2 cursor-pointer text-fg-primary">
              <input v-model="form.pinToDock" type="checkbox" class="rounded border-line-subtle bg-surface-1 text-action" />
              <span class="inline-flex items-center gap-1.5"><AppIcon name="star" :size="14" /> 固定到顶部快速栏</span>
            </label>
          </div>
        </div>

        <div class="flex justify-end gap-2 pt-3 border-t border-line-subtle/50">
          <button type="button" class="btn btn-xs" @click="emit('close')">取消</button>
          <button type="button" class="btn btn-primary btn-xs" :disabled="saving" @click="save()">{{ saving ? '保存中…' : '保存设置' }}</button>
        </div>
      </div>
    </div>
  `,
});
