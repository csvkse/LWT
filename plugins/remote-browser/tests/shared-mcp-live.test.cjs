'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const runtime = path.resolve(__dirname, '../mcp-runtime');
const load = require('node:module').createRequire(path.join(runtime, 'package.json'));
const {createSharedPlaywrightMcp} = require('../lib/playwright-mcp');
test('official MCP SDK: two clients, one worker, CDP, handback and restart', {
  skip: !fs.existsSync(path.join(runtime,'node_modules/@playwright/mcp')), timeout: 45000
}, async t => {
  const {Client} = load('@modelcontextprotocol/sdk/client/index.js');
  const {StreamableHTTPClientTransport} = load('@modelcontextprotocol/sdk/client/streamableHttp.js');
  const dir = fs.mkdtempSync('/tmp/lwt-mcp-test-');
  const old = process.env.REMOTE_BROWSER_VOLUME_DIR;
  process.env.REMOTE_BROWSER_VOLUME_DIR = dir;
  let browser, endpoint = 'http://127.0.0.1:1';
  const clients = [];
  const gateway = createSharedPlaywrightMcp({runtime, listenPort:0,
    wakeBrowser:async () => ({cdpEndpoint:endpoint,epoch:1})});
  t.after(async () => {
    await Promise.allSettled(clients.map(c=>c.close()));
    await gateway.close();
    if (browser) await browser.close();
    if (old === undefined) delete process.env.REMOTE_BROWSER_VOLUME_DIR;
    else process.env.REMOTE_BROWSER_VOLUME_DIR = old;
    fs.rmSync(dir,{recursive:true,force:true});
  });
  if (process.env.LWT_TEST_CHROMIUM) {
    const profile = path.join(dir,'profile');
    browser = await load('playwright').chromium.launchPersistentContext(profile,{
      executablePath:process.env.LWT_TEST_CHROMIUM, headless:true,
      args:['--remote-debugging-port=0','--disable-gpu']
    });
    const port = fs.readFileSync(path.join(profile,'DevToolsActivePort'),'utf8').split('\n')[0];
    endpoint = 'http://127.0.0.1:' + port;
  }
  await gateway.applyConfig({sharedPlaywrightMcpEnabled:true});
  async function connect() {
    const {url,headers} = gateway.getCredentials();
    const c = new Client({name:'lwt-test',version:'1'});
    clients.push(c);
    await c.connect(new StreamableHTTPClientTransport(new URL(url),{requestInit:{headers}}));
    assert.ok((await c.listTools()).tools.some(tool=>tool.name==='browser_snapshot'));
    return c;
  }
  const pair = await Promise.all([connect(),connect()]);
  const pid = gateway.status().backend.pid;
  assert.ok(pid);
  assert.equal(gateway.status().sessions,2);
  if (browser) for (const c of pair) {
    const result = await c.callTool({name:'browser_snapshot',arguments:{}});
    assert.ok(!result.isError,JSON.stringify(result.content).slice(0,300));
    assert.equal(gateway.status().backend.pid,pid);
  }
  await gateway.enterHuman();
  assert.equal(gateway.status().backend.running,false);
  gateway.leaveHuman();
  await connect();
  assert.notEqual(gateway.status().backend.pid,pid);
});
