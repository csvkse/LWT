// 自更新与容器内免换镜像升级 API 客户端（统一走 api/client.js 请求层，仅管理员 JWT 可访问）。
import { httpGet, httpPost } from './client.js';
import { API } from '../config.js';

export function getSelfUpdateStatus(options = {}) {
  return httpGet(API.selfUpdate.status, options);
}

export function getSelfUpdateWorkloads(options = {}) {
  return httpGet(API.selfUpdate.workloads, options);
}

export function checkReleaseUpdate(body = {}, options = {}) {
  return httpPost(API.selfUpdate.checkRelease, body, options);
}

export function stageReleaseUpdate(body = {}, options = {}) {
  return httpPost(API.selfUpdate.stageRelease, body, options);
}

export function stageLocalUpdate(body = {}, options = {}) {
  return httpPost(API.selfUpdate.stageLocal, body, options);
}

export function activateSelfUpdate(body = {}, options = {}) {
  return httpPost(API.selfUpdate.activate, body, options);
}

export function cancelPendingSelfUpdate(body = {}, options = {}) {
  return httpPost(API.selfUpdate.cancelPending, body, options);
}

export function rollbackSelfUpdate(body = {}, options = {}) {
  return httpPost(API.selfUpdate.rollback, body, options);
}

export function getSelfUpdateSlots(options = {}) {
  return httpGet(API.selfUpdate.slots, options);
}
