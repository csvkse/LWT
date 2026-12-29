#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const targetIdx = args.indexOf('--target');
const target = targetIdx >= 0 && args[targetIdx + 1] ? args[targetIdx + 1] : 'pfd71';
const outIdx = args.indexOf('--out');
const outDir = outIdx >= 0 && args[outIdx + 1]
  ? path.resolve(args[outIdx + 1])
  : path.resolve(`artifacts/${target}-lwt-ai-suite-${Date.now()}`);

fs.mkdirSync(outDir, { recursive: true });

const suites = [
  {
    name: 'ui-assistant-10rounds',
    script: 'scripts/verify/verify-ui-assistant-10rounds.mjs',
    minPrefixHitPct: 60,
  },
  {
    name: 'story-studio-assistant-10rounds',
    script: 'scripts/verify/verify-story-studio-10rounds.mjs',
    minPrefixHitPct: 40,
  },
  {
    name: 'story-studio-rp-10rounds',
    script: 'scripts/verify/verify-story-studio-rp-10rounds.mjs',
    minPrefixHitPct: 50,
  },
];

const results = [];
let allPassed = true;

for (const s of suites) {
  const subOut = path.join(outDir, s.name);
  console.log(`\n[LWT-AI-SUITE] >>> Running ${s.name} (target=${target}) ...`);
  const t0 = Date.now();
  const res = spawnSync(
    process.execPath,
    [s.script, '--target', target, '--out', subOut],
    { stdio: 'inherit', cwd: process.cwd() }
  );
  const durationSec = Number(((Date.now() - t0) / 1000).toFixed(1));
  const reportPath = path.join(subOut, 'report.json');
  let report = null;
  if (fs.existsSync(reportPath)) {
    try {
      report = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
    } catch {
      report = null;
    }
  }
  const ok = res.status === 0 && (report ? report.passed !== false : true);
  if (!ok) allPassed = false;
  results.push({
    name: s.name,
    exitCode: res.status,
    ok,
    durationSec,
    reportPath: fs.existsSync(reportPath) ? reportPath : null,
    summary: report
      ? {
          passedRounds: report.passedRounds ?? report.passedCount ?? null,
          compactOk: report.compactOk ?? null,
          recallOk: report.recallOk ?? null,
          prefixHitPct: report.prefixHitPct ?? report.gatewayTrace?.prefixHitPct ?? null,
        }
      : null,
  });
}

const summary = {
  target,
  generatedAt: new Date().toISOString(),
  allPassed,
  results,
};
const summaryPath = path.join(outDir, 'summary.json');
fs.writeFileSync(summaryPath, JSON.stringify(summary, null, 2));
console.log(`\n[LWT-AI-SUITE] Summary written to ${summaryPath}`);
console.log(JSON.stringify(summary, null, 2));
process.exit(allPassed ? 0 : 1);
