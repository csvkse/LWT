import { computed, defineComponent, ref, watch } from 'vue';
import { baseNameOf, joinRemotePath, normalizeRemotePath } from '../../composables/useFileOps.js';

export default defineComponent({
  name: 'FileOpsModals',
  props: {
    show: { type: Boolean, default: false },
    kind: { type: String, default: '' },
    target: { type: String, default: 'container' },
    currentPath: { type: String, default: '/' },
    items: { type: Array, default: () => [] },
    conflict: { type: Object, default: null },
    busy: { type: Boolean, default: false },
  },
  emits: ['close', 'move', 'link', 'extract', 'compress', 'resolve-conflict'],
  setup(props, { emit }) {
    const moveDestination = ref('/');
    const movePolicy = ref('error');
    const linkName = ref('');
    const linkKind = ref('symbolic');
    const linkDestination = ref('/');
    const extractMode = ref('current');
    const extractDestination = ref('/');
    const extractPolicy = ref('error');
    const compressFormat = ref('zip');
    const compressName = ref('archive.zip');
    const compressDestination = ref('/');
    const includeSymlinks = ref(false);

    const items = computed(() => (Array.isArray(props.items) ? props.items : []));
    const source = computed(() => items.value[0] || null);
    const isArchive = computed(() => Boolean(source.value && !source.value.isDirectory));
    const conflictList = computed(() => (Array.isArray(props.conflict?.conflicts) ? props.conflict.conflicts : []));

    function reset() {
      const dir = normalizeRemotePath(props.currentPath);
      moveDestination.value = dir;
      movePolicy.value = 'error';
      linkDestination.value = dir;
      linkKind.value = 'symbolic';
      extractDestination.value = dir;
      extractMode.value = 'current';
      extractPolicy.value = 'error';
      compressDestination.value = dir;
      compressFormat.value = 'zip';
      includeSymlinks.value = false;
      const list = items.value;
      const first = list[0];
      if (props.kind === 'link' && first) {
        linkName.value = first.name || baseNameOf(first.path);
      }
      if (props.kind === 'compress') {
        const stem = list.length === 1 && first
          ? baseNameOf(first.path).replace(/\.[^.]+$/, '') || baseNameOf(first.path)
          : 'archive';
        compressName.value = `${stem}.zip`;
      }
    }

    watch(() => [props.show, props.kind, props.items, props.currentPath], () => {
      if (props.show) reset();
    }, { immediate: true });

    watch(compressFormat, (format) => {
      const suffix = format === 'tar.gz' ? '.tar.gz' : `.${format}`;
      const current = String(compressName.value || '');
      const stem = current.replace(/\.(zip|tar\.gz|tar|tgz)$/i, '');
      compressName.value = `${stem || 'archive'}${suffix}`;
    });

    const close = () => emit('close');
    const submitMove = () => {
      if (!moveDestination.value.trim()) return;
      emit('move', {
        sourcePaths: items.value.map((item) => item.path).filter(Boolean),
        destinationDirectory: normalizeRemotePath(moveDestination.value),
        conflictPolicy: movePolicy.value,
      });
    };
    const submitLink = () => {
      const name = String(linkName.value || '').trim();
      if (!name || !source.value) return;
      emit('link', {
        sourcePath: source.value.path,
        destinationPath: joinRemotePath(linkDestination.value, name),
        linkKind: linkKind.value,
      });
    };
    const submitExtract = () => {
      if (!source.value) return;
      let destinationDirectory = null;
      let createSubfolder = false;
      if (extractMode.value === 'subfolder') {
        destinationDirectory = normalizeRemotePath(props.currentPath);
        createSubfolder = true;
      } else if (extractMode.value === 'custom') {
        destinationDirectory = normalizeRemotePath(extractDestination.value);
      }
      emit('extract', {
        archivePath: source.value.path,
        destinationDirectory,
        createSubfolder,
        conflictPolicy: extractPolicy.value,
      });
    };
    const submitCompress = () => {
      const name = String(compressName.value || '').trim();
      if (!name) return;
      emit('compress', {
        sourcePaths: items.value.map((item) => item.path).filter(Boolean),
        destinationPath: joinRemotePath(compressDestination.value, name),
        format: compressFormat.value,
        includeSymlinks: includeSymlinks.value,
      });
    };
    const resolve = (policy) => emit('resolve-conflict', policy);

    return {
      moveDestination, movePolicy, linkName, linkKind, linkDestination,
      extractMode, extractDestination, extractPolicy,
      compressFormat, compressName, compressDestination, includeSymlinks,
      items, source, isArchive, conflictList, joinRemotePath,
      close, submitMove, submitLink, submitExtract, submitCompress, resolve,
    };
  },
  template: `
    <div v-if="conflict" class="fixed inset-0 z-sheet flex items-center justify-center bg-scrim-strong backdrop-blur-sm p-4" role="dialog" aria-modal="true" aria-label="目标已存在" @click.self="resolve(null)">
      <div class="panel w-full max-w-sm p-5 max-h-[90vh] overflow-y-auto" data-testid="files-conflict-modal">
        <h3 class="font-display text-base text-action-soft mb-2">目标已存在</h3>
        <p class="text-xs text-fg-secondary mb-2">{{ conflict.message || '目标路径已存在，请选择处理方式：' }}</p>
        <ul v-if="conflictList.length" class="text-xs font-mono text-warning max-h-32 overflow-y-auto mb-3 space-y-1">
          <li v-for="c in conflictList" :key="c" class="break-all">{{ c }}</li>
        </ul>
        <div class="flex flex-wrap justify-end gap-2 mt-5">
          <button type="button" class="btn" @click="resolve(null)">取消</button>
          <button type="button" class="btn" @click="resolve('rename')">自动重命名</button>
          <button type="button" class="btn btn-danger" @click="resolve('overwrite')">覆盖</button>
        </div>
      </div>
    </div>
    <div v-else-if="show" class="fixed inset-0 z-sheet flex items-center justify-center bg-scrim-strong backdrop-blur-sm p-4" role="dialog" aria-modal="true" :aria-label="kind === 'move' ? '移动到' : (kind === 'link' ? '创建链接' : (kind === 'extract' ? '解压' : '压缩'))" @click.self="close()">
      <div class="panel w-full max-w-md p-5 max-h-[90vh] overflow-y-auto">
        <!-- 移动到 -->
        <template v-if="kind === 'move'">
          <h3 class="font-display text-base text-action-soft mb-3">移动到</h3>
          <p class="text-xs text-fg-muted mb-2">共 {{ items.length }} 项</p>
          <label class="block text-xs text-fg-secondary mb-1" for="files-move-dest">目标目录</label>
          <input id="files-move-dest" v-model="moveDestination" type="text" class="input font-mono w-full" placeholder="/目标目录" />
          <label class="block text-xs text-fg-secondary mb-1 mt-3" for="files-move-policy">冲突处理</label>
          <select id="files-move-policy" v-model="movePolicy" class="input w-full">
            <option value="error">遇到同名时提示</option>
            <option value="rename">自动重命名</option>
            <option value="overwrite">覆盖已有文件</option>
          </select>
          <div class="flex justify-end gap-2 mt-5">
            <button type="button" class="btn" @click="close()">取消</button>
            <button type="button" class="btn btn-primary" :disabled="busy" @click="submitMove()">{{ busy ? '处理中…' : '移动' }}</button>
          </div>
        </template>
        <!-- 创建链接 -->
        <template v-else-if="kind === 'link'">
          <h3 class="font-display text-base text-action-soft mb-3">创建链接</h3>
          <p class="text-xs text-fg-muted mb-2 break-all">源路径：{{ source?.path }}</p>
          <label class="block text-xs text-fg-secondary mb-1" for="files-link-name">链接名称</label>
          <input id="files-link-name" v-model="linkName" type="text" class="input font-mono w-full" placeholder="链接名称" />
          <label class="block text-xs text-fg-secondary mb-1 mt-3" for="files-link-kind">链接类型</label>
          <select id="files-link-kind" v-model="linkKind" class="input w-full">
            <option value="symbolic">软链接 (symbolic)</option>
            <option value="hard">硬链接 (hard)</option>
          </select>
          <label class="block text-xs text-fg-secondary mb-1 mt-3" for="files-link-dest">所在目录</label>
          <input id="files-link-dest" v-model="linkDestination" type="text" class="input font-mono w-full" />
          <p class="text-xs text-fg-muted mt-2">硬链接仅支持同挂载分区且不能作用于目录。目标：{{ joinRemotePath(linkDestination, linkName) }}</p>
          <div class="flex justify-end gap-2 mt-5">
            <button type="button" class="btn" @click="close()">取消</button>
            <button type="button" class="btn btn-primary" :disabled="busy || !linkName.trim()" @click="submitLink()">{{ busy ? '处理中…' : '创建' }}</button>
          </div>
        </template>
        <!-- 解压 -->
        <template v-else-if="kind === 'extract'">
          <h3 class="font-display text-base text-action-soft mb-3">解压压缩包</h3>
          <p class="text-xs text-fg-muted mb-2 break-all">{{ source?.path }}</p>
          <label class="flex items-center gap-2 text-xs text-fg-secondary mb-1">
            <input type="radio" name="files-extract-mode" value="current" v-model="extractMode" /> 解压到当前目录
          </label>
          <label class="flex items-center gap-2 text-xs text-fg-secondary mb-1">
            <input type="radio" name="files-extract-mode" value="subfolder" v-model="extractMode" /> 解压到同名目录
          </label>
          <label class="flex items-center gap-2 text-xs text-fg-secondary mb-1">
            <input type="radio" name="files-extract-mode" value="custom" v-model="extractMode" /> 解压到指定目录
          </label>
          <input v-if="extractMode === 'custom'" v-model="extractDestination" type="text" class="input font-mono w-full mt-1" placeholder="/目标目录" />
          <label class="block text-xs text-fg-secondary mb-1 mt-3" for="files-extract-policy">冲突处理</label>
          <select id="files-extract-policy" v-model="extractPolicy" class="input w-full">
            <option value="error">遇到同名时提示</option>
            <option value="rename">自动重命名</option>
            <option value="overwrite">覆盖已有文件</option>
          </select>
          <div class="flex justify-end gap-2 mt-5">
            <button type="button" class="btn" @click="close()">取消</button>
            <button type="button" class="btn btn-primary" :disabled="busy || !isArchive" @click="submitExtract()">{{ busy ? '处理中…' : '解压' }}</button>
          </div>
        </template>
        <!-- 压缩 -->
        <template v-else-if="kind === 'compress'">
          <h3 class="font-display text-base text-action-soft mb-3">压缩</h3>
          <p class="text-xs text-fg-muted mb-2">共 {{ items.length }} 项</p>
          <label class="block text-xs text-fg-secondary mb-1" for="files-compress-format">格式</label>
          <select id="files-compress-format" v-model="compressFormat" class="input w-full">
            <option value="zip">zip</option>
            <option value="tar">tar</option>
            <option value="tar.gz">tar.gz</option>
          </select>
          <label class="block text-xs text-fg-secondary mb-1 mt-3" for="files-compress-name">输出文件名</label>
          <input id="files-compress-name" v-model="compressName" type="text" class="input font-mono w-full" placeholder="archive.zip" />
          <label class="block text-xs text-fg-secondary mb-1 mt-3" for="files-compress-dest">输出目录</label>
          <input id="files-compress-dest" v-model="compressDestination" type="text" class="input font-mono w-full" />
          <label class="flex items-center gap-2 text-xs text-fg-secondary mt-3">
            <input type="checkbox" v-model="includeSymlinks" class="accent-action" /> 包含符号链接
          </label>
          <div class="flex justify-end gap-2 mt-5">
            <button type="button" class="btn" @click="close()">取消</button>
            <button type="button" class="btn btn-primary" :disabled="busy || !items.length || !compressName.trim()" @click="submitCompress()">{{ busy ? '处理中…' : '压缩' }}</button>
          </div>
        </template>
      </div>
    </div>
  `,
});
