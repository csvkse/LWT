(() => {
  'use strict';
  const html = document.documentElement;
  const root = document.querySelector('html.web-shell body > #root');
  if (!root || !navigator.maxTouchPoints || !window.matchMedia) return;
  const narrow = matchMedia('(max-width: 767px)');
  const viewport = document.querySelector('meta[name="viewport"]');
  const original = viewport?.content;
  let dispose, frame, observer;

  function reset() {
    dispose?.();
    dispose = null;
    html.classList.remove('lwt-mw-active', 'lwt-mw-degraded', 'lwt-mw-open', 'lwt-mw-right', 'lwt-mw-collapsed');
    html.style.removeProperty('--lwt-vvh');
    html.style.removeProperty('--lwt-top');
    if (viewport && viewport.content !== original) viewport.content = original;
  }

  function mount(left, page, right) {
    const controller = new AbortController();
    const on = (node, type, fn, options) =>
      node?.addEventListener(type, fn, { ...options, signal: controller.signal });
    const bar = document.createElement('div');
    bar.id = 'lwt-mw-bar';
    const collapseBtn = document.createElement('button');
    collapseBtn.type = 'button';
    collapseBtn.id = 'lwt-mw-collapse';
    const termKeys = document.createElement('div');
    termKeys.id = 'lwt-mw-term-keys';
    termKeys.hidden = true;
    const mask = document.createElement('div');
    mask.id = 'lwt-mw-mask';
    const oldId = left.id;
    const rightId = right?.id;
    const wasInert = page.inert;
    dispose = () => {
      controller.abort();
      bar.remove();
      collapseBtn.remove();
      termKeys.remove();
      mask.remove();
      page.inert = wasInert;
      if (!oldId) left.removeAttribute('id');
      if (right && !rightId) right.removeAttribute('id');
    };
    if (viewport && !original.includes('interactive-widget')) {
      viewport.content = original + ', interactive-widget=resizes-content';
    }
    html.classList.add('lwt-mw-active');
    function resize() {
      const vv = window.visualViewport;
      if (vv && vv.scale !== 1) return;
      html.style.setProperty('--lwt-vvh', (vv?.height || innerHeight) + 'px');
      html.style.setProperty('--lwt-top', (vv?.offsetTop || 0) + 'px');
    }
    resize();
    on(window.visualViewport, 'resize', resize);
    on(window.visualViewport, 'scroll', resize);
    on(window, 'resize', resize);

    function button(label, action, parent = bar) {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = label;
      on(b, 'click', action);
      parent.append(b);
      return b;
    }
    document.body.append(bar, collapseBtn, termKeys);
    root.append(mask);
    const ICONS = {
      menu: '<svg viewBox="0 0 18 18" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round"><path d="M3 5h12M3 9h12M3 13h12"/></svg>',
      panel: '<svg viewBox="0 0 18 18" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round"><rect x="2.5" y="3" width="13" height="12" rx="2"/><path d="M11.5 3v12"/></svg>',
      close: '<svg viewBox="0 0 18 18" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round"><path d="M4.5 4.5l9 9M13.5 4.5l-9 9"/></svg>',
      up: '<svg viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M2.5 7.5L6 4l3.5 3.5"/></svg>',
      down: '<svg viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M2.5 4.5L6 8l3.5-3.5"/></svg>'
    };
    const COLLAPSE_KEY = 'lwt_mw_collapsed';
    function setCollapsed(next) {
      html.classList.toggle('lwt-mw-collapsed', next);
      collapseBtn.setAttribute('aria-expanded', String(!next));
      collapseBtn.setAttribute('aria-label', next ? '展开快捷按钮' : '收起快捷按钮');
      collapseBtn.innerHTML = next ? ICONS.down : ICONS.up;
      try { sessionStorage.setItem(COLLAPSE_KEY, next ? '1' : '0'); } catch {}
    }
    let initialCollapsed = false;
    try { initialCollapsed = sessionStorage.getItem(COLLAPSE_KEY) === '1'; } catch {}
    setCollapsed(initialCollapsed);
    on(collapseBtn, 'click', () => setCollapsed(!html.classList.contains('lwt-mw-collapsed')));
    left.id ||= 'lwt-mw-navigation';
    const menu = button('', () => toggle(!html.classList.contains('lwt-mw-open')));
    menu.setAttribute('aria-controls', left.id);
    const tools = right && button('', () => toggle(false, !html.classList.contains('lwt-mw-right')));
    if (right) {
      right.id ||= 'lwt-mw-tools';
      tools.id = 'lwt-mw-tools-toggle';
      tools.setAttribute('aria-controls', right.id);
    }
    function toggle(open, showTools = false) {
      html.classList.toggle('lwt-mw-right', showTools);
      if (tools) {
        tools.setAttribute('aria-expanded', String(showTools));
        tools.setAttribute('aria-label', showTools ? '关闭右侧栏' : '打开右侧栏');
        tools.innerHTML = showTools ? ICONS.close : ICONS.panel;
      }
      html.classList.toggle('lwt-mw-open', open);
      mask.hidden = !open && !showTools;
      page.inert = open || showTools || wasInert;
      menu.setAttribute('aria-expanded', String(open));
      menu.setAttribute('aria-label', open ? '关闭导航' : '打开导航');
      menu.innerHTML = open ? ICONS.close : ICONS.menu;
    }
    toggle(false);
    on(mask, 'click', () => toggle(false));
    on(document, 'keydown', e => {
      if (!mask.hidden && e.key === 'Escape' && !e.defaultPrevented) toggle(false);
    });
    on(left, 'click', e => {
      const row = e.target.closest('[data-worktree-card-surface], [data-bot-sidebar-chat], a[href]');
      const control = e.target.closest('button, [aria-haspopup], input, select, textarea');
      if (row && (!control || control === row || !row.contains(control))) toggle(false);
    }, { capture: true });
    let start;
    on(left, 'touchstart', e => { start = e.touches.length === 1 && e.touches[0]; }, { passive: true });
    on(left, 'touchend', e => {
      const end = e.changedTouches[0];
      if (start && start.clientX - end.clientX > Math.max(60, 2 * Math.abs(start.clientY - end.clientY))) toggle(false);
      start = null;
    }, { passive: true });
    let rightStart;
    on(right, 'touchstart', e => { rightStart = e.touches.length === 1 && e.touches[0]; }, { passive: true });
    on(right, 'touchend', e => {
      const end = e.changedTouches[0];
      if (rightStart && end.clientX - rightStart.clientX > Math.max(60, 2 * Math.abs(end.clientY - rightStart.clientY))) toggle(false);
      rightStart = null;
    }, { passive: true });
    let edgeStart, edgeSide;
    on(page, 'touchstart', e => {
      edgeStart = null;
      edgeSide = null;
      if (e.touches.length !== 1 || !mask.hidden) return;
      if (e.target.closest?.('.xterm, pre, input, textarea, [contenteditable="true"]')) return;
      const t = e.touches[0];
      if (t.clientX <= 24) { edgeStart = t; edgeSide = 'left'; }
      else if (right && t.clientX >= innerWidth - 24) { edgeStart = t; edgeSide = 'right'; }
    }, { passive: true });
    on(page, 'touchend', e => {
      if (!edgeStart) return;
      const end = e.changedTouches[0];
      const dx = end.clientX - edgeStart.clientX;
      const dy = Math.abs(end.clientY - edgeStart.clientY);
      if (edgeSide === 'left' && dx > Math.max(50, 2 * dy)) toggle(true, false);
      else if (edgeSide === 'right' && -dx > Math.max(50, 2 * dy)) toggle(false, true);
      edgeStart = null;
      edgeSide = null;
    }, { passive: true });

    // Use xterm's focused input only. Never send shortcuts to the chat editor.
    const input = () => document.activeElement?.matches('.xterm textarea.xterm-helper-textarea')
      ? document.activeElement : null;
    const keys = [['Esc', 'Escape', 27], ['Tab', 'Tab', 9], ['Ctrl', 'Control', 17],
      ['←', 'ArrowLeft', 37], ['↑', 'ArrowUp', 38], ['↓', 'ArrowDown', 40], ['→', 'ArrowRight', 39]];
    function key(target, key, keyCode, ctrlKey) {
      for (const type of ['keydown', 'keyup']) {
        target.dispatchEvent(new KeyboardEvent(type, {
          key, code: key.length === 1 ? 'Key' + key.toUpperCase() : key,
          keyCode, which: keyCode, ctrlKey, bubbles: true, cancelable: true
        }));
      }
    }
    const buttons = keys.map(([label, name, code]) => {
      const b = button(label, () => {
        const target = input();
        if (!target) return;
        if (name === 'Control') ctrl.ariaPressed = String(ctrl.ariaPressed !== 'true');
        else {
          key(target, name, code, ctrl.ariaPressed === 'true');
          ctrl.ariaPressed = 'false';
        }
      }, termKeys);
      on(b, 'pointerdown', e => e.preventDefault());
      return b;
    });
    const ctrl = buttons[2];
    function focus() {
      ctrl.ariaPressed = 'false';
      const active = !!input();
      termKeys.hidden = !active;
      for (const b of buttons) b.hidden = !active;
    }
    focus();
    on(document, 'focusin', focus);
    on(document, 'focusout', focus);
    on(document, 'beforeinput', e => {
      if (ctrl.ariaPressed !== 'true' || !input() || !e.cancelable || e.isComposing ||
          e.inputType !== 'insertText' || !/^[a-z]$/i.test(e.data)) return;
      ctrl.ariaPressed = 'false';
      e.preventDefault();
      key(input(), e.data, e.data.toUpperCase().charCodeAt(0), true);
    }, { capture: true });
    on(document, 'keydown', e => {
      if (ctrl.ariaPressed !== 'true' || !input() || !/^[a-z]$/i.test(e.key)) return;
      ctrl.ariaPressed = 'false';
      e.preventDefault();
      e.stopPropagation();
      key(input(), e.key, e.key.toUpperCase().charCodeAt(0), true);
    }, { capture: true });
  }

  let lastLeft, lastPage, lastRight;
  function sync() {
    frame = 0;
    try {
      const left = root.querySelector('[data-app-left-column]');
      const page = root.querySelector('[data-app-page-column]');
      const right = root.querySelector('.app-layout [data-right-sidebar-open]');
      if (dispose && left === lastLeft && page === lastPage && right === lastRight) return;
      reset();
      if (!left || !page || left.contains(page) || page.contains(left)) {
        html.classList.add('lwt-mw-degraded');
        return;
      }
      lastLeft = left;
      lastPage = page;
      lastRight = right;
      mount(left, page, right);
    } catch (error) {
      observer?.disconnect();
      reset();
      console.debug('Orca mobile layout unavailable', error);
    }
  }
  function update() {
    observer?.disconnect();
    cancelAnimationFrame(frame);
    frame = 0;
    reset();
    if (!narrow.matches) return;
    observer = new MutationObserver(records => {
      if (frame) return;
      if (!dispose || !lastLeft.isConnected || !lastPage.isConnected ||
          (lastRight ? !lastRight.isConnected : records.some(record =>
            [...record.addedNodes].some(node => node.nodeType === 1 &&
              (node.matches('[data-right-sidebar-open]') || node.querySelector('[data-right-sidebar-open]')))))) {
        frame = requestAnimationFrame(sync);
      }
    });
    observer.observe(root, { childList: true, subtree: true });
    sync();
  }
  narrow.addEventListener('change', update);
  update();
})();
