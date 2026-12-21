import { computed, defineComponent, KeepAlive, onMounted, onUnmounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { auth, logout } from '../store/auth.js';
import ToastHost from './ToastHost.js';
import ModalHost from './ModalHost.js';
import CommandPalette from './CommandPalette.js';
import PluginQuickDock from './plugins/PluginQuickDock.js';
import AppIcon from './AppIcon.js';
import MobileTabBar from './MobileTabBar.js';
import CredentialDialog from './CredentialDialog.js';
import NodeSwitcher from './NodeSwitcher.js';
import RemoteNodeBanner from './RemoteNodeBanner.js';
import ActionSheetHost from './ActionSheetHost.js';
import FilesTerminalSwitcher from './FilesTerminalSwitcher.js'; import AssistantPanel from '../assistant/AssistantPanel.js'; import SelfUpdateBanner from './SelfUpdateBanner.js';
import FloatingActionDock from './FloatingActionDock.js'; import WorkbenchTrayHost from './WorkbenchTrayHost.js'; import GlobalTrayHost from './GlobalTrayHost.js'; import { bindFloatingActionRouter } from '../store/floatingActions.js';
import { useLowHeightNavDock } from '../composables/useLowHeightNavDock.js';
import { activeNode } from '../store/activeNode.js';
import MobileDrawerNodeBar from './MobileDrawerNodeBar.js';
import { NAV_GROUPS, PRIMARY_TABS, findParentGroup, isTabActive } from '../utils/navGroups.js'; import { getTheme, toggleTheme } from '../store/theme.js'; import { scheduleRoutePreload } from '../utils/routePreload.js';
import { activeEntry, updateEntry } from '../store/workbenchTray.js';
import { getShortcutHint, shouldTriggerShortcut } from '../store/shortcuts.js';
export default defineComponent({
  name: 'AppLayout',
  components: { KeepAlive, ToastHost, ModalHost, CommandPalette, PluginQuickDock, AppIcon, MobileTabBar, CredentialDialog, ActionSheetHost, FilesTerminalSwitcher, AssistantPanel, FloatingActionDock, SelfUpdateBanner, WorkbenchTrayHost, GlobalTrayHost, NodeSwitcher, RemoteNodeBanner, MobileDrawerNodeBar },
  setup() {
    const route = useRoute();
    const router = useRouter();
    const unbindFloatingActions = bindFloatingActionRouter(router);
    const isPublic = computed(() => Boolean(route.meta.public));
    const isEmbed = computed(() => route.query?.embed === '1');
    const showChrome = computed(() => !isPublic.value && !isEmbed.value);
    const isWorkbenchRoute = computed(() => route.name === 'workbench' || String(route.path || '').startsWith('/workbench'));
    const onDockDragging = (dragging) => { if (activeEntry.value) updateEntry(activeEntry.value.pluginId, { dragging: Boolean(dragging) }); };
    // 下拉菜单与移动端展开状态
    const activeMenu = ref(null);
    const mobileMenuOpen = ref(false);
    const mobileExpandedGroup = ref('');
    // 移动端底部导航：当前一级目的地与是否需要底部占位
    const primaryTabs = PRIMARY_TABS;
    const activeParentGroup = computed(() => findParentGroup(route.path));
    const showBottomNav = computed(() => showChrome.value && Boolean(activeParentGroup.value || route.path === '/'));
    // 修改凭据弹窗与全局命令面板
    const showCredential = ref(false);
    const showPalette = ref(false);
    useLowHeightNavDock({ isPublic, toggleMobileMenu, openPalette: () => { showPalette.value = true; } });
    // 移动端顶栏标题：优先路由 meta.title，其次导航元数据，兜底品牌名
    const currentPageTitle = computed(() => {
      if (route.meta && route.meta.title) return route.meta.title;
      for (const group of NAV_GROUPS) {
        if (group.isDirect && group.path === route.path) return group.label;
        if (group.collectionPath && group.collectionPath === route.path) return group.label;
        if (Array.isArray(group.children)) {
          const sub = group.children.find((child) => child.path === route.path);
          if (sub) return sub.label;
        }
      }
      return 'LinuxWebTool';
    });
    function isGroupActive(group) {
      if (group.isDirect) return route.path === group.path;
      if (group.collectionPath && group.collectionPath === route.path) return true;
      return group.children ? group.children.some(c => route.path === c.path) : false;
    }
    // 底部导航跳转：集合型入口进入集合页，直达型进入视图
    function navigateTab(tab) {
      if (!tab) return;
      router.push(tab.path);
    }
    function tabActive(tab) {
      return isTabActive(tab, route.path);
    }
    let closeTimer = null;
    // 视图保活：仅缓存 meta.keepAlive 路由；token 变更（登录/退出）时销毁缓存实例，防旧账号数据残留。
    const keepAliveEpoch = ref(0);
    watch(() => auth.authenticated, (next, prev) => { if (next && !prev) keepAliveEpoch.value += 1; });
    // 切换操作节点/切回本机时递增 epoch，销毁保活缓存并强制重建当前路由视图，确保目标节点数据立即重载。
    watch(() => activeNode.value?.id || '', (next, prev) => { if (next !== prev) keepAliveEpoch.value += 1; });
    watch(isPublic, (pub) => { if (!pub) scheduleRoutePreload(); }, { immediate: true });
    function toggleMenu(key) { if (closeTimer) { clearTimeout(closeTimer); closeTimer = null; } activeMenu.value = activeMenu.value === key ? null : key; }
    function openDropdown(key) { if (closeTimer) { clearTimeout(closeTimer); closeTimer = null; } activeMenu.value = key; }
    function closeDropdown() {
      if (closeTimer) clearTimeout(closeTimer);
      closeTimer = setTimeout(() => { activeMenu.value = null; closeTimer = null; }, 300);
    }

    function closeDropdownImmediate() { if (closeTimer) { clearTimeout(closeTimer); closeTimer = null; } activeMenu.value = null; }

    let mobileBackdropPointerDown = false;
    function toggleMobileMenu() {
      mobileMenuOpen.value = !mobileMenuOpen.value;
      mobileBackdropPointerDown = false;
      if (mobileMenuOpen.value) { const activeGrp = NAV_GROUPS.find((g) => !g.isDirect && isGroupActive(g)); mobileExpandedGroup.value = activeGrp ? activeGrp.key : 'ops'; }
    }

    function toggleMobileGroup(key) {
      mobileExpandedGroup.value = mobileExpandedGroup.value === key ? '' : key;
    }

    function closeMobileMenu() {
      mobileMenuOpen.value = false;
      mobileBackdropPointerDown = false;
    }

    function onMobileMenuBackdropPointerDown(event) { mobileBackdropPointerDown = Boolean(event && event.target === event.currentTarget); }

    function onMobileMenuBackdropClick(event) {
      const startedOnBackdrop = mobileBackdropPointerDown;
      mobileBackdropPointerDown = false;
      if (startedOnBackdrop && event && event.target === event.currentTarget) closeMobileMenu();
    }

    function openCredential() { showCredential.value = true; }
    async function handleLogout() { await logout(); router.push('/login'); }
    function isActive(path) { return route.path === path; }

    // 主题：模板只读 getTheme()，切换后由 setup 内 ref 驱动重渲染
    const theme = ref(getTheme());
    function onToggleTheme() { theme.value = toggleTheme(); }
    const paletteHint = computed(() => getShortcutHint('palette'));
    const paletteKeyBadge = computed(() => paletteHint.value ? paletteHint.value.split('+').pop() : '');
    function handleGlobalShortcut(e) {
      if (!isPublic.value && shouldTriggerShortcut(e, 'palette')) { e.preventDefault(); showPalette.value = !showPalette.value; }
    }

    onMounted(() => {
      window.addEventListener('click', closeDropdownImmediate); window.addEventListener('keydown', handleGlobalShortcut);
    });

    onUnmounted(() => {
      unbindFloatingActions(); window.removeEventListener('click', closeDropdownImmediate); window.removeEventListener('keydown', handleGlobalShortcut);
      if (closeTimer) { clearTimeout(closeTimer); closeTimer = null; }
    });

    return {
      isPublic,
      isEmbed,
      showChrome,
      auth,
      keepAliveEpoch,
      NAV_GROUPS,
      currentPageTitle,
      primaryTabs,
      showBottomNav,
      navigateTab,
      tabActive,
      activeMenu,
      mobileMenuOpen,
      mobileExpandedGroup,
      showPalette,
      handleLogout,
      isActive,
      isGroupActive,
      toggleMenu,
      openDropdown,
      closeDropdown,
      closeDropdownImmediate,
      toggleMobileMenu,
      toggleMobileGroup,
      closeMobileMenu,
      onMobileMenuBackdropPointerDown,
      onMobileMenuBackdropClick,
      showCredential,
      openCredential,
      theme,
      onToggleTheme,
      paletteHint,
      paletteKeyBadge,
      isWorkbenchRoute,
      onDockDragging,
    };
  },
  template: `
    <div class="min-h-dvh flex flex-col max-w-full overflow-x-clip">
      <header v-if="showChrome" class="app-header sticky top-0 z-nav border-b border-line-subtle bg-surface-0/90 backdrop-blur">
        <div class="relative max-w-7xl mx-auto px-2 sm:px-4 h-12 sm:h-14 flex items-center justify-between gap-1.5 sm:gap-3 xl:gap-5">
          <!-- Logo 与标题 -->
          <router-link to="/" class="flex items-center gap-2 shrink-0 hover:opacity-90 transition-opacity">
            <div class="w-8 h-8 rounded-lg border border-action/40 flex items-center justify-center text-action-soft shadow-sm"><AppIcon name="brand" :size="18" /></div>
            <span class="hidden xl:inline font-display text-sm tracking-widest text-fg-primary font-semibold whitespace-nowrap">LinuxWebTool</span>
          </router-link>

          <!-- 移动端当前页面标题：正常 flex 占位防与右侧按钮重叠；pl-1.5 叠加 gap-1.5 形成 12px 间距 -->
          <span class="md:hidden flex-1 min-w-0 pl-1.5 sm:pl-0 text-sm font-semibold text-fg-primary truncate">{{ currentPageTitle }}</span>

          <!-- 桌面端逻辑分组导航 -->
          <nav class="hidden md:flex items-center gap-1 xl:gap-1.5 flex-1 min-w-0">
            <template v-for="group in NAV_GROUPS" :key="group.key">
              <!-- 单项常驻链接 (概览) -->
              <router-link
                v-if="group.isDirect"
                :to="group.path"
                class="nav-link shrink-0 whitespace-nowrap"
                :class="{ active: isActive(group.path) }"
                @mouseenter="closeDropdownImmediate()"
              >{{ group.label }}</router-link>

              <!-- 逻辑分组下拉菜单 -->
              <div
                v-else
                class="relative shrink-0"
                @mouseenter="openDropdown(group.key)"
                @mouseleave="closeDropdown()"
              >
                <button
                  type="button"
                  class="nav-link flex items-center gap-1 shrink-0 whitespace-nowrap cursor-pointer select-none"
                  :class="{ active: isGroupActive(group) || activeMenu === group.key }"
                  @mouseenter="openDropdown(group.key)"
                  @click.stop="toggleMenu(group.key)"
                >
                  <span>{{ group.label }}</span>
                  <span class="text-xs text-fg-secondary transition-transform duration-200" :class="{ 'rotate-180': activeMenu === group.key }"><AppIcon name="chevron-down" :size="16" /></span>
                </button>

                <!-- 下拉浮层容器（通过 pt-1.5 消除间隙，形成无缝 hover 桥接） -->
                <div
                  v-if="activeMenu === group.key"
                  class="absolute top-full left-0 pt-1.5 z-dropdown"
                  @mouseenter="openDropdown(group.key)"
                >
                  <div class="w-56 py-1.5 rounded-xl bg-surface-1/95 border border-line-strong/80 shadow-2xl backdrop-blur-md flex flex-col gap-0.5">
                    <router-link
                      v-for="sub in group.children"
                      :key="sub.path"
                      :to="sub.path"
                      class="flex flex-col px-3 py-2 rounded-lg mx-1 text-xs hover:bg-surface-2/80 transition-colors"
                      :class="isActive(sub.path) ? 'text-action-soft bg-action/15 border border-action/30' : 'text-fg-secondary'"
                      @click="closeDropdownImmediate()"
                    >
                      <div class="flex items-center justify-between font-medium">
                        <span>{{ sub.label }}</span>
                        <span v-if="isActive(sub.path)" class="w-1.5 h-1.5 rounded-full bg-action"></span>
                      </div>
                      <span class="text-xs text-fg-muted truncate mt-0.5">{{ sub.desc }}</span>
                    </router-link>
                  </div>
                </div>
              </div>
            </template>
          </nav>

          <!-- 右侧用户信息与操作栏 -->
          <div class="flex items-center gap-1.5 sm:gap-2 shrink-0 min-w-0 text-sm text-fg-secondary">
            <NodeSwitcher />
            <button type="button" class="btn btn-xs hit-target mobile-icon-btn flex items-center justify-center gap-1 text-fg-secondary" :title="paletteHint ? '全局快速检索与启动 (' + paletteHint + ')' : '全局快速检索与启动'" aria-label="全局搜索" @click="showPalette = true">
              <AppIcon name="search" :size="16" />
              <span class="hidden xl:inline text-xs text-fg-secondary">快搜</span>
              <kbd v-if="paletteKeyBadge" class="hidden md:inline text-xs px-1 py-0.5 rounded bg-surface-2 border border-line-strong text-fg-secondary font-mono">{{ paletteKeyBadge }}</kbd>
            </button>
            <!-- 快捷工具坞在移动端收起，避免顶栏横向挤压（低频入口收敛进抽屉与底部导航） -->
            <span class="hidden md:inline-flex shrink-0"><PluginQuickDock /></span>
            <!-- 移动端抽屉菜单：收纳低频入口与账号操作 -->
            <button type="button" class="md:hidden btn btn-xs hit-target mobile-icon-btn flex items-center justify-center" :aria-expanded="mobileMenuOpen" aria-label="更多菜单" @click.stop="toggleMobileMenu()">
              <AppIcon :name="mobileMenuOpen ? 'close' : 'more'" :size="16" />
            </button>

            <span class="hidden xl:inline text-xs whitespace-nowrap">
              <span class="text-success mr-1">●</span>{{ auth.userName || 'admin' }}
            </span>
            <button type="button" class="hidden md:inline-flex btn btn-xs hit-target" title="修改用户名 / 密码" aria-label="修改凭据" @click="openCredential()">
              <AppIcon name="key" :size="16" />
            </button>
            <button type="button" class="hidden md:inline-flex btn btn-xs hit-target" :title="theme === 'dark' ? '切换到亮色主题' : '切换到暗色主题'" :aria-label="theme === 'dark' ? '切换到亮色主题' : '切换到暗色主题'" @click="onToggleTheme()">
              <AppIcon :name="theme === 'dark' ? 'bulb' : 'eye'" :size="16" />
            </button>
            <button type="button" class="hidden md:inline-flex btn btn-xs whitespace-nowrap" @click="handleLogout()">退出</button>
          </div>
        </div>

      </header>
      <RemoteNodeBanner v-if="showChrome" />
      <SelfUpdateBanner v-if="!isPublic" />
      <!-- 移动端抽屉手风琴菜单：Teleport 到 body，完全覆盖视口并锁定宿主滚动 -->
      <Teleport to="body">
        <div
          v-if="mobileMenuOpen"
          class="md:hidden fixed inset-0 z-sheet bg-scrim-strong backdrop-blur-sm flex flex-col"
          data-scroll-lock="true"
          role="dialog"
          aria-modal="true"
          aria-label="菜单导航"
          @pointerdown.self="onMobileMenuBackdropPointerDown($event)"
          @click.self="onMobileMenuBackdropClick($event)"
        >
          <div class="bg-surface-0/95 border-b border-line-subtle shadow-2xl max-h-[85dvh] overflow-hidden flex flex-col">
            <!-- 紧凑标题栏：同时展示当前页标题（弥补低高度隐藏顶栏时的位置感）与关闭入口 -->
            <div class="shrink-0 flex items-center justify-between gap-2 px-3 py-2 border-b border-line-subtle/70">
              <div class="flex items-center gap-1.5 min-w-0">
                <span class="text-xs font-semibold text-fg-primary shrink-0">菜单导航</span>
                <span class="text-xs text-fg-muted shrink-0">·</span>
                <span class="text-xs text-action-soft truncate">{{ currentPageTitle }}</span>
              </div>
              <button type="button" class="btn btn-xs hit-target shrink-0" aria-label="关闭菜单" @click="closeMobileMenu()">
                <AppIcon name="close" :size="16" />
              </button>
            </div>
            <MobileDrawerNodeBar @selected="closeMobileMenu()" />
            <div class="flex-1 min-h-0 overflow-y-auto overscroll-contain p-3 pb-4 flex flex-col gap-2">
              <template v-for="group in NAV_GROUPS" :key="'m-' + group.key">
                <router-link
                  v-if="group.isDirect"
                  :to="group.path"
                  class="shrink-0 flex items-center justify-between px-3 py-2 rounded-lg border text-xs font-medium transition-colors select-none"
                  :class="isActive(group.path) ? 'text-action-soft bg-action/15 border-action/40' : 'text-fg-primary bg-surface-1/60 border-line-subtle/40 hover:border-action/30'"
                  @click="closeMobileMenu()"
                >
                  <span>{{ group.label }}</span>
                  <span v-if="isActive(group.path)" class="w-1.5 h-1.5 rounded-full bg-action"></span>
                </router-link>

                <div v-else class="shrink-0 rounded-lg border border-line-subtle/40 bg-surface-1/50 overflow-hidden">
                  <button
                    type="button"
                    class="w-full flex items-center justify-between px-3 py-2 text-xs font-semibold transition-colors select-none"
                    :class="isGroupActive(group) ? 'text-action-soft bg-action/15' : 'text-fg-secondary hover:bg-surface-2/50'"
                    @click="toggleMobileGroup(group.key)"
                  >
                    <span class="flex items-center gap-2">
                      <span>{{ group.label }}</span>
                      <span class="text-xs px-1.5 py-0.2 rounded-full bg-surface-2 text-fg-secondary font-mono">{{ group.children.length }}</span>
                    </span>
                    <span class="text-xs text-fg-secondary transition-transform duration-200" :class="{ 'rotate-180': mobileExpandedGroup === group.key }"><AppIcon name="chevron-down" :size="16" /></span>
                  </button>
                  <div v-if="mobileExpandedGroup === group.key" class="p-1.5 pt-0.5 flex flex-col gap-1 border-t border-line-subtle/70">
                    <router-link
                      v-for="sub in group.children"
                      :key="'m-' + sub.path"
                      :to="sub.path"
                      class="shrink-0 flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-md text-xs transition-colors select-none"
                      :class="isActive(sub.path) ? 'text-action-soft bg-action/15 border border-action/30 font-medium' : 'text-fg-secondary hover:bg-surface-2/60'"
                      @click="closeMobileMenu()"
                    >
                      <span class="shrink-0">{{ sub.label }}</span>
                      <span class="text-xs text-fg-muted truncate">{{ sub.desc }}</span>
                    </router-link>
                  </div>
                </div>
              </template>

              <!-- 账号与低频操作：原先挤在 57px 顶栏里的入口收纳于此 -->
              <div class="shrink-0 mt-1 pt-2 border-t border-line-subtle/50 flex flex-col gap-1">
                <button type="button" class="w-full flex items-center gap-2 px-3 py-2.5 rounded-lg text-xs text-fg-secondary bg-surface-1/60 border border-line-subtle/40 select-none" @click="openCredential(); closeMobileMenu()">
                  <AppIcon name="settings" :size="16" />
                  <span>修改用户名 / 密码</span>
                </button>
                <button type="button" class="w-full flex items-center gap-2 px-3 py-2.5 rounded-lg text-xs text-fg-secondary bg-surface-1/60 border border-line-subtle/40 select-none" :aria-label="theme === 'dark' ? '切换到亮色主题' : '切换到暗色主题'" @click="onToggleTheme()">
                  <AppIcon :name="theme === 'dark' ? 'bulb' : 'eye'" :size="16" />
                  <span>{{ theme === 'dark' ? '切换到亮色主题' : '切换到暗色主题' }}</span>
                </button>
                <button type="button" class="w-full flex items-center gap-2 px-3 py-2.5 rounded-lg text-xs text-danger bg-surface-1/60 border border-danger/30 select-none" @click="handleLogout()">
                  <AppIcon name="close" :size="16" />
                  <span>退出登录（{{ auth.userName || 'admin' }}）</span>
                </button>
              </div>
            </div>
          </div>
        </div>
      </Teleport>

      <main class="app-main flex-1 w-full max-w-7xl mx-auto px-2 sm:px-4 py-2.5 sm:py-3.5 overflow-x-hidden">
        <router-view v-slot="{ Component, route: currentRoute }">
          <KeepAlive :key="keepAliveEpoch" :max="16">
            <component :is="Component" v-if="(auth.authenticated || isPublic) && currentRoute.meta.keepAlive" :key="currentRoute.name" />
          </KeepAlive>
          <component :is="Component" v-if="(auth.authenticated || isPublic) && !currentRoute.meta.keepAlive" :key="currentRoute.name + ':' + keepAliveEpoch" />
        </router-view>
      </main>

      <!-- 移动端底部导航：5 个一级目的地（桌面端由 md:hidden 隐藏） -->
      <MobileTabBar
        v-if="showBottomNav"
        :tabs="primaryTabs"
        :active-path="$route.path"
        @navigate="navigateTab"
      />

      <!-- 页脚：移动端紧凑单行贴底，桌面端完整提示；存在底部导航时自动叠加 --tabbar-height -->
      <footer v-if="showChrome" class="app-footer mt-auto border-t border-line-subtle/60 text-center text-xs text-fg-muted py-2 md:py-3 px-4" :class="{ 'mobile-tabbar-space': showBottomNav }">
        <span class="md:hidden">LinuxWebTool · 仅限内网使用</span><span class="hidden md:inline">LinuxWebTool · 个人 Linux 运维指令台 · 请勿暴露至公网</span>
      </footer>

      <FilesTerminalSwitcher :tray-hosted="true" />
      <FloatingActionDock v-if="showChrome" :over-workbench="isWorkbenchRoute" @dragging-change="onDockDragging" /><WorkbenchTrayHost v-if="showChrome" :tray-hosted="true" /><GlobalTrayHost v-if="showChrome" @open-palette="showPalette = true" />
      <ToastHost />
      <ModalHost />
      <ActionSheetHost />
      <CommandPalette v-if="showChrome" :show="showPalette" :nav-groups="NAV_GROUPS" @close="showPalette = false" />
      <AssistantPanel v-if="showChrome" :tray-hosted="true" />
      <CredentialDialog :open="showCredential" @close="showCredential = false" />
    </div>
  `,
});
