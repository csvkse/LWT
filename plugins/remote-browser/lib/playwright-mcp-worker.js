'use strict';
// One worker per bridge. Its socket is inside a private 0700 directory.
const [runtime, socketPath, cdpEndpoint] = process.argv.slice(2);
const load = require('node:module').createRequire(require('node:path').join(runtime, 'package.json'));
const { createConnection } = load('@playwright/mcp');
const { StreamableHTTPServerTransport } = load('@modelcontextprotocol/sdk/server/streamableHttp.js');
const { randomUUID } = require('node:crypto');
const sessions = new Map();
let opening = 0;
const activity = new Map();
function forget(id) {
  sessions.delete(id);
  activity.delete(id);
}
setInterval(() => {
  for (const [id, state] of activity) {
    if (state.busy || Date.now() - state.last < 30 * 60000) continue;
    const session = sessions.get(id);
    forget(id);
    session?.close().catch(() => {});
    if (process.connected) process.send({expired:id});
  }
}, 60000).unref();
process.on('disconnect', () => process.exit(0));
const server = require('node:http').createServer(async (req, res) => {
  const id = req.headers['mcp-session-id'];
  let transport = sessions.get(id);
  const state = activity.get(id);
  if (state && req.method === 'POST') state.busy++;
  try {
    if (!transport) {
      if (id || req.method !== 'POST') { res.writeHead(404).end(); return; }
      if (opening + sessions.size >= 32) { res.writeHead(429).end(); return; }
      opening++;
      try {
        const conn = await createConnection({browser:{cdpEndpoint}});
        transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: randomUUID,
          onsessioninitialized: sid => {
            sessions.set(sid, transport);
            activity.set(sid, {busy:0,last:Date.now()});
          }
        });
        conn.onclose = () => forget(transport.sessionId);
        await conn.connect(transport);
      } finally { opening--; }
    }
    await transport.handleRequest(req, res);
  } catch {
    if (!res.headersSent) res.writeHead(500);
    res.end();
  } finally {
    if (state && req.method === 'POST') { state.busy--; state.last = Date.now(); }
    if (!id && transport && !transport.sessionId) await transport.close().catch(() => {});
    if (req.method === 'DELETE' && res.statusCode < 300) forget(id);
  }
});
server.listen(socketPath, () => process.send('ready'));
