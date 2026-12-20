import { computed, defineComponent, ref, watch } from 'vue';
import { baseNameOf, joinRemotePath, normalizeRemotePath, parentOf } from '../../composables/useFileOps.js';
import { createDisabledPathMatcher } from '../../composables/useDirectoryTree.js';
import DirectoryTreePicker from './DirectoryTreePicker.js';

export default defineComponent({
  name: 'FileOpsModals',
  components: { DirectoryTreePicker },
  props: {
    show: { type: Boolean, default: false },
    kind: { type: String, default: '' },
    target: { type: String, default: 'container' },
    currentPath: { type: String, default: '/' },
    items: { type: Array, default: () => [] },
    favorites: { type: Array, default: () => [] },
    conflict: { type: Object, default: null },
    busy: { type: Boolean, default: false },
    isReadOnly: { type: Boolean, default: false },
  },
  emits: ['close', 'move', 'link', 'extract', 'compress', 'resolve-conflict'],
  setup(props, { emit }) {
    const moveDestination = ref('/');
    const movePolicy = ref('error');
    const linkName = ref('');
    const linkKind = ref('symbolic');
    const linkDestination = ref('/');
    const showLinkPicker = ref(false);
    const extractMode = ref('current');
    const extractDestination = ref('/');
    const extractPolicy = ref('error');
    const showExtractPicker = ref(false);
    const compressFormat = ref('zip');
    const compressName = ref('archive.zip');
    const compressDestination = ref('/');
    const showCompressPicker = ref(false);
    const includeSymlinks = ref(false);

    const items = computed(() => (Array.isArray(props.items) ? props.items : []));
    const source = computed(() => items.value[0] || null);
    const sourcePaths = computed(() => items.value.map((item) => item.path).filter(Boolean));
    const moveDisabledPaths = computed(() => items.value.filter((item) => item.isDirectory && item.path).map((item) => item.path));
    const moveInvalidReason = computed(() => {
      const destRaw = String(moveDestination.value || '').trim();
      if (!destRaw) return '请输入目标目录';
      const dest = normalizeRemotePath(destRaw);
      const matcher = createDisabledPathMatcher(moveDisabledPaths.value);
      if (matcher(dest)) return '不能移动到自身或其子目录';
      if (sourcePaths.value.length && sourcePaths.value.every((p) => parentOf(p) === dest)) {
        return '目标目录与源目录相同';
      }
      return '';
    });
    const isArchive = computed(() => Boolean(source.value && !source.value.isDirectory));
    const conflictList = computed(() => (Array.isArray(props.conflict?.conflicts) ? props.conflict.conflicts : []));
    const linkDestIsCurrentRo = computed(() => props.isReadOnly && normalizeRemotePath(linkDestination.value) === normalizeRemotePath(props.currentPath));
    const compressDestIsCurrentRo = computed(() => props.isReadOnly && normalizeRemotePath(compressDestination.value) === normalizeRemotePath(props.currentPath));
    const extractDestIsCurrentRo = computed(() => props.isReadOnly && (extractMode.value !== 'custom' || normalizeRemotePath(extractDestination.value) === normalizeRemotePath(props.currentPath)));

    function reset() {
      const dir = normalizeRemotePath(props.currentPath);
      const ro = Boolean(props.isReadOnly);
      moveDestination.value = dir;
      movePolicy.value = 'error';
      linkDestination.value = dir;
      linkKind.value = 'symbolic';
      showLinkPicker.value = ro;
      extractDestination.value = dir;
      extractMode.value = ro ? 'custom' : 'current';
      extractPolicy.value = 'error';
      showExtractPicker.value = ro;
      compressDestination.value = dir;
      compressFormat.value = 'zip';
      showCompressPicker.value = ro;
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

    watch(() => [props.show, props.kind, props.items, props.currentPath, props.isReadOnly], () => {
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
      if (!moveDestination.value.trim() || moveInvalidReason.value) return;
      emit('move', {
        sourcePaths: sourcePaths.value,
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
        sourcePaths: sourcePaths.value,
        destinationPath: joinRemotePath(compressDestination.value, name),
        format: compressFormat.value,
        includeSymlinks: includeSymlinks.value,
      });
    };
    const resolve = (policy) => emit('resolve-conflict', policy);

    return {
      moveDestination, movePolicy, moveDisabledPaths, moveInvalidReason,
      linkName, linkKind, linkDestination, showLinkPicker,
      extractMode, extractDestination, extractPolicy, showExtractPicker,
      compressFormat, compressName, compressDestination, showCompressPicker, includeSymlinks,
      items, source, isArchive, conflictList, joinRemotePath,
      linkDestIsCurrentRo, compressDestIsCurrentRo, extractDestIsCurrentRo,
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
      <div class="panel w-full p-5 max-h-[90vh] overflow-y-auto" :class="kind === 'move' || showLinkPicker || showExtractPicker || showCompressPicker ? 'max-w-lg' : 'max-w-md'">
        <!-- 移动到 -->
        <template v-if="kind === 'move'">
          <h3 class="font-display text-base text-action-soft mb-2">移动到</h3>
          <p class="text-xs text-fg-muted mb-3">共 {{ items.length }} 项</p>
          <DirectoryTreePicker
            v-model="moveDestination"
            :target="target"
            :favorites="favorites"
            :disabled-paths="moveDisabledPaths"
            input-id="files-move-dest"
            label="目标目录"
            placeholder="/目标目录"
            height-class="max-h-56"
            test-id="files-move-tree-picker"
          />
          <p v-if="moveInvalidReason && !moveDisabledPaths.length" class="text-xs text-fg-muted mt-1">{{ moveInvalidReason }}</p>
          <label class="block text-xs text-fg-secondary mb-1 mt-3" for="files-move-policy">冲突处理</label>
          <select id="files-move-policy" v-model="movePolicy" class="input w-full">
            <option value="error">遇到同名时提示</option>
            <option value="rename">自动重命名</option>
            <option value="overwrite">覆盖已有文件</option>
          </select>
          <div class="flex justify-end gap-2 mt-5">
            <button type="button" class="btn" @click="close()">取消</button>
            <button type="button" class="btn btn-primary" :disabled="busy || !!moveInvalidReason" @click="submitMove()">{{ busy ? '处理中…' : '移动' }}</button>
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
          <div class="flex items-center justify-between gap-2 mt-3 mb-1">
            <label class="text-xs text-fg-secondary" for="files-link-dest">所在目录</label>
            <button type="button" class="btn btn-xs" @click="showLinkPicker = !showLinkPicker">{{ showLinkPicker ? '收起目录树' : '浏览目录' }}</button>
          </div>
          <DirectoryTreePicker
            v-if="showLinkPicker"
            v-model="linkDestination"
            :target="target"
            :favorites="favorites"
            input-id="files-link-dest"
            height-class="max-h-48"
            test-id="files-link-tree-picker"
          />
          <input v-else id="files-link-dest" v-model="linkDestination" type="text" class="input font-mono w-full" />
          <p v-if="linkDestIsCurrentRo" class="text-xs text-warning mt-2">当前目录位于只读 (ro) 挂载点，请选择可写所在目录。</p>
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
          <label class="flex items-center gap-2 text-xs mb-1" :class="isReadOnly ? 'text-fg-muted opacity-60' : 'text-fg-secondary'">
            <input type="radio" name="files-extract-mode" value="current" v-model="extractMode" :disabled="isReadOnly" /> 解压到当前目录
          </label>
          <label class="flex items-center gap-2 text-xs mb-1" :class="isReadOnly ? 'text-fg-muted opacity-60' : 'text-fg-secondary'">
            <input type="radio" name="files-extract-mode" value="subfolder" v-model="extractMode" :disabled="isReadOnly" /> 解压到同名目录
          </label>
          <label class="flex items-center gap-2 text-xs text-fg-secondary mb-1">
            <input type="radio" name="files-extract-mode" value="custom" v-model="extractMode" /> 解压到指定目录
          </label>
          <p v-if="extractDestIsCurrentRo" class="text-xs text-warning mt-1">当前目录位于只读 (ro) 挂载点，请选择可写目标目录。</p>
          <div v-if="extractMode === 'custom'" class="mt-2 flex flex-col gap-2">
            <div class="flex items-center gap-1.5">
              <input v-if="!showExtractPicker" v-model="extractDestination" type="text" class="input font-mono flex-1 min-w-0" placeholder="/目标目录" />
              <button type="button" class="btn btn-xs shrink-0" :class="showExtractPicker ? 'ml-auto' : ''" @click="showExtractPicker = !showExtractPicker">{{ showExtractPicker ? '收起目录树' : '浏览目录' }}</button>
            </div>
            <DirectoryTreePicker
              v-if="showExtractPicker"
              v-model="extractDestination"
              :target="target"
              :favorites="favorites"
              placeholder="/目标目录"
              height-class="max-h-48"
              test-id="files-extract-tree-picker"
            />
          </div>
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
          <div class="flex items-center justify-between gap-2 mt-3 mb-1">
            <label class="text-xs text-fg-secondary" for="files-compress-dest">输出目录</label>
            <button type="button" class="btn btn-xs" @click="showCompressPicker = !showCompressPicker">{{ showCompressPicker ? '收起目录树' : '浏览目录' }}</button>
          </div>
          <DirectoryTreePicker
            v-if="showCompressPicker"
            v-model="compressDestination"
            :target="target"
            :favorites="favorites"
            input-id="files-compress-dest"
            height-class="max-h-48"
            test-id="files-compress-tree-picker"
          />
          <input v-else id="files-compress-dest" v-model="compressDestination" type="text" class="input font-mono w-full" />
          <p v-if="compressDestIsCurrentRo" class="text-xs text-warning mt-2">当前目录位于只读 (ro) 挂载点，请选择可写输出目录。</p>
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
