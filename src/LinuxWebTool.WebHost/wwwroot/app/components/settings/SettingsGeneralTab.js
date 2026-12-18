import { defineComponent, ref } from 'vue';
import { getTheme, setTheme } from '../../store/theme.js';

export default defineComponent({
  name: 'SettingsGeneralTab',
  setup() {
    const theme = ref(getTheme());
    function choose(value) { theme.value = setTheme(value); }
    return { theme, choose };
  },
  template: `
    <section class="panel p-4 flex flex-col gap-3 min-w-0"><div><h2 class="text-base font-semibold">通用与外观</h2><p class="text-xs text-fg-muted mt-1">调整当前浏览器的界面主题。</p></div>
      <div class="flex flex-wrap gap-2"><button class="btn" :class="theme === 'light' ? 'btn-primary' : ''" @click="choose('light')">浅色主题</button><button class="btn" :class="theme === 'dark' ? 'btn-primary' : ''" @click="choose('dark')">深色主题</button></div>
      <div class="border-t border-line-subtle pt-3"><h3 class="text-sm font-medium">系统通用配置</h3><p class="text-xs text-fg-muted mt-1">服务端网络、插件与运行参数由部署环境和管理员配置统一管理。更多设置模块将随系统能力逐步扩展。</p></div>
    </section>
  `,
});
