import { ref } from 'vue';

/**
 * 视频播放器控制栏自动隐藏 / 锁屏解锁胶囊 / 瞬态反馈状态机。
 * 全部定时器集中管理，卸载时调用 cleanup() 即可无泄漏释放。
 */
export function useVideoPlayerAutoHide(options = {}) {
  const {
    isPlaying = () => false,
    isLocked = () => false,
    isMenuOpen = () => false,
    isScrubbing = () => false,
    hideDelayMs = 2500,
    unlockDelayMs = 2500,
    flashDurationMs = 650,
  } = options || {};

  const controlsVisible = ref(true);
  const unlockVisible = ref(false);
  const flashState = ref({ visible: false, icon: '', label: '' });

  let hideTimer = null;
  let unlockTimer = null;
  let flashTimer = null;
  let pinCount = 0;
  let lastRevealedAt = 0;

  const read = (fn) => (typeof fn === 'function' ? Boolean(fn()) : false);
  const clearTimer = (id) => {
    if (id !== null && id !== undefined) clearTimeout(id);
    return null;
  };
  const safeDelay = (value, fallback) => {
    const n = Number(value);
    return Number.isFinite(n) && n >= 0 ? n : fallback;
  };

  function canAutoHide() {
    return read(isPlaying) && !read(isLocked) && !read(isMenuOpen) && !read(isScrubbing) && pinCount === 0;
  }

  function scheduleHide(delayOverride) {
    hideTimer = clearTimer(hideTimer);
    if (!canAutoHide()) return;
    hideTimer = setTimeout(() => {
      hideTimer = null;
      if (canAutoHide()) controlsVisible.value = false;
    }, safeDelay(delayOverride !== undefined ? delayOverride : hideDelayMs, 2500));
  }

  function revealControls() {
    if (!controlsVisible.value) lastRevealedAt = Date.now();
    controlsVisible.value = true;
    hideTimer = clearTimer(hideTimer);
    if (!canAutoHide()) return;
    scheduleHide();
  }

  function isJustRevealed(windowMs = 280) {
    return lastRevealedAt > 0 && (Date.now() - lastRevealedAt) < windowMs;
  }

  function pinControls() {
    pinCount += 1;
    hideTimer = clearTimer(hideTimer);
    controlsVisible.value = true;
  }

  function releasePin() {
    if (pinCount === 0) return;
    pinCount -= 1;
    if (pinCount > 0) return;
    scheduleHide();
  }

  function revealUnlock() {
    unlockTimer = clearTimer(unlockTimer);
    if (!read(isLocked)) {
      unlockVisible.value = false;
      return;
    }
    unlockVisible.value = true;
    unlockTimer = setTimeout(() => {
      unlockTimer = null;
      unlockVisible.value = false;
    }, safeDelay(unlockDelayMs, 2500));
  }

  function hideUnlock() {
    unlockTimer = clearTimer(unlockTimer);
    unlockVisible.value = false;
  }

  function triggerFlash(icon, label) {
    flashTimer = clearTimer(flashTimer);
    flashState.value = { visible: true, icon: String(icon ?? ''), label: String(label ?? '') };
    flashTimer = setTimeout(() => {
      flashTimer = null;
      flashState.value = { ...flashState.value, visible: false };
    }, safeDelay(flashDurationMs, 650));
  }

  function cleanup() {
    hideTimer = clearTimer(hideTimer);
    unlockTimer = clearTimer(unlockTimer);
    flashTimer = clearTimer(flashTimer);
    pinCount = 0;
  }

  return {
    controlsVisible,
    unlockVisible,
    flashState,
    revealControls,
    isJustRevealed,
    scheduleHide,
    pinControls,
    releasePin,
    revealUnlock,
    hideUnlock,
    triggerFlash,
    cleanup,
  };
}
