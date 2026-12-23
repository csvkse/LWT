import { defineComponent, ref, watch } from 'vue';

export default defineComponent({
  name: 'RemoteHostFileDialog',
  props: { dialog: { type: Object, default: null } },
  emits: ['confirm', 'cancel'],
  setup(props, { emit }) {
    const value = ref('');
    watch(() => props.dialog, (next) => {
      value.value = next?.initialValue ?? '';
    }, { immediate: true });

    function confirm() { emit('confirm', value.value); }
    function cancel() { emit('cancel'); }
    return { value, confirm, cancel };
  },
  template: `
    <div v-if="dialog" class="fixed inset-0 z-modal flex items-center justify-center bg-scrim-strong backdrop-blur-sm p-4" role="dialog" aria-modal="true" :aria-label="dialog.title || '文件操作'" data-backdrop-dismiss="locked">
      <div class="panel w-full max-w-sm p-5 flex flex-col gap-4 border-line-strong">
        <h3 class="font-semibold text-fg-primary text-sm">{{ dialog.title }}</h3>
        <div>
          <label class="block text-fg-secondary text-xs mb-1">{{ dialog.label || '输入' }}</label>
          <input
            v-model="value"
            type="text"
            class="input font-mono"
            :placeholder="dialog.placeholder || ''"
            @keyup.enter="confirm()"
          />
          <p v-if="dialog.hint" class="text-fg-muted text-xs mt-1">{{ dialog.hint }}</p>
        </div>
        <div class="flex items-center justify-end gap-2">
          <button type="button" class="btn btn-secondary btn-xs" @click="cancel()">取消</button>
          <button type="button" class="btn btn-primary btn-xs" :disabled="dialog.saving" @click="confirm()">{{ dialog.confirmText || '确认' }}</button>
        </div>
      </div>
    </div>
  `,
});
