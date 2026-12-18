import { computed, defineComponent, reactive, ref, watch } from 'vue';
import { http } from '../../api/client.js';
import { API } from '../../config.js';
import { toast } from '../../store/toast.js';
import AppIcon from '../AppIcon.js';
import DangerConfirmModal from './DangerConfirmModal.js';

const FS_OPTIONS = ['ext4', 'xfs', 'btrfs', 'exfat', 'ntfs'];
const LABEL_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,31}$/;

function resolveDevicePath(row) {
  if (!row) return '';
  const path = String(row.path || '').trim();
  if (path.startsWith('/dev/')) return path;
  const short = String(row.kname || row.name || '').trim();
  return short ? '/dev/' + short : '';
}

export function partitionBlockReason(row, mode = 'partition') {
  if (!row) return '未选择目标设备';
  if (row.isSystemDisk) return '系统盘/受保护磁盘禁止分区与格式化';
  if (mode === 'format' && row.parentIsSystemDisk) return '系统盘下的分区禁止格式化';
  if (row.isMounted || row.mountPoint) return '设备当前已挂载，请先卸载后再操作';
  const type = String(row.type || '').toLowerCase();
  if (mode === 'partition') {
    if (type !== 'disk') return '仅整盘设备支持重建分区表';
    const children = row.children || [];
    if (children.some((c) => c.isMounted || c.mountPoint)) return '存在已挂载子分区，请先全部卸载';
    if (children.some((c) => c.isSystemDisk)) return '存在受保护子分区，禁止分区';
  } else if (type !== 'part') {
    return '仅分区设备支持格式化';
  }
  if (!resolveDevicePath(row)) return '缺少合法设备路径';
  return '';
}

export default defineComponent({
  name: 'DiskPartitionModal',
  components: { AppIcon, DangerConfirmModal },
  props: {
    open: { type: Boolean, default: false },
    mode: { type: String, default: 'partition' },
    target: { type: Object, default: null },
  },
  emits: ['close', 'done'],
  setup(props, { emit }) {
    const form = reactive({ partitionTable: 'gpt', sizeMb: '', fileSystem: 'ext4', label: '' });
    const showDanger = ref(false);
    const submitting = ref(false);
    const dangerAction = ref('');
    const dangerTarget = ref('');
    const dangerTitle = ref('');
    const dangerParams = ref({});
    const pendingPayload = ref(null);

    const isFormat = computed(() => props.mode === 'format');
    const fullDevicePath = computed(() => resolveDevicePath(props.target));
    const targetName = computed(() => props.target?.name || props.target?.kname || fullDevicePath.value);
    const disabledReason = computed(() => partitionBlockReason(props.target, props.mode));
    const modalTitle = computed(() => (isFormat.value ? '格式化分区（L3 极高危）' : '重建分区表并创建分区（L3 极高危）'));

    watch(() => props.open, (isOpen) => {
      if (!isOpen) {
        showDanger.value = false;
        pendingPayload.value = null;
        return;
      }
      form.partitionTable = 'gpt';
      form.sizeMb = '';
      form.fileSystem = 'ext4';
      form.label = '';
    });

    function buildPayload() {
      if (!isFormat.value) {
        const rawSize = String(form.sizeMb ?? '').trim();
        let sizeMb = null;
        if (rawSize.length > 0) {
          sizeMb = Number(rawSize);
          if (!Number.isInteger(sizeMb) || sizeMb <= 0) {
            return { error: '分区大小必须为正整数（MiB），留空表示占用剩余全部空间' };
          }
        }
        return {
          payload: {
            device: fullDevicePath.value,
            partitionTable: String(form.partitionTable || 'gpt').toLowerCase(),
            sizeMb,
          },
        };
      }
      const fileSystem = String(form.fileSystem || '').trim().toLowerCase();
      if (!FS_OPTIONS.includes(fileSystem)) {
        return { error: '文件系统不在白名单内（ext4 / xfs / btrfs / exfat / ntfs）' };
      }
      const label = String(form.label || '').trim();
      if (label.length > 0 && !LABEL_RE.test(label)) {
        return { error: '卷标仅允许字母数字与 _ . -，且需以字母或数字开头（最长 32 字符）' };
      }
      return { payload: { device: fullDevicePath.value, fileSystem, label } };
    }

    function openDanger() {
      if (disabledReason.value) {
        toast.warning(disabledReason.value);
        return;
      }
      const built = buildPayload();
      if (built.error) {
        toast.warning(built.error);
        return;
      }
      pendingPayload.value = built.payload;
      dangerAction.value = isFormat.value ? 'disk.format' : 'disk.partition';
      dangerTarget.value = fullDevicePath.value;
      dangerParams.value = built.payload;
      dangerTitle.value = isFormat.value ? '确认格式化分区（L3 极高危）' : '确认重建分区表（L3 极高危）';
      showDanger.value = true;
    }

    async function onDangerConfirm(confirm) {
      showDanger.value = false;
      if (!pendingPayload.value) return;
      submitting.value = true;
      try {
        const url = dangerAction.value === 'disk.format' ? API.services.diskFormat : API.services.diskPartition;
        const res = await http(url, {
          method: 'POST',
          body: {
            ...pendingPayload.value,
            confirmToken: confirm?.confirmToken,
            typedTarget: confirm?.typedTarget ?? null,
          },
        });
        if (res.ok && res.data?.success) {
          toast.success(res.data.message || (isFormat.value ? '分区格式化完成' : '磁盘分区完成'));
          emit('done');
          close();
        } else {
          toast.error(res.data?.message || res.message || (isFormat.value ? '格式化失败' : '分区失败'));
        }
      } catch (err) {
        toast.error('磁盘操作异常: ' + err.message);
      } finally {
        submitting.value = false;
        pendingPayload.value = null;
      }
    }

    function close() {
      showDanger.value = false;
      pendingPayload.value = null;
      emit('close');
    }

    return {
      FS_OPTIONS, form, showDanger, submitting, dangerAction, dangerTarget, dangerTitle, dangerParams,
      isFormat, fullDevicePath, targetName, disabledReason, modalTitle,
      openDanger, onDangerConfirm, close,
      closeDanger: () => { showDanger.value = false; },
      formatBytes: (n) => `${Number(n || 0)} B`,
    };
  },
  template: `
    <div v-if="open" class="fixed inset-0 z-modal flex items-center justify-center bg-scrim-strong p-4 backdrop-blur-sm" role="dialog" aria-modal="true" aria-label="磁盘分区与格式化" @click.self="close()">
      <div class="panel max-w-lg w-full max-h-[90vh] flex flex-col border-danger/50 shadow-2xl">
        <div class="p-3.5 border-b border-line-subtle/50 flex items-center justify-between gap-2">
          <div class="flex items-center gap-2 min-w-0">
            <AppIcon class="text-danger shrink-0" name="disk" :size="16" />
            <span class="font-display font-semibold text-fg-primary text-sm truncate">{{ modalTitle }}</span>
          </div>
          <button type="button" class="btn btn-xs shrink-0" @click="close()"><AppIcon name="close" :size="14" /> 取消</button>
        </div>

        <div class="p-4 flex-1 overflow-y-auto flex flex-col gap-3">
          <div class="panel p-3 bg-surface-sunken border-line-subtle/60 text-xs text-fg-secondary flex flex-col gap-1">
            <div>目标设备: <span class="font-mono text-fg-primary break-all">{{ fullDevicePath || '—' }}</span></div>
            <div>设备名称: <span class="font-mono text-fg-primary break-all">{{ targetName || '—' }}</span></div>
            <div>当前文件系统: <span class="font-mono text-fg-primary">{{ target?.fsType || '—' }}</span> · 类型: <span class="font-mono text-fg-primary">{{ target?.type || '—' }}</span></div>
          </div>

          <div v-if="disabledReason" class="panel p-3 border-warning/40 text-xs text-warning break-words">
            禁止操作：{{ disabledReason }}
          </div>

          <template v-if="!isFormat">
            <div class="flex flex-col gap-1.5">
              <label class="text-xs text-fg-secondary">分区表类型</label>
              <select v-model="form.partitionTable" class="input w-full" :disabled="Boolean(disabledReason)">
                <option value="gpt">GPT（推荐）</option>
              </select>
            </div>
            <div class="flex flex-col gap-1.5">
              <label class="text-xs text-fg-secondary">新分区大小（MiB，留空占用剩余全部空间）</label>
              <input v-model="form.sizeMb" type="number" min="1" class="input font-mono w-full" placeholder="例如 10240" autocomplete="off" :disabled="Boolean(disabledReason)" />
            </div>
            <div class="panel p-3 border-danger/50 bg-danger/10 text-danger text-xs break-words">
              将重建 GPT 分区表并创建新分区，原分区表与分区数据将被覆盖且不可恢复；系统盘、已挂载磁盘与受保护子分区强制拒绝。
            </div>
          </template>

          <template v-else>
            <div class="flex flex-col gap-1.5">
              <label class="text-xs text-fg-secondary">目标文件系统（白名单）</label>
              <select v-model="form.fileSystem" class="input w-full" :disabled="Boolean(disabledReason)">
                <option v-for="fs in FS_OPTIONS" :key="fs" :value="fs">{{ fs }}</option>
              </select>
            </div>
            <div class="flex flex-col gap-1.5">
              <label class="text-xs text-fg-secondary">卷标（可选，字母数字与 _ . -）</label>
              <input v-model="form.label" type="text" class="input font-mono w-full" placeholder="可选卷标" autocomplete="off" spellcheck="false" :disabled="Boolean(disabledReason)" />
            </div>
            <div class="panel p-3 border-danger/50 bg-danger/10 text-danger text-xs break-words">
              格式化将清空目标分区全部数据且不可恢复；已挂载分区与系统盘分区强制拒绝，请确认已完成备份。
            </div>
          </template>
        </div>

        <div class="p-3 border-t border-line-subtle/50 flex items-center justify-end gap-2">
          <button type="button" class="btn btn-xs" @click="close()">取消</button>
          <button type="button" class="btn btn-xs btn-danger" :disabled="Boolean(disabledReason) || submitting" @click="openDanger()">
            <AppIcon name="check" :size="14" /> 下一步（L3 强确认）
          </button>
        </div>
      </div>

      <DangerConfirmModal
        :open="showDanger"
        :action="dangerAction"
        :target="dangerTarget"
        :params="dangerParams"
        :title="dangerTitle"
        @close="closeDanger()"
        @confirm="onDangerConfirm"
      />
    </div>
  `,
});
