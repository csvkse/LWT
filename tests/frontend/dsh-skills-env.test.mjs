import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { buildEnv } = require('../../plugins/dsh/lib/service.js');

function withEnv(overrides, fn) {
  const saved = {};
  for (const [k, v] of Object.entries(overrides)) {
    saved[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

test('dsh buildEnv injects DSH_AGENTS_HOME when LWT_AGENTS_ROOT/skills exists', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lwt-dsh-env-'));
  try {
    const agentsRoot = path.join(tmp, '.agents');
    fs.mkdirSync(path.join(agentsRoot, 'skills'), { recursive: true });
    const dshHome = path.join(tmp, 'dsh-home');
    const workspacesRoot = path.join(tmp, 'works');

    const env = withEnv(
      { LWT_AGENTS_ROOT: agentsRoot, DSH_AGENTS_HOME: undefined, HOME: tmp },
      () => buildEnv({ dshHome, workspacesRoot, extraEnv: {} }, {})
    );

    assert.equal(env.DSH_AGENTS_HOME, agentsRoot);
    assert.equal(env.DSH_HOME, dshHome);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('dsh buildEnv respects explicit extraEnv.DSH_AGENTS_HOME', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lwt-dsh-env-'));
  try {
    const agentsRoot = path.join(tmp, '.agents');
    fs.mkdirSync(path.join(agentsRoot, 'skills'), { recursive: true });
    const customAgents = path.join(tmp, 'custom-agents');
    const dshHome = path.join(tmp, 'dsh-home');
    const workspacesRoot = path.join(tmp, 'works');

    const env = withEnv(
      { LWT_AGENTS_ROOT: agentsRoot, DSH_AGENTS_HOME: undefined, HOME: tmp },
      () => buildEnv({ dshHome, workspacesRoot, extraEnv: { DSH_AGENTS_HOME: customAgents } }, {})
    );

    assert.equal(env.DSH_AGENTS_HOME, customAgents);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
