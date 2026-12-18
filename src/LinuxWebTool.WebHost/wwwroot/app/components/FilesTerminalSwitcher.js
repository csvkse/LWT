import { computed, defineComponent, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { useFloatingActionRegistration } from '../store/floatingActions.js';
import { terminalLocation } from '../store/terminalLocation.js';
import { buildFilesSwitchQuery, buildTerminalSwitchQuery } from '../utils/filesTerminalNav.js';

const SWITCHER_ROUTES = ['/files', '/terminal'];

/** 文件 / 终端切换动作：注册到全站 FloatingActionDock，仅在相关路由可见，零独立 DOM。 */
export default defineComponent({
  name: 'FilesTerminalSwitcher',
  props: {
    trayHosted: { type: Boolean, default: false },
  },
  setup(props) {
    const route = useRoute();
    const router = useRouter();

    const visible = computed(() => !props.trayHosted && SWITCHER_ROUTES.includes(route.path));
    const onFiles = computed(() => route.path === '/files');
    const label = computed(() => (onFiles.value ? '切到终端' : '切到文件'));
    const icon = computed(() => (onFiles.value ? 'terminal' : 'folder'));

    function switchView() {
      if (onFiles.value) {
        const query = buildTerminalSwitchQuery({
          path: typeof route.query.path === 'string' ? route.query.path : '',
          target: typeof route.query.target === 'string' ? route.query.target : '',
        });
        router.push({ path: '/terminal', query });
        return;
      }
      const query = buildFilesSwitchQuery({
        storedPath: terminalLocation.path,
        storedTarget: terminalLocation.target,
        queryCwd: typeof route.query.cwd === 'string' ? route.query.cwd : '',
        queryTarget: typeof route.query.target === 'string' ? route.query.target : '',
      });
      router.push({ path: '/files', query });
    }

    const registration = useFloatingActionRegistration({
      id: 'files-terminal-switcher',
      label: label.value,
      icon: icon.value,
      ariaLabel: label.value,
      variant: 'secondary',
      priority: 5,
      order: 50,
      route: SWITCHER_ROUTES,
      visible: () => visible.value,
      onClick: switchView,
    });

    watch(
      () => route.path,
      () => {
        registration.update({
          label: label.value,
          icon: icon.value,
          ariaLabel: label.value,
          onClick: switchView,
        });
      },
    );

    return {};
  },
  render() {
    return null;
  },
});
