import { computed, defineComponent, onMounted, reactive, ref } from 'vue';
import { useRouter } from 'vue-router';
import { http } from '../../api/client.js';
import { API } from '../../config.js';
import { toast } from '../../store/toast.js';
import { formatBytes } from '../../utils/format.js';
import AppIcon from '../AppIcon.js';
import DangerConfirmModal from './DangerConfirmModal.js';
import DiskPartitionModal from './DiskPartitionModal.js';

function flattenDevices(nodes, depth = 0, out = [], parent = null) {
  for (const node of nodes || []) {
    out.push({ ...node, depth, parentIsSystemDisk: Boolean(parent?.isSystemDisk), parentPath: parent ? String(parent.path || parent.kname || parent.name || '') : '' });
    if (node.children?.length) flattenDevices(node.children, depth + 1, out, node);
  }
  return out;
}

export default defineComponent({
  name: 'DiskManagementSubmodule',
  components: { AppIcon, DangerConfirmModal, DiskPartitionModal },
  setup() {
    const router = useRouter();
    const loading = ref(false);
    const topology = ref({ devices: [], isSupported: true, message: '' });
    const smartDevice = ref('');
    const smart = ref(null);
    const smartLoading = ref(false);
    const smartError = ref('');
    const showMountPointModal = ref(false);
    const mountTarget = ref(null);
    const mountForm = reactive({ mountPoint: '' });
    const showDanger = ref(false);
    const dangerTarget = ref('');
    const dangerTitle = ref('');
    const dangerParams = ref({});
    const pendingOp = ref(null);
    const showPartitionModal = ref(false);
    const partitionMode = ref('partition');
    const partitionTarget = ref(null);

    const rows = computed(() => flattenDevices(topology.value?.devices || []));
    const attachableRows = computed(() => rows.value.filter((row) => canToggle(row)));

    const isDiskOrPart = (row) => ['disk', 'part'].includes(String(row?.type || '').toLowerCase());
    const isPartitionRow = (row) => String(row?.type || '').toLowerCase() === 'part';
    const hasMountedChild = (row) => (row?.children || []).some((c) => c.isMounted || c.mountPoint);
    function partitionBlockReason(row, mode = 'partition') {
      if (!row) return '未选择目标设备';
      if (row.isSystemDisk) return '系统盘/受保护磁盘禁止分区与格式化';
      if (mode === 'format' && row.parentIsSystemDisk) return '系统盘下的分区禁止格式化';
      if (row.isMounted || row.mountPoint) return '设备当前已挂载，请先卸载后再操作';
      if (mode === 'partition') {
        if (row.type !== 'disk') return '仅整盘设备支持重建分区表';
        if (hasMountedChild(row)) return '存在已挂载子分区，请先全部卸载';
        if ((row.children || []).some((c) => c.isSystemDisk)) return '存在受保护子分区，禁止分区';
      } else if (row.type !== 'part') return '仅分区设备支持格式化';
      return '';
    }
    const partitionReason = (row) => partitionBlockReason(row, 'partition');
    const formatReason = (row) => partitionBlockReason(row, 'format');
    const canPartition = (row) => !partitionReason(row);
    const canFormat = (row) => !formatReason(row);
    function openPartitionModal(row, mode) {
      const reason = partitionBlockReason(row, mode);
      if (reason) { toast.warning(reason); return; }
      partitionMode.value = mode; partitionTarget.value = row; showPartitionModal.value = true;
    }
    const openPartition = (row) => openPartitionModal(row, 'partition');
    const openFormat = (row) => openPartitionModal(row, 'format');
    function closePartitionModal() { showPartitionModal.value = false; partitionTarget.value = null; }
    async function onPartitionDone() { await loadTopology(); if (smartDevice.value) await loadSmart(smartDevice.value); }

    function canToggle(row) {
      if (!row || row.isSystemDisk) return false;
      if (!row.fsType) return false;
      const kname = String(row.kname || row.name || '').toLowerCase();
      if (kname.startsWith('loop')) return false;
      return ['part', 'disk', 'lvm', 'crypt', 'md', 'raid'].includes(String(row.type || '').toLowerCase());
    }

    async function loadTopology() {
      loading.value = true;
      try {
        const res = await http(API.services.disksTopology, { method: 'GET' });
        if (res.ok && res.data) topology.value = res.data;
        else toast.error(res.message || '获取磁盘拓扑失败');
      } catch (err) { toast.error('获取磁盘拓扑异常: ' + err.message); } finally { loading.value = false; }
    }

    async function loadSmart(dev) {
      smartLoading.value = true;
      smartError.value = '';
      try {
        const res = await http(API.services.diskSmart(dev), { method: 'GET', suppressErrorToast: true });
        if (res.ok && res.data) {
          smart.value = res.data;
        } else {
          smart.value = null; smartError.value = res.message || 'SMART 体检请求失败';
        }
      } catch (err) {
        smart.value = null; smartError.value = 'SMART 体检请求异常: ' + err.message;
      } finally { smartLoading.value = false; }
    }

    async function toggleSmart(row) {
      const dev = String(row?.kname || row?.name || '').trim();
      if (!dev) return;
      if (smartDevice.value === dev) { smartDevice.value = ''; smart.value = null; smartError.value = ''; return; }
      smartDevice.value = dev; smart.value = null;
      await loadSmart(dev);
    }

    function openUnmount(row) {
      openMountDanger(row, row.mountPoint || '', 'unmount');
    }

    function openMount(row) {
      mountTarget.value = row;
      mountForm.mountPoint = row.mountPoint || `/mnt/${row.name || row.kname || 'disk'}`;
      showMountPointModal.value = true;
    }

    function confirmMountPoint() {
      const mountPoint = String(mountForm.mountPoint || '').trim();
      if (!mountPoint.startsWith('/') || mountPoint.includes('..')) {
        toast.warning('挂载点必须为合法绝对路径（如 /mnt/data）');
        return;
      }
      showMountPointModal.value = false;
      openMountDanger(mountTarget.value, mountPoint, 'mount');
    }

    function openMountDanger(row, mountPoint, action) {
      const device = String(row?.kname || row?.name || '').trim();
      if (!device) return;
      const payload = { device, mountPoint, action };
      pendingOp.value = payload;
      dangerTarget.value = device;
      dangerTitle.value = action === 'unmount' ? '确认卸载分区（高危）' : '确认安全挂载分区（高危）';
      dangerParams.value = payload;
      showDanger.value = true;
    }

    async function onDangerConfirm(confirm) {
      showDanger.value = false;
      const op = pendingOp.value;
      if (!op) return;
      try {
        const res = await http(API.services.diskMountToggle, {
          method: 'POST',
          body: { ...op, confirmToken: confirm.confirmToken, typedTarget: confirm.typedTarget },
        });
        if (res.ok && res.data?.success) {
          toast.success(res.data.message || (op.action === 'mount' ? '分区已挂载' : '分区已卸载'));
          await loadTopology();
          if (smartDevice.value) await loadSmart(smartDevice.value);
        } else {
          toast.error(res.data?.message || res.message || '磁盘挂载操作失败');
        }
      } catch (err) {
        toast.error('磁盘操作异常: ' + err.message);
      } finally {
        pendingOp.value = null;
      }
    }

    function goMounts() {
      router.push({ path: '/mounts' });
    }

    function closeSmart() {
      smartDevice.value = '';
      smart.value = null;
      smartError.value = '';
    }

    onMounted(() => loadTopology());

    return {
      loading, topology, rows, attachableRows, smartDevice, smart, smartLoading, smartError,
      showMountPointModal, mountTarget, mountForm, showDanger, dangerTarget, dangerTitle, dangerParams,
      loadTopology, toggleSmart, canToggle, openMount, openUnmount, confirmMountPoint,
      onDangerConfirm, goMounts, closeSmart, formatBytes,
      showPartitionModal, partitionMode, partitionTarget,
      isDiskOrPart, isPartitionRow, canPartition, canFormat, partitionReason, formatReason,
      openPartition, openFormat, closePartitionModal, onPartitionDone,
      closeDanger: () => { showDanger.value = false; },
      closeMountPointModal: () => { showMountPointModal.value = false; },
    };
  },
  template: `
    <div class="flex flex-col gap-3">
      <div class="panel p-3.5 flex flex-wrap items-center justify-between gap-3">
        <div class="flex items-center gap-2.5 min-w-0">
          <AppIcon class="text-action-soft shrink-0" name="disk" :size="16" />
          <div class="min-w-0">
            <div class="flex items-center gap-2 flex-wrap">
              <span class="font-display font-semibold text-fg-primary text-sm">磁盘与分区管理</span>
              <span class="badge border-line-strong text-fg-muted">块设备拓扑 · SMART 体检 · 安全挂载</span>
            </div>
            <div class="text-xs text-fg-secondary mt-0.5">
              系统盘与关键挂载点受保护；非系统分区挂载 / 卸载需 L2 双重确认，分区 / 格式化需 L3 强双重确认
            </div>
          </div>
        </div>
        <div class="flex items-center gap-2">
          <button type="button" class="btn btn-xs" @click="goMounts()">
            <AppIcon name="folderOpen" :size="14" /> 挂载管理
          </button>
          <button type="button" class="btn btn-xs hover:border-action/40" :disabled="loading" @click="loadTopology()">
            <AppIcon name="refresh" :size="14" /> 刷新
          </button>
        </div>
      </div>

      <div v-if="topology && topology.isSupported === false" class="panel p-4 text-xs text-warning">
        宿主机未提供 lsblk 块设备拓扑能力：{{ topology.message || '当前环境不支持磁盘管理' }}
      </div>
      <div v-else-if="!loading && rows.length === 0" class="panel p-6 text-center text-xs text-fg-muted">
        未检测到块设备。
      </div>
      <template v-else>
        <!-- 桌面端块设备拓扑表 -->
        <div class="panel p-3 hidden md:block overflow-x-auto overflow-y-auto max-h-[28rem]">
          <table class="w-full text-xs">
            <thead>
              <tr class="text-fg-muted border-b border-line-subtle/50">
                <th class="text-left py-1.5">设备</th>
                <th class="text-left py-1.5">类型</th>
                <th class="text-right py-1.5">容量</th>
                <th class="text-left py-1.5">文件系统</th>
                <th class="text-left py-1.5">挂载点</th>
                <th class="text-left py-1.5">状态</th>
                <th class="text-right py-1.5">操作</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="row in rows" :key="row.kname || row.name" class="border-b border-line-subtle/20">
                <td class="py-1.5">
                  <div class="flex items-center gap-1.5" :style="{ paddingLeft: (row.depth * 14) + 'px' }">
                    <button type="button" class="font-mono font-semibold text-fg-primary hover:text-action text-left" @click="toggleSmart(row)">
                      {{ row.name || row.kname }}
                    </button>
                    <span v-if="row.isSystemDisk" class="badge border-danger/50 text-danger bg-danger/10">系统盘（受保护）</span>
                  </div>
                  <div v-if="row.model" class="text-fg-muted break-all">{{ row.model }}</div>
                </td>
                <td class="py-1.5 text-fg-secondary">{{ row.type || '—' }}</td>
                <td class="py-1.5 text-right font-mono text-fg-secondary">{{ formatBytes(row.sizeBytes) }}</td>
                <td class="py-1.5 font-mono text-fg-secondary">{{ row.fsType || '—' }}</td>
                <td class="py-1.5 font-mono text-action-soft break-all">{{ row.mountPoint || '—' }}</td>
                <td class="py-1.5">
                  <span class="badge" :class="row.isMounted ? 'border-success/40 text-success' : 'border-warning/40 text-warning'">
                    {{ row.isMounted ? '已挂载' : '未挂载' }}
                  </span>
                </td>
                <td class="py-1.5 text-right">
                  <div class="flex items-center justify-end gap-1.5">
                    <button type="button" class="btn btn-xs" @click="toggleSmart(row)">
                      {{ smartDevice === (row.kname || row.name) ? '收起 SMART' : 'SMART 体检' }}
                    </button>
                    <button v-if="canToggle(row) && !row.isMounted" type="button" class="btn btn-xs hover:border-action/40" @click="openMount(row)">挂载</button>
                    <button v-if="canToggle(row) && row.isMounted" type="button" class="btn btn-xs hover:border-danger/40 text-danger" @click="openUnmount(row)">卸载</button>
                    <template v-if="isDiskOrPart(row)">
                      <button type="button" class="btn btn-xs" :disabled="Boolean(partitionReason(row))" :title="partitionReason(row) || '重建分区表并创建分区'" @click="openPartition(row)">分区</button>
                      <button type="button" class="btn btn-xs hover:border-danger/40 text-danger" :disabled="Boolean(formatReason(row))" :title="formatReason(row) || '格式化分区'" @click="openFormat(row)">格式化</button>
                    </template>
                  </div>
                  <div v-if="isDiskOrPart(row) && (partitionReason(row) || formatReason(row))" class="text-xs text-fg-muted text-right mt-1 break-all">分区/格式化禁用：{{ partitionReason(row) || formatReason(row) }}</div>
                </td>
              </tr>
            </tbody>
          </table>
        </div>

        <!-- 移动端卡片列表（无横向滚动） -->
        <div class="md:hidden flex flex-col gap-2 overflow-y-auto max-h-[28rem]">
          <div v-for="row in rows" :key="'m-' + (row.kname || row.name)" class="panel p-3 flex flex-col gap-1.5" :style="{ marginLeft: (row.depth * 10) + 'px' }">
            <div class="flex items-center justify-between gap-2 flex-wrap">
              <button type="button" class="font-mono text-xs font-semibold text-fg-primary text-left break-all" @click="toggleSmart(row)">
                {{ row.name || row.kname }}
              </button>
              <span class="badge" :class="row.isMounted ? 'border-success/40 text-success' : 'border-warning/40 text-warning'">
                {{ row.isMounted ? '已挂载' : '未挂载' }}
              </span>
            </div>
            <div class="flex items-center gap-2 flex-wrap">
              <span v-if="row.isSystemDisk" class="badge border-danger/50 text-danger bg-danger/10">系统盘（受保护）</span>
              <span class="badge border-line-strong text-fg-muted">{{ row.type || '—' }} · {{ formatBytes(row.sizeBytes) }}</span>
              <span class="text-xs font-mono text-fg-secondary">{{ row.fsType || '—' }}</span>
            </div>
            <div class="text-xs text-fg-secondary break-all">挂载点: <span class="font-mono text-action-soft">{{ row.mountPoint || '—' }}</span></div>
            <div v-if="row.model" class="text-xs text-fg-muted break-all">型号: {{ row.model }} · UUID: {{ row.uuid || '—' }}</div>
            <div class="flex items-center gap-1.5 flex-wrap pt-1">
              <button type="button" class="btn btn-xs" @click="toggleSmart(row)">{{ smartDevice === (row.kname || row.name) ? '收起 SMART' : 'SMART 体检' }}</button>
              <button v-if="canToggle(row) && !row.isMounted" type="button" class="btn btn-xs hover:border-action/40" @click="openMount(row)">挂载</button>
              <button v-if="canToggle(row) && row.isMounted" type="button" class="btn btn-xs hover:border-danger/40 text-danger" @click="openUnmount(row)">卸载</button>
              <template v-if="isDiskOrPart(row)">
                <button type="button" class="btn btn-xs" :disabled="Boolean(partitionReason(row))" :title="partitionReason(row) || '重建分区表并创建分区'" @click="openPartition(row)">分区</button>
                <button type="button" class="btn btn-xs hover:border-danger/40 text-danger" :disabled="Boolean(formatReason(row))" :title="formatReason(row) || '格式化分区'" @click="openFormat(row)">格式化</button>
              </template>
            </div>
            <div v-if="isDiskOrPart(row) && (partitionReason(row) || formatReason(row))" class="text-xs text-fg-muted break-all">分区/格式化禁用：{{ partitionReason(row) || formatReason(row) }}</div>
          </div>
        </div>

        <!-- SMART 健康体检区 -->
        <div v-if="smartDevice" class="panel p-4 flex flex-col gap-2.5">
          <div class="flex items-center justify-between gap-2 border-b border-line-subtle/50 pb-2">
            <div class="font-display font-medium text-fg-primary text-xs">SMART 健康体检 · <span class="font-mono">{{ smartDevice }}</span></div>
            <button type="button" class="btn btn-xs" @click="closeSmart()">
              <AppIcon name="close" :size="12" /> 关闭
            </button>
          </div>
          <div v-if="smartLoading" class="text-xs text-action animate-pulse py-3">正在读取 SMART 健康信息...</div>
          <div v-else-if="smartError" class="text-xs text-danger break-words">{{ smartError }}</div>
          <div v-else-if="smart && smart.supported === false" class="panel p-3 bg-surface-sunken border-warning/40 text-xs text-warning break-words">
            宿主机不支持 SMART 体检（可能缺少 smartctl 工具或当前为虚拟磁盘）：{{ smart.message || '无法读取硬件健康数据' }}
          </div>
          <template v-else-if="smart">
            <div class="flex items-center gap-2 flex-wrap">
              <span class="badge" :class="smart.healthy ? 'border-success/40 text-success' : 'border-danger/50 text-danger bg-danger/10'">
                {{ smart.healthy ? '健康状态：正常' : '健康状态：异常' }}
              </span>
              <span class="text-xs text-fg-secondary">{{ smart.healthStatus || (smart.healthy ? 'PASSED' : 'FAILED') }}</span>
              <span v-if="smart.model" class="text-xs text-fg-muted break-all">{{ smart.model }}</span>
            </div>
            <div class="grid grid-cols-1 sm:grid-cols-3 gap-2 text-xs">
              <div class="bg-surface-sunken rounded p-2 border border-line-subtle/30">
                <div class="text-fg-muted">温度</div>
                <div class="font-mono text-fg-primary">{{ smart.temperatureCelsius != null ? smart.temperatureCelsius + ' °C' : '—' }}</div>
              </div>
              <div class="bg-surface-sunken rounded p-2 border border-line-subtle/30">
                <div class="text-fg-muted">通电时长</div>
                <div class="font-mono text-fg-primary">{{ smart.powerOnHours != null ? smart.powerOnHours + ' 小时' : '—' }}</div>
              </div>
              <div class="bg-surface-sunken rounded p-2 border border-line-subtle/30">
                <div class="text-fg-muted">容量</div>
                <div class="font-mono text-fg-primary">{{ formatBytes(smart.capacityBytes) }}</div>
              </div>
            </div>
            <div v-if="smart.message" class="text-xs text-fg-secondary break-words">{{ smart.message }}</div>
            <div v-if="smart.attributes && smart.attributes.length > 0" class="overflow-y-auto max-h-[16rem] flex flex-col gap-1">
              <div
                v-for="attr in smart.attributes"
                :key="attr.id + '-' + attr.name"
                class="bg-surface-sunken rounded p-2 border text-xs flex items-center justify-between gap-2 flex-wrap"
                :class="attr.failing ? 'border-danger/50 text-danger' : 'border-line-subtle/30 text-fg-secondary'"
              >
                <span class="font-mono font-semibold">{{ attr.id }} · {{ attr.name }}</span>
                <span class="font-mono">值 {{ attr.value }} / 最差 {{ attr.worst }} / 阈值 {{ attr.threshold }}</span>
                <span class="font-mono break-all">{{ attr.raw }}</span>
              </div>
            </div>
            <div v-else class="text-xs text-fg-muted">设备未返回可用的 SMART 属性明细。</div>
          </template>
        </div>
      </template>

      <!-- 挂载点输入弹窗 -->
      <div v-if="showMountPointModal" class="fixed inset-0 z-modal flex items-center justify-center bg-scrim-strong p-4 backdrop-blur-sm" role="dialog" aria-modal="true" aria-label="输入挂载点" @click.self="closeMountPointModal()">
        <div class="panel max-w-md w-full flex flex-col gap-3 border-action/40">
          <div class="flex items-center justify-between gap-2">
            <span class="font-display font-semibold text-fg-primary text-sm">挂载分区 <span class="font-mono">{{ mountTarget?.kname || mountTarget?.name }}</span></span>
            <button type="button" class="btn btn-xs" @click="closeMountPointModal()"><AppIcon name="close" :size="12" /> 取消</button>
          </div>
          <label class="text-xs text-fg-secondary">目标挂载点（绝对路径，如 /mnt/data）</label>
          <input v-model="mountForm.mountPoint" type="text" class="input font-mono w-full" placeholder="/mnt/data" autocomplete="off" spellcheck="false" />
          <div class="flex justify-end gap-2">
            <button type="button" class="btn btn-xs" @click="closeMountPointModal()">取消</button>
            <button type="button" class="btn btn-xs btn-primary" @click="confirmMountPoint()">
              <AppIcon name="check" :size="12" /> 下一步（高危确认）
            </button>
          </div>
        </div>
      </div>

      <DangerConfirmModal
        :open="showDanger"
        action="disk.mount_toggle"
        :target="dangerTarget"
        :params="dangerParams"
        :title="dangerTitle"
        @close="closeDanger()"
        @confirm="onDangerConfirm"
      />

      <DiskPartitionModal :open="showPartitionModal" :mode="partitionMode" :target="partitionTarget" @close="closePartitionModal()" @done="onPartitionDone()" />
    </div>
  `,
});
