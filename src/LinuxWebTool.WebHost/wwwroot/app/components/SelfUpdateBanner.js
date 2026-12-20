import { computed, defineComponent, onMounted, onUnmounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { httpGet, httpPost } from '../api/client.js';
import { API } from '../config.js';
import { auth } from '../store/auth.js';
import { toast } from '../store/toast.js';
import AppIcon from './AppIcon.js';

// 顶部待生效更新横幅：仅在管理员已登录且存在 pending 计划时显示，探测失败静默降级。
export function shouldShowSelfUpdateBanner({ isPublic, authenticated, token, pending } = {}) {
  return Boolean(!isPublic && (authenticated || token) && pending);
}

export function describeBannerPending(pending) {
  if (!pending) return '';
  const version = pending.version ? ` v${String(pending.version).replace(/^v/i, '')}` : '';
  const layer = pending.layer ? ` · ${pending.layer}` : '';
  const policy = pending.policy ? ` · ${pending.policy}` : '';
  return `发现待生效更新${version}${layer}${policy}`;
}

export default defineComponent({
  name: 'SelfUpdateBanner',
  components: { AppIcon },
  setup() {
    const route = useRoute();
    const router = useRouter();
    const pending = ref(null);
    const busy = ref(false);
    let timer = null;
    let probeSeq = 0;

    const isPublic = computed(() => Boolean(route.meta && route.meta.public));
    const visible = computed(() => shouldShowSelfUpdateBanner({
      isPublic: isPublic.value,
      authenticated: auth.authenticated,
      pending: pending.value,
    }));

    async function probe() {
      const seq = ++probeSeq;
      if (!auth.authenticated || isPublic.value) {
        pending.value = null;
        return;
      }
      try {
        const res = await httpGet(API.selfUpdate.status, { suppressErrorToast: true });
        if (seq !== probeSeq) return;
        pending.value = res.ok && res.data ? (res.data.pending || null) : null;
      } catch {
        if (seq === probeSeq) pending.value = null;
      }
    }

    async function applyNow() {
      if (busy.value || !pending.value) return;
      busy.value = true;
      try {
        const res = await httpPost(API.selfUpdate.activate, {
          slotId: pending.value.slotId,
          policy: 'Immediate',
          detachPlugins: pending.value.detachPlugins === true,
        });
        if (!res.ok) return;
        if (res.data?.success === false) {
          toast.warning(res.data.message || '立即应用未成功');
          await probe();
          return;
        }
        toast.success(res.data?.message || '已提交立即应用请求');
        pending.value = null;
      } finally {
        busy.value = false;
      }
    }

    async function cancelPlan() {
      if (busy.value || !pending.value) return;
      busy.value = true;
      try {
        const res = await httpPost(API.selfUpdate.cancelPending, { cleanStaging: false });
        if (!res.ok) return;
        if (res.data?.success === false) {
          toast.warning(res.data.message || '取消待生效计划未成功');
          await probe();
          return;
        }
        toast.success(res.data?.message || '已取消待生效计划');
        pending.value = null;
      } finally {
        busy.value = false;
      }
    }

    function goDetail() {
      router.push({ path: '/settings', query: { tab: 'update' } });
    }

    watch(() => auth.authenticated, () => { probe(); });

    onMounted(() => {
      probe();
      timer = window.setInterval(() => {
        if (document.visibilityState !== 'hidden') probe();
      }, 30000);
    });

    onUnmounted(() => {
      if (timer) {
        window.clearInterval(timer);
        timer = null;
      }
      probeSeq += 1;
    });

    return {
      pending, busy, visible, applyNow, cancelPlan, goDetail, describeBannerPending,
    };
  },
  template: `
    <div v-if="visible" class="border-b border-warning/40 bg-warning/10" role="status" data-testid="self-update-banner">
      <div class="max-w-7xl mx-auto px-2 sm:px-4 py-1.5 flex items-center gap-1.5 sm:gap-2 flex-wrap text-xs">
        <AppIcon name="rocket" :size="14" class="text-warning shrink-0" />
        <span class="text-fg-primary min-w-0 flex-1 truncate" :title="describeBannerPending(pending)">{{ describeBannerPending(pending) }}</span>
        <button type="button" class="btn btn-xs btn-primary" :disabled="busy" @click="applyNow()">{{ busy ? '处理中…' : '立即应用' }}</button>
        <button type="button" class="btn btn-xs" @click="goDetail()">前往详情</button>
        <button type="button" class="btn btn-xs" :disabled="busy" @click="cancelPlan()">取消</button>
      </div>
    </div>
  `,
});
