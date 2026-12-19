import { defineComponent, reactive, ref } from 'vue';
import { useRouter } from 'vue-router';
import { http } from '../../api/client.js';
import { API } from '../../config.js';
import { auth, logout } from '../../store/auth.js';
import { toast } from '../../store/toast.js';

export default defineComponent({
  name: 'SettingsSecurityTab',
  setup() {
    const router = useRouter(); const saving = ref(false);
    const form = reactive({ currentPassword: '', newUserName: '', newPassword: '', confirm: '' });
    async function save() {
      if (!form.currentPassword) return toast.error('请输入当前密码');
      if (!form.newUserName && !form.newPassword) return toast.error('新用户名与新密码至少填写一项');
      if (form.newPassword && form.newPassword.length < 6) return toast.error('新密码至少 6 位');
      if (form.newPassword && form.newPassword !== form.confirm) return toast.error('两次输入的新密码不一致');
      saving.value = true;
      try { const result = await http(API.auth.changeCredential, { method: 'POST', body: { currentPassword: form.currentPassword, newUserName: form.newUserName || null, newPassword: form.newPassword || null } }); if (result.ok) { toast.success('凭据已更新，请重新登录'); logout(); router.push('/login'); } }
      finally { saving.value = false; }
    }
    return { auth, form, saving, save, router };
  },
  template: `
    <section class="panel p-4 flex flex-col gap-3 min-w-0"><div><h2 class="text-base font-semibold">账号与安全</h2><p class="text-xs text-fg-muted mt-1">修改管理员用户名或密码；保存后需要重新登录。</p></div>
      <label class="text-xs text-fg-secondary">当前密码<input v-model="form.currentPassword" type="password" class="input mt-1" autocomplete="current-password" /></label>
      <label class="text-xs text-fg-secondary">新用户名（当前：{{ auth.userName }}）<input v-model="form.newUserName" class="input mt-1" autocomplete="off" /></label>
      <label class="text-xs text-fg-secondary">新密码（至少 6 位）<input v-model="form.newPassword" type="password" class="input mt-1" autocomplete="new-password" /></label>
      <label class="text-xs text-fg-secondary">确认新密码<input v-model="form.confirm" type="password" class="input mt-1" autocomplete="new-password" /></label>
      <button class="btn btn-primary self-start" :disabled="saving" @click="save()">{{ saving ? '保存中…' : '保存账号安全设置' }}</button>
      <div class="grid gap-2 sm:grid-cols-3"><button v-for="link in [{path:'/keys',label:'API 密钥'},{path:'/logs',label:'系统日志'},{path:'/history',label:'执行历史'}]" :key="link.path" class="panel p-3 text-left hover:border-action" @click="router.push(link.path)">{{ link.label }} · 查看</button></div>
    </section>
  `,
});
