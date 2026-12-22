// Run separately from the static gate because integration tests need local Range sockets.
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const cwd = fileURLToPath(new URL('../', import.meta.url));
const python = process.platform === 'win32' ? 'python' : 'python3';
for (const [bin, ...args] of [
  [process.execPath, 'scripts/check-remote-transcode-gates.mjs'],
  [process.execPath, '--experimental-vm-modules', '--test', 'tests/frontend/video-hls.test.mjs', 'tests/frontend/media-diagnostics.test.mjs'],
  [python, '-B', '-m', 'unittest', 'discover', '-v', '-s', 'plugins/remote-transcode/tests'],
]) {
  const result = spawnSync(bin, args, { cwd, stdio: 'inherit', env: { ...process.env, LWT_MEDIA_STRICT: '1' } });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}
