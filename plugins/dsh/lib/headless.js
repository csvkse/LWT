'use strict';

/**
 * dsh headless automation: submit one task, stream newline-delimited events.
 *
 * dsh's headless profile runs a single task to completion, prints the answer on
 * stdout and diagnostics on stderr, and exits 0 on success. `--json` turns
 * stdout into one JSON event per line; `--session-id` adopts a persisted
 * session so a caller can continue the same conversation.
 *
 * This is the piece that must stay plugin-specific: "did the upstream actually
 * produce an answer" is a semantic question whose answer differs for every
 * upstream. Here it is the exit code plus a non-empty final assistant text.
 *
 * @module dsh/headless
 */

const path = require('node:path');
const { resolveLib } = require('./runtime-lib');
const runtime = require('./runtime');
const { loadConfig, loadSecrets } = require('./config');
const { buildEnv, writeModelPatch } = require('./service');

const jobsLib = resolveLib('jobs');

/** Upper bound for one headless run; callers may ask for less, never more. */
const MAX_RUN_MS = 60 * 60 * 1000;
const DEFAULT_RUN_MS = 30 * 60 * 1000;

function clampTimeout(requested) {
  const value = Number(requested);
  if (!Number.isFinite(value) || value <= 0) return DEFAULT_RUN_MS;
  return Math.min(value, MAX_RUN_MS);
}

/**
 * Run one headless task.
 *
 * @param {object} request
 * @param {string} request.task            Task text.
 * @param {string} [request.projectPath]   Working directory; defaults to the workspaces root.
 * @param {string} [request.sessionId]     Adopt a persisted session.
 * @param {string} [request.permissionMode]
 * @param {boolean} [request.json]         Emit NDJSON events instead of the final text.
 * @param {number} [request.timeoutMs]
 * @returns {Promise<{ok: boolean, code: number, sessionId: string|null, output: string,
 *   events: object[], error?: string, hint?: string}>}
 */
async function runTask(request) {
  const config = loadConfig();
  const secrets = loadSecrets();
  const cli = runtime.dshCli();
  if (!cli) {
    return { ok: false, code: -1, sessionId: null, output: '', events: [], error: 'dsh is not installed' };
  }
  const node = runtime.resolveNode();
  if (!node.bin) {
    return { ok: false, code: -1, sessionId: null, output: '', events: [], error: 'no Node.js runtime available' };
  }

  const cwd = request.projectPath || config.workspacesRoot;
  const args = [cli, '--profile', 'headless', '--json'];
  // The headless profile carries the same pinned default model as web, so the
  // generated override has to be applied here too — otherwise this run asks the
  // gateway for a model it does not serve.
  const patchPath = writeModelPatch(
    path.join(config.dshHome || process.env.DSH_HOME || cwd, 'lwt-model.patch.yml'), config);
  if (patchPath) args.push('--patch', patchPath);
  if (request.sessionId) args.push('--session-id', request.sessionId);
  if (request.permissionMode) args.push('--permission-mode', request.permissionMode);
  args.push(request.task);

  const env = buildEnv(config, secrets);
  const chunks = [];
  const result = await jobsLib.run(node.bin, args, {
    cwd,
    env,
    timeoutMs: clampTimeout(request.timeoutMs),
    onLog: (text) => chunks.push(text)
  });

  const output = chunks.join('');
  const events = parseEvents(output);
  const sessionId = extractSessionId(events) || request.sessionId || null;
  const finalText = lastAssistantText(events);

  if (result.code !== 0) {
    return {
      ok: false,
      code: result.code,
      sessionId,
      output,
      events,
      error: result.error || `dsh exited with code ${result.code}`,
      hint: 'check the event log for the provider error; a missing or expired API key is the usual cause'
    };
  }

  // A run that exits cleanly but produced no assistant text is not a success:
  // returning it as one would hand the caller an empty result that looks fine.
  if (!finalText && events.length === 0 && output.trim() === '') {
    return {
      ok: false,
      code: 0,
      sessionId,
      output,
      events,
      error: 'dsh produced no output',
      hint: 'the provider may have rejected the request; verify the API key and model'
    };
  }

  return { ok: true, code: 0, sessionId, output, events, text: finalText };
}

/** Parse newline-delimited JSON, ignoring any non-JSON line. */
function parseEvents(text) {
  const events = [];
  for (const line of String(text).split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed[0] !== '{') continue;
    try { events.push(JSON.parse(trimmed)); } catch { /* skip a partial line */ }
  }
  return events;
}

/** Find a session identifier in any event that carries one. */
function extractSessionId(events) {
  for (const event of events) {
    const id = event && (event.sessionId || event.session_id || (event.session && event.session.id));
    if (typeof id === 'string' && id) return id;
  }
  return null;
}

/** Last assistant text in the event stream, if any. */
function lastAssistantText(events) {
  let text = null;
  for (const event of events) {
    if (!event) continue;
    const candidate = event.text
      || (event.message && typeof event.message.text === 'string' ? event.message.text : null)
      || (event.message && event.message.content && typeof event.message.content === 'string' ? event.message.content : null);
    if (typeof candidate === 'string' && candidate.trim()) text = candidate;
  }
  return text;
}

module.exports = { runTask, parseEvents, extractSessionId, lastAssistantText, clampTimeout, MAX_RUN_MS };
