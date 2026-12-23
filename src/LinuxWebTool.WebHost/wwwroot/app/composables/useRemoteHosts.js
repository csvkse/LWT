import { ref, reactive, computed } from 'vue';
import { http } from '../api/client.js';
import { API } from '../config.js';
import { openConfirm } from '../store/modal.js';
import { toast } from '../store/toast.js';
import { filterHosts, uniqueTagList } from '../utils/remoteHostFilters.js';

/** 远程主机资产列表、筛选、分组、CRUD 与批量测速编排。 */
export function useRemoteHosts({ loading } = {}) {
  const hosts = ref([]);
  const groups = ref([]);
  const searchQuery = ref('');
  const protocolFilter = ref('all');
  const groupFilter = ref('all');
  const tagFilter = ref('');
  const showMobileFilter = ref(false);
  const testingMap = reactive({});
  const latenciesMap = reactive({});
  const selectedIds = ref([]);
  const batchTesting = ref(false);
  let loadInFlight = false;

  const filteredHosts = computed(() => filterHosts(hosts.value, {
    query: searchQuery.value,
    protocol: protocolFilter.value,
    groupId: groupFilter.value,
    tag: tagFilter.value,
  }));
  const allTags = computed(() => uniqueTagList(hosts.value));
  const groupNameMap = computed(() => {
    const map = {};
    for (const g of groups.value) map[g.id] = g.name;
    return map;
  });

  async function loadHosts() {
    if (loadInFlight) return;
    loadInFlight = true;
    if (loading) loading.value = true;
    try {
      const res = await http(API.remoteHosts.list, { method: 'GET' });
      if (res.ok && Array.isArray(res.data)) {
        hosts.value = res.data;
        const validIds = new Set(res.data.map((h) => h.id));
        selectedIds.value = selectedIds.value.filter((id) => validIds.has(id));
      } else {
        toast.error(res.message || '获取远程主机列表失败');
      }
    } catch (err) {
      toast.error(err?.message || '获取远程主机列表异常');
    } finally {
      loadInFlight = false;
      if (loading) loading.value = false;
    }
  }

  async function loadGroups() {
    try {
      const res = await http(API.remoteHosts.groups, { method: 'GET' });
      if (res.ok && Array.isArray(res.data)) groups.value = res.data;
    } catch { /* 分组加载失败不阻塞主列表 */ }
  }

  async function createGroup(name) {
    const clean = String(name || '').trim();
    if (!clean) { toast.error('请输入分组名称'); return null; }
    const res = await http(API.remoteHosts.groups, { method: 'POST', body: { name: clean, sortOrder: groups.value.length } });
    if (res.ok && res.data) {
      await loadGroups();
      return res.data;
    }
    toast.error(res.message || '创建分组失败');
    return null;
  }

  async function deleteGroup(group) {
    const res = await http(API.remoteHosts.group(group.id), { method: 'DELETE' });
    if (res.ok) {
      if (groupFilter.value === group.id) groupFilter.value = 'all';
      await Promise.all([loadGroups(), loadHosts()]);
    } else {
      toast.error(res.message || '删除分组失败');
    }
  }

  async function saveHost(payload, editingId = null) {
    if (!payload.name?.trim() || !payload.host?.trim()) {
      toast.error('请填写主机名称与主机地址');
      return false;
    }
    if (!editingId && !payload.credential?.trim()) {
      toast.error('请填写访问凭据（密码或私钥）');
      return false;
    }
    const body = {
      name: payload.name.trim(),
      protocol: payload.protocol,
      host: payload.host.trim(),
      port: Number(payload.port) || 22,
      authType: payload.authType,
      username: payload.username?.trim() || 'root',
      credential: payload.credential ? payload.credential.trim() : undefined,
      passphrase: payload.passphrase ? payload.passphrase.trim() : undefined,
      hostKeyFingerprint: payload.hostKeyFingerprint?.trim() ?? '',
      tags: payload.tags?.trim() || undefined,
      remark: payload.remark?.trim() || undefined,
      sortOrder: Number(payload.sortOrder) || 0,
      groupId: payload.groupId || '',
      enabled: payload.enabled !== false,
      monitorEnabled: payload.monitorEnabled !== false,
    };
    try {
      const res = editingId
        ? await http(API.remoteHosts.item(editingId), { method: 'PUT', body })
        : await http(API.remoteHosts.list, { method: 'POST', body });
      if (res.ok) {
        toast.success(editingId ? '主机配置已更新' : '已成功添加远程主机');
        await loadHosts();
        return true;
      }
      toast.error(res.message || '保存失败');
    } catch (err) {
      toast.error(err?.message || '保存请求失败');
    }
    return false;
  }

  async function testHostInline(host) {
    testingMap[host.id] = true;
    try {
      const res = await http(API.remoteHosts.testHost ? API.remoteHosts.testHost(host.id) : API.remoteHosts.test, {
        method: 'POST',
        body: { id: host.id, host: host.host, port: host.port, protocol: host.protocol, authType: host.authType, username: host.username },
        timeoutMs: 15000,
      });
      if (res.ok && res.data?.success) {
        latenciesMap[host.id] = { success: true, latencyMs: res.data.latencyMs, handshakeMs: res.data.handshakeMs ?? null };
        const detail = typeof res.data.handshakeMs === 'number'
          ? `网络 ${res.data.latencyMs} ms · SSH 握手 ${res.data.handshakeMs} ms`
          : `${res.data.latencyMs} ms`;
        toast.success(`${host.name} 连接畅通 (${detail})`);
      } else {
        latenciesMap[host.id] = { success: false, error: res.data?.errorMessage || res.message || '连接失败' };
        toast.error(`${host.name} 连接异常: ${latenciesMap[host.id].error}`);
      }
      await loadHosts();
    } catch (err) {
      latenciesMap[host.id] = { success: false, error: err?.message || '请求失败' };
      toast.error(`${host.name} 网络测试异常`);
    } finally {
      testingMap[host.id] = false;
    }
  }

  async function testBatch(ids = null) {
    if (batchTesting.value) return;
    const targetIds = Array.isArray(ids) && ids.length ? ids : filteredHosts.value.map((h) => h.id);
    if (!targetIds.length) return;
    batchTesting.value = true;
    try {
      const res = await http(API.remoteHosts.testBatch, {
        method: 'POST',
        body: { hostIds: targetIds.slice(0, 50), auth: false },
        timeoutMs: 30000,
      });
      if (res.ok && Array.isArray(res.data?.results)) {
        let online = 0;
        for (const item of res.data.results) {
          latenciesMap[item.hostId] = item.online
            ? { success: true, latencyMs: item.latencyMs }
            : { success: false, error: item.errorMessage || '不可达' };
          testingMap[item.hostId] = false;
          if (item.online) online += 1;
        }
        toast.info(`批量测速完成：${online}/${res.data.results.length} 台在线`);
        await loadHosts();
      } else {
        toast.error(res.message || '批量测速失败');
      }
    } catch (err) {
      toast.error(err?.message || '批量测速异常');
    } finally {
      batchTesting.value = false;
    }
  }

  function deleteHost(host) {
    openConfirm({
      title: '删除远程主机',
      message: `确定要移除远程主机「${host.name}」(${host.host}:${host.port}) 吗？其关联的会话将同步失效。`,
      confirmText: '确认删除',
      danger: true,
      onConfirm: async () => {
        try {
          const res = await http(API.remoteHosts.item(host.id), { method: 'DELETE' });
          if (res.ok) {
            selectedIds.value = selectedIds.value.filter((id) => id !== host.id);
            toast.success('远程主机已删除');
            await loadHosts();
          } else {
            toast.error(res.message || '删除失败');
          }
        } catch (err) {
          toast.error(err?.message || '删除请求失败');
        }
      },
    });
  }

  function toggleSelect(id) {
    selectedIds.value = selectedIds.value.includes(id)
      ? selectedIds.value.filter((x) => x !== id)
      : [...selectedIds.value, id];
  }

  function clearSelection() { selectedIds.value = []; }

  return {
    hosts, groups, searchQuery, protocolFilter, groupFilter, tagFilter, showMobileFilter,
    testingMap, latenciesMap, selectedIds, batchTesting,
    filteredHosts, allTags, groupNameMap,
    loadHosts, loadGroups, createGroup, deleteGroup, saveHost, testHostInline, testBatch, deleteHost,
    toggleSelect, clearSelection,
  };
}
