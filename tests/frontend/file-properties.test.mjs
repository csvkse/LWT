import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { test } from 'node:test';

const appBase = new URL('../../src/LinuxWebTool.WebHost/wwwroot/app/', import.meta.url);
const plain = (v) => JSON.parse(JSON.stringify(v));

async function loadPermUtils() {
  const context = vm.createContext({ Number, Object, String, Boolean, parseInt, Date, Math });
  const src = await readFile(new URL('utils/filePermissions.js', appBase), 'utf8');
  const mod = new vm.SourceTextModule(src, { context });
  await mod.link(() => { throw new Error('Unexpected import'); });
  await mod.evaluate();
  return mod.namespace;
}

test('FPROP-01: 八进制与 POSIX 权限标志双向转换准确（含 suid/sgid/sticky）', async () => {
  const p = await loadPermUtils();
  assert.equal(p.parseOctalMode('755'), 0o755);
  assert.equal(p.parseOctalMode('4755'), 0o4755);
  assert.equal(p.parseOctalMode('0644'), 0o644);
  assert.equal(p.parseOctalMode('0999'), null);
  assert.equal(p.parseOctalMode('12'), null);
  assert.equal(p.formatOctalMode(0o755), '0755');
  assert.equal(p.formatOctalMode(0o1777), '1777');

  const flags = plain(p.modeToFlags('2750'));
  assert.equal(flags.owner.r && flags.owner.w && flags.owner.x, true);
  assert.equal(flags.group.r && !flags.group.w && flags.group.x, true);
  assert.equal(flags.other.r || flags.other.w || flags.other.x, false);
  assert.equal(flags.sgid, true);
  assert.equal(flags.suid, false);
  assert.equal(p.flagsToMode(flags), 0o2750);

  assert.equal(p.formatSymbolicFromOctal('0755', 'directory'), 'drwxr-xr-x');
  assert.equal(p.formatSymbolicFromOctal('4755', 'file'), '-rwsr-xr-x');
  assert.equal(p.formatSymbolicFromOctal('1777', 'directory'), 'drwxrwxrwt');
  assert.equal(p.formatSymbolicFromOctal('0640', 'file'), '-rw-r-----');
});

test('FPROP-02: 字节格式化与时间戳格式化准确', async () => {
  const p = await loadPermUtils();
  assert.equal(p.formatExactBytes(512), '512 B');
  assert.match(p.formatExactBytes(2048), /2\.00 KiB \(2,048 字节\)/);
  assert.equal(p.formatExactBytes(-1), '—');
  assert.equal(p.formatTimestamp(null), '—');
  assert.equal(p.formatTimestamp('0001-01-01T00:00:00Z'), '—');
  assert.match(p.formatTimestamp('2026-12-19T02:00:00Z'), /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
});

test('FPROP-03: FileRowMenu / FilePropertiesModal / FilesView 契约完整且体积达标', async () => {
  const menuSrc = await readFile(new URL('components/files/FileRowMenu.js', appBase), 'utf8');
  assert.match(menuSrc, /'properties'/);
  assert.match(menuSrc, /fire\('properties'\)/);

  const modalSrc = await readFile(new URL('components/files/FilePropertiesModal.js', appBase), 'utf8');
  assert.match(modalSrc, /role="dialog"/);
  assert.match(modalSrc, /aria-modal="true"/);
  assert.match(modalSrc, /@click\.self="close\(\)"/);
  assert.match(modalSrc, /data-testid="files-properties-modal"/);
  assert.match(modalSrc, /API\.files\.properties/);
  assert.match(modalSrc, /API\.files\.calcSize/);
  assert.match(modalSrc, /API\.files\.checksum/);
  assert.match(modalSrc, /API\.files\.permissions/);
  assert.match(modalSrc, /open-disk-explorer/);

  const viewSrc = await readFile(new URL('views/FilesView.js', appBase), 'utf8');
  assert.match(viewSrc, /<FilePropertiesModal/);
  assert.match(viewSrc, /@properties="openProperties\(\$event\)"/);
  assert.match(viewSrc, /openDiskExplorer/);
  assert.ok(viewSrc.split('\n').length <= 2000, 'FilesView 须 <= 2000 行');
  assert.ok(modalSrc.split('\n').length <= 400, 'FilePropertiesModal 须 <= 400 行');
});
