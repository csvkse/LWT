import { computed, defineComponent, ref } from 'vue';
import { downloadBlob, http } from '../api/client.js';
import { API } from '../config.js';
import { toast } from '../store/toast.js';
import AppIcon from './AppIcon.js';
import ExcludeRuleImportModal from './ExcludeRuleImportModal.js';
import ExcludeRuleTestPanel from './ExcludeRuleTestPanel.js';

export default defineComponent({
  name: 'ExcludeRuleEditor',
  components: { AppIcon, ExcludeRuleImportModal, ExcludeRuleTestPanel },
  props: {
    modelValue: { type: String, default: '' },
    sourcePath: { type: String, default: '' },
    targetPath: { type: String, default: '' },
    includeTreeGitignores: { type: Boolean, default: false },
  },
  emits: ['update:modelValue', 'update:includeTreeGitignores', 'open-exclude-picker'],
  setup(props, { emit }) {
    const probingExcludes = ref(false);
    const probeResultModal = ref(false);
    const probeResult = ref(null);
    const selectedRecommendationPatterns = ref(new Set());
    const showImportModal = ref(false);
    const exportingFormat = ref('');

    const commonPresets = [
      { name: 'Node.js', patterns: ['node_modules/', '.next/', '.nuxt/', 'dist/', '.turbo/', 'npm-debug.log*', 'yarn-error.log*'] },
      { name: '.NET', patterns: ['bin/', 'obj/', '.vs/', '*.user', '*.suo', 'TestResults/'] },
      { name: 'Python', patterns: ['__pycache__/', '*.pyc', '*.pyo', '.venv/', 'venv/', 'env/'] },
      { name: 'VCS', patterns: ['.git/', '.svn/', '.hg/'] },
      { name: '临时/日志', patterns: ['*.log', '*.tmp', '*.temp', 'tmp/', 'temp/', '.DS_Store', 'Thumbs.db'] },
    ];

    const lines = computed(() => (props.modelValue || '').replace(/\r\n/g, '\n').split('\n'));
    const excludeChips = computed(() =>
      lines.value
        .map((line, idx) => ({ line: line.trim(), idx }))
        .filter((item) => item.line && !item.line.startsWith('#'))
    );
    const ruleCount = computed(() => excludeChips.value.length);

    function emitRules(nextLines) {
      emit('update:modelValue', nextLines.join('\n').replace(/\n+$/, ''));
    }

    function appendRules(patterns) {
      if (!patterns?.length) return 0;
      const current = [...lines.value];
      const existing = new Set(current.map((l) => l.trim()));
      let added = 0;
      for (const pattern of patterns) {
        const value = String(pattern || '').trim();
        if (!value || existing.has(value)) continue;
        if (current.length && current[current.length - 1] === '') current.pop();
        current.push(value);
        existing.add(value);
        added++;
      }
      if (added > 0) emitRules(current);
      return added;
    }

    function removeLine(index) {
      const next = [...lines.value];
      next.splice(index, 1);
      emitRules(next);
    }

    function clearAll() {
      emit('update:modelValue', '');
    }

    function onInputChange(e) {
      emit('update:modelValue', e.target.value);
    }

    function applyPreset(preset) {
      if (!preset?.patterns?.length) return;
      const added = appendRules(preset.patterns);
      toast.success(`已添加「${preset.name}」(${added} 条规则)`);
    }

    function onImportApply(normalizedRules) {
      emit('update:modelValue', normalizedRules || '');
      showImportModal.value = false;
      toast.success('导入规则已应用到编辑器，请保存任务使其生效');
    }

    async function exportRules(format) {
      if (exportingFormat.value) return;
      exportingFormat.value = format;
      try {
        const res = await http(API.backupSync.exportExcludes, {
          method: 'POST',
          body: { rules: props.modelValue || '', format },
        });
        if (res.ok && res.data?.success) {
          const type = format === 'json' ? 'application/json;charset=utf-8' : 'text/plain;charset=utf-8';
          downloadBlob(new Blob([res.data.content || ''], { type }), res.data.filename || `exclude-rules.${format === 'gitignore' ? 'gitignore' : format}`);
          const warnings = res.data.warnings || [];
          if (warnings.length) toast.warning(`已导出 ${format}（含 ${warnings.length} 条近似/损失警告）`);
          else toast.success(`已导出 ${format} 排除规则`);
        } else {
          toast.error(res.data?.message || res.message || '导出失败');
        }
      } catch (e) {
        toast.error(e?.message || '导出失败');
      } finally {
        exportingFormat.value = '';
      }
    }

    async function runProbe() {
      const path = props.sourcePath?.trim();
      if (!path) return toast.error('请先填写源目录路径');
      probingExcludes.value = true;
      try {
        const res = await http(API.backupSync.probeExcludes, {
          method: 'POST',
          body: { path },
        });
        if (res.ok && res.data) {
          probeResult.value = res.data;
          selectedRecommendationPatterns.value = new Set(
            (res.data.recommendations || []).filter((r) => r.isRecommended).map((r) => r.pattern)
          );
          probeResultModal.value = true;
          if (!res.data.recommendations?.length) {
            toast.info('未在源目录探针到典型开发缓存或临时文件');
          }
        } else {
          toast.error(res.message || '智能嗅探执行失败');
        }
      } catch (e) {
        toast.error(e?.message || '智能嗅探执行失败');
      } finally {
        probingExcludes.value = false;
      }
    }

    function toggleRecommendation(pattern) {
      if (selectedRecommendationPatterns.value.has(pattern)) {
        selectedRecommendationPatterns.value.delete(pattern);
      } else {
        selectedRecommendationPatterns.value.add(pattern);
      }
    }

    function isRecommendationSelected(pattern) {
      return selectedRecommendationPatterns.value.has(pattern);
    }

    function toggleSelectAllRecommendations() {
      const recs = probeResult.value?.recommendations || [];
      if (!recs.length) return;
      if (selectedRecommendationPatterns.value.size === recs.length) {
        selectedRecommendationPatterns.value.clear();
      } else {
        selectedRecommendationPatterns.value = new Set(recs.map((r) => r.pattern));
      }
    }

    function applySelectedRecommendations() {
      if (!selectedRecommendationPatterns.value.size) {
        toast.info('未选择任何推荐规则');
        probeResultModal.value = false;
        return;
      }
      const added = appendRules([...selectedRecommendationPatterns.value]);
      probeResultModal.value = false;
      toast.success(`成功采纳 ${added} 条推荐排除规则`);
    }

    function closeProbeModal() {
      probeResultModal.value = false;
    }

    function openPicker(target) {
      emit('open-exclude-picker', target);
    }

    function onTreeModeChange(e) {
      emit('update:includeTreeGitignores', !!e.target.checked);
    }

    return {
      probingExcludes,
      probeResultModal,
      probeResult,
      selectedRecommendationPatterns,
      showImportModal,
      exportingFormat,
      commonPresets,
      lines,
      excludeChips,
      ruleCount,
      removeLine,
      clearAll,
      onInputChange,
      applyPreset,
      onImportApply,
      exportRules,
      runProbe,
      toggleRecommendation,
      isRecommendationSelected,
      toggleSelectAllRecommendations,
      applySelectedRecommendations,
      closeProbeModal,
      openPicker,
      onTreeModeChange,
    };
  },
  template: `
    <div>
      <div class="flex flex-wrap items-center justify-between gap-1 mb-1.5">
        <label class="text-xs text-fg-secondary font-medium flex items-center gap-1.5">
          <span class="inline-flex items-center gap-1.5"><AppIcon name="shield" :size="14" /> 排除规则</span>
          <span class="text-fg-muted font-normal">({{ ruleCount }} 条生效 · .gitignore 语法)</span>
        </label>
        <div class="flex flex-wrap items-center gap-1">
          <button type="button" class="btn btn-xs border-action/40 text-action-soft hover:bg-action/10" :disabled="probingExcludes || !sourcePath" @click="runProbe()" title="对源目录进行浅层探针嗅探并推荐常见依赖与临时规则">
            <span><AppIcon name="clock" :size="16" />{{ probingExcludes ? ' 嗅探中...' : ' 智能探测' }}</span>
          </button>
          <button type="button" class="btn btn-xs border-info/40 text-info hover:bg-info/10" :disabled="!sourcePath" @click="openPicker('source')" title="在源目录文件树中点选要排除的目录或文件"><AppIcon name="folderOpen" :size="14" /> 源端点选</button>
          <button v-if="targetPath" type="button" class="btn btn-xs border-accent/40 text-accent-soft hover:bg-accent/10" @click="openPicker('target')" title="在镜像目标目录文件树中点选要排除的目录或文件"><AppIcon name="folderOpen" :size="14" /> 目标端点选</button>
          <button type="button" class="btn btn-xs border-action/40 text-action-soft" @click="showImportModal = true" title="导入 .gitignore / GoodSync .tix / LWT JSON 并预演"><AppIcon name="upload" :size="14" /> 导入</button>
          <button type="button" class="btn btn-xs" :disabled="!!exportingFormat" @click="exportRules('gitignore')" title="导出 .gitignore">导出 .gitignore</button>
          <button type="button" class="btn btn-xs" :disabled="!!exportingFormat" @click="exportRules('tix')" title="尽力导出 GoodSync .tix（有损时给出警告）">导出 .tix</button>
          <button type="button" class="btn btn-xs" :disabled="!!exportingFormat" @click="exportRules('json')" title="导出 LWT JSON 规则集">导出 JSON</button>
          <button v-if="ruleCount > 0" type="button" class="btn btn-xs text-fg-secondary hover:text-danger" @click="clearAll()" title="清空所有排除规则（零黑盒：完整同步所有文件）">清空</button>
        </div>
      </div>

      <div class="flex flex-wrap items-center gap-1.5 mb-2 py-1 px-2 rounded bg-surface-1/60 border border-line-subtle/40 text-xs">
        <span class="text-fg-muted">常用预设:</span>
        <button v-for="p in commonPresets" :key="p.name" type="button" class="badge border-line-subtle hover:border-action-hover hover:text-action-soft cursor-pointer transition py-0.5 px-1.5" @click="applyPreset(p)">+ {{ p.name }}</button>
      </div>

      <div v-if="excludeChips.length > 0" class="flex flex-wrap gap-1.5 p-2 rounded-lg bg-surface-0/60 border border-line-subtle/60 mb-2 max-h-28 overflow-y-auto">
        <span v-for="chip in excludeChips" :key="chip.idx + ':' + chip.line" class="inline-flex items-center gap-1 px-2 py-0.5 rounded text-xs font-mono transition bg-surface-2/80 border text-fg-primary" :class="chip.line.startsWith('!') ? 'border-warning/50 text-warning' : (chip.line.endsWith('/') ? 'border-action/40 text-action-soft' : 'border-line-strong/80 text-fg-secondary')">
          <AppIcon :name="chip.line.endsWith('/') ? 'folder' : 'file'" :size="14" />
          <span class="truncate max-w-[14rem]" :title="chip.line">{{ chip.line }}</span>
          <button type="button" class="ml-0.5 text-fg-secondary hover:text-danger transition" @click="removeLine(chip.idx)" title="移除此规则" aria-label="移除规则"><AppIcon name="close" :size="16" /></button>
        </span>
      </div>
      <div v-else class="text-xs text-fg-muted italic mb-2 px-1">
        未配置排除规则（零黑盒所见即所行：将 100% 完整备份/同步源目录下的所有文件）。
      </div>

      <textarea
        :value="modelValue"
        rows="4"
        @input="onInputChange($event)"
        placeholder="# .gitignore 语法：每行一条&#10;node_modules/&#10;*.log&#10;!important.log&#10;/dist&#10;**/cache/"
        class="input font-mono w-full"
        aria-label="排除规则文本（.gitignore 语法）"
      ></textarea>
      <div class="text-xs text-fg-muted mt-1 leading-relaxed">
        支持 .gitignore 语法：<span class="font-mono">#</span> 注释、<span class="font-mono">*</span> / <span class="font-mono">**</span> / <span class="font-mono">?</span>、<span class="font-mono">!</span> 否定（后写规则优先；父目录被排除时不能重新纳入子文件）、尾部 <span class="font-mono">/</span> 仅匹配目录、<span class="font-mono">/foo</span> 锚定源根目录。
      </div>

      <label class="flex items-start gap-2 mt-2 text-xs text-fg-secondary cursor-pointer">
        <input type="checkbox" class="mt-0.5" :checked="includeTreeGitignores" @change="onTreeModeChange($event)" />
        <span>同时读取源目录树内的 <span class="font-mono">.gitignore</span>（按子目录作用域，默认关闭；任务规则优先级更高，被目录内规则排除的目录会被剪枝）</span>
      </label>

      <ExcludeRuleTestPanel :rules="modelValue" :source-path="sourcePath" :include-tree-gitignores="includeTreeGitignores" />

      <ExcludeRuleImportModal v-if="showImportModal" :rules="modelValue" @apply="onImportApply" @close="showImportModal = false" />

      <div v-if="probeResultModal" class="fixed inset-0 z-sheet flex items-center justify-center bg-scrim-strong backdrop-blur-sm p-4" role="dialog" aria-modal="true" aria-label="排除规则嗅探结果" @click.self="closeProbeModal()">
        <div class="panel w-full max-w-2xl p-5 max-h-[85vh] flex flex-col border border-action/40 shadow-2xl">
          <div class="flex items-center gap-2 mb-3">
            <span class="text-base text-action-soft font-bold flex items-center gap-1.5"><AppIcon name="bot" :size="16" /> 智能排除规则嗅探分析</span>
            <button class="btn btn-xs ml-auto" @click="closeProbeModal()" aria-label="关闭"><AppIcon name="close" :size="16" /></button>
          </div>
          <div class="text-xs text-fg-secondary mb-3 bg-surface-1/60 p-2.5 rounded border border-line-subtle/50 flex flex-col gap-1">
            <div class="flex items-center gap-2"><span class="text-fg-muted">探测目录:</span><span class="font-mono text-action-soft truncate" :title="probeResult?.scannedPath">{{ probeResult?.scannedPath }}</span></div>
            <div class="flex items-center gap-2 mt-0.5">
              <span class="text-fg-muted">识别技术栈:</span>
              <div class="flex flex-wrap gap-1">
                <span v-for="stack in (probeResult?.detectedTechStacks || [])" :key="stack" class="badge border-action/50 text-action-soft text-xs py-0 px-1.5">{{ stack }}</span>
                <span v-if="!probeResult?.detectedTechStacks?.length" class="text-fg-muted text-xs">未识别到特定开发技术栈</span>
              </div>
            </div>
          </div>
          <div class="flex items-center justify-between text-xs text-fg-secondary mb-2">
            <span>推荐排除项 (勾选项将合并至任务配置，零后台黑盒):</span>
            <button type="button" class="btn btn-xs" @click="toggleSelectAllRecommendations()">{{ selectedRecommendationPatterns.size === (probeResult?.recommendations?.length || 0) ? '取消全选' : '全部选择' }}</button>
          </div>
          <div class="border border-line-subtle rounded-lg overflow-x-hidden flex-1 min-h-[12rem] overflow-y-auto mb-3">
            <div v-if="!probeResult?.recommendations?.length" class="text-center py-10 text-fg-muted text-xs">源目录未发现典型临时文件、缓存或巨型第三方依赖库</div>
            <div v-else class="divide-y divide-line-subtle/40">
              <div v-for="item in probeResult.recommendations" :key="item.pattern" class="p-2.5 flex items-start gap-3 hover:bg-action/5 cursor-pointer transition" :class="{ 'bg-action/10': isRecommendationSelected(item.pattern) }" @click="toggleRecommendation(item.pattern)">
                <input type="checkbox" class="mt-1" :checked="isRecommendationSelected(item.pattern)" @click.stop="toggleRecommendation(item.pattern)" />
                <div class="min-w-0 flex-1">
                  <div class="flex items-center gap-2">
                    <span class="font-mono text-xs font-bold text-action-soft">{{ item.pattern }}</span>
                    <span class="badge border-line-subtle text-xs py-0 px-1 text-fg-secondary">{{ item.category }}</span>
                    <span class="badge text-xs py-0 px-1" :class="item.impactLevel === 'High' ? 'border-danger/50 text-danger' : 'border-warning/50 text-warning'">{{ item.impactLevel === 'High' ? '建议排除' : '可选' }}</span>
                  </div>
                  <div class="text-xs text-fg-secondary mt-0.5">{{ item.reason }}</div>
                  <div v-if="item.matchedPaths?.length" class="text-xs text-fg-muted font-mono mt-1 truncate">探针命中: {{ item.matchedPaths.join(', ') }}</div>
                </div>
              </div>
            </div>
          </div>
          <div class="flex items-center justify-end gap-2">
            <button class="btn btn-xs" @click="closeProbeModal()">取消</button>
            <button class="btn btn-xs btn-primary bg-action hover:bg-action" :disabled="selectedRecommendationPatterns.size === 0" @click="applySelectedRecommendations()">采纳已选规则 ({{ selectedRecommendationPatterns.size }} 项)</button>
          </div>
        </div>
      </div>
    </div>
  `,
});
