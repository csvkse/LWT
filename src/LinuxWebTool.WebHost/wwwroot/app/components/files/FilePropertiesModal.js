import { computed, defineComponent, onBeforeUnmount, reactive, ref, watch } from 'vue';
import { http } from '../../api/client.js';
import { API } from '../../config.js';
import { toast } from '../../store/toast.js';
import { copyToClipboard } from '../../utils/markdown.js';
import {
  ENTRY_TYPE_LABELS, flagsToMode, formatExactBytes, formatOctalMode,
  formatSymbolicFromOctal, formatTimestamp, modeToFlags, parseOctalMode,
} from '../../utils/filePermissions.js';
import AppIcon from '../AppIcon.js';

export default defineComponent({
  name: 'FilePropertiesModal',
  components: { AppIcon },
  props: {
    show: { type: Boolean, default: false },
    entry: { type: Object, default: null },
    target: { type: String, default: 'container' },
    isReadOnly: { type: Boolean, default: false },
  },
  emits: ['close', 'updated', 'open-disk-explorer'],
  setup(props, { emit }) {
    const activeTab = ref('general');
    const loading = ref(false);
    const error = ref('');
    const info = ref(null);
    const sizeLoading = ref(false);
    const sizeResult = ref(null);
    const sizeError = ref('');
    const followSymlinks = ref(false);
    const sameFileSystem = ref(true);
    const checksums = reactive({ md5: '', sha1: '', sha256: '' });
    const checksumBusy = ref('');
    const checksumError = ref('');
    const permOctal = ref('0644');
    const permFlags = ref(modeToFlags('0644'));
    const ownerInput = ref('');
    const groupInput = ref('');
    const recursivePerm = ref(false);
    const savingPerm = ref(false);
    let activeAbort = null;

    const entryPath = computed(() => props.entry?.path || info.value?.path || '');
    const isDir = computed(() => Boolean(info.value ? info.value.isDirectory : props.entry?.isDirectory));
    const isSymlink = computed(() => Boolean(info.value?.isSymlink ?? props.entry?.isSymlink));
    const typeLabel = computed(() => ENTRY_TYPE_LABELS[info.value?.entryType] || (isDir.value ? '文件夹' : '普通文件'));
    const readOnlyLocked = computed(() => Boolean(props.isReadOnly || info.value?.isReadOnly));
    const parsedOctal = computed(() => parseOctalMode(permOctal.value));
    const previewSymbolic = computed(() => formatSymbolicFromOctal(permOctal.value, info.value?.entryType || (isDir.value ? 'directory' : 'file')));
    const canSavePerm = computed(() => !readOnlyLocked.value && !savingPerm.value && !isSymlink.value && parsedOctal.value !== null && Boolean(info.value?.hasExtendedStats));

    function cancelInFlight() {
      if (activeAbort) { try { activeAbort.abort(); } catch { /* ignore */ } activeAbort = null; }
      sizeLoading.value = false;
      checksumBusy.value = '';
    }

    function applyPermFromInfo(data) {
      const oct = data?.modeOctal || (data?.isDirectory ? '0755' : '0644');
      permOctal.value = oct;
      permFlags.value = modeToFlags(oct);
      ownerInput.value = data?.userName || (data?.uid !== null && data?.uid !== undefined ? String(data.uid) : '');
      groupInput.value = data?.groupName || (data?.gid !== null && data?.gid !== undefined ? String(data.gid) : '');
      recursivePerm.value = false;
    }

    async function loadProperties() {
      const p = props.entry?.path;
      if (!p) return;
      cancelInFlight();
      loading.value = true;
      error.value = '';
      sizeResult.value = null;
      sizeError.value = '';
      checksumError.value = '';
      checksums.md5 = '';
      checksums.sha1 = '';
      checksums.sha256 = '';
      try {
        const res = await http(API.files.properties, { method: 'GET', params: { path: p, target: props.target || 'container' } });
        if (res?.ok && res.data) {
          info.value = res.data;
          applyPermFromInfo(res.data);
        } else {
          error.value = res?.data?.message || res?.message || '属性读取失败';
        }
      } catch (e) {
        error.value = e?.message || '属性读取失败';
      } finally {
        loading.value = false;
      }
    }

    watch(() => [props.show, props.entry?.path, props.target], ([show]) => {
      if (show) {
        activeTab.value = 'general';
        void loadProperties();
      } else {
        cancelInFlight();
      }
    }, { immediate: true });

    onBeforeUnmount(cancelInFlight);

    async function calcSize() {
      if (!entryPath.value) return;
      cancelInFlight();
      sizeLoading.value = true;
      sizeError.value = '';
      try {
        const res = await http(API.files.calcSize, {
          method: 'POST',
          body: {
            path: entryPath.value,
            target: props.target || 'container',
            followSymlinks: followSymlinks.value,
            sameFileSystem: sameFileSystem.value,
          },
        });
        if (res?.ok && res.data) sizeResult.value = res.data;
        else sizeError.value = res?.data?.message || res?.message || '计算失败';
      } catch (e) {
        sizeError.value = e?.message || '计算失败';
      } finally {
        sizeLoading.value = false;
      }
    }

    async function calcChecksum(algo) {
      if (!entryPath.value || isDir.value) return;
      checksumBusy.value = algo;
      checksumError.value = '';
      try {
        const res = await http(API.files.checksum, {
          method: 'POST',
          body: { path: entryPath.value, algorithm: algo, target: props.target || 'container' },
        });
        if (res?.ok && res.data?.hash) checksums[algo] = res.data.hash;
        else checksumError.value = res?.data?.message || res?.message || '计算失败';
      } catch (e) {
        checksumError.value = e?.message || '计算失败';
      } finally {
        checksumBusy.value = '';
      }
    }

    function togglePerm(role, key) {
      const next = { ...permFlags.value, [role]: { ...permFlags.value[role], [key]: !permFlags.value[role][key] } };
      permFlags.value = next;
      permOctal.value = formatOctalMode(flagsToMode(next));
    }

    function toggleSpecial(key) {
      const next = { ...permFlags.value, [key]: !permFlags.value[key] };
      permFlags.value = next;
      permOctal.value = formatOctalMode(flagsToMode(next));
    }

    function onOctalInput(event) {
      const val = String(event?.target?.value ?? '').trim();
      permOctal.value = val;
      const parsed = parseOctalMode(val);
      if (parsed !== null) permFlags.value = modeToFlags(parsed);
    }

    async function savePermissions() {
      if (!canSavePerm.value) return;
      savingPerm.value = true;
      try {
        const res = await http(API.files.permissions, {
          method: 'POST',
          body: {
            path: entryPath.value,
            target: props.target || 'container',
            modeOctal: formatOctalMode(parsedOctal.value),
            owner: ownerInput.value.trim() || null,
            group: groupInput.value.trim() || null,
            recursive: isDir.value ? recursivePerm.value : false,
          },
        });
        if (res?.ok && res.data?.ok !== false) {
          toast.success(res.data?.message || '权限已更新');
          await loadProperties();
          emit('updated');
        } else {
          toast.error(res?.data?.message || res?.message || '修改权限失败');
        }
      } finally {
        savingPerm.value = false;
      }
    }

    async function copyText(val, label = '内容') {
      if (!val) return;
      const ok = await copyToClipboard(String(val));
      if (ok) toast.success(`已复制${label}`);
      else toast.error('复制失败');
    }

    function close() { cancelInFlight(); emit('close'); }

    return {
      activeTab, loading, error, info, isDir, isSymlink, typeLabel, readOnlyLocked,
      sizeLoading, sizeResult, sizeError, followSymlinks, sameFileSystem,
      checksums, checksumBusy, checksumError,
      permOctal, permFlags, parsedOctal, previewSymbolic, ownerInput, groupInput, recursivePerm, savingPerm, canSavePerm,
      loadProperties, calcSize, calcChecksum, togglePerm, toggleSpecial, onOctalInput, savePermissions, copyText, close,
      formatExactBytes, formatTimestamp,
    };
  },
  template: `
    <Teleport to="body">
      <div v-if="show && entry" class="fixed inset-0 z-sheet flex items-center justify-center bg-scrim-strong backdrop-blur-sm p-4" role="dialog" aria-modal="true" aria-label="文件属性" @click.self="close()">
        <div class="panel w-full max-w-xl max-h-[88vh] flex flex-col overflow-hidden" data-testid="files-properties-modal">
          <div class="shrink-0 flex items-center gap-2 px-4 py-3 border-b border-line-subtle bg-surface-1">
            <AppIcon :name="isDir ? 'folder' : (isSymlink ? 'link' : 'file')" :size="18" class="shrink-0 text-action-soft" />
            <div class="min-w-0 flex-1">
              <h3 class="font-display text-sm text-fg-primary truncate" :title="entry.name">{{ entry.name }}</h3>
              <div class="text-xs text-fg-muted flex items-center gap-1.5">
                <span>{{ typeLabel }}</span>
                <span v-if="target === 'host'" class="badge border-warning/50 text-warning">宿主</span>
                <span v-else-if="target.startsWith('docker:')" class="badge border-action/40 text-action-soft">容器</span>
                <span v-if="readOnlyLocked" class="badge border-warning/50 text-warning">只读</span>
              </div>
            </div>
            <button type="button" class="btn btn-xs shrink-0" aria-label="刷新属性" @click="loadProperties()"><AppIcon name="refresh" :size="14" /></button>
            <button type="button" class="btn btn-xs shrink-0" aria-label="关闭属性" @click="close()"><AppIcon name="close" :size="14" /></button>
          </div>

          <div class="shrink-0 flex items-center gap-1 px-4 py-2 border-b border-line-subtle/70 bg-surface-1/60 text-xs">
            <button type="button" class="btn btn-xs" :class="activeTab === 'general' ? 'btn-primary' : ''" @click="activeTab = 'general'">概览</button>
            <button type="button" class="btn btn-xs" :class="activeTab === 'perms' ? 'btn-primary' : ''" @click="activeTab = 'perms'">权限与底层</button>
            <button v-if="!isDir" type="button" class="btn btn-xs" :class="activeTab === 'hash' ? 'btn-primary' : ''" @click="activeTab = 'hash'">校验和</button>
          </div>

          <div class="flex-1 min-h-0 overflow-y-auto overscroll-contain p-4 text-xs flex flex-col gap-3">
            <div v-if="loading" class="py-8 text-center text-fg-muted">正在读取属性…</div>
            <div v-else-if="error" class="panel !border-danger/40 bg-danger/5 text-danger p-3">{{ error }}</div>

            <template v-else-if="info && activeTab === 'general'">
              <div class="grid grid-cols-1 sm:grid-cols-[5.5rem_1fr] gap-y-2 gap-x-3 items-start">
                <span class="text-fg-muted">完整路径</span>
                <div class="flex items-start gap-1.5 min-w-0">
                  <span class="font-mono text-fg-primary break-all flex-1">{{ info.path }}</span>
                  <button type="button" class="btn btn-xs shrink-0" @click="copyText(info.path, '路径')">复制</button>
                </div>
                <span class="text-fg-muted">MIME 类型</span>
                <span class="font-mono text-fg-secondary break-all">{{ info.mimeType || '—' }}<span v-if="info.extension" class="text-fg-muted">（{{ info.extension }}）</span></span>

                <template v-if="isSymlink">
                  <span class="text-fg-muted">链接目标</span>
                  <div class="flex flex-col gap-1 min-w-0">
                    <span class="font-mono text-action-soft break-all">{{ info.linkTarget || '—' }}</span>
                    <span v-if="info.resolvedTarget" class="font-mono text-fg-muted break-all">解析：{{ info.resolvedTarget }}</span>
                    <span v-if="info.linkTargetExists === false" class="badge border-danger/50 text-danger self-start">目标不存在（断链）</span>
                  </div>
                </template>

                <span class="text-fg-muted">大小</span>
                <div class="flex flex-col gap-1.5 min-w-0">
                  <template v-if="!isDir">
                    <span class="font-mono text-fg-primary">{{ formatExactBytes(info.sizeBytes) }}</span>
                    <span v-if="info.diskBytes !== null" class="text-fg-muted font-mono">磁盘占用：{{ formatExactBytes(info.diskBytes) }}</span>
                  </template>
                  <template v-else>
                    <div class="flex flex-wrap items-center gap-2">
                      <button type="button" class="btn btn-xs btn-primary" :disabled="sizeLoading" @click="calcSize()">{{ sizeLoading ? '统计中…' : (sizeResult ? '重新计算' : '计算目录大小') }}</button>
                      <label class="inline-flex items-center gap-1 text-fg-secondary"><input v-model="sameFileSystem" type="checkbox" class="accent-action" />不跨挂载点</label>
                      <label class="inline-flex items-center gap-1 text-fg-secondary"><input v-model="followSymlinks" type="checkbox" class="accent-action" />跟随软链</label>
                    </div>
                    <p v-if="sizeError" class="text-danger">{{ sizeError }}</p>
                    <div v-if="sizeResult" class="rounded-lg border border-line-subtle bg-surface-0/50 p-2.5 flex flex-col gap-1 font-mono">
                      <div class="text-fg-primary">逻辑大小：{{ formatExactBytes(sizeResult.totalBytes) }}</div>
                      <div class="text-fg-secondary">磁盘占用：{{ formatExactBytes(sizeResult.diskBytes) }}</div>
                      <div class="text-fg-muted">文件 {{ sizeResult.fileCount }} · 文件夹 {{ sizeResult.dirCount }} · 软链 {{ sizeResult.symlinkCount }} · 耗时 {{ sizeResult.elapsedMs }}ms</div>
                      <div v-if="sizeResult.truncated" class="text-warning">已截断（{{ sizeResult.truncatedReason }}），建议在磁盘分析中查看完整结果。</div>
                    </div>
                  </template>
                </div>

                <span class="text-fg-muted">修改时间</span>
                <span class="font-mono text-fg-secondary">{{ formatTimestamp(info.modifiedUtc) }} (mtime)</span>
                <span class="text-fg-muted">访问时间</span>
                <span class="font-mono text-fg-secondary">{{ formatTimestamp(info.accessedUtc) }} (atime)</span>
                <span class="text-fg-muted">状态变更</span>
                <span class="font-mono text-fg-secondary">{{ formatTimestamp(info.changedUtc) }} (ctime)</span>
                <span class="text-fg-muted">创建时间</span>
                <span class="font-mono text-fg-secondary">{{ formatTimestamp(info.createdUtc) }} (btime)</span>
              </div>
            </template>

            <template v-else-if="info && activeTab === 'perms'">
              <div class="grid grid-cols-1 sm:grid-cols-[5.5rem_1fr] gap-y-2 gap-x-3 items-center">
                <span class="text-fg-muted">符号权限</span>
                <span class="font-mono text-action-soft">{{ previewSymbolic }}</span>
                <span class="text-fg-muted">八进制</span>
                <input :value="permOctal" type="text" class="input font-mono w-28" :disabled="readOnlyLocked || isSymlink" placeholder="0644" @input="onOctalInput($event)" />
                <span class="text-fg-muted">属主 / 属组</span>
                <div class="flex flex-wrap items-center gap-2">
                  <input v-model="ownerInput" type="text" class="input font-mono w-28" :disabled="readOnlyLocked || !info.hasExtendedStats" placeholder="uid / 用户名" aria-label="属主" />
                  <span class="text-fg-muted">:</span>
                  <input v-model="groupInput" type="text" class="input font-mono w-28" :disabled="readOnlyLocked || !info.hasExtendedStats" placeholder="gid / 组名" aria-label="属组" />
                  <span v-if="info.uid !== null" class="text-fg-muted font-mono">({{ info.uid }}:{{ info.gid }})</span>
                </div>
              </div>

              <div v-if="!isSymlink" class="rounded-lg border border-line-subtle bg-surface-0/40 p-3 max-h-[50dvh] overflow-x-auto">
                <table class="w-full text-left font-mono">
                  <thead><tr class="text-fg-muted"><th class="pb-1.5">角色</th><th class="pb-1.5">读 (r)</th><th class="pb-1.5">写 (w)</th><th class="pb-1.5">执行 (x)</th></tr></thead>
                  <tbody class="divide-y divide-line-subtle/40">
                    <tr v-for="row in [['owner','所有者'],['group','所属组'],['other','其他人']]" :key="row[0]">
                      <td class="py-1.5 text-fg-secondary">{{ row[1] }}</td>
                      <td v-for="p in ['r','w','x']" :key="p" class="py-1.5"><input type="checkbox" class="accent-action" :checked="permFlags[row[0]][p]" :disabled="readOnlyLocked" @change="togglePerm(row[0], p)" /></td>
                    </tr>
                  </tbody>
                </table>
                <div class="flex flex-wrap items-center gap-4 pt-2 mt-2 border-t border-line-subtle/50 text-fg-secondary">
                  <label class="inline-flex items-center gap-1"><input type="checkbox" class="accent-action" :checked="permFlags.suid" :disabled="readOnlyLocked" @change="toggleSpecial('suid')" />SUID</label>
                  <label class="inline-flex items-center gap-1"><input type="checkbox" class="accent-action" :checked="permFlags.sgid" :disabled="readOnlyLocked" @change="toggleSpecial('sgid')" />SGID</label>
                  <label class="inline-flex items-center gap-1"><input type="checkbox" class="accent-action" :checked="permFlags.sticky" :disabled="readOnlyLocked" @change="toggleSpecial('sticky')" />Sticky</label>
                  <label v-if="isDir" class="inline-flex items-center gap-1 text-warning ml-auto"><input v-model="recursivePerm" type="checkbox" class="accent-action" :disabled="readOnlyLocked" />递归子项</label>
                </div>
              </div>

              <div class="flex items-center justify-between gap-2">
                <span v-if="isSymlink" class="text-fg-muted">符号链接自身不可 chmod（仅可改属主）。</span>
                <span v-else-if="readOnlyLocked" class="text-warning">只读挂载点禁止修改权限。</span>
                <span v-else class="text-fg-muted">修改后立即作用于目标文件系统。</span>
                <button type="button" class="btn btn-xs btn-primary shrink-0" :disabled="!canSavePerm" @click="savePermissions()">{{ savingPerm ? '应用中…' : '应用权限' }}</button>
              </div>

              <div class="pt-2 border-t border-line-subtle/60 grid grid-cols-1 sm:grid-cols-3 gap-2 font-mono text-fg-secondary">
                <div>Inode：<span class="text-fg-primary">{{ info.inode ?? '—' }}</span></div>
                <div>硬链接：<span class="text-fg-primary">{{ info.hardLinks ?? '—' }}</span></div>
                <div>设备号：<span class="text-fg-primary">{{ info.devMajor !== null ? info.devMajor + ':' + info.devMinor : '—' }}</span></div>
              </div>
            </template>

            <template v-else-if="info && activeTab === 'hash' && !isDir">
              <p class="text-fg-muted">按需流式计算文件哈希（上限 2 GiB），点击即可复制。</p>
              <div class="flex flex-col gap-2 max-h-[60dvh]">
                <div v-for="algo in ['md5','sha1','sha256']" :key="algo" class="rounded-lg border border-line-subtle bg-surface-0/40 p-2.5 flex flex-col gap-1.5">
                  <div class="flex items-center justify-between gap-2">
                    <span class="font-mono font-semibold text-fg-primary uppercase">{{ algo }}</span>
                    <div class="flex items-center gap-1.5">
                      <button v-if="checksums[algo]" type="button" class="btn btn-xs" @click="copyText(checksums[algo], algo.toUpperCase())">复制</button>
                      <button type="button" class="btn btn-xs btn-primary" :disabled="Boolean(checksumBusy)" @click="calcChecksum(algo)">{{ checksumBusy === algo ? '计算中…' : (checksums[algo] ? '重算' : '计算') }}</button>
                    </div>
                  </div>
                  <span class="font-mono text-action-soft break-all">{{ checksums[algo] || '尚未计算' }}</span>
                </div>
              </div>
              <p v-if="checksumError" class="text-danger">{{ checksumError }}</p>
            </template>
          </div>

          <div class="shrink-0 flex items-center justify-end gap-2 px-4 py-2.5 border-t border-line-subtle bg-surface-1">
            <button v-if="isDir && target === 'container'" type="button" class="btn btn-xs mr-auto" @click="$emit('open-disk-explorer', info || entry)">在磁盘分析中打开</button>
            <button type="button" class="btn btn-xs" @click="close()">关闭</button>
          </div>
        </div>
      </div>
    </Teleport>
  `,
});
