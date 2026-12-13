import { createApp } from 'vue';
import AppLayout from './components/AppLayout.js';
import { router } from './router/index.js';
import { auth, check } from './store/auth.js';
import { initTheme } from './store/theme.js';

async function bootstrap() {
  // 主题必须在首帧前落到 <html data-theme>，避免暗色闪白。
  initTheme();
  // 已有 Token 时先向后端校验一次，失效则由守卫跳回登录页。
  if (auth.token) {
    await check();
  }
  createApp(AppLayout).use(router).mount('#app');
}

bootstrap();
