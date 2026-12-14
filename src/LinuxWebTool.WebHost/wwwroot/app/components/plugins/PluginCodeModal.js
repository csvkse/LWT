import { computed, defineComponent, ref, watch } from 'vue';
import { http, httpDownload, httpUpload } from '../../api/client.js';
import { API } from '../../config.js';
import { toast } from '../../store/toast.js';
import PluginBinaryFileCard from './PluginBinaryFileCard.js';
import PluginFileTree from './PluginFileTree.js';
import PluginDebugConsole from './PluginDebugConsole.js';
import AppIcon from '../AppIcon.js';

export default defineComponent({
  name: 'PluginCodeModal',
  components: { AppIcon, PluginBinaryFileCard, PluginFileTree, PluginDebugConsole },
  props: {
    closeOnBackdrop: { type: Boolean, default: true },
    show: { type: Boolean, default: false },
    plugin: { type: Object, default: null },
  },
  emits: ['close', 'saved'],
  setup(props, { emit }) {
    const loading = ref(false);
    const saving = ref(false);
    const building = ref(false);
    const debugging = ref(false);
    const uploading = ref(false);
    const deleting = ref(false);
    const fileList = ref([]);
    const activeFile = ref('');
    const codeContent = ref('');
    const isBinary = ref(false);
    const fileSizeBytes = ref(0);
    const debugInput = ref('');
    const debugResult = ref(null);
    const replaceInputRef = ref(null);
    const newFileInputRef = ref(null);

    const isProtectedFile = computed(() => activeFile.value?.toLowerCase() === 'plugin.json');

    function formatSize(bytes) {
      if (!bytes || bytes <= 0) return '0 B';
      const sizes = ['B', 'KB', 'MB', 'GB'];
      const i = Math.floor(Math.log(bytes) / Math.log(1024));
      return (bytes / Math.pow(1024, i)).toFixed(i === 0 ? 0 : 1) + ' ' + sizes[i];
    }

    watch(() => [props.show, props.plugin], async ([show, p]) => {
      if (show && p) {
        debugResult.value = null;
        await loadCode();
      }
    }, { immediate: true });

    async function loadCode(targetFile = null) {
      if (!props.plugin) return;
      loading.value = true;
      try {
        const res = await http(API.plugins.code(props.plugin.id, targetFile), { method: 'GET' });
        if (res.ok && res.data) {
          fileList.value = res.data.files || [];
          activeFile.value = res.data.activeFile || '';
          codeContent.value = res.data.content || '';
          isBinary.value = Boolean(res.data.isBinary);
          fileSizeBytes.value = res.data.fileSizeBytes || 0;
        } else {
          toast.error(res.message || '加载代码文件失败');
        }
      } catch (err) {
        toast.error('请求代码失败: ' + err.message);
      } finally {
        loading.value = false;
      }
    }

    async function handleSave() {
      if (!props.plugin || !activeFile.value || isBinary.value) return;
      saving.value = true;
      try {
        const res = await http(API.plugins.code(props.plugin.id), {
          method: 'POST',
          body: { file: activeFile.value, content: codeContent.value },
        });
        if (res.ok) {
          toast.success(`保存成功（已创建 .bak 快照）`);
          emit('saved');
          const buildSpec = props.plugin.manifest?.build;
          if (buildSpec && (buildSpec.strategy === 'SourceCompiled' || buildSpec.buildCommand) && buildSpec.autoCompileOnSave !== false) {
            await handleBuild();
          }
        } else {
          toast.error(res.message || '保存代码失败');
        }
      } catch (err) {
        toast.error('保存代码异常: ' + err.message);
      } finally {
        saving.value = false;
      }
    }

    async function handleDebug() {
      if (!props.plugin || !activeFile.value || isBinary.value) return;
      debugging.value = true;
      debugResult.value = null;
      try {
        const res = await http(API.plugins.debug(props.plugin.id), {
          method: 'POST',
          body: {
            file: activeFile.value,
            input: debugInput.value,
          },
        });
        if (res.ok && res.data) {
          debugResult.value = res.data;
          toast.info(`调试执行完成，退出码: ${res.data.exitCode}`);
        } else {
          toast.error(res.message || '调试执行失败');
        }
      } catch (err) {
        toast.error('调试运行异常: ' + err.message);
      } finally {
        debugging.value = false;
      }
    }

    async function handleBuild() {
      if (!props.plugin) return;
      building.value = true;
      debugResult.value = null;
      try {
        const res = await http(API.plugins.build(props.plugin.id), { method: 'POST' });
        if (res.ok && res.data) {
          debugResult.value = {
            exitCode: res.data.exitCode,
            output: res.data.output || (res.data.success ? '构建成功' : ''),
            error: res.data.error || res.data.errorMessage || '',
            elapsedMs: res.data.elapsedMs || res.data.durationMs || 0,
          };
          if (res.data.success) {
            toast.success(`构建成功！耗时: ${Math.round(res.data.elapsedMs || res.data.durationMs || 0)}ms`);
            await loadCode();
            emit('saved');
          } else {
            toast.error(res.data.errorMessage || '构建失败，请查看控制台输出');
          }
        } else {
          toast.error(res.message || '构建执行失败');
        }
      } catch (err) {
        toast.error('构建异常: ' + err.message);
      } finally {
        building.value = false;
      }
    }

    async function handleDownloadFile() {
      if (!props.plugin || !activeFile.value) return;
      const res = await httpDownload(API.plugins.fileDownload(props.plugin.id, activeFile.value));
      if (res.ok) {
        toast.success(`文件已下载: ${res.filename || activeFile.value}`);
      }
    }

    async function handleFileSelected(event, isReplace = false) {
      const file = event.target?.files?.[0];
      if (!file || !props.plugin) return;
      event.target.value = '';

      const targetPath = isReplace && activeFile.value ? activeFile.value : file.name;
      uploading.value = true;
      try {
        const res = await httpUpload(API.plugins.fileUpload(props.plugin.id, targetPath), { file });
        if (res.ok) {
          toast.success(`文件上传成功: ${targetPath}`);
          await loadCode(targetPath);
          emit('saved');
        } else {
          toast.error(res.message || '文件上传失败');
        }
      } catch (err) {
        toast.error('上传异常: ' + err.message);
      } finally {
        uploading.value = false;
      }
    }

    async function handleDeleteFile() {
      if (!props.plugin || !activeFile.value) return;
      if (isProtectedFile.value) {
        toast.warning('plugin.json 为核心插件描述清单，受系统保护不可删除');
        return;
      }
      if (!confirm(`确定要永久删除文件 "${activeFile.value}" 吗？此操作无法撤销。`)) {
        return;
      }
      deleting.value = true;
      try {
        const res = await http(API.plugins.fileDelete(props.plugin.id, activeFile.value), {
          method: 'DELETE',
        });
        if (res.ok) {
          toast.success(`文件已删除: ${activeFile.value}`);
          await loadCode();
          emit('saved');
        } else {
          toast.error(res.message || '删除文件失败');
        }
      } catch (err) {
        toast.error('删除异常: ' + err.message);
      } finally {
        deleting.value = false;
      }
    }

    function handleBackdropClick() {
      if (!props.closeOnBackdrop || saving.value || building.value || uploading.value || deleting.value) return;
      handleClose();
    }
    return {
      handleBackdropClick,
      loading,
      saving,
      building,
      debugging,
      uploading,
      deleting,
      fileList,
      activeFile,
      codeContent,
      isBinary,
      fileSizeBytes,
      isProtectedFile,
      formatSize,
      debugInput,
      debugResult,
      replaceInputRef,
      newFileInputRef,
      loadCode,
      handleSave,
      handleBuild,
      handleDebug,
      handleDownloadFile,
      handleFileSelected,
      handleDeleteFile,
    };
  },
  template: `
    <div v-if="show && plugin" class="fixed inset-0 z-dropdown flex items-center justify-center p-3 bg-scrim-strong backdrop-blur-sm" role="dialog" aria-modal="true" aria-label="插件代码编辑" @click.self="handleBackdropClick()">
      <div class="panel w-full max-w-6xl h-[90vh] p-0 flex flex-col border border-action/40 overflow-hidden shadow-2xl">
        <input ref="replaceInputRef" type="file" class="hidden" @change="e => handleFileSelected(e, true)" />
        <input ref="newFileInputRef" type="file" class="hidden" @change="e => handleFileSelected(e, false)" />

        <!-- 头部 -->
        <div class="px-4 py-2.5 bg-surface-1 border-b border-line-subtle/60 flex items-center justify-between shrink-0">
          <div class="flex items-center gap-2 min-w-0">
            <AppIcon class="text-lg" name="edit" :size="16" />
            <div>
              <div class="font-display font-semibold text-fg-primary text-sm truncate">
                文件动态管理与代码编辑器 - {{ plugin.name }} ({{ plugin.id }})
              </div>
              <div class="text-xs text-fg-secondary">
                支持源码编辑、二进制免重建容器热更、文件上传/下载/替换与沙箱调试
              </div>
            </div>
          </div>

          <div class="flex items-center gap-2 shrink-0">
            <button
              type="button"
              class="btn-secondary text-xs px-3 py-1 flex items-center gap-1.5 text-warning border-warning/40 hover:bg-warning/10"
              :disabled="building || saving || loading || debugging || uploading"
              @click="handleBuild()"
            >
              <span><AppIcon name="wrench" :size="16" /></span>
              <span>{{ building ? '构建中...' : '编译构建' }}</span>
            </button>
            <button
              v-if="!isBinary"
              type="button"
              class="btn-secondary text-xs px-3 py-1 flex items-center gap-1.5"
              :disabled="building || saving || loading || debugging || uploading || !activeFile"
              @click="handleDebug()"
            >
              <span><AppIcon name="bug" :size="16" /></span>
              <span>{{ debugging ? '运行中...' : '试运行调试' }}</span>
            </button>
            <button
              v-if="!isBinary"
              type="button"
              class="btn-primary text-xs px-3 py-1 flex items-center gap-1.5"
              :disabled="saving || loading || uploading || !activeFile"
              @click="handleSave()"
            >
              <span><AppIcon name="save" :size="16" /></span>
              <span>{{ saving ? '保存中...' : '保存修改' }}</span>
            </button>
            <button
              type="button"
              class="btn-ghost text-xs p-1 text-fg-secondary hover:text-fg-primary shrink-0"
              @click="$emit('close')"
             aria-label="关闭"><AppIcon name="close" :size="16" /></button>
          </div>
        </div>

        <!-- 主体：左侧文件列表 + 右侧编辑/管理区 -->
        <div class="flex-1 flex min-h-0 overflow-hidden">
          <!-- 左侧文件树组件 -->
          <PluginFileTree
            :file-list="fileList"
            :active-file="activeFile"
            :uploading="uploading"
            @select="file => loadCode(file)"
            @upload="newFileInputRef?.click()"
          />

          <!-- 右侧编辑器 / 二进制卡片与操作区 -->
          <div class="flex-1 flex flex-col min-w-0 bg-surface-1/60">
            <div class="px-4 py-1.5 bg-surface-0/70 border-b border-line-subtle/40 text-xs font-mono text-action-soft flex items-center justify-between shrink-0">
              <div class="flex items-center gap-2 min-w-0 truncate">
                <span class="font-semibold truncate">{{ activeFile || '未选择文件' }}</span>
                <span v-if="fileSizeBytes" class="text-fg-secondary text-xs font-sans">
                  ({{ formatSize(fileSizeBytes) }})
                </span>
                <span v-if="isBinary" class="px-1.5 py-0.2 rounded text-xs bg-accent/20 text-accent-soft border border-accent/30">
                  二进制/库
                </span>
                <span v-if="loading" class="text-fg-muted text-xs animate-pulse">加载中...</span>
              </div>

              <div v-if="activeFile" class="flex items-center gap-1.5 shrink-0 ml-2">
                <button
                  type="button"
                  class="btn-ghost text-xs px-2 py-0.5 text-fg-secondary hover:text-action-soft flex items-center gap-1"
                  title="下载当前文件到本地"
                  @click="handleDownloadFile()"
                >
                  <span><AppIcon name="download" :size="14" /></span>
                  <span class="hidden sm:inline">下载</span>
                </button>
                <button
                  type="button"
                  class="btn-ghost text-xs px-2 py-0.5 text-fg-secondary hover:text-warning flex items-center gap-1"
                  title="选择本地新文件上传覆盖替换此文件"
                  :disabled="uploading"
                  @click="replaceInputRef?.click()"
                >
                  <span><AppIcon name="upload" :size="16" /></span>
                  <span class="hidden sm:inline">{{ uploading ? '上传中...' : '替换' }}</span>
                </button>
                <button
                  v-if="!isProtectedFile"
                  type="button"
                  class="btn-ghost text-xs px-2 py-0.5 text-fg-secondary hover:text-danger flex items-center gap-1"
                  title="永久删除当前文件"
                  :disabled="deleting"
                  @click="handleDeleteFile()"
                >
                  <span><AppIcon name="trash" :size="16" /></span>
                  <span class="hidden sm:inline">{{ deleting ? '删除中...' : '删除' }}</span>
                </button>
              </div>
            </div>

            <!-- 二进制文件专属卡片面板 (Native / ELF / so / dll / zip 等免重建容器热更) -->
            <PluginBinaryFileCard
              v-if="isBinary"
              :active-file="activeFile"
              :file-size-bytes="fileSizeBytes"
              :uploading="uploading"
              @download="handleDownloadFile()"
              @replace="replaceInputRef?.click()"
            />

            <!-- 文本代码编辑文本框 (非二进制文件) -->
            <div v-else class="flex-1 min-h-0 p-3">
              <textarea
                v-model="codeContent"
                class="w-full h-full p-3 font-mono text-xs bg-surface-0 text-fg-primary border border-line-subtle/60 rounded focus:outline-none focus:border-action/60 resize-none leading-relaxed"
                spellcheck="false"
                :disabled="loading"
              ></textarea>
            </div>

            <!-- 调试输出控制台 (若有调试结果或调试/构建中) -->
            <PluginDebugConsole
              v-if="!isBinary && (debugResult || debugging || building)"
              :result="debugResult"
              :loading="debugging || building"
              :loading-text="building ? '正在编译构建中...' : '正在调试运行中...'"
              @clear="debugResult = null"
            />
          </div>
        </div>
      </div>
    </div>
  `,
});
