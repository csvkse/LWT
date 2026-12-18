import { defineComponent, reactive, ref } from 'vue';
import { http } from '../api/client.js';
import { API } from '../config.js';
import AppIcon from '../components/AppIcon.js';

const MAX_IMPORT_BYTES = 256 * 1024;

export default defineComponent({
  name: 'ExcludeRuleImportModal',
  components: { AppIcon },
  props: {
    rules: { type: String, default: '' },
  },
  emits: ['apply', 'close'],
  setup(props, { emit }) {
    const form = reactive({ content: '', format: 'auto', jobName: '', filename: '' });
    const previewing = ref(false);
    const preview = ref(null);
    const errorText = ref('');

    function resetPreview() {
      preview.value = null;
      errorText.value = '';
    }

    async function onFileChange(e) {
      const file = e.target.files?.[0];
      if (!file) return;
      if (file.size > MAX_IMPORT_BYTES) {
        errorText.value = `文件超过大小上限（${MAX_IMPORT_BYTES / 1024} KB）`;
        e.target.value = '';
        return;
      }
      form.filename = file.name || '';
      form.content = await file.text();
      resetPreview();
    }

    async function runPreview(jobNameOverride) {
      const content = form.content || '';
      if (!content.trim()) {
        errorText.value = '请粘贴规则内容或选择文件';
        return;
      }
      if (new Blob([content]).size > MAX_IMPORT_BYTES) {
        errorText.value = `内容超过大小上限（${MAX_IMPORT_BYTES / 1024} KB）`;
        return;
      }
      previewing.value = true;
      errorText.value = '';
      try {
        const res = await http(API.backupSync.previewExcludeImport, {
          method: 'POST',
          body: {
            content,
            format: form.format,
            jobName: jobNameOverride !== undefined ? jobNameOverride : (form.jobName || undefined),
          },
        });
        if (res.ok && res.data?.success) {
          preview.value = res.data;
        } else {
          preview.value = null;
          errorText.value = res.data?.message || res.message || '导入预演失败';
        }
      } catch (e) {
        preview.value = null;
        errorText.value = e?.message || '导入预演失败';
      } finally {
        previewing.value = false;
      }
    }

    function onJobChange() {
      if (form.jobName) runPreview(form.jobName);
    }

    function applyPreview() {
      if (!preview.value?.success) return;
      emit('apply', preview.value.normalizedRules || '');
    }

    function useCurrentRules() {
      form.content = props.rules || '';
      form.format = 'auto';
      form.filename = '';
      resetPreview();
    }

    return { form, resetPreview, previewing, preview, errorText, onFileChange, runPreview, onJobChange, applyPreview, useCurrentRules };
  },
  template: `
    <div class="fixed inset-0 z-sheet flex items-center justify-center bg-scrim-strong backdrop-blur-sm p-4" role="dialog" aria-modal="true" aria-label="导入排除规则" @click.self="$emit('close')">
      <div class="panel w-full max-w-2xl p-5 max-h-[88vh] flex flex-col gap-3 border border-action/40 shadow-2xl">
        <div class="flex items-center gap-2">
          <span class="text-base text-action-soft font-bold flex items-center gap-1.5"><AppIcon name="upload" :size="16" /> 导入排除规则</span>
          <button type="button" class="btn btn-xs ml-auto" @click="$emit('close')" aria-label="关闭"><AppIcon name="close" :size="16" /></button>
        </div>

        <div class="text-xs text-fg-secondary leading-relaxed">
          支持 <span class="font-mono text-action-soft">.gitignore</span>、GoodSync <span class="font-mono text-action-soft">.tix</span> 与 LWT JSON。导入前先预演，确认规范化规则与警告后再应用。
        </div>

        <div class="grid grid-cols-1 sm:grid-cols-3 gap-2 items-end">
          <label class="flex flex-col gap-1 text-xs text-fg-muted">
            格式
            <select v-model="form.format" class="input" @change="resetPreview()">
              <option value="auto">自动识别</option>
              <option value="gitignore">.gitignore</option>
              <option value="tix">GoodSync .tix</option>
              <option value="json">LWT JSON</option>
            </select>
          </label>
          <label class="flex flex-col gap-1 text-xs text-fg-muted sm:col-span-2">
            选择文件（可选）
            <input type="file" accept=".gitignore,.tix,.json,.txt" class="input" @change="onFileChange($event)" />
          </label>
        </div>

        <div class="grid grid-cols-1 sm:grid-cols-2 gap-2">
          <label class="flex flex-col gap-1 text-xs text-fg-muted">
            粘贴内容
            <textarea v-model="form.content" rows="7" class="input font-mono" placeholder="粘贴 .gitignore 规则或 .tix 片段..." @input="resetPreview()"></textarea>
          </label>
          <div class="flex flex-col gap-2 min-w-0">
            <div class="flex items-center gap-1.5 flex-wrap">
              <button type="button" class="btn btn-xs" @click="useCurrentRules()">填入当前编辑器规则</button>
              <button type="button" class="btn btn-xs btn-primary bg-action" :disabled="previewing" @click="runPreview()">{{ previewing ? '预演中...' : '预演导入' }}</button>
            </div>
            <div v-if="preview?.jobs?.length" class="flex flex-col gap-1 text-xs text-fg-muted">
              <span>.tix 任务（共 {{ preview.jobs.length }} 个）</span>
              <select v-model="form.jobName" class="input font-mono" @change="onJobChange()">
                <option value="">默认（第一个）</option>
                <option v-for="job in preview.jobs" :key="job.name" :value="job.name">{{ job.name }}（排除 {{ job.excludedCount }} / 包含 {{ job.includedCount }}）</option>
              </select>
            </div>
            <div v-if="errorText" class="text-xs text-danger">{{ errorText }}</div>
          </div>
        </div>

        <div v-if="preview?.success" class="flex-1 min-h-0 flex flex-col gap-2">
          <div class="text-xs text-fg-secondary">
            识别格式：<span class="font-mono text-action-soft">{{ preview.sourceFormat }}</span>
            <span v-if="preview.selectedJob"> · 任务：<span class="font-mono">{{ preview.selectedJob }}</span></span>
            · 规则 <span class="font-mono">{{ preview.ruleCount }}</span> 条
          </div>
          <div v-if="preview.warnings?.length" class="p-2 rounded border border-warning/40 bg-surface-1/70 max-h-28 overflow-y-auto">
            <div class="text-xs text-warning font-medium mb-1">映射警告（{{ preview.warnings.length }}）</div>
            <ul class="text-xs text-fg-secondary list-disc pl-4 space-y-0.5">
              <li v-for="(w, idx) in preview.warnings" :key="idx">{{ w }}</li>
            </ul>
          </div>
          <label class="flex flex-col gap-1 text-xs text-fg-muted min-h-0">
            规范化 .gitignore 规则（只读预览）
            <textarea :value="preview.normalizedRules" readonly rows="7" class="input font-mono" aria-label="规范化规则预览"></textarea>
          </label>
        </div>

        <div class="flex items-center justify-end gap-2 pt-2 border-t border-line-subtle">
          <button type="button" class="btn btn-xs" @click="$emit('close')">取消</button>
          <button type="button" class="btn btn-xs btn-primary bg-action" :disabled="!preview?.success" @click="applyPreview()">应用到编辑器</button>
        </div>
      </div>
    </div>
  `,
});
