// 代码编辑器：Monaco 的 Vue 封装（零构建 ESM）。
// 负责挂载/销毁编辑器实例、同步受控值、脏标记、快捷键保存与主题适配。
// 加载失败时向父级抛 editor-error，由父组件降级为纯文本 textarea。

import { defineComponent, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue';
import { loadMonaco, ensureLanguageRegistered } from '../utils/monacoLoader.js';
import { languageForPath } from '../utils/monacoLanguages.js';
import { MONACO_THEME_NAME, defineMonacoTheme } from '../utils/monacoTheme.js';

export default defineComponent({
  name: 'CodeEditor',
  props: {
    modelValue: { type: String, default: '' },
    path: { type: String, default: '' },
    readOnly: { type: Boolean, default: false },
    wordWrap: { type: Boolean, default: true },
  },
  emits: ['update:modelValue', 'save', 'dirty-change', 'ready', 'editor-error', 'toggle-word-wrap'],
  setup(props, { emit }) {
    const host = ref(null);
    const loading = ref(true);
    const failed = ref('');
    const dirty = ref(false);
    const monacoRef = shallowRef(null);
    const editorRef = shallowRef(null);
    let applyingExternalValue = false;
    let disposers = [];

    function markDirty(next) {
      if (dirty.value === next) return;
      dirty.value = next;
      emit('dirty-change', next);
    }

    async function mount() {
      if (!host.value) return;
      try {
        const monaco = await loadMonaco();
        if (!host.value) return;
        const language = languageForPath(props.path);
        await ensureLanguageRegistered(monaco, language);
        if (!host.value) return;

        defineMonacoTheme(monaco);
        monacoRef.value = monaco;
        const editor = monaco.editor.create(host.value, {
          value: props.modelValue,
          language,
          theme: MONACO_THEME_NAME,
          readOnly: props.readOnly,
          automaticLayout: true,
          minimap: { enabled: false },
          scrollBeyondLastLine: false,
          fontSize: 13,
          tabSize: 4,
          renderWhitespace: 'selection',
          wordWrap: props.wordWrap ? 'on' : 'off',
        });
        editorRef.value = editor;

        disposers.push(editor.onDidChangeModelContent(() => {
          if (applyingExternalValue) return;
          const value = editor.getValue();
          if (value !== props.modelValue) emit('update:modelValue', value);
          markDirty(true);
        }));
        disposers.push(editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => {
          emit('save');
        }));
        disposers.push(editor.addCommand(monaco.KeyMod.Alt | monaco.KeyCode.KeyZ, () => {
          emit('toggle-word-wrap');
        }));

        loading.value = false;
        emit('ready');
      } catch (error) {
        loading.value = false;
        failed.value = error?.message || '编辑器加载失败';
        emit('editor-error', failed.value);
      }
    }

    watch(() => props.modelValue, (value) => {
      const editor = editorRef.value;
      if (!editor || editor.getValue() === value) return;
      applyingExternalValue = true;
      editor.setValue(value ?? '');
      applyingExternalValue = false;
      markDirty(false);
    });

    watch(() => props.path, async (path) => {
      const editor = editorRef.value;
      const monaco = monacoRef.value;
      if (!editor || !monaco) return;
      const language = languageForPath(path);
      try {
        await ensureLanguageRegistered(monaco, language);
      } catch {
        // 语言分词器缺失不应阻断编辑，退化为纯文本。
      }
      const model = editor.getModel();
      if (model) monaco.editor.setModelLanguage(model, language);
    });

    watch(() => props.readOnly, (value) => {
      editorRef.value?.updateOptions({ readOnly: value });
    });

    watch(() => props.wordWrap, (value) => {
      editorRef.value?.updateOptions({ wordWrap: value ? 'on' : 'off' });
    });

    onBeforeUnmount(() => {
      for (const dispose of disposers) {
        try { dispose?.dispose?.(); } catch { /* 实例可能已被释放 */ }
      }
      disposers = [];
      try { editorRef.value?.getModel()?.dispose(); } catch { /* 模型可能已被释放 */ }
      try { editorRef.value?.dispose(); } catch { /* 实例可能已被释放 */ }
      editorRef.value = null;
      monacoRef.value = null;
    });

    // 首次挂载后立即初始化（父组件用 v-if 控制显隐，挂载即需就绪）。
    onMounted(mount);

    return { host, loading, failed, dirty, mount };
  },
  template: `
    <div class="relative flex-1 min-h-0 flex flex-col">
      <div ref="host" class="flex-1 min-h-0 w-full"></div>
      <div v-if="loading" class="absolute inset-0 grid place-items-center bg-surface-0/60 text-xs text-fg-secondary">
        编辑器加载中…
      </div>
      <div v-else-if="failed" class="absolute inset-0 grid place-items-center bg-surface-0/80 p-4 text-center text-xs text-danger">
        {{ failed }}
      </div>
    </div>
  `,
});
