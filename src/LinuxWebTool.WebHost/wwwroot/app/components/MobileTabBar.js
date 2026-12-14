import { defineComponent } from 'vue';
import AppIcon from './AppIcon.js';
import { isTabActive } from '../utils/navGroups.js';

/**
 * 移动端底部导航：4 个一级目的地（概览 / 应用 / 终端 / 系统），
 * 高度 --tabbar-height (64px) + env(safe-area-inset-bottom)，每个 Tab ≥48×48 触控。
 * 仅紧凑视口显示；桌面端保留顶栏下拉导航，避免牺牲桌面效率。
 */
export default defineComponent({
  name: 'MobileTabBar',
  components: { AppIcon },
  props: {
    tabs: { type: Array, required: true },
    activePath: { type: String, default: '/' },
    badges: { type: Object, default: () => ({}) },
  },
  emits: ['navigate'],
  setup(props, { emit }) {
    // 激活判定复用 navGroups.isTabActive，保持单一事实源
    const isActive = (tab) => isTabActive(tab, props.activePath);
    const go = (tab) => emit('navigate', tab);
    return { isActive, go };
  },
  template: `
    <nav class="mobile-tabbar md:hidden" aria-label="主导航">
      <button
        v-for="tab in tabs"
        :key="tab.key"
        type="button"
        class="mobile-tabbar-item"
        :class="{ 'is-active': isActive(tab) }"
        :aria-current="isActive(tab) ? 'page' : undefined"
        :aria-label="tab.label"
        @click="go(tab)"
      >
        <span class="relative inline-flex">
          <AppIcon :name="tab.icon" :size="22" />
          <span v-if="badges[tab.key]" class="mobile-tabbar-badge">{{ badges[tab.key] }}</span>
        </span>
        <span>{{ tab.label }}</span>
      </button>
    </nav>
  `,
});
