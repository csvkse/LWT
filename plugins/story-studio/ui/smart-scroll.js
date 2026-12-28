// SmartScrollFSM: 4-state finite state machine for streaming chat containers.
// States: FOLLOWING | PROGRAMMATIC_SCROLL | USER_TOUCHING | USER_DETACHED

export const ScrollState = Object.freeze({
  FOLLOWING: 'FOLLOWING',
  PROGRAMMATIC_SCROLL: 'PROGRAMMATIC_SCROLL',
  USER_TOUCHING: 'USER_TOUCHING',
  USER_DETACHED: 'USER_DETACHED',
});

export class SmartScrollFSM {
  constructor(container, { bottomThreshold = 28, onStateChange = null } = {}) {
    this.container = container;
    this.bottomThreshold = bottomThreshold;
    this.onStateChange = onStateChange;
    this.state = ScrollState.FOLLOWING;
    this.lastScrollTop = container ? container.scrollTop : 0;
    this._rafUnlock = 0;

    if (!container) return;

    this._onTouchStart = () => {
      this._setState(ScrollState.USER_TOUCHING);
    };
    this._onTouchEnd = () => {
      if (this.state !== ScrollState.USER_TOUCHING) return;
      this._setState(this.isNearBottom() ? ScrollState.FOLLOWING : ScrollState.USER_DETACHED);
    };
    this._onWheel = (e) => {
      if (e.deltaY < 0 && this.state !== ScrollState.USER_DETACHED) {
        this._setState(ScrollState.USER_DETACHED);
      }
    };
    this._onScroll = () => {
      if (!this.container) return;
      const cur = this.container.scrollTop;
      if (this.state === ScrollState.PROGRAMMATIC_SCROLL) {
        this.lastScrollTop = cur;
        return;
      }
      if (this.state === ScrollState.USER_TOUCHING) {
        this.lastScrollTop = cur;
        return;
      }
      if (cur < this.lastScrollTop - 4) {
        this._setState(ScrollState.USER_DETACHED);
      } else if (this.isNearBottom()) {
        this._setState(ScrollState.FOLLOWING);
      }
      this.lastScrollTop = cur;
    };

    container.addEventListener('touchstart', this._onTouchStart, { passive: true });
    container.addEventListener('touchend', this._onTouchEnd, { passive: true });
    container.addEventListener('touchcancel', this._onTouchEnd, { passive: true });
    container.addEventListener('wheel', this._onWheel, { passive: true });
    container.addEventListener('scroll', this._onScroll, { passive: true });
  }

  _setState(next) {
    if (this.state === next) return;
    this.state = next;
    this.onStateChange?.(next);
  }

  isNearBottom() {
    if (!this.container) return true;
    const dist = this.container.scrollHeight - this.container.scrollTop - this.container.clientHeight;
    return dist <= this.bottomThreshold;
  }

  isDetached() {
    return this.state === ScrollState.USER_DETACHED || this.state === ScrollState.USER_TOUCHING;
  }

  getScrollTop() {
    return this.container ? this.container.scrollTop : 0;
  }

  // Follow new streamed content only when in FOLLOWING state.
  follow() {
    if (!this.container || this.state !== ScrollState.FOLLOWING) return false;
    this._scrollToBottomLocked();
    return true;
  }

  // Explicit user action (e.g. clicking "Jump to latest" or sending a new message).
  resumeFollow() {
    if (!this.container) return;
    this._setState(ScrollState.FOLLOWING);
    this._scrollToBottomLocked();
  }

  _scrollToBottomLocked() {
    this.state = ScrollState.PROGRAMMATIC_SCROLL;
    this.container.scrollTop = this.container.scrollHeight;
    this.lastScrollTop = this.container.scrollTop;
    if (this._rafUnlock) cancelAnimationFrame(this._rafUnlock);
    this._rafUnlock = requestAnimationFrame(() => {
      this._rafUnlock = 0;
      if (this.state === ScrollState.PROGRAMMATIC_SCROLL) {
        this.state = ScrollState.FOLLOWING;
      }
    });
  }

  detach() {
    if (this._rafUnlock) cancelAnimationFrame(this._rafUnlock);
    if (!this.container) return;
    this.container.removeEventListener('touchstart', this._onTouchStart);
    this.container.removeEventListener('touchend', this._onTouchEnd);
    this.container.removeEventListener('touchcancel', this._onTouchEnd);
    this.container.removeEventListener('wheel', this._onWheel);
    this.container.removeEventListener('scroll', this._onScroll);
    this.container = null;
  }
}
