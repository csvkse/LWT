// 离线 HTML 沙箱预览面板：srcdoc 渲染 + 默认禁脚本 + 亮/暗舞台切换 + 重载。
import { computed, defineComponent, ref } from 'vue';

export default defineComponent({
  name: 'HtmlPreviewPane',
  props: {
    rawText: { type: String, default: '' },
    fileName: { type: String, default: '' },
  },
  setup(props) {
    // 安全硬约束：沙箱永不授予同源权限；脚本开关默认关闭，开启后也仅允许 allow-scripts。
    const allowScripts = ref(false);
    const stage = ref('light');
    const reloadKey = ref(0);
    const renderedHtml = computed(() => String(props.rawText ?? ''));
    const stageIsLight = computed(() => stage.value === 'light');
    function toggleScripts() { allowScripts.value = !allowScripts.value; }
    function toggleStage() { stage.value = stageIsLight.value ? 'dark' : 'light'; }
    function reload() { reloadKey.value += 1; }
    return {
      allowScripts, stage, reloadKey, renderedHtml, stageIsLight,
      toggleScripts, toggleStage, reload,
    };
  },
  template: `
    <div class="flex h-full min-h-0 min-w-0 flex-col overflow-hidden bg-surface-0" data-testid="html-preview-pane">
      <div class="preview-toolbar flex-none flex-wrap gap-2 px-3 py-2 border-b border-line-subtle bg-surface-1 text-xs" data-testid="html-preview-toolbar">
        <button type="button" class="btn btn-xs hit-target shrink-0" role="switch" :aria-checked="allowScripts ? 'true' : 'false'" :aria-pressed="allowScripts ? 'true' : 'false'" data-testid="html-preview-allow-scripts" @click="toggleScripts()">允许脚本 (无同源权限)：{{ allowScripts ? '开' : '关' }}</button>
        <button type="button" class="btn btn-xs hit-target shrink-0" data-testid="html-preview-stage-toggle" @click="toggleStage()">舞台：{{ stageIsLight ? '亮色' : '暗色' }}</button>
        <button type="button" class="btn btn-xs hit-target shrink-0" data-testid="html-preview-reload" @click="reload()">重新加载</button>
        <span class="min-w-0 flex-1 truncate text-fg-muted" :title="fileName">相对本地资源已在沙箱中隔离，不会加载同源文件。</span>
      </div>
      <div class="relative flex-1 min-h-0 min-w-0 overflow-hidden bg-surface-0" :data-theme="stageIsLight ? 'light' : 'dark'" data-testid="html-preview-stage">
        <iframe :key="reloadKey" :sandbox="allowScripts ? 'allow-scripts' : ''" :srcdoc="renderedHtml" referrerpolicy="no-referrer" class="block h-full w-full border-0 bg-surface-0" :title="fileName || 'HTML 网页预览'" data-testid="html-preview-frame"></iframe>
      </div>
    </div>
  `,
});
