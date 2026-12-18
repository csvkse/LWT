import { computed, defineComponent, reactive, ref } from 'vue';
import { http } from '../api/client.js';
import { API } from '../config.js';
import AppIcon from './AppIcon.js';

export default defineComponent({
  name: 'ExcludeRuleTestPanel',
  components: { AppIcon },
  props: {
    rules: { type: String, default: '' },
    sourcePath: { type: String, default: '' },
    includeTreeGitignores: { type: Boolean, default: false },
  },
  setup(props) {
    const form = reactive({ path: '', isDirectory: false });
    const testing = ref(false);
    const result = ref(null);

    const canTest = computed(() => !!form.path.trim() && !testing.value);

    async function runTest() {
      if (!canTest.value) return;
      testing.value = true;
      result.value = null;
      try {
        const res = await http(API.backupSync.testExcludeRule, {
          method: 'POST',
          body: {
            rules: props.rules || '',
            path: form.path.trim(),
            isDirectory: form.isDirectory,
            sourcePath: props.sourcePath || '',
            includeTreeGitignores: !!props.includeTreeGitignores,
          },
        });
        result.value = res.data || { success: false, message: res.message || '测试失败' };
      } catch (e) {
        result.value = { success: false, message: e?.message || '测试失败' };
      } finally {
        testing.value = false;
      }
    }

    return { form, testing, result, canTest, runTest };
  },
  template: `
    <div class="mt-2 p-2 rounded-lg bg-surface-1/50 border border-line-subtle/50 flex flex-col gap-2">
      <div class="text-xs text-fg-secondary flex items-center gap-1.5">
        <AppIcon name="search" :size="14" /> 测试相对路径是否被排除
      </div>
      <div class="grid grid-cols-1 sm:grid-cols-[1fr_auto_auto] gap-2 items-center">
        <input
          v-model="form.path"
          type="text"
          class="input font-mono"
          placeholder="例如 src/node_modules/a.js 或 build"
          aria-label="测试路径"
          @keyup.enter="runTest()"
        />
        <label class="flex items-center gap-1 text-xs text-fg-secondary whitespace-nowrap">
          <input v-model="form.isDirectory" type="checkbox" /> 目录
        </label>
        <button type="button" class="btn btn-xs border-action/40 text-action-soft" :disabled="!canTest" @click="runTest()">
          {{ testing ? '测试中...' : '测试命中' }}
        </button>
      </div>
      <div v-if="result" class="text-xs" :class="result.success ? (result.isExcluded ? 'text-warning' : 'text-success') : 'text-danger'">
        {{ result.message }}
        <span v-if="result.success && result.matchedRule" class="font-mono text-fg-secondary"> · 规则: {{ result.matchedRule }}（行 {{ result.matchedLine }}）</span>
      </div>
    </div>
  `,
});
