import { ref, reactive } from 'vue';
import { http } from '../api/client.js';
import { API } from '../config.js';
import {
  acknowledgeHardwareAlerts,
  evaluateHardwareHealth,
  DEFAULT_HARDWARE_THRESHOLDS,
} from '../utils/hardwareHealth.js';
import {
  buildRemoteHealthInput,
  summarizeRemoteSnapshot,
  normalizeRemoteMetrics,
  describeRemoteSnapshotIssue,
} from '../utils/remoteMetrics.js';

export const REMOTE_HEALTH_THRESHOLDS = Object.freeze({
  ...DEFAULT_HARDWARE_THRESHOLDS,
  cpuWarn: 85,
  cpuCrit: 95,
  memoryWarn: 85,
  memoryCrit: 95,
  diskWarn: 85,
  diskCrit: 95,
});

/**
 * 远程主机硬件指标轮询与健康判定：
 * 仅路由激活 + 页面可见时轮询；失活/卸载/隐藏停止定时器；告警确认仅内存态。
 */
export function useRemoteHostMonitor(options = {}) {
  const intervalMs = Number(options.intervalMs) > 0 ? Number(options.intervalMs) : 15000;
  const snapshots = reactive({});
  const healthMap = reactive({});
  const loadingIds = reactive({});
  const hostErrors = reactive({});
  const lastError = ref('');
  const active = ref(false);
  const providerStates = {};
  let timer = null;
  let hiddenHandler = null;
  let currentHostIds = [];

  function evaluateSnapshot(hostId, snapshot) {
    const input = buildRemoteHealthInput(snapshot);
    const prev = providerStates[hostId] || null;
    const result = evaluateHardwareHealth(input, REMOTE_HEALTH_THRESHOLDS, prev);
    providerStates[hostId] = result.state;
    healthMap[hostId] = {
      overall: result.overall,
      items: result.items,
      alerts: result.alerts,
      stale: snapshot?.stale === true,
      disabled: snapshot?.disabled === true,
    };
    return result;
  }

  function applySnapshot(snapshot) {
    if (!snapshot || !snapshot.hostId) return;
    const hostId = snapshot.hostId;
    snapshots[hostId] = {
      ...snapshot,
      metrics: normalizeRemoteMetrics(snapshot.metrics),
      summary: summarizeRemoteSnapshot(snapshot),
    };
    const issue = describeRemoteSnapshotIssue(snapshot);
    if (issue) hostErrors[hostId] = issue;
    else delete hostErrors[hostId];
    evaluateSnapshot(hostId, snapshot);
  }

  async function loadHostMetrics(hostId, { silent = false } = {}) {
    if (!hostId) return null;
    if (!silent) loadingIds[hostId] = true;
    try {
      const res = await http(API.remoteHosts.metrics(hostId), { method: 'GET', timeoutMs: 12000 });
      if (res.ok && res.data) {
        applySnapshot(res.data);
        lastError.value = '';
        return res.data;
      }
      lastError.value = res.message || '读取主机监控指标失败';
      hostErrors[hostId] = lastError.value;
      return null;
    } catch (err) {
      lastError.value = err?.message || '读取主机监控指标异常';
      hostErrors[hostId] = lastError.value;
      return null;
    } finally {
      loadingIds[hostId] = false;
    }
  }

  async function loadBatchMetrics(hostIds) {
    const ids = (Array.isArray(hostIds) ? hostIds : []).filter(Boolean).slice(0, 20);
    if (!ids.length) return [];
    try {
      const res = await http(API.remoteHosts.metricsBatch, {
        method: 'GET',
        params: { ids: ids.join(',') },
        timeoutMs: 12000,
      });
      if (res.ok && Array.isArray(res.data)) {
        for (const snapshot of res.data) applySnapshot(snapshot);
        lastError.value = '';
        return res.data;
      }
      lastError.value = res.message || '批量读取监控指标失败';
      return [];
    } catch (err) {
      lastError.value = err?.message || '批量读取监控指标异常';
      return [];
    }
  }

  async function refresh() {
    if (!currentHostIds.length) return;
    if (currentHostIds.length === 1) await loadHostMetrics(currentHostIds[0], { silent: true });
    else await loadBatchMetrics(currentHostIds);
  }

  function clearTimer() {
    if (timer != null) { clearInterval(timer); timer = null; }
  }

  function schedule() {
    clearTimer();
    if (!active.value || (typeof document !== 'undefined' && document.hidden)) return;
    timer = setInterval(() => { void refresh(); }, intervalMs);
  }

  function start(hostIds = null) {
    if (Array.isArray(hostIds)) currentHostIds = hostIds.slice(0, 20);
    active.value = true;
    if (!hiddenHandler && typeof document !== 'undefined') {
      hiddenHandler = () => {
        if (document.hidden) clearTimer();
        else if (active.value) { void refresh(); schedule(); }
      };
      document.addEventListener('visibilitychange', hiddenHandler);
    }
    schedule();
    void refresh();
  }

  function setHostIds(hostIds) {
    currentHostIds = (Array.isArray(hostIds) ? hostIds : []).filter(Boolean).slice(0, 20);
    if (active.value) {
      schedule();
      void refresh();
    }
  }

  function stop() {
    active.value = false;
    clearTimer();
    if (hiddenHandler && typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', hiddenHandler);
      hiddenHandler = null;
    }
  }

  function acknowledge(hostId, metricIds = null) {
    const state = providerStates[hostId];
    if (!state) return;
    providerStates[hostId] = acknowledgeHardwareAlerts(state, metricIds);
    const snapshot = snapshots[hostId];
    if (snapshot) evaluateSnapshot(hostId, snapshot);
  }

  function resetHost(hostId) {
    delete snapshots[hostId];
    delete healthMap[hostId];
    delete hostErrors[hostId];
    delete providerStates[hostId];
  }

  return {
    snapshots,
    healthMap,
    loadingIds,
    hostErrors,
    lastError,
    active,
    loadHostMetrics,
    loadBatchMetrics,
    refresh,
    start,
    stop,
    setHostIds,
    acknowledge,
    resetHost,
  };
}
