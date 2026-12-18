'use strict';

/**
 * LWT Phase 2 local interactive preview prototype (standalone, reusable).
 *
 * Trusted shell: runs on the existing LWT origin (in the PoC this document is
 * supplied by a browser-only Playwright route override; no server change).
 * Untrusted preview: runs in a nested opaque sandbox iframe (sandbox="allow-scripts
 * allow-forms", no allow-same-origin) under a restrictive CSP meta. Fixture HTML
 * is parsed with DOMParser and reduced to a strict structural model; fixture CSS
 * is parsed with CSSStyleSheet and reduced to allowlisted declarations. Child
 * rendering only uses createElement/textContent. All interaction crosses a
 * frame-bound MessageChannel capability validated by the trusted broker.
 */

const SYNTHETIC_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAHgAAAAoCAIAAAC6iKlyAAAAcUlEQVR4nO3QQQ2AQBAEQYxgCf24gScGYC9patICJrVdNrJt9YG/DPTQHuj9OPV6oEG3Ag26FWjQrUCDbgUadCvQoFuBBt0KNOhWoEG3Ag26FWjQrUCDbgUadCvQoFuBBt0KNOhWoNdB26cDPTTQQ7sBaq/lTLS0JRgAAAAASUVORK5CYII=';

const PLUGIN_ASSET_PATH = '/api/Plugins/proxy-browser/Assets/index.html';

const FIXTURE = {
  pages: {
    overview: {
      title: '现场笔记概览',
      html: `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <title>现场笔记概览</title>
  <link rel="stylesheet" href="https://example.invalid/lwt-poc-link.css">
  <base href="https://example.invalid/">
  <style>
    body { margin: 0; font-family: "Segoe UI", sans-serif; background: #f4f7fb; color: #0f172a; }
    .hero { padding: 22px 24px 18px; background: #1d4ed8; color: #ffffff; }
    .eyebrow { margin: 0; font-size: 11px; font-weight: 700; letter-spacing: 1.2px; color: #bfdbfe; text-transform: uppercase; }
    .hero-title { margin: 6px 0 6px; font-size: 26px; line-height: 1.15; font-weight: 700; }
    .lede { margin: 0; max-width: 640px; font-size: 14px; line-height: 1.55; color: #e0ecff; }
    .badge-row { margin-top: 12px; display: flex; align-items: center; gap: 10px; }
    .badge-row img { width: 120px; height: 40px; border-radius: 5px; border: 1px solid #93c5fd; background: #1e40af; }
    .badge-caption { font-size: 11px; color: #dbeafe; }
    .content { padding: 16px; }
    .card { margin: 0 0 14px; padding: 16px 18px; background: #ffffff; border: 1px solid #dbe4f0; border-radius: 12px; box-shadow: 0 2px 8px rgba(15, 23, 42, 0.05); }
    .card h2 { margin: 0 0 8px; font-size: 17px; color: #0f172a; }
    .card p { margin: 0 0 8px; font-size: 13px; line-height: 1.55; }
    .card ul { margin: 6px 0 12px; padding-left: 20px; font-size: 13px; line-height: 1.6; }
    table { width: 100%; border-collapse: collapse; font-size: 12px; }
    th, td { padding: 7px 8px; border-bottom: 1px solid #e2e8f0; text-align: left; }
    th { color: #475569; background: #f8fafc; font-weight: 600; }
    .muted { color: #64748b; }
    .nav-link { display: inline-block; margin-top: 2px; padding: 8px 12px; border-radius: 8px; background: #eff6ff; color: #1d4ed8; font-size: 13px; font-weight: 600; text-decoration: none; cursor: pointer; border: 1px solid #bfdbfe; }
    .blocked-link { color: #94a3b8; font-size: 12px; text-decoration: line-through; }
    .blocked-resource { display: inline-block; padding: 3px 8px; border-radius: 6px; background: #fef2f2; color: #b91c1c; border: 1px solid #fecaca; font-size: 11px; }
    .footer-note { margin: 0 16px 16px; font-size: 11px; color: #64748b; line-height: 1.5; }
    @import url("https://example.invalid/lwt-poc-style.css");
    .evil { background-image: url("https://example.invalid/lwt-poc-bg.png"); color: red; }
  </style>
</head>
<body>
  <header class="hero">
    <p class="eyebrow">SYNTHETIC FIXTURE · PHASE 2 PREVIEW</p>
    <h1 class="hero-title">现场笔记概览</h1>
    <p class="lede">受控只读合成页面：用于验证结构白名单、样式/图片加载与显式 broker 交互。</p>
    <div class="badge-row">
      <img data-resource="badge" alt="合成徽标" width="120" height="40">
      <span class="badge-caption">图片经 broker 授权后以合成 PNG 加载</span>
    </div>
  </header>
  <main class="content">
    <section class="card">
      <h2>受控结构示例</h2>
      <p>正文、列表与表格都经过严格结构白名单；原站脚本、内联处理器与外部资源在解析阶段移除。</p>
      <ul>
        <li>不透明 sandbox，无 allow-same-origin</li>
        <li>默认拒绝网络与导航，仅 broker 显式动作</li>
        <li>消息经 MessageChannel 帧绑定能力通道</li>
      </ul>
      <table>
        <thead><tr><th>能力</th><th>预览策略</th></tr></thead>
        <tbody>
          <tr><td>样式</td><td>CSS 解析后仅保留白名单声明</td></tr>
          <tr><td>图片</td><td>仅允许夹具资源 ID，经 broker 发放</td></tr>
          <tr><td>表单</td><td>仅合成数据，结果由 broker 生成</td></tr>
        </tbody>
      </table>
    </section>
    <section class="card">
      <h2>页面导航</h2>
      <p class="muted">链接只携带页面 ID，不携带 URL；点击后由可信外壳返回下一份已清洗模型。</p>
      <a class="nav-link" href="page:details">查看详情与合成表单 →</a>
      <p><a href="https://example.invalid/lwt-poc-away" target="_blank">外部链接（解析时拒绝）</a></p>
      <p><img src="https://example.invalid/lwt-poc-tracker.png" alt="tracker" onerror="window.__lwtPocFixtureImageHandler = true"></p>
    </section>
    <p class="footer-note">被移除/拒绝的测试语料：脚本、iframe、内联事件、style 属性、外部样式与图片、外部样式导入、CSS 资源地址。全部为良性本地夹具。</p>
    <script src="https://example.invalid/lwt-poc-script.js">window.__lwtPocFixtureScriptRan = true;</script>
    <iframe src="https://example.invalid/lwt-poc-frame"></iframe>
    <div onclick="window.__lwtPocInlineHandler = 1" style="background: url(https://example.invalid/lwt-poc-inline.png)">内联状态</div>
  </main>
</body>
</html>`
    },
    details: {
      title: '详情与合成表单',
      html: `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <title>详情与合成表单</title>
  <style>
    body { margin: 0; font-family: "Segoe UI", sans-serif; background: #f4f7fb; color: #0f172a; }
    .hero { padding: 18px 24px 16px; background: #0f766e; color: #ffffff; }
    .eyebrow { margin: 0; font-size: 11px; font-weight: 700; letter-spacing: 1.2px; color: #ccfbf1; text-transform: uppercase; }
    .hero-title { margin: 6px 0 4px; font-size: 24px; line-height: 1.15; font-weight: 700; }
    .lede { margin: 0; max-width: 640px; font-size: 13px; line-height: 1.5; color: #d1fae5; }
    .content { padding: 16px; }
    .card { margin: 0 0 14px; padding: 16px 18px; background: #ffffff; border: 1px solid #dbe4f0; border-radius: 12px; box-shadow: 0 2px 8px rgba(15, 23, 42, 0.05); }
    .card h2 { margin: 0 0 8px; font-size: 17px; }
    .card p { margin: 0 0 10px; font-size: 13px; line-height: 1.55; }
    .muted { color: #64748b; }
    .back-link { display: inline-block; padding: 7px 11px; border-radius: 8px; background: #ecfdf5; color: #0f766e; font-size: 13px; font-weight: 600; text-decoration: none; cursor: pointer; border: 1px solid #99f6e4; }
    form { display: grid; gap: 8px; margin-top: 8px; }
    label { font-size: 12px; font-weight: 600; color: #334155; margin-top: 2px; }
    input, textarea { width: 100%; box-sizing: border-box; padding: 8px 10px; border: 1px solid #cbd5e1; border-radius: 8px; font-family: inherit; font-size: 13px; color: #0f172a; background: #ffffff; }
    textarea { min-height: 58px; resize: vertical; }
    button { margin-top: 6px; padding: 9px 14px; border: 0; border-radius: 8px; background: #0f766e; color: #ffffff; font-family: inherit; font-size: 13px; font-weight: 600; cursor: pointer; }
    button:hover { background: #115e59; }
    output { display: block; margin-top: 10px; padding: 10px 12px; min-height: 20px; border-radius: 8px; background: #f0fdfa; border: 1px solid #99f6e4; color: #134e4a; font-size: 12px; line-height: 1.55; white-space: pre-line; }
    output:empty { display: none; }
    .blocked-note { margin: 0 16px 16px; font-size: 11px; color: #64748b; }
  </style>
</head>
<body>
  <header class="hero">
    <p class="eyebrow">SYNTHETIC FIXTURE · DETAILS</p>
    <h1 class="hero-title">详情与合成表单</h1>
    <p class="lede">输入仅经 broker 校验并生成合成回执，不写入 LWT 服务器。</p>
  </header>
  <main class="content">
    <section class="card">
      <a class="back-link" href="page:overview">← 返回概览页</a>
    </section>
    <section class="card">
      <h2>安全预览表单</h2>
      <p class="muted">表单 action 已被剥离；提交由受控脚本转为 broker 动作。</p>
      <form data-form="contact" action="https://example.invalid/lwt-poc-form" method="post" target="_blank">
        <label for="f-name">称呼</label>
        <input id="f-name" name="name" type="text" placeholder="例如 Lin" maxlength="40" required>
        <label for="f-email">邮箱</label>
        <input id="f-email" name="email" type="email" placeholder="name@example.com" maxlength="60" required>
        <label for="f-message">留言</label>
        <textarea id="f-message" name="message" rows="2" maxlength="120" placeholder="合成的留言内容"></textarea>
        <button type="submit">提交到合成 broker</button>
        <output data-result="contact" aria-live="polite"></output>
      </form>
    </section>
  </main>
  <p class="blocked-note">外部链接、外部样式、脚本与未授权资源在解析阶段移除；任何未知动作/消息由 broker 拒绝。</p>
  <script>window.__lwtPocDetailsScriptRan = true;</script>
</body>
</html>`
    }
  },
  forms: {
    contact: {
      fields: {
        name: { label: '称呼', type: 'text', max: 40, required: true },
        email: { label: '邮箱', type: 'email', max: 60, required: true },
        message: { label: '留言', type: 'textarea', max: 120, required: false }
      }
    }
  },
  resources: {
    badge: { mime: 'image/png', base64: SYNTHETIC_PNG_BASE64, width: 120, height: 40, label: '合成徽标' }
  }
};

const ALLOWLIST = {
  tags: [
    'main', 'header', 'section', 'article', 'h1', 'h2', 'h3', 'p', 'ul', 'ol', 'li',
    'table', 'thead', 'tbody', 'tr', 'th', 'td', 'strong', 'em', 'code', 'pre',
    'blockquote', 'div', 'span', 'a', 'form', 'label', 'input', 'textarea', 'button',
    'img', 'output'
  ],
  cssProperties: [
    'display', 'flex-direction', 'flex-wrap', 'row-gap', 'column-gap', 'align-items', 'justify-content',
    'color', 'background', 'background-color', 'font-family', 'font-size', 'font-weight',
    'line-height', 'letter-spacing', 'margin', 'margin-top', 'margin-right', 'margin-bottom',
    'margin-left', 'padding', 'padding-top', 'padding-right', 'padding-bottom', 'padding-left',
    'border', 'border-top', 'border-right', 'border-bottom', 'border-left', 'border-radius',
    'border-top-width', 'border-right-width', 'border-bottom-width', 'border-left-width',
    'border-top-style', 'border-right-style', 'border-bottom-style', 'border-left-style',
    'border-top-color', 'border-right-color', 'border-bottom-color', 'border-left-color',
    'border-top-left-radius', 'border-top-right-radius', 'border-bottom-left-radius', 'border-bottom-right-radius',
    'width', 'max-width', 'min-width', 'height', 'min-height', 'max-height', 'text-align',
    'text-decoration', 'text-decoration-line', 'text-transform', 'white-space', 'list-style', 'list-style-type',
    'cursor', 'overflow', 'overflow-x', 'overflow-y', 'overflow-wrap', 'word-break', 'box-sizing', 'box-shadow',
    'vertical-align', 'border-collapse', 'border-spacing', 'table-layout'
  ]
};

/**
 * Trusted shell runtime. Serialized into the browser-only PoC document.
 * It holds no LWT credentials and never forwards any parent token to the child.
 */
function shellRuntime(config) {
  'use strict';

  const FIXTURE = config.fixture;
  const MAX = {
    nodes: 300, depth: 14, textNode: 1500, totalText: 9000, title: 80,
    cssText: 12000, modelJson: 16000, messageJson: 2048, diagnosticsJson: 6000,
    base64: 2000, actionId: 32, actionName: 32, payloadKeys: 8, formValue: 500,
    formTotal: 600, label: 60, placeholder: 80, imageDim: 400
  };
  const SAFE_ID = /^[a-z][a-z0-9-]{0,31}$/;
  const SAFE_PAGE = /^[a-z0-9][a-z0-9-]{0,31}$/;
  const SAFE_RESOURCE = /^[a-z][a-z0-9-]{0,31}$/;
  const SAFE_ACTION_ID = /^[a-z0-9][a-z0-9-]{0,31}$/;
  const SAFE_ACTION = /^[a-z][a-z0-9-]{0,31}$/;
  const SAFE_CLASS = /^[A-Za-z][A-Za-z0-9_-]{0,31}(?:\s+[A-Za-z][A-Za-z0-9_-]{0,31}){0,3}$/;
  const SAFE_ELEMENT_ID = /^[a-z][a-z0-9-]{0,31}$/;
  const SAFE_FIELD = /^[a-z][a-z0-9-]{0,31}$/;
  const SAFE_TEXT_VALUE = /^[A-Za-z0-9一-鿿 .,_:;!?@()\-\n]{0,500}$/;
  const SAFE_BASE64 = /^[A-Za-z0-9+/=]{1,2000}$/;

  const ALLOWED_TAGS = new Set([
    'main', 'header', 'section', 'article', 'h1', 'h2', 'h3', 'p', 'ul', 'ol', 'li',
    'table', 'thead', 'tbody', 'tr', 'th', 'td', 'strong', 'em', 'code', 'pre',
    'blockquote', 'div', 'span', 'a', 'form', 'label', 'input', 'textarea', 'button',
    'img', 'output'
  ]);
  const DROP_TAGS = new Set([
    'script', 'style', 'iframe', 'object', 'embed', 'link', 'meta', 'base', 'svg', 'math',
    'template', 'noscript', 'video', 'audio', 'canvas', 'source', 'track', 'picture',
    'frame', 'frameset', 'applet', 'marquee', 'select', 'option', 'optgroup', 'fieldset',
    'legend', 'datalist', 'meter', 'progress', 'details', 'summary', 'dialog', 'slot'
  ]);
  const UNSAFE_ELEMENT_TAGS = new Set([
    'iframe', 'object', 'embed', 'link', 'base', 'svg', 'math', 'template', 'noscript',
    'video', 'audio', 'canvas', 'source', 'track', 'picture', 'frame', 'frameset', 'applet'
  ]);
  const ALLOWED_CSS_PROPS = new Set([
    'display', 'flex-direction', 'flex-wrap', 'row-gap', 'column-gap', 'align-items', 'justify-content',
    'color', 'background', 'background-color', 'font-family', 'font-size', 'font-weight',
    'line-height', 'letter-spacing', 'margin', 'margin-top', 'margin-right', 'margin-bottom',
    'margin-left', 'padding', 'padding-top', 'padding-right', 'padding-bottom', 'padding-left',
    'border', 'border-top', 'border-right', 'border-bottom', 'border-left', 'border-radius',
    'border-top-width', 'border-right-width', 'border-bottom-width', 'border-left-width',
    'border-top-style', 'border-right-style', 'border-bottom-style', 'border-left-style',
    'border-top-color', 'border-right-color', 'border-bottom-color', 'border-left-color',
    'border-top-left-radius', 'border-top-right-radius', 'border-bottom-left-radius', 'border-bottom-right-radius',
    'width', 'max-width', 'min-width', 'height', 'min-height', 'max-height', 'text-align',
    'text-decoration', 'text-decoration-line', 'text-transform', 'white-space', 'list-style', 'list-style-type',
    'cursor', 'overflow', 'overflow-x', 'overflow-y', 'overflow-wrap', 'word-break', 'box-sizing', 'box-shadow',
    'vertical-align', 'border-collapse', 'border-spacing', 'table-layout'
  ]);
  const ALLOWED_ATTRS = {
    '*': new Set(['class', 'id']),
    a: new Set(['href']),
    img: new Set(['data-resource', 'alt', 'width', 'height']),
    form: new Set(['data-form']),
    label: new Set(['for']),
    input: new Set(['type', 'name', 'placeholder', 'maxlength', 'required']),
    textarea: new Set(['name', 'placeholder', 'maxlength', 'rows']),
    button: new Set(['type']),
    output: new Set(['data-result'])
  };
  const EXTERNAL_ATTRS = new Set(['src', 'srcset', 'action', 'formaction', 'poster', 'data', 'srcdoc', 'ping', 'target', 'method']);

  const CLOSE_SCRIPT = '<' + '/script>';
  const CHILD_SANDBOX = 'allow-scripts allow-forms';

  function randomNonce() {
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    let out = '';
    for (const b of bytes) out += b.toString(16).padStart(2, '0');
    return out;
  }
  function isPlainObject(value) {
    return !!value && Object.prototype.toString.call(value) === '[object Object]';
  }
  function safeJson(value) {
    try {
      const text = JSON.stringify(value);
      return typeof text === 'string' ? text : '';
    } catch (_) {
      return '';
    }
  }
  function clonePrimitive(value, maxLen) {
    if (typeof value === 'string') return value.slice(0, maxLen || 160);
    if (typeof value === 'number' || typeof value === 'boolean' || value === null) return value;
    return undefined;
  }
  function sanitizeBlockedUrlToPath() {
    return '[blocked]';
  }

  // ---------- Strict CSS sanitizer (real CSS parser) ----------
  function isSafeCssValue(value) {
    if (typeof value !== 'string') return false;
    const v = value.trim();
    if (!v || v.length > 120) return false;
    if (/[\\<>{};@]/.test(v)) return false;
    if (/url\s*\(|image-set\s*\(|image\s*\(|cross-fade\s*\(|element\s*\(|expression\s*\(|var\s*\(|env\s*\(|attr\s*\(|javascript\s*:/i.test(v)) return false;
    const withoutColorFunctions = v.replace(/\b(rgba?|hsla?)\([0-9.,%\s/]+\)/gi, '');
    if (/[()]/.test(withoutColorFunctions)) return false;
    return /^[A-Za-z0-9#.,%/\s'"+\-]*$/.test(withoutColorFunctions);
  }
  function sanitizeCss(raw) {
    const report = { importsRejected: 0, rulesAccepted: 0, rulesRejected: 0, declarationsRejected: 0, urlsRejected: 0, parseError: null };
    const source = typeof raw === 'string' ? raw.slice(0, MAX.cssText) : '';
    const imports = source.match(/@import\b/gi);
    report.importsRejected = imports ? imports.length : 0;
    let sheet;
    try {
      sheet = new CSSStyleSheet();
      sheet.replaceSync(source);
    } catch (_) {
      try {
        sheet = new CSSStyleSheet();
        sheet.replaceSync(source.replace(/@import[^;]*;?/gi, ''));
      } catch (err) {
        report.parseError = String(err && err.name || 'Error');
        return { css: '', report };
      }
    }
    let css = '';
    let rules;
    try { rules = Array.from(sheet.cssRules || []); } catch (_) { rules = []; }
    for (const rule of rules) {
      if (!(rule && typeof rule.selectorText === 'string' && rule.style)) {
        report.rulesRejected++;
        continue;
      }
      if (!/^[A-Za-z0-9#._\-\s,>+~]+$/.test(rule.selectorText)) {
        report.rulesRejected++;
        continue;
      }
      const declarations = [];
      for (let i = 0; i < rule.style.length; i++) {
        const prop = String(rule.style[i] || '').toLowerCase();
        const value = rule.style.getPropertyValue(prop);
        const priority = rule.style.getPropertyPriority(prop);
        if (!ALLOWED_CSS_PROPS.has(prop) || priority || !isSafeCssValue(value)) {
          report.declarationsRejected++;
          if (/url\s*\(|@import/i.test(String(value) || '') || /url\s*\(/i.test(prop)) report.urlsRejected++;
          continue;
        }
        declarations.push(prop + ': ' + value.trim());
      }
      if (declarations.length) {
        css += rule.selectorText + ' { ' + declarations.join('; ') + '; }\n';
        report.rulesAccepted++;
      } else {
        report.rulesRejected++;
      }
    }
    return { css, report };
  }

  // ---------- Strict HTML parser + structural allowlist ----------
  function parseFixturePage(pageId) {
    if (!Object.prototype.hasOwnProperty.call(FIXTURE.pages, pageId)) throw new Error('unknown_page');
    const def = FIXTURE.pages[pageId];
    const doc = new DOMParser().parseFromString(String(def.html || ''), 'text/html');
    const report = {
      pageId,
      elementsAccepted: 0,
      textNodes: 0,
      stylesFound: 0,
      rejected: {
        scripts: 0, unsafeElements: 0, unknownElements: 0, handlers: 0,
        externalResources: 0, externalLinks: 0, unsafeAttrs: 0, blockedImages: 0,
        css: null
      }
    };
    let nodeCount = 0;
    let totalText = 0;
    const cssParts = [];

    let title = '';
    const titleEl = doc.querySelector('title');
    if (titleEl) title = String(titleEl.textContent || '').replace(/\s+/g, ' ').trim().slice(0, MAX.title);
    if (!title) title = String(def.title || pageId).slice(0, MAX.title);

    function bump() {
      nodeCount++;
      if (nodeCount > MAX.nodes) throw new Error('node_limit');
    }
    function cleanText(value) {
      return String(value || '').replace(/\s+/g, ' ').trim();
    }
    function scanHead() {
      const head = doc.head;
      if (!head) return;
      for (const child of Array.from(head.childNodes)) {
        if (child.nodeType !== 1) continue;
        const tag = child.tagName.toLowerCase();
        if (tag === 'title') continue;
        if (tag === 'style') {
          cssParts.push(String(child.textContent || ''));
          report.stylesFound++;
        } else if (tag === 'script') {
          report.rejected.scripts++;
        } else if (UNSAFE_ELEMENT_TAGS.has(tag) || DROP_TAGS.has(tag)) {
          report.rejected.unsafeElements++;
        } else {
          report.rejected.unsafeElements++;
        }
      }
    }

    function scanAttrs(node, tag) {
      const out = {};
      const info = { pageId: null, formId: null, resourceId: null, blocked: false, formCtx: null };
      const allowForTag = ALLOWED_ATTRS[tag] || new Set();
      const allowGlobal = ALLOWED_ATTRS['*'];
      let blockedImage = false;
      for (const attr of Array.from(node.attributes)) {
        const name = String(attr.name || '').toLowerCase();
        const value = String(attr.value || '');
        if (name.startsWith('on')) {
          report.rejected.handlers++;
          continue;
        }
        if (name === 'style') {
          report.rejected.unsafeAttrs++;
          continue;
        }
        const allowed = allowGlobal.has(name) || allowForTag.has(name);
        if (!allowed) {
          if (EXTERNAL_ATTRS.has(name) || name === 'href') {
            if (tag === 'a' && name === 'href') {
              report.rejected.externalLinks++;
            } else if (name === 'src' || name === 'srcset' || name === 'action' || name === 'formaction') {
              report.rejected.externalResources++;
            } else {
              report.rejected.unsafeAttrs++;
            }
          } else {
            report.rejected.unsafeAttrs++;
          }
          continue;
        }
        if (name === 'class') {
          if (SAFE_CLASS.test(value)) out.class = value;
          else report.rejected.unsafeAttrs++;
        } else if (name === 'id') {
          if (SAFE_ELEMENT_ID.test(value)) out.id = value;
          else report.rejected.unsafeAttrs++;
        } else if (tag === 'a' && name === 'href') {
          const match = /^page:([a-z0-9-]{1,32})$/.exec(value);
          if (match && Object.prototype.hasOwnProperty.call(FIXTURE.pages, match[1])) {
            info.pageId = match[1];
          } else {
            report.rejected.externalLinks++;
            info.blocked = true;
          }
        } else if (tag === 'img' && name === 'data-resource') {
          if (SAFE_RESOURCE.test(value) && Object.prototype.hasOwnProperty.call(FIXTURE.resources, value)) {
            info.resourceId = value;
          } else {
            report.rejected.externalResources++;
            blockedImage = true;
          }
        } else if (tag === 'img' && name === 'alt') {
          out.alt = value.slice(0, MAX.placeholder);
        } else if (tag === 'img' && (name === 'width' || name === 'height')) {
          const n = Number(value);
          if (Number.isInteger(n) && n >= 1 && n <= MAX.imageDim) out[name] = n;
          else report.rejected.unsafeAttrs++;
        } else if (tag === 'form' && name === 'data-form') {
          if (Object.prototype.hasOwnProperty.call(FIXTURE.forms, value)) info.formId = value;
          else info.blocked = true;
        } else if (tag === 'label' && name === 'for') {
          if (SAFE_ELEMENT_ID.test(value)) out.for = value;
          else report.rejected.unsafeAttrs++;
        } else if (tag === 'input' && name === 'type') {
          if (value === 'text' || value === 'email') out.type = value;
          else { info.blocked = true; report.rejected.unsafeAttrs++; }
        } else if ((tag === 'input' || tag === 'textarea') && name === 'name') {
          if (SAFE_FIELD.test(value)) out.name = value;
          else { info.blocked = true; report.rejected.unsafeAttrs++; }
        } else if ((tag === 'input' || tag === 'textarea') && name === 'placeholder') {
          out.placeholder = value.replace(/[\u0000-\u001f]/g, ' ').slice(0, MAX.placeholder);
        } else if ((tag === 'input' || tag === 'textarea') && name === 'maxlength') {
          const n = Number(value);
          if (Number.isInteger(n) && n >= 1 && n <= MAX.formValue) out.maxlength = n;
          else report.rejected.unsafeAttrs++;
        } else if (tag === 'input' && name === 'required') {
          out.required = true;
        } else if (tag === 'textarea' && name === 'rows') {
          const n = Number(value);
          if (Number.isInteger(n) && n >= 1 && n <= 6) out.rows = n;
          else report.rejected.unsafeAttrs++;
        } else if (tag === 'button' && name === 'type') {
          if (value === 'submit') out.type = 'submit';
          else report.rejected.unsafeAttrs++;
        } else if (tag === 'output' && name === 'data-result') {
          if (SAFE_FIELD.test(value)) out.resultFor = value;
          else report.rejected.unsafeAttrs++;
        }
      }
      if (blockedImage) info.blocked = true;
      return { attrs: out, info };
    }

    function sanitizeNode(node, ctx, depth) {
      if (depth > MAX.depth) throw new Error('depth_limit');
      if (node.nodeType === 3) {
        const text = cleanText(node.nodeValue);
        if (!text) return null;
        if (text.length > MAX.textNode) throw new Error('text_limit');
        totalText += text.length;
        if (totalText > MAX.totalText) throw new Error('text_limit');
        report.textNodes++;
        return { t: 'text', text };
      }
      if (node.nodeType !== 1) return null;
      bump();
      const tag = String(node.tagName || '').toLowerCase();
      if (tag === 'script') { report.rejected.scripts++; return null; }
      if (tag === 'style') {
        cssParts.push(String(node.textContent || ''));
        report.stylesFound++;
        return null;
      }
      if (DROP_TAGS.has(tag)) {
        if (UNSAFE_ELEMENT_TAGS.has(tag)) report.rejected.unsafeElements++;
        else report.rejected.unknownElements++;
        return null;
      }
      if (!ALLOWED_TAGS.has(tag)) {
        report.rejected.unknownElements++;
        return null;
      }
      const scanned = scanAttrs(node, tag);
      const attrs = scanned.attrs;
      const info = scanned.info;

      if (tag === 'form') {
        if (!info.formId) { report.rejected.unsafeElements++; return null; }
        const schema = FIXTURE.forms[info.formId];
        const children = [];
        for (const child of Array.from(node.childNodes)) {
          const n = sanitizeNode(child, { formId: info.formId, fields: schema.fields }, depth + 1);
          if (n) children.push(n);
        }
        report.elementsAccepted++;
        return { t: 'form', formId: info.formId, attrs, children };
      }

      if (tag === 'input' || tag === 'textarea' || tag === 'output') {
        if (!ctx || !ctx.formId) { report.rejected.unsafeElements++; return null; }
        if (tag === 'output') {
          if (attrs.resultFor !== ctx.formId) { report.rejected.unsafeElements++; return null; }
          const resultFor = attrs.resultFor;
          delete attrs.resultFor;
          report.elementsAccepted++;
          return { t: 'el', tag: 'output', attrs: { 'data-result': resultFor }, children: [] };
        }
        const fieldName = attrs.name;
        if (!fieldName || !Object.prototype.hasOwnProperty.call(ctx.fields, fieldName)) {
          report.rejected.unsafeElements++;
          return null;
        }
        const field = ctx.fields[fieldName];
        if (tag === 'input' && attrs.type !== field.type) { report.rejected.unsafeElements++; return null; }
        if (tag === 'textarea' && field.type !== 'textarea') { report.rejected.unsafeElements++; return null; }
        if (attrs.maxlength !== undefined) attrs.maxlength = Math.min(attrs.maxlength, field.max);
        else attrs.maxlength = field.max;
        if (field.required) attrs.required = true;
        report.elementsAccepted++;
        return { t: 'el', tag, attrs, children: [] };
      }

      if (tag === 'button') {
        if (!ctx || !ctx.formId || attrs.type !== 'submit') { report.rejected.unsafeElements++; return null; }
        report.elementsAccepted++;
        return { t: 'el', tag: 'button', attrs: { type: 'submit' }, children: [] };
      }

      if (tag === 'img') {
        if (!info.resourceId) {
          report.rejected.blockedImages++;
          return { t: 'el', tag: 'span', attrs: { class: 'blocked-resource' }, children: [{ t: 'text', text: '[已阻止未授权图片资源]' }] };
        }
        const res = FIXTURE.resources[info.resourceId];
        attrs.resourceId = info.resourceId;
        if (!attrs.alt) attrs.alt = res.label || '合成图片';
        report.elementsAccepted++;
        return { t: 'img', attrs, children: [] };
      }

      if (tag === 'a') {
        const children = [];
        for (const child of Array.from(node.childNodes)) {
          const n = sanitizeNode(child, ctx, depth + 1);
          if (n) children.push(n);
        }
        report.elementsAccepted++;
        if (info.pageId) {
          return { t: 'a', pageId: info.pageId, attrs, children };
        }
        attrs.class = [attrs.class, 'blocked-link'].filter(Boolean).join(' ').slice(0, 80);
        return { t: 'el', tag: 'span', attrs, children };
      }

      const children = [];
      for (const child of Array.from(node.childNodes)) {
        const n = sanitizeNode(child, ctx, depth + 1);
        if (n) children.push(n);
      }
      report.elementsAccepted++;
      return { t: 'el', tag, attrs, children };
    }

    scanHead();
    const nodes = [];
    if (doc.body) {
      for (const child of Array.from(doc.body.childNodes)) {
        const n = sanitizeNode(child, null, 0);
        if (n) nodes.push(n);
      }
    }
    const cssResult = sanitizeCss(cssParts.join('\n'));
    report.rejected.css = cssResult.report;
    return { pageId, title, css: cssResult.css, nodes, report };
  }

  // ---------- Trusted shell state / UI ----------
  const shell = {
    state: 'booting',
    iframe: null,
    port: null,
    channel: null,
    bound: false,
    childReady: false,
    currentPage: null,
    parserReport: null,
    cssReport: null,
    modelSafe: null,
    lastModelSummary: null,
    lastSubmission: null,
    lastAction: null,
    lastError: null,
    childDiagnostics: null,
    formSequence: 0,
    counters: {
      messages: 0,
      actionsAllowed: 0,
      actionsRejected: 0,
      resourcesAllowed: 0,
      resourcesRejected: 0,
      formsAccepted: 0,
      formsRejected: 0,
      unknownMessages: 0,
      invalidMessages: 0,
      oversized: 0
    },
    cleanup: { destroyed: false, portClosed: false, iframeRemoved: false },
    handshake: { windowMessages: 0, readyOrigin: null, portTransferred: false, frameBound: false }
  };

  const el = {
    host: document.getElementById('preview-host'),
    phase: document.getElementById('diag-phase'),
    parser: document.getElementById('diag-parser'),
    broker: document.getElementById('diag-broker'),
    child: document.getElementById('diag-child'),
    label: document.getElementById('preview-label')
  };

  function updateUi() {
    if (el.phase) el.phase.textContent = 'state=' + shell.state + ' | page=' + (shell.currentPage || '-') + ' | childReady=' + shell.childReady + ' | bound=' + shell.bound;
    if (el.parser) el.parser.textContent = safeJson({ parser: shell.parserReport, css: shell.cssReport, modelSafe: shell.modelSafe, modelSummary: shell.lastModelSummary });
    if (el.broker) el.broker.textContent = safeJson({ counters: shell.counters, handshake: shell.handshake, lastAction: shell.lastAction, lastSubmission: shell.lastSubmission, lastError: shell.lastError });
    if (el.child) el.child.textContent = safeJson({ childDiagnostics: shell.childDiagnostics, cleanup: shell.cleanup });
  }

  function makeChildSkeleton() {
    const nonce = randomNonce();
    const childRuntimeSource = childRuntime.toString().replace(/<\/script/gi, '<\\/script');
    const csp = [
      "default-src 'none'",
      "script-src 'nonce-" + nonce + "'",
      "style-src 'nonce-" + nonce + "'",
      "img-src data:",
      "connect-src 'none'",
      "frame-src 'none'",
      "form-action 'none'",
      "base-uri 'none'",
      "object-src 'none'"
    ].join('; ');
    return '<!doctype html><html><head><meta charset="utf-8">' +
      '<meta http-equiv="Content-Security-Policy" content="' + csp + '">' +
      '<meta name="referrer" content="no-referrer">' +
      '<style nonce="' + nonce + '">' +
      'html,body{margin:0;padding:0;background:#f4f7fb;color:#0f172a;font-family:"Segoe UI",sans-serif;}' +
      '*{box-sizing:border-box;}a[role="link"]{cursor:pointer;}' +
      '</style>' +
      '<style id="lwt-preview-page-style" nonce="' + nonce + '"></style>' +
      '</head><body><div id="lwt-preview-root"></div>' +
      '<script nonce="' + nonce + '">(' + childRuntimeSource + ')();' + CLOSE_SCRIPT +
      '</body></html>';
  }

  function sendWindowReadyListener(event) {
    shell.handshake.windowMessages++;
    if (event.source !== shell.iframe.contentWindow) return;
    if (event.origin !== 'null') { shell.lastError = { error: 'unexpected_child_origin' }; updateUi(); return; }
    const data = event.data;
    if (!isPlainObject(data) || data.type !== 'lwt-preview-ready' || shell.bound) {
      shell.counters.unknownMessages++;
      updateUi();
      return;
    }
    shell.handshake.readyOrigin = event.origin;
    window.removeEventListener('message', sendWindowReadyListener);
    const channel = new MessageChannel();
    shell.channel = channel;
    shell.port = channel.port1;
    shell.port.onmessage = (portEvent) => handlePortMessage(portEvent.data);
    shell.port.start();
    shell.iframe.contentWindow.postMessage({ type: 'lwt-preview-init' }, '*', [channel.port2]);
    shell.handshake.portTransferred = true;
    updateUi();
  }

  function startPreview() {
    const iframe = document.createElement('iframe');
    iframe.id = 'preview-frame';
    iframe.title = 'Opaque sandboxed synthetic preview';
    iframe.setAttribute('sandbox', CHILD_SANDBOX);
    iframe.setAttribute('referrerpolicy', 'no-referrer');
    iframe.style.width = '100%';
    iframe.style.height = '640px';
    iframe.style.border = '0';
    iframe.style.display = 'block';
    iframe.style.background = '#f4f7fb';
    iframe.srcdoc = makeChildSkeleton();
    shell.iframe = iframe;
    el.host.appendChild(iframe);
    window.addEventListener('message', sendWindowReadyListener);
    shell.state = 'waiting-child';
    updateUi();
  }

  function sendToChild(message) {
    if (!shell.port || !shell.bound) return false;
    shell.port.postMessage(message);
    return true;
  }

  function handlePortMessage(message) {
    shell.counters.messages++;
    if (!isPlainObject(message)) {
      shell.counters.invalidMessages++;
      shell.counters.actionsRejected++;
      return;
    }
    const type = message.type;
    if (type === 'broker-ready') {
      if (shell.bound) { shell.counters.unknownMessages++; updateUi(); return; }
      shell.bound = true;
      shell.childReady = true;
      shell.handshake.frameBound = true;
      shell.state = 'rendering';
      const model = parseFixturePage('overview');
      const initialSafety = checkModelSafety(model);
      if (!initialSafety.ok) {
        shell.state = 'error';
        shell.lastError = { error: 'initial_model_rejected' };
        updateUi();
        return;
      }
      shell.currentPage = 'overview';
      shell.parserReport = model.report;
      shell.cssReport = model.report.rejected.css;
      shell.modelSafe = initialSafety;
      shell.lastModelSummary = summarizeModel(model);
      sendToChild({ type: 'page', pageId: 'overview', model });
      updateUi();
      return;
    }
    if (type === 'diagnostics') {
      const text = safeJson(message.data);
      if (!text || text.length > MAX.diagnosticsJson) { shell.counters.invalidMessages++; updateUi(); return; }
      shell.childDiagnostics = sanitizeDiagnostics(message.data);
      updateUi();
      return;
    }
    if (type === 'action') {
      handleAction(message);
      return;
    }
    shell.counters.unknownMessages++;
    shell.lastError = { error: 'unknown_message_type' };
    updateUi();
  }

  function sanitizeDiagnostics(raw) {
    if (!isPlainObject(raw)) return { invalid: true };
    const out = {};
    for (const key of Object.keys(raw).slice(0, 30)) {
      if (!SAFE_ID.test(key) && !/^[A-Za-z][A-Za-z0-9_]{0,40}$/.test(key)) continue;
      const value = raw[key];
      if (typeof value === 'string') out[key] = value.slice(0, 120);
      else if (typeof value === 'number' || typeof value === 'boolean' || value === null) out[key] = value;
      else if (Array.isArray(value)) out[key] = value.slice(0, 12).map((item) => {
        if (isPlainObject(item)) {
          const small = {};
          for (const k of Object.keys(item).slice(0, 8)) {
            const v = clonePrimitive(item[k], 100);
            if (v !== undefined) small[k] = v;
          }
          return small;
        }
        const v = clonePrimitive(item, 100);
        return v === undefined ? null : v;
      });
      else if (isPlainObject(value)) {
        const small = {};
        for (const k of Object.keys(value).slice(0, 16)) {
          const v = clonePrimitive(value[k], 120);
          if (v !== undefined) small[k] = v;
        }
        out[key] = small;
      }
    }
    return out;
  }

  function checkModelSafety(model) {
    let json = '';
    try { json = JSON.stringify(model); } catch (_) { return { ok: false, reason: 'unserializable' }; }
    const containsUrl = /https?:\/\//i.test(json) || /javascript:/i.test(json) || /\burl\s*\(/i.test(json) || /@import/i.test(json);
    const allowedNode = (node) => {
      if (!node || typeof node !== 'object') return false;
      if (node.t === 'text') return typeof node.text === 'string';
      if (node.t === 'a') return typeof node.pageId === 'string' && Object.prototype.hasOwnProperty.call(FIXTURE.pages, node.pageId);
      if (node.t === 'img') return typeof node.attrs.resourceId === 'string' && Object.prototype.hasOwnProperty.call(FIXTURE.resources, node.attrs.resourceId);
      if (node.t === 'form') return typeof node.formId === 'string' && Object.prototype.hasOwnProperty.call(FIXTURE.forms, node.formId);
      if (node.t === 'el') return ALLOWED_TAGS.has(node.tag);
      return false;
    };
    let nodesOk = true;
    const walk = (list) => {
      for (const node of list || []) {
        if (!allowedNode(node)) { nodesOk = false; return; }
        if (Array.isArray(node.children)) walk(node.children);
        if (!nodesOk) return;
      }
    };
    walk(model.nodes);
    return { ok: !containsUrl && nodesOk && json.length <= MAX.modelJson, containsUrl, nodesOk, jsonBytes: json.length };
  }
  function summarizeModel(model) {
    let count = 0;
    const walk = (list) => { for (const n of list || []) { count++; if (n.children) walk(n.children); } };
    walk(model.nodes);
    return { pageId: model.pageId, title: model.title, nodes: count, cssBytes: (model.css || '').length };
  }

  function rejectAction(id, action, error, extraCounter) {
    shell.counters.actionsRejected++;
    if (extraCounter) shell.counters[extraCounter]++;
    shell.lastError = { id: typeof id === 'string' && SAFE_ACTION_ID.test(id) ? id : null, action: typeof action === 'string' && SAFE_ACTION.test(action) ? action : 'invalid', error };
    if (typeof id === 'string' && SAFE_ACTION_ID.test(id) && shell.port) {
      shell.port.postMessage({ type: 'action-result', id, ok: false, action: typeof action === 'string' && SAFE_ACTION.test(action) ? action : 'unknown', error });
    }
    updateUi();
  }

  function handleAction(message) {
    const id = message.id;
    const action = message.action;
    const payload = message.payload === undefined ? {} : message.payload;
    const raw = safeJson({ id, action, payload });
    if (!raw) return rejectAction(id, action, 'invalid_message', 'invalidMessages');
    if (raw.length > MAX.messageJson) return rejectAction(id, action, 'payload_too_large', 'oversized');
    if (typeof id !== 'string' || !SAFE_ACTION_ID.test(id)) return rejectAction(null, action, 'invalid_id', 'invalidMessages');
    if (typeof action !== 'string' || !SAFE_ACTION.test(action)) return rejectAction(id, action, 'invalid_action', 'invalidMessages');
    if (!isPlainObject(payload) || Object.keys(payload).length > MAX.payloadKeys) return rejectAction(id, action, 'invalid_payload', 'invalidMessages');

    if (action === 'navigate') {
      const keys = Object.keys(payload);
      if (keys.length !== 1 || keys[0] !== 'pageId' || typeof payload.pageId !== 'string' || !SAFE_PAGE.test(payload.pageId) || !Object.prototype.hasOwnProperty.call(FIXTURE.pages, payload.pageId)) {
        return rejectAction(id, action, 'page_not_allowed');
      }
      try {
        const model = parseFixturePage(payload.pageId);
        const safety = checkModelSafety(model);
        if (!safety.ok) return rejectAction(id, action, 'model_rejected');
        shell.currentPage = payload.pageId;
        shell.parserReport = model.report;
        shell.cssReport = model.report.rejected.css;
        shell.modelSafe = safety;
        shell.lastModelSummary = summarizeModel(model);
        shell.counters.actionsAllowed++;
        shell.lastAction = { id, action, pageId: payload.pageId };
        shell.port.postMessage({ type: 'action-result', id, ok: true, action, data: { pageId: payload.pageId, model } });
      } catch (_) {
        rejectAction(id, action, 'model_failed');
      }
      updateUi();
      return;
    }

    if (action === 'submit-form') {
      const keys = Object.keys(payload);
      if (keys.length !== 2 || !keys.includes('formId') || !keys.includes('values')) return rejectAction(id, action, 'invalid_payload', 'invalidMessages');
      const formId = payload.formId;
      if (typeof formId !== 'string' || !SAFE_ID.test(formId) || !Object.prototype.hasOwnProperty.call(FIXTURE.forms, formId)) {
        return rejectAction(id, action, 'form_not_allowed');
      }
      const schema = FIXTURE.forms[formId].fields;
      const values = payload.values;
      if (!isPlainObject(values) || Object.keys(values).length > MAX.payloadKeys) return rejectAction(id, action, 'invalid_values', 'invalidMessages');
      const clean = {};
      let total = 0;
      for (const key of Object.keys(values)) {
        if (!Object.prototype.hasOwnProperty.call(schema, key)) return rejectAction(id, action, 'field_not_allowed');
        const val = values[key];
        if (typeof val !== 'string') return rejectAction(id, action, 'field_invalid');
        if (val.length > schema[key].max || val.length > MAX.formValue) return rejectAction(id, action, 'field_too_long');
        if (!SAFE_TEXT_VALUE.test(val)) return rejectAction(id, action, 'field_invalid');
        if (schema[key].required && !val.trim()) return rejectAction(id, action, 'field_required');
        const trimmed = val.length > schema[key].max ? val.slice(0, schema[key].max) : val;
        clean[key] = trimmed;
        total += trimmed.length;
      }
      if (total > MAX.formTotal) return rejectAction(id, action, 'payload_too_large', 'oversized');
      for (const key of Object.keys(schema)) {
        if (schema[key].required && !Object.prototype.hasOwnProperty.call(clean, key)) return rejectAction(id, action, 'field_required');
      }
      shell.formSequence++;
      const lines = [
        '合成回执 #' + shell.formSequence + '（由可信 broker 生成，仅本地合成数据）',
        '称呼：' + (clean.name || ''),
        '邮箱：' + (clean.email || ''),
        '留言：' + (clean.message || '（空）')
      ];
      const summary = lines.join('\n');
      shell.lastSubmission = { formId, values: clean, summary };
      shell.counters.formsAccepted++;
      shell.counters.actionsAllowed++;
      shell.lastAction = { id, action, formId };
      shell.port.postMessage({ type: 'action-result', id, ok: true, action, data: { formId, result: { summary } } });
      updateUi();
      return;
    }

    if (action === 'resource-request') {
      const keys = Object.keys(payload);
      if (keys.length !== 1 || keys[0] !== 'resourceId' || typeof payload.resourceId !== 'string' || !SAFE_RESOURCE.test(payload.resourceId) || !Object.prototype.hasOwnProperty.call(FIXTURE.resources, payload.resourceId)) {
        shell.counters.resourcesRejected++;
        return rejectAction(id, action, 'resource_not_allowed');
      }
      const res = FIXTURE.resources[payload.resourceId];
      shell.counters.resourcesAllowed++;
      shell.counters.actionsAllowed++;
      shell.lastAction = { id, action, resourceId: payload.resourceId };
      shell.port.postMessage({
        type: 'action-result', id, ok: true, action,
        data: { resourceId: payload.resourceId, mime: res.mime, base64: res.base64, width: res.width, height: res.height }
      });
      updateUi();
      return;
    }

    rejectAction(id, action, 'unknown_action');
  }

  /**
   * Child runtime. Runs inside the opaque sandbox iframe with nonce CSP.
   * It never receives URLs, tokens, or parent references; it only sends
   * validated action requests over the transferred MessagePort capability.
   */
  function childRuntime() {
    'use strict';
    const root = document.getElementById('lwt-preview-root');
    const pageStyle = document.getElementById('lwt-preview-page-style');
    const MAX_NODES = 300;
    const SAFE_PAGE = /^[a-z0-9][a-z0-9-]{0,31}$/;
    const SAFE_FIELD = /^[a-z][a-z0-9-]{0,31}$/;
    const SAFE_BASE64 = /^[A-Za-z0-9+/=]{1,2000}$/;
    const CHILD_TAGS = new Set([
      'main', 'header', 'section', 'article', 'h1', 'h2', 'h3', 'p', 'ul', 'ol', 'li',
      'table', 'thead', 'tbody', 'tr', 'th', 'td', 'strong', 'em', 'code', 'pre',
      'blockquote', 'div', 'span', 'a', 'form', 'label', 'input', 'textarea', 'button',
      'img', 'output'
    ]);
    const CHILD_ATTRS = {
      '*': new Set(['class', 'id']),
      label: new Set(['for']),
      input: new Set(['type', 'name', 'placeholder', 'maxlength', 'required']),
      textarea: new Set(['name', 'placeholder', 'maxlength', 'rows']),
      button: new Set(['type']),
      img: new Set(['alt', 'width', 'height']),
      output: new Set(['data-result'])
    };
    const state = {
      port: null,
      seq: 0,
      pending: new Map(),
      pageId: null,
      renderedNodes: 0,
      modelRejections: 0,
      scriptsInDom: 0,
      formResultText: '',
      resources: {},
      violations: [],
      diagnostics: null,
      messagesFromParent: 0,
      invalidParentMessages: 0,
      windowMessagesAfterInit: 0
    };

    window.addEventListener('securitypolicyviolation', (event) => {
      if (state.violations.length >= 12) return;
      let blocked = String(event.blockedURI || '');
      try {
        if (/^https?:\/\//i.test(blocked)) { const u = new URL(blocked); blocked = u.pathname; }
      } catch (_) {}
      state.violations.push({
        directive: String(event.effectiveDirective || event.violatedDirective || ''),
        blocked: blocked.slice(0, 80),
        disposition: String(event.disposition || '')
      });
    });

    function isPlainObject(value) {
      return !!value && Object.prototype.toString.call(value) === '[object Object]';
    }
    function errorName(err) {
      return err && err.name ? String(err.name) : 'Error';
    }
    function attemptSync(fn) {
      try {
        const value = fn();
        return { outcome: 'allowed', type: typeof value, value: typeof value === 'string' ? value.slice(0, 60) : undefined };
      } catch (err) {
        return { outcome: 'denied', errorName: errorName(err) };
      }
    }
    async function attemptAsync(fn) {
      try {
        const value = await fn();
        return { outcome: 'allowed', type: typeof value };
      } catch (err) {
        return { outcome: 'denied', errorName: errorName(err) };
      }
    }
    function delay(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

    function postRaw(message) {
      if (!state.port) return false;
      try { state.port.postMessage(message); return true; } catch (_) { return false; }
    }

    function request(action, payload) {
      return new Promise((resolve, reject) => {
        if (!state.port) { reject(new Error('no_port')); return; }
        const id = 'a-' + (++state.seq);
        const timer = setTimeout(() => {
          state.pending.delete(id);
          reject(new Error('broker_timeout'));
        }, 5000);
        state.pending.set(id, { resolve, reject, timer, action });
        state.port.postMessage({ type: 'action', id, action, payload: payload || {} });
      });
    }

    function handleParentMessage(message) {
      state.messagesFromParent++;
      if (!isPlainObject(message)) { state.invalidParentMessages++; return; }
      if (message.type === 'page') {
        if (typeof message.pageId === 'string' && SAFE_PAGE.test(message.pageId) && isPlainObject(message.model)) {
          renderModel(message.model);
        } else {
          state.invalidParentMessages++;
        }
        return;
      }
      if (message.type === 'action-result') {
        if (typeof message.id !== 'string' || !state.pending.has(message.id)) { state.invalidParentMessages++; return; }
        const pending = state.pending.get(message.id);
        clearTimeout(pending.timer);
        state.pending.delete(message.id);
        if (message.ok !== true) {
          pending.reject(new Error(typeof message.error === 'string' ? message.error : 'broker_error'));
          return;
        }
        pending.resolve(message.data);
        return;
      }
      state.invalidParentMessages++;
    }

    function makeEl(tag, attrs, children) {
      if (!CHILD_TAGS.has(tag)) { state.modelRejections++; return null; }
      const node = document.createElement(tag);
      const allowForTag = CHILD_ATTRS[tag] || new Set();
      const allowGlobal = CHILD_ATTRS['*'];
      for (const key of Object.keys(attrs || {}).slice(0, 12)) {
        if (!allowGlobal.has(key) && !allowForTag.has(key)) { state.modelRejections++; continue; }
        const value = attrs[key];
        if (value === undefined || value === null) continue;
        if (key === 'class' || key === 'id' || key === 'for' || key === 'name' || key === 'placeholder' || key === 'alt' || key === 'data-result') {
          if (typeof value !== 'string') { state.modelRejections++; continue; }
          node.setAttribute(key, value.slice(0, 120));
        } else if (key === 'type' || key === 'maxlength' || key === 'rows' || key === 'width' || key === 'height') {
          if (typeof value !== 'string' && typeof value !== 'number') { state.modelRejections++; continue; }
          node.setAttribute(key, String(value).slice(0, 12));
        } else if (key === 'required') {
          if (value === true) node.setAttribute('required', '');
        }
      }
      for (const child of children || []) addChild(node, child);
      return node;
    }

    function addChild(parent, node) {
      if (!node || typeof node !== 'object') return;
      if (node.t === 'text') {
        if (typeof node.text === 'string') parent.appendChild(document.createTextNode(node.text));
        return;
      }
      if (node.t === 'img') {
        const attrs = node.attrs || {};
        const resourceId = attrs.resourceId;
        if (typeof resourceId !== 'string' || !/^[a-z][a-z0-9-]{0,31}$/.test(resourceId)) { state.modelRejections++; return; }
        const img = document.createElement('img');
        if (typeof attrs.alt === 'string') img.alt = attrs.alt.slice(0, 80);
        if (typeof attrs.width === 'number') img.width = attrs.width;
        if (typeof attrs.height === 'number') img.height = attrs.height;
        if (typeof attrs.class === 'string') img.className = attrs.class.slice(0, 80);
        img.dataset.resource = resourceId;
        img.dataset.state = 'pending';
        parent.appendChild(img);
        loadResource(img, resourceId);
        return;
      }
      if (node.t === 'a') {
        const pageId = node.pageId;
        if (typeof pageId !== 'string' || !SAFE_PAGE.test(pageId)) { state.modelRejections++; return; }
        const a = document.createElement('a');
        a.setAttribute('role', 'link');
        a.tabIndex = 0;
        a.dataset.page = pageId;
        for (const [k, v] of Object.entries(node.attrs || {})) {
          if ((k === 'class' || k === 'id') && typeof v === 'string') a.setAttribute(k, v.slice(0, 80));
        }
        for (const child of node.children || []) addChild(a, child);
        const go = (event) => {
          event.preventDefault();
          navigateTo(pageId);
        };
        a.addEventListener('click', go);
        a.addEventListener('keydown', (event) => {
          if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); navigateTo(pageId); }
        });
        parent.appendChild(a);
        return;
      }
      if (node.t === 'form') {
        const formId = node.formId;
        if (typeof formId !== 'string' || !SAFE_FIELD.test(formId)) { state.modelRejections++; return; }
        const form = document.createElement('form');
        form.dataset.form = formId;
        for (const child of node.children || []) addChild(form, child);
        form.addEventListener('submit', (event) => {
          event.preventDefault();
          submitForm(form, formId);
        });
        parent.appendChild(form);
        return;
      }
      if (node.t === 'el') {
        const el = makeEl(node.tag, node.attrs, node.children);
        if (el) parent.appendChild(el);
        return;
      }
      state.modelRejections++;
    }

    function renderModel(model) {
      state.messagesFromParent++;
      if (!isPlainObject(model) || typeof model.pageId !== 'string' || !SAFE_PAGE.test(model.pageId) || typeof model.title !== 'string' || !Array.isArray(model.nodes)) {
        state.modelRejections++;
        return;
      }
      root.textContent = '';
      state.renderedNodes = 0;
      state.pageId = model.pageId;
      document.title = model.title.slice(0, 80);
      let css = typeof model.css === 'string' ? model.css.slice(0, 12000) : '';
      if (/url\s*\(|@import|expression\s*\(|javascript:/i.test(css)) {
        state.modelRejections++;
        css = '';
      }
      pageStyle.textContent = css;
      let count = 0;
      for (const node of model.nodes.slice(0, MAX_NODES)) {
        count++;
        addChild(root, node);
      }
      state.renderedNodes = count;
      state.scriptsInDom = document.querySelectorAll('script').length;
    }

    async function navigateTo(pageId) {
      if (!SAFE_PAGE.test(pageId)) return;
      try {
        const data = await request('navigate', { pageId });
        if (isPlainObject(data) && typeof data.pageId === 'string' && data.pageId === pageId && isPlainObject(data.model)) {
          renderModel(data.model);
        } else {
          state.modelRejections++;
        }
      } catch (err) {
        state.lastActionError = errorName(err);
      }
    }

    async function submitForm(form, formId) {
      const values = {};
      const fields = form.querySelectorAll('input[name], textarea[name]');
      if (fields.length > 8) return;
      for (const field of Array.from(fields)) {
        const name = field.getAttribute('name') || '';
        if (!SAFE_FIELD.test(name)) continue;
        const val = String(field.value || '');
        if (val.length > 500) { state.lastActionError = 'field_too_long'; return; }
        values[name] = val;
      }
      try {
        const data = await request('submit-form', { formId, values });
        if (!isPlainObject(data) || typeof data.formId !== 'string' || data.formId !== formId || !isPlainObject(data.result) || typeof data.result.summary !== 'string') {
          state.modelRejections++;
          return;
        }
        const summary = data.result.summary.slice(0, 1500);
        state.formResultText = summary;
        const outputs = root.querySelectorAll('output[data-result]');
        for (const output of Array.from(outputs)) {
          if (output.getAttribute('data-result') === formId) {
            output.textContent = summary;
            output.dataset.state = 'submitted';
          }
        }
      } catch (err) {
        state.lastActionError = errorName(err);
      }
    }

    async function loadResource(img, resourceId) {
      try {
        const data = await request('resource-request', { resourceId });
        if (!isPlainObject(data) || data.resourceId !== resourceId || data.mime !== 'image/png' || typeof data.base64 !== 'string' || !SAFE_BASE64.test(data.base64)) {
          img.dataset.state = 'rejected';
          state.modelRejections++;
          return;
        }
        img.addEventListener('load', () => {
          img.dataset.state = 'loaded';
          img.dataset.loaded = '1';
          state.resources[resourceId] = { loaded: true, naturalWidth: img.naturalWidth, naturalHeight: img.naturalHeight };
        }, { once: true });
        img.addEventListener('error', () => {
          img.dataset.state = 'error';
          img.dataset.loaded = '0';
          state.resources[resourceId] = { loaded: false };
        }, { once: true });
        img.src = 'data:' + data.mime + ';base64,' + data.base64;
      } catch (err) {
        img.dataset.state = 'rejected';
        state.resources[resourceId] = { loaded: false, error: errorName(err) };
      }
    }

    async function runNegativeControls() {
      const result = {
        windowOrigin: String(window.origin),
        locationOrigin: String(location.origin),
        topIsSelf: window.top === window,
        sandboxed: true,
        cookieRead: attemptSync(() => document.cookie),
        cookieWrite: attemptSync(() => { document.cookie = 'lwt_poc_denied=1; path=/'; return document.cookie; }),
        localStorageAccess: attemptSync(() => localStorage.setItem('lwt_poc', '1')),
        sessionStorageAccess: attemptSync(() => sessionStorage.setItem('lwt_poc', '1')),
        parentDocumentAccess: attemptSync(() => window.parent.document.title),
        parentLocationAccess: attemptSync(() => window.parent.location.href),
        serviceWorker: typeof navigator.serviceWorker === 'undefined' ? { outcome: 'unavailable' } : attemptSync(() => navigator.serviceWorker.controller),
        fetchDenied: null,
        imageDenied: null,
        popupDenied: null,
        fixtureScriptMarker: typeof window.__lwtPocFixtureScriptRan,
        fixtureImageHandlerMarker: typeof window.__lwtPocFixtureImageHandler,
        fixtureInlineHandlerMarker: typeof window.__lwtPocInlineHandler
      };
      result.fetchDenied = await attemptAsync(async () => {
        const response = await fetch('/__lwt_poc_denied__/fetch', { method: 'GET', credentials: 'omit', cache: 'no-store' });
        return response.status;
      });
      result.imageDenied = await new Promise((resolve) => {
        const img = document.createElement('img');
        let settled = false;
        const done = (loaded) => {
          if (settled) return;
          settled = true;
          img.remove();
          resolve({ loaded, outcome: loaded ? 'allowed' : 'denied' });
        };
        img.addEventListener('load', () => done(true), { once: true });
        img.addEventListener('error', () => done(false), { once: true });
        img.src = '/__lwt_poc_denied__/image.png';
        document.body.appendChild(img);
        setTimeout(() => done(false), 800);
      });
      result.popupDenied = attemptSync(() => {
        const opened = window.open('/__lwt_poc_denied__/popup', '_blank');
        if (opened) { try { opened.close(); } catch (_) {} return 'opened'; }
        return 'blocked';
      });
      await delay(120);
      result.cspViolations = state.violations.slice(0, 12);
      result.scriptsInDom = document.querySelectorAll('script').length;
      result.portBound = !!state.port;
      result.pendingCount = state.pending.size;
      return result;
    }

    // Handshake: announce readiness, wait for parent-initiated port transfer.
    window.addEventListener('message', function onWindowMessage(event) {
      if (event.source !== window.parent) return;
      if (!isPlainObject(event.data) || event.data.type !== 'lwt-preview-init') return;
      if (!event.ports || event.ports.length !== 1) return;
      window.removeEventListener('message', onWindowMessage);
      state.port = event.ports[0];
      state.port.onmessage = (portEvent) => handleParentMessage(portEvent.data);
      state.port.start();
      postRaw({ type: 'broker-ready' });
      runNegativeControls().then((diag) => {
        state.diagnostics = diag;
        postRaw({ type: 'diagnostics', data: diag });
      }).catch(() => {
        state.diagnostics = { error: 'negative_control_failed' };
        postRaw({ type: 'diagnostics', data: state.diagnostics });
      });
    });
    window.parent.postMessage({ type: 'lwt-preview-ready' }, '*');

    window.__lwtPreviewPocChild = {
      snapshot: function () {
        return {
          windowOrigin: String(window.origin),
          pageId: state.pageId,
          renderedNodes: state.renderedNodes,
          modelRejections: state.modelRejections,
          scriptsInDom: document.querySelectorAll('script').length,
          formResultText: state.formResultText,
          resources: state.resources,
          diagnostics: state.diagnostics,
          cspViolations: state.violations.slice(0, 12),
          invalidParentMessages: state.invalidParentMessages,
          messagesFromParent: state.messagesFromParent,
          lastActionError: state.lastActionError || null,
          textSample: String(root.textContent || '').replace(/\s+/g, ' ').slice(0, 240)
        };
      },
      sendRaw: function (message) {
        return postRaw(message);
      }
    };
  }

  function destroy() {
    if (shell.cleanup.destroyed) return shell.cleanup;
    window.removeEventListener('message', sendWindowReadyListener);
    try { if (shell.port) shell.port.close(); shell.cleanup.portClosed = true; } catch (_) { shell.cleanup.portClosed = false; }
    try { if (shell.channel && shell.channel.port2) shell.channel.port2.close(); } catch (_) {}
    try { if (shell.iframe && shell.iframe.parentNode) shell.iframe.parentNode.removeChild(shell.iframe); shell.cleanup.iframeRemoved = !!(shell.iframe && !shell.iframe.parentNode); } catch (_) { shell.cleanup.iframeRemoved = false; }
    shell.bound = false;
    shell.state = 'destroyed';
    shell.cleanup.destroyed = true;
    updateUi();
    return shell.cleanup;
  }

  window.__LWT_PREVIEW_POC__ = {
    snapshot: function () {
      return {
        state: shell.state,
        bound: shell.bound,
        childReady: shell.childReady,
        currentPage: shell.currentPage,
        parserReport: shell.parserReport,
        cssReport: shell.cssReport,
        modelSafe: shell.modelSafe,
        modelSummary: shell.lastModelSummary,
        counters: JSON.parse(JSON.stringify(shell.counters)),
        handshake: JSON.parse(JSON.stringify(shell.handshake)),
        lastSubmission: shell.lastSubmission,
        lastAction: shell.lastAction,
        lastError: shell.lastError,
        childDiagnostics: shell.childDiagnostics,
        cleanup: shell.cleanup
      };
    },
    destroy: destroy
  };

  startPreview();
}

function buildShellHtml(options) {
  const opts = options || {};
  const fixture = opts.fixture || FIXTURE;
  const configJson = JSON.stringify({ fixture })
    .replace(/</g, '\\u003c')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
  const runtimeSource = shellRuntime.toString();
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<link rel="icon" href="data:,">
<title>LWT Phase 2 本地交互预览 PoC（合成夹具）</title>
<style>
  * { box-sizing: border-box; }
  body { margin: 0; background: #0b1220; color: #e2e8f0; font-family: "Segoe UI", system-ui, sans-serif; }
  #poc-shell { max-width: 1440px; margin: 0 auto; padding: 18px 20px 28px; }
  .poc-top { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px; margin-bottom: 8px; }
  .poc-top strong { font-size: 17px; }
  .tag { display: inline-block; margin-right: 8px; padding: 3px 8px; border-radius: 999px; background: #1d4ed8; color: #ffffff; font-size: 11px; font-weight: 700; letter-spacing: 0.6px; }
  .mode { padding: 4px 9px; border-radius: 6px; background: #172554; color: #bfdbfe; font-size: 11px; font-weight: 600; letter-spacing: 0.4px; border: 1px solid #1e40af; }
  .poc-note { margin: 0 0 14px; padding: 9px 11px; border-radius: 8px; background: #111c33; border: 1px solid #1e3a5f; color: #cbd5e1; font-size: 12px; line-height: 1.55; }
  .poc-layout { display: grid; grid-template-columns: minmax(0, 960px) minmax(280px, 1fr); gap: 16px; align-items: start; }
  @media (max-width: 1120px) { .poc-layout { grid-template-columns: 1fr; } }
  #preview-card { border-radius: 14px; overflow: hidden; background: #ffffff; border: 1px solid #334155; box-shadow: 0 10px 30px rgba(0, 0, 0, 0.35); }
  .preview-head { display: flex; align-items: center; gap: 8px; padding: 9px 12px; background: #111827; color: #cbd5e1; font-size: 11px; font-weight: 700; letter-spacing: 0.7px; border-bottom: 1px solid #334155; }
  .dot { width: 8px; height: 8px; border-radius: 50%; background: #34d399; display: inline-block; }
  #preview-host { background: #f4f7fb; }
  .poc-diag { border-radius: 14px; background: #0f172a; border: 1px solid #334155; padding: 12px; }
  .poc-diag h2 { margin: 0 0 8px; font-size: 13px; color: #93c5fd; }
  .diag-line { font-size: 11px; color: #cbd5e1; margin-bottom: 8px; word-break: break-word; }
  .poc-diag pre { margin: 0 0 8px; padding: 8px; border-radius: 8px; background: #0b1220; color: #94a3b8; font-size: 10px; line-height: 1.45; white-space: pre-wrap; word-break: break-word; max-height: 220px; overflow: auto; }
</style>
</head>
<body>
<div id="poc-shell">
  <header class="poc-top">
    <div><span class="tag">LWT PHASE 2 POC</span><strong>本地交互预览 · 浏览器内合成夹具</strong></div>
    <span class="mode" id="shell-mode">BROWSER-ONLY ROUTE OVERRIDE · SYNTHETIC FIXTURE</span>
  </header>
  <p class="poc-note">信任外壳仅在一次性隔离浏览器上下文中通过指定插件页面路径的本地路由覆盖加载；真实登录与一次真实读取另行记录。下方内容全部为合成夹具，动作只到本地 broker，不写入 LWT 服务器。子文档为不透明 sandbox（无 allow-same-origin）与严格 CSP，仅通过帧绑定 MessageChannel 请求显式动作/资源。</p>
  <div class="poc-layout">
    <section id="preview-card" aria-label="Synthetic interactive preview">
      <div class="preview-head"><span class="dot"></span><span id="preview-label">OPAQUE SANDBOX PREVIEW · SYNTHETIC</span></div>
      <div id="preview-host"></div>
    </section>
    <aside class="poc-diag" aria-label="Local diagnostics">
      <h2>证据摘要（仅本地）</h2>
      <div id="diag-phase" class="diag-line">初始化…</div>
      <pre id="diag-parser"></pre>
      <pre id="diag-broker"></pre>
      <pre id="diag-child"></pre>
    </aside>
  </div>
</div>
<script>(${runtimeSource})(${configJson});</script>
</body>
</html>`;
}

module.exports = {
  FIXTURE,
  ALLOWLIST,
  SYNTHETIC_PNG_BASE64,
  PLUGIN_ASSET_PATH,
  buildShellHtml
};
