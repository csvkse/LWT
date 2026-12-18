'use strict';

/**
 * Control-lock state machine for the remote browser.
 *
 * States:
 *   IDLE  - nobody holds control
 *   AGENT - an agent owns the browser; humans observe read-only
 *   HUMAN - a human took over; agent write operations are rejected with 423
 *
 * @module remote-browser/control-lock
 */

const LOCKED_ERROR = '423 Locked: Human takeover active';

const READ_ONLY_METHODS = new Set([
  'Browser.getVersion',
  'Browser.getBrowserCommandLine',
  'Browser.getHistograms',
  'Browser.getWindowForTarget',
  'Browser.getWindowBounds',
  'Target.getTargets',
  'Target.getTargetInfo',
  'Target.getBrowserContexts',
  'Target.attachToTarget',
  'Target.detachFromTarget',
  'DOM.getDocument',
  'DOM.describeNode',
  'DOM.getOuterHTML',
  'DOM.getBoxModel',
  'DOM.getContentQuads',
  'DOM.querySelector',
  'DOM.querySelectorAll',
  'DOM.resolveNode',
  'DOM.requestChildNodes',
  'DOM.enable',
  'DOM.disable',
  'Accessibility.getFullAXTree',
  'Accessibility.getPartialAXTree',
  'Accessibility.getRootAXNode',
  'Accessibility.enable',
  'Accessibility.disable',
  'Page.captureScreenshot',
  'Page.getFrameTree',
  'Page.getResourceTree',
  'Page.getResourceContent',
  'Page.getNavigationHistory',
  'Page.getLayoutMetrics',
  'Page.getAppManifest',
  'Page.enable',
  'Page.disable',
  'Network.enable',
  'Network.disable',
  'Network.getResponseBody',
  'Network.getRequestPostData',
  'Network.getAllCookies',
  'Network.getCookies',
  'Runtime.enable',
  'Runtime.disable',
  'Runtime.getProperties',
  'Runtime.getHeapUsage',
  'Log.enable',
  'Log.disable',
  'Console.enable',
  'Console.disable',
  'CSS.enable',
  'CSS.disable',
  'CSS.getComputedStyleForNode',
  'CSS.getMatchedStylesForNode'
]);

const WRITE_METHODS = new Set([
  'Page.navigate',
  'Page.reload',
  'Page.close',
  'Page.navigateToHistoryEntry',
  'Page.bringToFront',
  'Runtime.evaluate',
  'Runtime.callFunctionOn',
  'Target.createTarget',
  'Target.closeTarget',
  'Target.activateTarget',
  'Target.createBrowserContext',
  'Target.disposeBrowserContext',
  'Network.setCookie',
  'Network.deleteCookies',
  'Network.setBlockedURLs',
  'Network.setCacheDisabled',
  'DOM.setAttributeValue',
  'DOM.removeAttribute',
  'DOM.focus',
  'DOM.setFileInputFiles',
  'DOM.removeNode'
]);

const WRITE_PREFIXES = ['Input.', 'Emulation.'];

/**
 * Classify a CDP method as mutating (write) or observational (read-only).
 *
 * @param {string} method
 * @returns {boolean}
 */
function isWriteCdpMethod(method) {
  if (typeof method !== 'string') return false;
  const name = method.trim();
  if (!name) return false;
  if (READ_ONLY_METHODS.has(name)) return false;
  if (WRITE_METHODS.has(name)) return true;
  if (WRITE_PREFIXES.some((prefix) => name.startsWith(prefix))) return true;

  const dot = name.lastIndexOf('.');
  const verb = dot === -1 ? name : name.slice(dot + 1);
  if (/^(get|capture|describe|query|list|enable|disable|is|has|read|fetch|resolve)/i.test(verb)) {
    return false;
  }
  return true;
}

class ControlLock {
  constructor(initialState = 'IDLE', owner = null) {
    const now = new Date().toISOString();
    this.state = ['IDLE', 'AGENT', 'HUMAN'].includes(initialState) ? initialState : 'IDLE';
    this.owner = owner;
    this.since = now;
    this.updatedAt = now;
  }

  describe() {
    return {
      state: this.state,
      owner: this.owner,
      since: this.since,
      updatedAt: this.updatedAt,
      viewOnlyForHuman: this.state === 'AGENT',
      agentWriteBlocked: this.state === 'HUMAN'
    };
  }

  _transition(nextState, owner) {
    const now = new Date().toISOString();
    if (this.state !== nextState) {
      this.state = nextState;
      this.since = now;
      this.owner = owner;
    } else if (owner !== undefined) {
      this.owner = owner;
    }
    this.updatedAt = now;
  }

  acquireAgent(owner = 'agent') {
    if (this.state === 'HUMAN') {
      return { ok: false, status: 423, error: LOCKED_ERROR };
    }
    this._transition('AGENT', owner);
    return { ok: true, lock: this.describe() };
  }

  takeoverHuman(owner = 'human') {
    this._transition('HUMAN', owner);
    return { ok: true, lock: this.describe() };
  }

  handback(targetState = 'IDLE') {
    const next = targetState === 'AGENT' ? 'AGENT' : 'IDLE';
    this._transition(next, next === 'AGENT' ? 'agent' : null);
    return { ok: true, lock: this.describe() };
  }

  checkAgentWrite(methodName) {
    if (this.state === 'HUMAN' && isWriteCdpMethod(methodName)) {
      return { allowed: false, status: 423, error: LOCKED_ERROR };
    }
    return { allowed: true };
  }
}

module.exports = {
  ControlLock,
  isWriteCdpMethod,
  LOCKED_ERROR
};
