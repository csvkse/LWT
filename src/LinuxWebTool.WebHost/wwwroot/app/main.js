import { createApp } from 'vue';
import AppLayout from './components/AppLayout.js';
import { router } from './router/index.js';
import { check } from './store/auth.js';
import { initTheme } from './store/theme.js';

async function bootstrap() {
  // 主题必须在首帧前落到 <html data-theme>，避免暗色闪白。
  initTheme();
  // 通过同源 HttpOnly Cookie 向服务端探测会话态，失效则由路由守卫跳转登录页。
  await check();
  createApp(AppLayout).use(router).mount('#app');
}

bootstrap();
