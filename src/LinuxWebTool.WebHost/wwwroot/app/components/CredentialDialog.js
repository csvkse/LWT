import { defineComponent, reactive, ref } from 'vue';
import { useRouter } from 'vue-router';
import { http } from '../api/client.js';
import { API } from '../config.js';
import { auth, clearLocalAuth } from '../store/auth.js';
import { toast } from '../store/toast.js';

/**
 * 修改用户名 / 密码弹窗。
 * 从 AppLayout 抽离：AppLayout 已接近 FE-FILE-SIZE-LIMIT 上限，
 * 且凭据表单与布局职责无关（单一职责）。
 */
export default defineComponent({
  name: 'CredentialDialog',
  props: {
    open: { type: Boolean, default: false },
  },
  emits: ['close'],
  setup(props, { emit }) {
    const router = useRouter();
    const saving = ref(false);
    const form = reactive({ currentPassword: '', newUserName: '', newPassword: '', confirm: '' });

    function reset() { Object.assign(form, { currentPassword: '', newUserName: '', newPassword: '', confirm: '' });
    }

    function close() {
      reset();
      emit('close');
    }

    async function save() {
      if (!form.currentPassword) return toast.error('请输入当前密码');
      if (!form.newUserName && !form.newPassword) return toast.error('新用户名与新密码至少填写一项');
      if (form.newPassword && form.newPassword.length < 12) return toast.error('新密码至少 12 位');
      if (form.newPassword && form.newPassword !== form.confirm) return toast.error('两次输入的新密码不一致');
      saving.value = true;
      try {
        const result = await http(API.auth.changeCredential, {
          method: 'POST',
          body: {
            currentPassword: form.currentPassword,
            newUserName: form.newUserName || null,
            newPassword: form.newPassword || null,
          },
        });
        if (result.ok) {
          toast.success('凭据已更新，请使用新凭据重新登录');
          emit('close');
          clearLocalAuth();
          router.push('/login');
        }
      } finally {
        saving.value = false;
      }
    }

    return { auth, saving, form, close, save };
  },
  template: `
    <div v-if="open" class="fixed inset-0 z-sheet flex items-center justify-center bg-scrim-strong backdrop-blur-sm p-4" data-backdrop-dismiss="locked" role="dialog" aria-modal="true" aria-label="修改用户名 / 密码">
      <div class="panel w-full max-w-sm p-5">
        <h3 class="font-display text-base text-action-soft mb-4">修改用户名 / 密码</h3>
        <div class="flex flex-col gap-3">
          <label class="block">
            <span class="text-xs text-fg-muted mb-1 block">当前密码 *</span>
            <input class="input" type="password" v-model="form.currentPassword" autocomplete="current-password" />
          </label>
          <p class="text-xs text-fg-muted leading-relaxed">忘记当前密码？查看程序启动日志或 data/admin.json 的 generatedPassword 字段；也可用环境变量 Admin__Password 直接覆盖。</p>
          <label class="block">
            <span class="text-xs text-fg-muted mb-1 block">新用户名（留空则不修改，当前：{{ auth.userName }}）</span>
            <input class="input" v-model="form.newUserName" autocomplete="off" />
          </label>
          <label class="block">
            <span class="text-xs text-fg-muted mb-1 block">新密码（留空则不修改，至少 12 位）</span>
            <input class="input" type="password" v-model="form.newPassword" autocomplete="new-password" />
          </label>
          <label class="block">
            <span class="text-xs text-fg-muted mb-1 block">确认新密码</span>
            <input class="input" type="password" v-model="form.confirm" autocomplete="new-password" @keyup.enter="save()" />
          </label>
        </div>
        <div class="flex justify-end gap-2 mt-5">
          <button class="btn" @click="close()">取消</button>
          <button class="btn btn-primary" :disabled="saving" @click="save()">{{ saving ? '保存中…' : '保存' }}</button>
        </div>
      </div>
    </div>
  `,
});
