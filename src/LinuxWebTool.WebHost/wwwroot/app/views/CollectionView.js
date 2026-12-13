import { defineComponent } from 'vue';
import { useRouter } from 'vue-router';
import AppIcon from '../components/AppIcon.js';
import PageHeader from '../components/PageHeader.js';
import EmptyState from '../components/EmptyState.js';
import { NAV_GROUPS } from '../utils/navGroups.js';

/**
 * 集合页：把一个导航分组下的模块列成二级列表。
 * 移动端底部导航进入 /ops、/network、/storage、/security 时复用此页。
 */
export default defineComponent({
  name: 'CollectionView',
  components: { AppIcon, PageHeader, EmptyState },
  props: {
    groupKey: { type: String, required: true },
    title: { type: String, default: '' },
  },
  setup(props) {
    const router = useRouter();
    const group = () => NAV_GROUPS.find((g) => g.key === props.groupKey) || null;
    const modules = () => {
      const g = group();
      return g && Array.isArray(g.children) ? g.children : [];
    };
    const pageTitle = () => props.title || (group() ? group().label : '模块');
    const go = (path) => router.push(path);
    return { modules, pageTitle, go };
  },
  template: `
    <div class="flex flex-col gap-4">
      <PageHeader :title="pageTitle()" :back="true" @back="$router.back()" />
      <div v-if="modules().length" class="flex flex-col gap-2">
        <button
          v-for="item in modules()"
          :key="item.path"
          type="button"
          class="panel w-full text-left px-4 py-3 flex items-center gap-3 hit-target"
          @click="go(item.path)"
        >
          <div class="min-w-0 flex-1">
            <div class="text-sm font-medium text-fg-primary">{{ item.label }}</div>
            <div class="text-xs text-fg-muted truncate mt-0.5">{{ item.desc }}</div>
          </div>
          <AppIcon name="back" :size="16" class="rotate-180 text-fg-muted" />
        </button>
      </div>
      <EmptyState v-else icon="ops" title="该分组暂无模块" description="请检查导航配置或联系管理员。" />
    </div>
  `,
});
