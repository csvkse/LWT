/**
 * 工作台 iframe 帧注册表（非响应式）。
 * 供持久宿主登记 iframe DOM 与增强/色彩控制器，WorkbenchView 只通过本注册表访问 DOM，
 * 避免 store -> components 的反向依赖（FE-IMPORT-BOUNDARY）。
 */
const frameElements = new Map();
const controllers = new Map();

function keyOf(pluginId, pane) {
  return `${String(pluginId || '')}:${pane === 'workbench' ? 'workbench' : 'console'}`;
}

function idOf(pluginId) {
  return String(pluginId || '');
}

export function setFrameElement(pluginId, pane, element) {
  const id = idOf(pluginId);
  if (!id) return;
  const key = keyOf(id, pane);
  if (element) frameElements.set(key, element);
  else frameElements.delete(key);
}

export function getFrameElement(pluginId, pane = 'console') {
  return frameElements.get(keyOf(pluginId, pane)) || null;
}

export function getActiveIframe(pluginId, activePane = 'console') {
  return getFrameElement(pluginId, activePane === 'workbench' ? 'workbench' : 'console');
}

export function clearFrames(pluginId) {
  const prefix = `${idOf(pluginId)}:`;
  for (const key of [...frameElements.keys()]) {
    if (key.startsWith(prefix)) frameElements.delete(key);
  }
}

export function registerFrameController(pluginId, controller) {
  const id = idOf(pluginId);
  if (!id || !controller) return;
  controllers.set(id, controller);
}

export function unregisterFrameController(pluginId) {
  const id = idOf(pluginId);
  const controller = controllers.get(id);
  if (controller && typeof controller.dispose === 'function') {
    try { controller.dispose(); } catch { /* ignore */ }
  }
  controllers.delete(id);
  clearFrames(id);
}

export function getFrameController(pluginId) {
  return controllers.get(idOf(pluginId)) || null;
}

export function applyActiveEnhance(pluginId) {
  const controller = getFrameController(pluginId);
  if (!controller || typeof controller.applyEnhance !== 'function') {
    return Promise.resolve({ status: 'idle' });
  }
  try {
    return Promise.resolve(controller.applyEnhance());
  } catch (error) {
    return Promise.resolve({ status: 'error', reason: error && error.message ? error.message : String(error) });
  }
}

export function disposeAllFrameControllers() {
  for (const id of [...controllers.keys()]) unregisterFrameController(id);
  frameElements.clear();
}
