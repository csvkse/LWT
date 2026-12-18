import { defineComponent, onMounted, ref } from 'vue';
import { http } from '../../api/client.js';
import { API } from '../../config.js';
import { toast } from '../../store/toast.js';
import { usePagination } from '../../utils/pagination.js';
import PaginationBar from '../PaginationBar.js';
import AppIcon from '../AppIcon.js';

export default defineComponent({
  name: 'SystemdSubmodule',
  components: { AppIcon, PaginationBar },
  props: {
    env: { type: Object, default: () => ({}) },
  },
  setup(props) {
    const loading = ref(false);
    const units = ref([]);
    const keyword = ref('');
    const stateFilter = ref('all');
    const typeFilter = ref('service');
    const categoryFilter = ref('all');
    const scopeFilter = ref('all');

    const categories = [
      { id: 'all', label: '全部服务', icon: 'clipboard' },
      { id: 'app', label: '应用服务', icon: 'rocket' },
      { id: 'system', label: '系统核心', icon: 'settings' },
      { id: 'network', label: '网络安全', icon: 'globe' },
      { id: 'storage', label: '存储硬件', icon: 'disk' },
    ];

    const pagination = usePagination(units, {
      defaultPageSize: 20,
      pageSizeOptions: [15, 25, 50, 100],
    });

    // 日志与 Unit 文件弹窗
    const showModal = ref(false);
    const modalTitle = ref('');
    const modalContent = ref('');
    const modalLoading = ref(false);

    async function loadUnits() {
      loading.value = true;
      try {
        const url = API.services.systemdUnits(
          keyword.value,
          stateFilter.value,
          typeFilter.value,
          categoryFilter.value,
          scopeFilter.value
        );
        const res = await http(url);
        if (res.ok && res.data) {
          units.value = res.data;
        } else {
          toast.error(res.message || '加载 Systemd 单元列表失败');
        }
      } catch (err) {
        toast.error('网络请求失败: ' + err.message);
      } finally {
        loading.value = false;
      }
    }

    async function onSearch() {
      pagination.resetPage();
      await loadUnits();
    }

    async function selectCategory(catId) {
      if (categoryFilter.value === catId) return;
      categoryFilter.value = catId;
      pagination.resetPage();
      await loadUnits();
    }

    function getCategoryBadge(cat) {
      switch (cat) {
        case 'app':
          return { label: '应用', cls: 'border-success/40 text-success bg-success/10' };
        case 'network':
          return { label: '网络', cls: 'border-action/40 text-action-soft bg-action/10' };
        case 'storage':
          return { label: '存储', cls: 'border-warning/40 text-warning bg-warning/10' };
        case 'system':
          return { label: '系统', cls: 'border-line-strong text-fg-secondary bg-surface-2/40' };
        default:
          return { label: '其它', cls: 'border-line-strong text-fg-muted bg-surface-1/40' };
      }
    }

    async function executeAction(unitName, actionCode, actionDesc) {
      try {
        const res = await http(API.services.systemdAction, {
          method: 'POST',
          body: { serviceId: unitName, action: actionCode },
        });
        if (res.ok && res.data?.success) {
          toast.success(`服务 [${unitName}] ${actionDesc} 成功`);
          await loadUnits();
        } else {
          toast.error(res.data?.message || res.message || `${actionDesc} 失败`);
        }
      } catch (err) {
        toast.error(`操作异常: ${err.message}`);
      }
    }

    async function viewJournal(unitName) {
      modalTitle.value = `运行日志 (journalctl -u ${unitName})`;
      modalContent.value = '正在拉取实时日志...';
      modalLoading.value = true;
      showModal.value = true;
      try {
        const res = await http(API.services.systemdJournal(unitName, 150));
        if (res.ok && res.data?.lines) {
          modalContent.value = res.data.lines.join('\n') || '暂无日志输出';
        } else {
          modalContent.value = '拉取日志失败: ' + (res.message || '未知错误');
        }
      } catch (err) {
        modalContent.value = '拉取日志异常: ' + err.message;
      } finally {
        modalLoading.value = false;
      }
    }

    async function viewUnitFile(unitName) {
      modalTitle.value = `配置文件 (${unitName})`;
      modalContent.value = '正在读取单元定义...';
      modalLoading.value = true;
      showModal.value = true;
      try {
        const res = await http(API.services.systemdUnitFile(unitName));
        if (res.ok && res.data?.content) {
          modalContent.value = res.data.content;
        } else {
          modalContent.value = '读取失败: ' + (res.message || '无法获取配置');
        }
      } catch (err) {
        modalContent.value = '读取异常: ' + err.message;
      } finally {
        modalLoading.value = false;
      }
    }

    function closeModal() {
      showModal.value = false;
    }

    onMounted(() => {
      loadUnits();
    });

    return {
      loading,
      units,
      keyword,
      stateFilter,
      typeFilter,
      categoryFilter,
      scopeFilter,
      categories,
      showModal,
      modalTitle,
      modalContent,
      modalLoading,
      pagedUnits: pagination.pagedItems,
      currentPage: pagination.currentPage,
      totalPages: pagination.totalPages,
      totalItems: pagination.totalItems,
      startIndex: pagination.startIndex,
      endIndex: pagination.endIndex,
      pageSize: pagination.pageSize,
      pageSizeOptions: pagination.pageSizeOptions,
      setPage: pagination.setPage,
      setPageSize: (size) => { pagination.pageSize.value = size; },
      onSearch,
      selectCategory,
      getCategoryBadge,
      loadUnits,
      executeAction,
      viewJournal,
      viewUnitFile,
      closeModal,
    };
  },
  template: `
    <div class="flex flex-col gap-3">
      <!-- 顶部服务分类快捷导航栏 -->
      <div class="panel p-2.5 flex flex-wrap items-center justify-between gap-2.5 bg-surface-0/40 border-line-subtle/60">
        <div class="flex items-center gap-1.5 overflow-x-auto no-scrollbar min-w-0 pb-0.5">
          <button
            v-for="c in categories"
            :key="c.id"
            type="button"
            class="btn btn-xs whitespace-nowrap transition-colors flex items-center gap-1 shrink-0"
            :class="categoryFilter === c.id ? 'btn-primary shadow-sm font-medium' : 'opacity-70 hover:opacity-100'"
            @click="selectCategory(c.id)"
          >
            <AppIcon :name="c.icon" :size="12" />
            <span>{{ c.label }}</span>
          </button>
        </div>
        <div class="flex items-center gap-2 shrink-0">
          <span class="text-xs text-fg-secondary whitespace-nowrap">层级:</span>
          <select v-model="scopeFilter" class="input" @change="onSearch()">
            <option value="all">全层级</option>
            <option value="system">系统服务 (System)</option>
            <option value="user">用户服务 (User)</option>
          </select>
        </div>
      </div>

      <!-- 搜索与状态过滤面板 -->
      <div class="panel p-3 flex flex-wrap items-center justify-between gap-3">
        <div class="flex flex-wrap items-center gap-2 flex-1 min-w-[18rem]">
          <input
            type="text"
            v-model="keyword"
            placeholder="搜索服务名称或描述 (如 nginx, ssh, docker)..."
            class="input flex-1 min-w-[12rem]"
            @keyup.enter="onSearch()"
          />
          <select v-model="stateFilter" class="input w-28" @change="onSearch()">
            <option value="all">全部状态</option>
            <option value="active">运行中 (Active)</option>
            <option value="inactive">已停止 (Inactive)</option>
            <option value="failed">异常失败 (Failed)</option>
          </select>
          <button type="button" class="btn btn-xs btn-primary shrink-0" :disabled="loading" @click="onSearch()">
            <AppIcon name="search" :size="14" /> 筛选
          </button>
        </div>
        <div class="flex items-center gap-2">
          <span class="text-xs text-fg-secondary font-mono">共 {{ totalItems }} 个服务 ({{ currentPage }}/{{ totalPages }}页)</span>
          <button type="button" class="btn btn-xs" :disabled="loading" @click="loadUnits()">
            <AppIcon name="refresh" :size="14" /> 刷新列表
          </button>
        </div>
      </div>

      <!-- 服务列表 -->
      <div v-if="loading" class="panel p-8 text-center text-fg-muted text-xs">
        正在拉取 Systemd 服务单元列表...
      </div>
      <div v-else-if="units.length === 0" class="panel p-8 text-center text-fg-muted text-xs">
        未匹配到符合分类与过滤条件的 Systemd 单元。
      </div>
      <div v-else class="panel overflow-hidden flex flex-col">
        <div class="hidden md:block overflow-x-auto">
          <table class="data-table min-w-[50rem]">
            <thead>
              <tr>
                <th>单元服务</th>
                <th>分类</th>
                <th>描述</th>
                <th>运行状态</th>
                <th>子状态</th>
                <th class="text-right">生命周期操作</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="u in pagedUnits" :key="u.unit">
                <td class="font-mono text-xs font-medium text-fg-primary">
                  <div class="flex items-center gap-1.5">
                    <span class="w-2 h-2 rounded-full shrink-0" :class="u.activeState === 'active' ? 'bg-success' : (u.activeState === 'failed' ? 'bg-danger' : 'bg-surface-3')"></span>
                    <span class="truncate max-w-[14rem]" :title="u.unit">{{ u.unit }}</span>
                  </div>
                </td>
                <td>
                  <span class="badge text-xs px-1.5 py-0" :class="getCategoryBadge(u.category).cls">{{ getCategoryBadge(u.category).label }}</span>
                </td>
                <td class="text-xs text-fg-secondary truncate max-w-[18rem]" :title="u.description">{{ u.description || '-' }}</td>
                <td>
                  <span class="badge text-xs" :class="u.activeState === 'active' ? 'border-success/50 text-success' : (u.activeState === 'failed' ? 'border-danger/50 text-danger' : 'border-line-strong text-fg-muted')">{{ u.activeState }}</span>
                </td>
                <td class="text-xs font-mono text-fg-secondary">{{ u.subState || '-' }}</td>
                <td class="text-right whitespace-nowrap">
                  <div class="inline-flex items-center gap-1">
                    <button v-if="u.activeState !== 'active'" type="button" class="btn btn-xs border-success/40 text-success hover:bg-success/20" @click="executeAction(u.unit, 1, '启动')">启动</button>
                    <button v-else type="button" class="btn btn-xs border-danger/40 text-danger hover:bg-danger/20" @click="executeAction(u.unit, 2, '停止')">停止</button>
                    <button type="button" class="btn btn-xs hover:border-action/40" @click="executeAction(u.unit, 3, '重启')">重启</button>
                    <button type="button" class="btn btn-xs" @click="viewJournal(u.unit)" title="查看服务日志">日志</button>
                    <button type="button" class="btn btn-xs" @click="viewUnitFile(u.unit)" title="查看配置文件">配置</button>
                  </div>
                </td>
              </tr>
            </tbody>
          </table>
        </div>

        <!-- 移动端服务卡片：无横向滚动 -->
        <div class="md:hidden p-2 flex flex-col gap-2 list-viewport" data-testid="systemd-mobile-list">
          <div v-for="u in pagedUnits" :key="'m-' + u.unit" class="panel p-3 flex flex-col gap-2 min-w-0">
            <div class="flex items-start justify-between gap-2 min-w-0">
              <div class="flex items-center gap-1.5 min-w-0">
                <span class="w-2 h-2 rounded-full shrink-0" :class="u.activeState === 'active' ? 'bg-success' : (u.activeState === 'failed' ? 'bg-danger' : 'bg-surface-3')"></span>
                <span class="font-mono text-xs font-medium text-fg-primary break-all">{{ u.unit }}</span>
              </div>
              <span class="badge shrink-0 text-xs" :class="u.activeState === 'active' ? 'border-success/50 text-success' : (u.activeState === 'failed' ? 'border-danger/50 text-danger' : 'border-line-strong text-fg-muted')">{{ u.activeState }}</span>
            </div>
            <div class="flex flex-wrap items-center gap-1.5 text-xs text-fg-secondary">
              <span class="badge text-xs px-1.5 py-0" :class="getCategoryBadge(u.category).cls">{{ getCategoryBadge(u.category).label }}</span>
              <span class="font-mono text-fg-muted">{{ u.subState || '-' }}</span>
            </div>
            <div v-if="u.description" class="text-xs text-fg-secondary break-words line-clamp-2">{{ u.description }}</div>
            <div class="flex flex-wrap gap-1.5">
              <button v-if="u.activeState !== 'active'" type="button" class="btn btn-xs border-success/40 text-success hover:bg-success/20" @click="executeAction(u.unit, 1, '启动')">启动</button>
              <button v-else type="button" class="btn btn-xs border-danger/40 text-danger hover:bg-danger/20" @click="executeAction(u.unit, 2, '停止')">停止</button>
              <button type="button" class="btn btn-xs hover:border-action/40" @click="executeAction(u.unit, 3, '重启')">重启</button>
              <button type="button" class="btn btn-xs" @click="viewJournal(u.unit)">日志</button>
              <button type="button" class="btn btn-xs" @click="viewUnitFile(u.unit)">配置</button>
            </div>
          </div>
        </div>

        <!-- 底部自动分页栏 -->
        <pagination-bar
          :current-page="currentPage"
          :total-pages="totalPages"
          :total-items="totalItems"
          :start-index="startIndex"
          :end-index="endIndex"
          :page-size="pageSize"
          :page-size-options="pageSizeOptions"
          :disabled="loading"
          @update:current-page="setPage($event)"
          @update:page-size="setPageSize($event)"
        ></pagination-bar>
      </div>

      <!-- 日志与配置模态弹窗 -->
      <div v-if="showModal" class="fixed inset-0 z-dropdown flex items-center justify-center bg-scrim-strong p-4 backdrop-blur-sm" role="dialog" aria-modal="true" aria-label="服务日志与配置" @click.self="closeModal()">
        <div class="panel max-w-4xl w-full max-h-[85vh] flex flex-col border-action/40 shadow-2xl">
          <div class="p-3.5 border-b border-line-subtle/50 flex items-center justify-between">
            <span class="font-display font-semibold text-fg-primary text-sm">{{ modalTitle }}</span>
            <button type="button" class="btn btn-xs" @click="closeModal()"><AppIcon name="close" :size="14" /> 关闭</button>
          </div>
          <div class="p-4 flex-1 overflow-auto bg-surface-sunken">
            <pre class="font-mono text-xs text-fg-secondary whitespace-pre-wrap leading-relaxed select-text">{{ modalContent }}</pre>
          </div>
          <div class="p-3 border-t border-line-subtle/50 flex justify-end">
            <button type="button" class="btn btn-xs btn-primary" @click="closeModal()">我知道了</button>
          </div>
        </div>
      </div>
    </div>
  `,
});
