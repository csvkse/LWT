import { computed, defineComponent, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import SettingsAgentTab from '../components/settings/SettingsAgentTab.js';
import SelfUpdateCard from '../components/system/SelfUpdateCard.js';
import SettingsSecurityTab from '../components/settings/SettingsSecurityTab.js';
import SettingsGeneralTab from '../components/settings/SettingsGeneralTab.js';
import SettingsShortcutsTab from '../components/settings/SettingsShortcutsTab.js';
import SettingsMediaTab from '../components/settings/SettingsMediaTab.js';
import EmptyState from '../components/EmptyState.js';

const tabs = [
  { id: 'agent', label: '本机纳管', component: SettingsAgentTab },
  { id: 'update', label: '系统更新', component: SelfUpdateCard },
  { id: 'security', label: '账号安全', component: SettingsSecurityTab },
  { id: 'media', label: '媒体转码', component: SettingsMediaTab },
  { id: 'general', label: '通用外观', component: SettingsGeneralTab },
  { id: 'shortcuts', label: '快捷键', component: SettingsShortcutsTab },
];

export default defineComponent({
  name: 'SettingsView',
  components: { EmptyState },
  setup() {
    const route = useRoute();
    const router = useRouter();
    const activeTab = ref(tabs.some(tab => tab.id === route.query.tab) ? route.query.tab : 'agent');
    const current = computed(() => tabs.find(tab => tab.id === activeTab.value) || tabs[0]);
    watch(() => route.query.tab, value => { if (tabs.some(tab => tab.id === value)) activeTab.value = value; });
    function selectTab(tab) { activeTab.value = tab.id; router.replace({ query: { ...route.query, tab: tab.id } }); }
    return { tabs, activeTab, current, selectTab };
  },
  template: `
    <section class="flex flex-col gap-3 min-w-0">
      <header><h1 class="page-title">系统设置</h1><p class="text-xs text-fg-muted mt-1">本机纳管、系统更新、账号安全、媒体转码、通用外观与全局快捷键</p></header>
      <div class="grid gap-3 md:grid-cols-[minmax(min(100%,180px),240px)_minmax(0,1fr)]">
        <nav class="panel p-2 flex md:flex-col gap-1 overflow-x-auto" aria-label="系统设置分类">
          <EmptyState v-if="tabs.length === 0" title="暂无设置分类" description="当前没有可用的系统设置分类。" />
          <button v-for="tab in tabs" :key="tab.id" type="button" class="btn btn-sm whitespace-nowrap justify-start" :class="activeTab === tab.id ? 'btn-primary' : ''" @click="selectTab(tab)">{{ tab.label }}</button>
        </nav>
        <component :is="current.component" :key="activeTab" />
      </div>
    </section>
  `,
});
