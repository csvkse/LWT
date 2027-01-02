#!/usr/bin/env node
/**
 * Static & unit regression gate for plugins/story-studio.
 * Covers G-01 ~ G-06 from docs/plugin-development-guide/17-story-studio-roleplay-novel-plugin-experience-and-gates.md.
 *
 * Usage: node scripts/check-story-studio-gates.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { execSync } from 'node:child_process';

const root = 'plugins/story-studio';
const failures = [];
let totalChecks = 0;

async function check(id, name, fn) {
  totalChecks++;
  try {
    const detail = await fn();
    console.log(`[PASS] ${id} ${name}: ${detail || 'OK'}`);
  } catch (err) {
    failures.push({ id, name, error: err.message });
    console.error(`[FAIL] ${id} ${name}: ${err.message}`);
  }
}

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

// SS-GATE-01: plugin.json manifest & unbuffered SSE ingress
check('SS-GATE-01', 'plugin.json 契约与 unbuffered SSE 路由', () => {
  const manifest = JSON.parse(fs.readFileSync(`${root}/plugin.json`, 'utf8'));
  assert(manifest.manifestVersion === 3, 'manifestVersion must be 3');
  assert(manifest.id === 'story-studio', 'id must be story-studio');
  const route = manifest.ingress?.routes?.[0];
  assert(route?.transport?.mode === 'subpath_proxy', 'route must use subpath_proxy');
  assert(route?.transport?.bufferPolicy === 'unbuffered', 'route must use unbuffered for SSE');
  assert(route?.security?.auth === 'platform_session', 'route must require platform_session');
  return 'manifestV3 + subpath_proxy + unbuffered + platform_session';
});

// SS-GATE-02: Dual-mount API base resolution (G-01)
check('SS-GATE-02', '双入口 API 路由解析（防插件中心 404）', () => {
  const apiJs = fs.readFileSync(`${root}/ui/api.js`, 'utf8');
  const appJs = fs.readFileSync(`${root}/ui/app.js`, 'utf8');
  assert(apiJs.includes('resolveApiBase') && apiJs.includes("segments[0] === 'api' && segments[1] === 'Plugins'"), 'missing Assets mount resolver in api.js');
  assert(!/['"`]\.\/api\//.test(appJs), 'app.js must not hardcode ./api/ paths');
  return 'resolveApiBase present, 0 hardcoded ./api/ paths';
});

// SS-GATE-03: No window.prompt() & XSS-safe innerHTML (G-06)
await check('SS-GATE-03', '禁用原生 prompt() 与 XSS 安全门禁', async () => {
  const { renderRagCiteBadge } = await import(pathToFileURL(`${root}/ui/rag-panel.js`).href);
  // Only allow text and element writes in the citation renderer.
  const doc = {
    createElement(tag) {
      return Object.seal({
        tag, className: '', textContent: '', children: [],
        append(...nodes) { this.children.push(...nodes); },
      });
    },
  };
  const payload = '<img src=x onerror=alert(1)>';
  const badge = renderRagCiteBadge({
    status: 'hit', engine: 'bm25', took_ms: payload,
    hits: [{ sourceKey: payload, kbName: payload, content: payload, score: 0.876 }],
  }, doc);
  assert(badge?.tag === 'details', 'rag_meta must produce a DOM badge');
  const [summary, list] = badge.children;
  assert(summary.textContent.includes('0ms · BM25'), 'invalid timing must fall back to zero');
  const [title, kb, score, snippet] = list.children[0].children;
  assert(title.textContent === payload && kb.textContent === ' [' + payload + ']' &&
    score.textContent === ' (0.88)' && snippet.textContent === payload, 'citation text mismatch');
  assert(!renderRagCiteBadge({ status: 'hit', hits: [] }, doc), 'empty hits must omit badge');
  for (const file of ['app.js', 'api.js']) {
    const src = fs.readFileSync(`${root}/ui/${file}`, 'utf8');
    assert(!/\bprompt\s*\(/.test(src), `${file} contains forbidden prompt() call`);
    const badInner = src.match(/\.innerHTML\s*=\s*(?!''|""|``)\S+/g);
    assert(!badInner, `${file} assigns non-empty value to innerHTML: ${badInner}`);
  }
  return '0 prompt() calls, 0 unsafe innerHTML assignments';
});

// SS-GATE-04: Mobile responsive & button nowrap (G-04)
check('SS-GATE-04', '移动端响应式与按钮防竖排门禁', () => {
  const css = fs.readFileSync(`${root}/ui/styles.css`, 'utf8');
  assert(css.includes('@media (max-width: 768px)'), 'missing mobile media query');
  assert(/\.btn\s*\{[^}]*white-space:\s*nowrap/.test(css), '.btn must enforce white-space: nowrap');
  return 'mobile media query + .btn nowrap ok';
});

// SS-GATE-05: Touch-aware manual scroll takeover (G-05)
check('SS-GATE-05', '流式生成触摸接管滚动门禁', () => {
  const appJs = fs.readFileSync(`${root}/ui/app.js`, 'utf8');
  assert(appJs.includes('attachSmartScroll') && appJs.includes("'touchstart'"), 'missing touch-aware attachSmartScroll');
  assert(appJs.includes('_preserveScrollTop'), 'missing scroll position preservation across re-render');
  return 'attachSmartScroll + touchstart + scroll preservation ok';
});

// SS-GATE-06: Go vet & unit tests (SSRF, Lorebook, SSE, Card V2 PNG, Summary, Stream Filter)
await check('SS-GATE-06', 'Go 静态检查与单元测试', () => {
  execSync('go vet ./... && go test ./...', { cwd: root, stdio: 'pipe' });
  return 'go vet & go test PASS';
});

// SS-GATE-07: SSE contract consistency & streaming JSON answer filter (RC-5)
await check('SS-GATE-07', 'SSE 契约一致性与流式 JSON 协议过滤门禁', () => {
  const apiJs = fs.readFileSync(`${root}/ui/api.js`, 'utf8');
  const asstJs = fs.readFileSync(`${root}/ui/assistant.js`, 'utf8');
  const svcAsst = fs.readFileSync(`${root}/internal/service/assistant.go`, 'utf8');
  const srvAsst = fs.readFileSync(`${root}/internal/server/assistant.go`, 'utf8');
  assert(apiJs.includes("currentEvent === 'status' && onStatus"), 'api.js must support SSE status event');
  assert(!/onDelta:\s*\(\s*data\s*\)\s*=>\s*\{\s*if\s*\(\s*data\?\.text\s*\)/.test(asstJs), 'assistant.js must not treat string onDelta chunk as object-only data?.text');
  assert(svcAsst.includes('newAnswerStreamFilter'), 'service/assistant.go must filter raw JSON stream via newAnswerStreamFilter');
  assert(srvAsst.includes('"status"'), 'server/assistant.go must emit SSE status events');
  return 'onDelta string contract + answerStreamFilter + SSE status event ok';
});

// SS-GATE-08: Assistant SmartScrollFSM & mobile scroll takeover gate (RC-6)
await check('SS-GATE-08', 'AI 助手流式滚动状态机与移动端防抢占门禁', () => {
  const scrollJs = fs.readFileSync(`${root}/ui/smart-scroll.js`, 'utf8');
  const asstJs = fs.readFileSync(`${root}/ui/assistant.js`, 'utf8');
  const css = fs.readFileSync(`${root}/ui/styles.css`, 'utf8');
  for (const st of ['FOLLOWING', 'PROGRAMMATIC_SCROLL', 'USER_TOUCHING', 'USER_DETACHED']) {
    assert(scrollJs.includes(st), `smart-scroll.js missing FSM state ${st}`);
  }
  assert(asstJs.includes('new SmartScrollFSM(') && asstJs.includes('activeScrollFSM?.follow()'), 'assistant.js must use SmartScrollFSM.follow()');
  assert(!/liveThread\.scrollTop\s*=\s*liveThread\.scrollHeight/.test(asstJs), 'assistant.js must not force-overwrite liveThread.scrollTop during streaming');
  assert(css.includes('overscroll-behavior: contain') && css.includes('touch-action: pan-y'), 'styles.css missing mobile scroll containment rules');
  return '4-state SmartScrollFSM + no unconditional scrollTop + mobile CSS ok';
});

// SS-GATE-09: Strategy Markdown renderer behavior & XSS gate (RC-7)
await check('SS-GATE-09', '安全 Markdown 策略渲染与 XSS 行为门禁', async () => {
  const modUrl = pathToFileURL(path.resolve(`${root}/ui/markdown-renderer.js`)).href;
  const { defaultMarkdownRenderer } = await import(modUrl);
  const quoteHtml = defaultMarkdownRenderer.render('> 第一行\n>\n> 第二行');
  assert(quoteHtml.includes('<blockquote class="md-quote">') && !quoteHtml.includes('&gt;'), `blockquote failed: ${quoteHtml}`);
  const xssHtml = defaultMarkdownRenderer.render('<img src=x onerror=alert(1)> [x](javascript:alert(1))');
  assert(!xssHtml.includes('<img') && !xssHtml.includes('javascript:'), `XSS sanitization failed: ${xssHtml}`);
  const streamHtml = defaultMarkdownRenderer.renderStreaming('```go\nfmt.Println("hi")');
  assert(streamHtml.includes('<pre class="md-pre" data-lang="go"><code>'), `streaming unclosed fence failed: ${streamHtml}`);
  return 'blockquote + streaming fence + XSS sanitization PASS';
});

// SS-GATE-10: Prompt preset end-to-end wiring & protocol protection gate (RC-8)
await check('SS-GATE-10', '提示词预设前后端闭环与核心协议保护门禁', () => {
  const storeAsst = fs.readFileSync(`${root}/internal/store/assistant.go`, 'utf8');
  const svcAsst = fs.readFileSync(`${root}/internal/service/assistant.go`, 'utf8');
  const asstJs = fs.readFileSync(`${root}/ui/assistant.js`, 'utf8');
  assert(storeAsst.includes('PresetID') && storeAsst.includes('preset_id'), 'store/assistant.go missing PresetID');
  assert(svcAsst.includes('completeWithPreset') && svcAsst.includes('严禁破坏上述 JSON 输出格式'), 'service/assistant.go missing preset injection or JSON protocol guard');
  assert(asstJs.includes('PresetApiAdapter') && asstJs.includes('openPromptManagerModal'), 'assistant.js missing prompt preset picker/manager');
  return 'PresetID persistence + protocol-safe injection + UI picker/manager ok';
});

console.log(`\n=== story-studio 回归门禁汇总: ${totalChecks - failures.length}/${totalChecks} PASS ===`);
if (failures.length > 0) process.exit(1);
