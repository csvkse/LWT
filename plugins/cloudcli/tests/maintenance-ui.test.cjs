'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const { CONFIRMATION_PHRASES, OPERATION_SPECS } = require('../lib/maintenance');

const htmlPath = path.join(__dirname, '..', 'ui', 'index.html');
const html = fs.readFileSync(htmlPath, 'utf8');

function scriptSource() {
  const match = html.match(/<script type="module">([\s\S]*?)<\/script>/);
  assert.ok(match, 'module script block must exist');
  return match[1];
}

function idsInHtml() {
  const ids = [];
  const re = /\bid="([^"]+)"/g;
  let m;
  while ((m = re.exec(html))) ids.push(m[1]);
  return ids;
}

test('UI exposes all four maintenance operations with Chinese labels and static button ids', () => {
  const requiredOps = [
    ['uninstall-runtime', 'btn-maint-uninstall-runtime', '仅卸载运行时'],
    ['reinstall-runtime', 'btn-maint-reinstall-runtime', '重新安装运行时'],
    ['reset-config', 'btn-maint-reset-config', '重置插件配置（保留账号密钥）'],
    ['full-uninstall', 'btn-maint-full-uninstall', '完全卸载本卷全部应用数据']
  ];
  for (const [opId, buttonId, label] of requiredOps) {
    assert.ok(html.includes(`data-maint-op="${opId}"`), `missing button data-maint-op for ${opId}`);
    assert.ok(html.includes(`id="${buttonId}"`), `missing button id ${buttonId}`);
    assert.ok(html.includes(label), `missing Chinese label ${label}`);
  }
  assert.ok(html.includes('id="maintenance-card"'));
  assert.ok(html.includes('四种维护操作'));
  assert.ok(html.includes('完全卸载本卷全部应用数据'));
});

test('UI declares the real maintenance endpoints and uses the existing API proxy/token', () => {
  for (const spec of OPERATION_SPECS) {
    assert.ok(html.includes(spec.path), `UI must reference maintenance path ${spec.path}`);
    assert.ok(html.includes(CONFIRMATION_PHRASES[spec.key]), `UI must include confirmation phrase for ${spec.id}`);
  }
  const script = scriptSource();
  assert.ok(script.includes("api('/maintenance'"), 'must load maintenance info from /maintenance');
  assert.ok(script.includes("'/maintenance/backup'"), 'must wire manual backup endpoint');
  assert.ok(script.includes('API_BASE') && script.includes('Authorization'), 'must reuse existing authenticated api() helper');
  assert.ok(script.includes("method: 'POST'"), 'mutations must be POST');
  assert.ok(!/localStorage|sessionStorage/.test(script), 'must not persist secrets/state in web storage');
  assert.ok(!/sk-[A-Za-z0-9]{10,}/.test(html), 'must not embed real-looking API keys');
});

test('script parses as valid JavaScript and references existing DOM ids without duplicates', () => {
  const script = scriptSource();
  assert.doesNotThrow(() => new vm.Script(script, { filename: 'cloudcli-ui-script.js' }));

  const ids = idsInHtml();
  const unique = new Set(ids);
  assert.equal(ids.length, unique.size, 'HTML ids must be unique');

  const referenced = new Set();
  const re = /\$\('([^']+)'\)/g;
  let m;
  while ((m = re.exec(script))) referenced.add(m[1]);
  for (const id of referenced) {
    assert.ok(unique.has(id), `script references missing DOM id: ${id}`);
  }
  for (const id of ['maint-dialog', 'maint-confirm-input', 'maint-confirm-submit', 'maint-ack-risk', 'maint-ack-dependents', 'maint-result', 'maint-busy', 'btn-maint-backup', 'btn-maint-refresh']) {
    assert.ok(unique.has(id), `missing maintenance element id ${id}`);
  }
});

test('strong confirmation dialog gates submit on exact phrase, risk ack and dependent ack', () => {
  assert.ok(html.includes('<dialog id="maint-dialog"'));
  assert.ok(html.includes('id="maint-phrase"'));
  assert.ok(html.includes('id="maint-confirm-input"'));
  assert.ok(html.includes('id="maint-ack-risk"'));
  assert.ok(html.includes('id="maint-ack-dependents"'));
  assert.ok(html.includes('id="maint-confirm-submit" class="danger" disabled'));

  const script = scriptSource();
  assert.ok(script.includes("$('maint-confirm-input').value === phrase"), 'must require exact typed confirmation phrase');
  assert.ok(script.includes("const depOk = !depVisible || $('maint-ack-dependents').checked"));
  assert.ok(script.includes("$('maint-confirm-submit').disabled = !(typedOk && riskOk && depOk)"));
  assert.ok(script.includes("body.acknowledgeDependents = true"), 'full uninstall must send dependent acknowledgement');
  assert.ok(script.includes('confirmPhrase'), 'dialog must use server-provided confirm phrase');
  assert.ok(script.includes('showModal'), 'dialog must be modal');
  assert.ok(script.includes('op.deletes') || script.includes('maint-dialog-deletes'));
  assert.ok(script.includes('maint-dialog-preserves'));
});

test('UI renders install sources, shared dependencies, disk stats, external paths, backups and restore instructions', () => {
  const script = scriptSource();
  for (const field of [
    'installSources', 'sharedDependencies', 'externalPaths', 'disk', 'backups',
    'restore', 'lastOperation', 'confirmPhrase', 'deletes', 'preserves', 'allowed',
    'busy', 'reinstallInBackground'
  ]) {
    assert.ok(script.includes(field), `UI script must consume maintenance field ${field}`);
  }
  assert.ok(script.includes('activeSource') && script.includes('bundled') && script.includes('global'));
  assert.ok(script.includes('agents-hub'), 'must explain global agents are managed by agents-hub');
  assert.ok(script.includes('Agent 配置中心'), 'must point global management to agents-hub UI');
  assert.ok(script.includes('maint-disk-rows') && script.includes('fmtBytes'));
  assert.ok(script.includes('maint-dependents') && script.includes('maint-external'));
  assert.ok(script.includes('maint-backups') && script.includes('maint-restore'));
  assert.ok(script.includes('RESTORE') || html.includes('恢复说明'));
});

test('UI shows background progress polling and disables concurrent/unsafe actions', () => {
  const script = scriptSource();
  assert.ok(script.includes('startMaintenancePoll'));
  assert.ok(script.includes('setInterval'));
  assert.ok(script.includes("api('/install')"), 'reinstall must reuse existing install progress polling');
  assert.ok(script.includes('startInstallPoll()'), 'reinstall must start existing install poll');
  assert.ok(script.includes('data-maint-op') && script.includes('opsDisabled'));
  assert.ok(script.includes('btn.disabled = opsDisabled'));
  assert.ok(script.includes('err.status === 409'), 'must handle busy/concurrent 409 responses');
  assert.ok(script.includes('maint-busy'));
});

test('UI warns about backup space/sensitive data, session interruption, external shared impact and plugin-center shell uninstall', () => {
  const script = scriptSource();
  const visible = html + '\n' + script;
  for (const needle of [
    '备份会额外占用',
    '包含账号与密钥等敏感数据',
    '敏感数据',
    '正在运行的工作台/Agent 会话会被中断',
    '会话会被中断',
    '备份创建或校验失败',
    '不会修改任何数据',
    '共享依赖',
    '功能退化',
    '不会删除其他插件',
    '共享运行库',
    '全局 Agent 入口',
    'LWT 插件中心卸载 CloudCLI 外壳插件',
    '恢复说明',
    '软链接',
    '路径穿越'
  ]) {
    assert.ok(visible.includes(needle), `UI must include warning/notice: ${needle}`);
  }
});

test('maintenance rendering avoids innerHTML for dynamic values', () => {
  const script = scriptSource();
  const maintStart = script.indexOf('function el(');
  assert.ok(maintStart > 0, 'maintenance helper block expected');
  const maintBlock = script.slice(maintStart);
  assert.equal(maintBlock.includes('innerHTML'), false, 'new maintenance UI must use textContent/DOM APIs');
  assert.equal(maintBlock.includes('insertAdjacentHTML'), false);
  assert.ok(maintBlock.includes('textContent'));
});

test('UI handles accepted maintenance jobs via job polling and tolerates gateway 502/timeouts', () => {
  const script = scriptSource();
  assert.ok(script.includes('maintenance/jobs/'), 'UI must poll GET /maintenance/jobs/:jobId');
  assert.ok(script.includes('res.accepted'), 'UI must treat accepted responses as background jobs');
  assert.ok(script.includes('startMaintenancePoll({ jobId: res.jobId })'), 'accepted responses must start job polling');
  assert.ok(script.includes('isGatewayOrTimeout(err)'), 'UI must detect gateway 502/timeout/android network failures');
  assert.ok(script.includes('beginGatewayRecovery'), 'UI must enter server-state recovery after gateway failures');
  assert.ok(script.includes('正在查询服务端任务状态') || html.includes('正在查询服务端任务状态'), 'UI must tell the user it is querying server-side state');
  assert.ok(script.includes('维护任务进行中') || html.includes('维护任务进行中'), 'UI must show background progress');
  assert.ok(script.includes("job.state === 'succeeded'"), 'UI must handle terminal job success');
  assert.ok(script.includes("job.state === 'failed'"), 'UI must handle terminal job failure');
  assert.ok(script.includes('gatewayRecovery.polls >= 4'), 'UI must stop recovery polling when the server never accepted the request');
  assert.ok(script.includes('keep polling'), 'polling loops must keep running through transient gateway/bridge errors');
  assert.ok(script.includes('/maintenance/backup') && script.includes('startMaintenancePoll({ jobId: res.jobId })'), 'manual backup must use the same async job polling');
  assert.ok(script.includes('requestId: newRequestId()'), 'UI must send an idempotency requestId with maintenance mutations');
  assert.ok(script.includes('timeoutMs: 15000'), 'maintenance POSTs must use a bounded timeout so gateway failures transition to recovery polling');
  assert.ok(!/localStorage|sessionStorage/.test(script), 'must not persist maintenance state in web storage');
});

function extractFunction(script, signature) {
  const start = script.indexOf(signature);
  assert.ok(start >= 0, `missing function ${signature}`);
  const parenStart = script.indexOf('(', start);
  let pDepth = 0;
  let bodySearchFrom = start;
  if (parenStart >= 0) {
    for (let i = parenStart; i < script.length; i += 1) {
      if (script[i] === '(') pDepth += 1;
      else if (script[i] === ')') {
        pDepth -= 1;
        if (pDepth === 0) {
          bodySearchFrom = i + 1;
          break;
        }
      }
    }
  }
  const braceStart = script.indexOf('{', bodySearchFrom);
  assert.ok(braceStart > start, `missing body for ${signature}`);
  let depth = 0;
  for (let i = braceStart; i < script.length; i += 1) {
    if (script[i] === '{') depth += 1;
    else if (script[i] === '}') {
      depth -= 1;
      if (depth === 0) return script.slice(start, i + 1);
    }
  }
  throw new Error(`unbalanced braces for ${signature}`);
}

test('poll backoff helper grows exponentially, is jittered and capped', () => {
  const script = scriptSource();
  const constants = script.slice(script.indexOf('const POLL_BASE_MS'), script.indexOf('function pollBackoffDelay'));
  const fn = extractFunction(script, 'function pollBackoffDelay');
  const ctx = {};
  vm.runInNewContext(`${constants}\n${fn}\nthis.backoff = pollBackoffDelay;`, ctx);
  const backoff = ctx.backoff;
  assert.equal(typeof backoff, 'function');
  assert.ok(constants.includes('POLL_BASE_MS = 1500'));
  assert.ok(constants.includes('POLL_MAX_MS = 12000'));
  assert.ok(constants.includes('POLL_JITTER_RATIO = 0.2'));

  const minRand = { random: () => 0 };
  const maxRand = { random: () => 1 };
  const midRand = { random: () => 0.5 };
  assert.equal(backoff(1, midRand), 1500);
  assert.equal(backoff(2, midRand), 3000);
  assert.equal(backoff(3, midRand), 6000);
  assert.equal(backoff(4, midRand), 12000);
  assert.equal(backoff(9, midRand), 12000, 'must cap at POLL_MAX_MS');
  assert.equal(backoff(1, minRand), 1500, 'jitter lower bound is clamped to base');
  assert.equal(backoff(4, minRand), 9600);
  assert.equal(backoff(4, maxRand), 12000, 'jitter must not exceed cap');
  assert.equal(backoff(1, { random: () => 0, base: 1500, cap: 15000, jitter: 0 }), 1500);
  assert.ok(backoff(2, maxRand) > backoff(1, maxRand), 'must grow with attempts');
  assert.ok(backoff(2, { random: () => 0 }) !== backoff(2, { random: () => 1 }), 'must include jitter');
});

test('maintenance and install polls use single-flight exponential backoff with reset', () => {
  const script = scriptSource();
  const installBody = extractFunction(script, 'function startInstallPoll');
  const maintBody = extractFunction(script, 'function startMaintenancePoll');
  const finishBody = extractFunction(script, 'function finishMaintenancePoll');

  for (const [name, body] of [['install', installBody], ['maintenance', maintBody]]) {
    assert.ok(body.includes('setTimeout'), `${name} poll must schedule with setTimeout`);
    assert.equal(body.includes('setInterval'), false, `${name} poll must not use setInterval`);
    assert.ok(body.includes('inFlight'), `${name} poll must guard single in-flight request`);
    assert.ok(body.includes('if (state.stopped || state.inFlight) return'), `${name} poll must be single-flight`);
    assert.ok(body.includes('state.inFlight = true') && body.includes('state.inFlight = false'));
    assert.ok(body.includes('pollBackoffDelay(state.attempt)'), `${name} poll must back off on transient errors`);
    assert.ok(body.includes('POLL_MAX_ATTEMPT'), `${name} poll must cap attempt counter`);
    assert.ok(body.includes('state.attempt = 0'), `${name} poll must reset backoff on success/progress`);
    assert.ok(body.includes('resetBackoff'), `${name} poll must expose resetBackoff for manual operations`);
    assert.ok(body.includes('clearTimeout'), `${name} poll must clear pending timer on stop`);
    assert.equal(body.includes('clearInterval'), false, `${name} poll must not rely on clearInterval`);
  }
  assert.ok(installBody.includes('/* keep polling'), 'install poll must keep running through transient errors');
  assert.ok(maintBody.includes('/* keep polling through transient 502/timeouts'), 'maintenance poll must keep running through transient errors');
  assert.ok(finishBody.includes('clearTimeout'), 'finishMaintenancePoll must clear the scheduled timer');

  assert.ok(script.includes('startInstallPoll({ reset: true })'), 'manual install must reset install backoff');
  assert.ok(script.includes('startMaintenancePoll({ jobId: res.jobId })'), 'new jobs must reset maintenance backoff via jobId');
  assert.ok(script.includes('startMaintenancePoll({ reset: true })'), 'manual/gateway recovery must reset maintenance backoff');
});
