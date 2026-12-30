// CHM 预览有限状态机（FSM）：单调递增 generation 防竞态 + AbortController + 150ms 延迟骨架防闪烁。

export const CHM_FSM_STATES = Object.freeze({
  IDLE: 'Idle',
  LOADING_META: 'LoadingMeta',
  ERROR_META: 'ErrorMeta',
  EMPTY: 'Empty',
  LOADING_TOPIC_SOFT: 'LoadingTopicSoft',
  LOADING_TOPIC: 'LoadingTopic',
  READY: 'Ready',
  ERROR_TOPIC: 'ErrorTopic',
});

const DEFAULT_SOFT_DELAY_MS = 150;

export function createChmPreviewFsm(deps = {}) {
  const softDelayMs = Number.isFinite(deps.softDelayMs) ? deps.softDelayMs : DEFAULT_SOFT_DELAY_MS;
  const onChange = typeof deps.onChange === 'function' ? deps.onChange : () => {};

  const snapshot = {
    state: CHM_FSM_STATES.IDLE,
    filePath: '',
    title: '',
    encoding: '',
    toc: [],
    flatTopics: [],
    currentTopic: '',
    topicTitle: '',
    topicHtml: '',
    prevTopic: null,
    nextTopic: null,
    error: '',
    generation: 0,
  };

  let activeController = null;
  let softTimer = null;

  function clearTimersAndAbort() {
    if (softTimer !== null) {
      clearTimeout(softTimer);
      softTimer = null;
    }
    if (activeController) {
      try { activeController.abort(); } catch { /* ignore */ }
      activeController = null;
    }
  }

  function emit() {
    onChange({ ...snapshot });
  }

  function reset() {
    clearTimersAndAbort();
    snapshot.generation += 1;
    snapshot.state = CHM_FSM_STATES.IDLE;
    snapshot.filePath = '';
    snapshot.title = '';
    snapshot.encoding = '';
    snapshot.toc = [];
    snapshot.flatTopics = [];
    snapshot.currentTopic = '';
    snapshot.topicTitle = '';
    snapshot.topicHtml = '';
    snapshot.prevTopic = null;
    snapshot.nextTopic = null;
    snapshot.error = '';
    emit();
  }

  async function openFile(filePath, initialTopic = '') {
    clearTimersAndAbort();
    snapshot.generation += 1;
    const gen = snapshot.generation;
    snapshot.filePath = String(filePath || '');
    snapshot.state = CHM_FSM_STATES.LOADING_META;
    snapshot.error = '';
    snapshot.title = '';
    snapshot.encoding = '';
    snapshot.toc = [];
    snapshot.flatTopics = [];
    snapshot.currentTopic = '';
    snapshot.topicTitle = '';
    snapshot.topicHtml = '';
    snapshot.prevTopic = null;
    snapshot.nextTopic = null;
    emit();

    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    activeController = controller;

    try {
      const meta = await deps.fetchMeta(snapshot.filePath, controller ? controller.signal : undefined);
      if (gen !== snapshot.generation) return false;

      snapshot.title = String(meta?.title || '');
      snapshot.encoding = String(meta?.encoding || '');
      snapshot.toc = Array.isArray(meta?.toc) ? meta.toc : [];
      snapshot.flatTopics = Array.isArray(meta?.flatTopics) ? meta.flatTopics : [];

      const candidate = initialTopic && snapshot.flatTopics.includes(initialTopic)
        ? initialTopic
        : (meta?.defaultTopic || snapshot.flatTopics[0] || '');

      if (!candidate) {
        snapshot.state = CHM_FSM_STATES.EMPTY;
        emit();
        return true;
      }

      return await selectTopic(candidate, { forceHardLoading: true });
    } catch (err) {
      if (gen !== snapshot.generation || err?.name === 'AbortError') return false;
      snapshot.state = CHM_FSM_STATES.ERROR_META;
      snapshot.error = err?.message || 'CHM 元数据读取失败';
      emit();
      return false;
    }
  }

  async function selectTopic(topic, options = {}) {
    const targetTopic = String(topic || '').trim();
    if (!targetTopic) return false;

    clearTimersAndAbort();
    snapshot.generation += 1;
    const gen = snapshot.generation;
    snapshot.currentTopic = targetTopic;
    snapshot.error = '';

    const hasPreviousContent = Boolean(snapshot.topicHtml) && !options.forceHardLoading;
    if (hasPreviousContent && softDelayMs > 0) {
      snapshot.state = CHM_FSM_STATES.LOADING_TOPIC_SOFT;
      emit();
      softTimer = setTimeout(() => {
        softTimer = null;
        if (gen === snapshot.generation && snapshot.state === CHM_FSM_STATES.LOADING_TOPIC_SOFT) {
          snapshot.state = CHM_FSM_STATES.LOADING_TOPIC;
          emit();
        }
      }, softDelayMs);
    } else {
      snapshot.state = CHM_FSM_STATES.LOADING_TOPIC;
      emit();
    }

    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    activeController = controller;

    try {
      const data = await deps.fetchTopic(snapshot.filePath, targetTopic, controller ? controller.signal : undefined);
      if (gen !== snapshot.generation) return false;

      if (softTimer !== null) {
        clearTimeout(softTimer);
        softTimer = null;
      }

      snapshot.currentTopic = String(data?.topic || targetTopic);
      snapshot.topicTitle = String(data?.title || '');
      snapshot.topicHtml = String(data?.html || '');
      snapshot.prevTopic = data?.prevTopic || null;
      snapshot.nextTopic = data?.nextTopic || null;
      snapshot.state = CHM_FSM_STATES.READY;
      snapshot.error = '';
      emit();
      return true;
    } catch (err) {
      if (gen !== snapshot.generation || err?.name === 'AbortError') return false;
      if (softTimer !== null) {
        clearTimeout(softTimer);
        softTimer = null;
      }
      snapshot.state = CHM_FSM_STATES.ERROR_TOPIC;
      snapshot.error = err?.message || 'CHM 页面读取失败';
      emit();
      return false;
    }
  }

  function retry() {
    if (snapshot.state === CHM_FSM_STATES.ERROR_META || !snapshot.flatTopics.length) {
      return openFile(snapshot.filePath);
    }
    return selectTopic(snapshot.currentTopic || snapshot.flatTopics[0], { forceHardLoading: true });
  }

  return {
    getSnapshot: () => ({ ...snapshot }),
    openFile,
    selectTopic,
    retry,
    reset,
    dispose: clearTimersAndAbort,
  };
}
