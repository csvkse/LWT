'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { fork } = require('node:child_process');
const PINNED_PLAYWRIGHT_MCP_VERSION = '0.0.88';

function resolvePlaywrightMcpInstall(dir, options = {}) {
  let pkg;
  try { pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')); }
  catch { throw Object.assign(new Error('Install pinned MCP runtime first'), {code:'MCP_PACKAGE_MISSING'}); }
  if (pkg.name !== '@playwright/mcp' || pkg.version !== (options.expectedVersion || PINNED_PLAYWRIGHT_MCP_VERSION))
    throw Object.assign(new Error('Playwright MCP version mismatch'), {code:'MCP_VERSION_MISMATCH'});
}

function createOfficialBackendFactory({runtime}) {
  return { async start({cdpEndpoint}) {
    resolvePlaywrightMcpInstall(path.join(runtime, 'node_modules/@playwright/mcp'));
    const dir = fs.mkdtempSync('/tmp/lwt-pw-');
    const socketPath = path.join(dir, 'mcp.sock');
    const child = fork(path.join(__dirname, 'playwright-mcp-worker.js'), [runtime, socketPath, cdpEndpoint], {
      execArgv: [], cwd: dir, silent: true, env: { HOME: dir, PATH: process.env.PATH }
    });
    child.stdout.resume();
    child.stderr.resume();
    const done = new Promise(resolve => {
      const finish = () => { fs.rmSync(dir, {recursive:true, force:true}); resolve(); };
      child.once('exit', finish);
      child.once('error', () => { if (!child.pid) finish(); });
    });
    async function stop() {
      if (child.exitCode === null && !child.signalCode) child.kill('SIGTERM');
      const timer = setTimeout(() => child.kill('SIGKILL'), 2500);
      await done;
      clearTimeout(timer);
    }
    try {
      await new Promise((resolve, reject) => {
        const fail = () => reject(new Error('MCP worker startup failed'));
        const timer = setTimeout(fail, 15000);
        child.once('message', msg => { clearTimeout(timer); msg === 'ready' ? resolve() : fail(); });
        done.then(() => { clearTimeout(timer); fail(); });
      });
    } catch (error) { await stop(); throw error; }
    return { socketPath, pid:child.pid, stop,
      onExit: fn => done.then(fn),
      onExpired: fn => child.on('message', msg => { if (msg?.expired) fn(msg.expired); }),
      get running() { return child.exitCode === null && !child.signalCode; } };
  }};
}
module.exports = { PINNED_PLAYWRIGHT_MCP_VERSION, resolvePlaywrightMcpInstall, createOfficialBackendFactory };
