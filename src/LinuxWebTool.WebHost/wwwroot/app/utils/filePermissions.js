// POSIX 权限位工具：八进制与 rwx / suid / sgid / sticky 双向转换及元数据格式化。

const SPECIAL_BITS = Object.freeze({ suid: 0o4000, sgid: 0o2000, sticky: 0o1000 });
const ROLE_SHIFTS = Object.freeze({ owner: 6, group: 3, other: 0 });
const PERM_BITS = Object.freeze({ r: 4, w: 2, x: 1 });

export function parseOctalMode(raw) {
  const s = String(raw ?? '').trim();
  if (!/^[0-7]{3,4}$/.test(s)) return null;
  const val = parseInt(s, 8);
  return val >= 0 && val <= 0o7777 ? val : null;
}

export function formatOctalMode(value) {
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0) return '0000';
  return (num & 0o7777).toString(8).padStart(4, '0');
}

export function modeToFlags(raw) {
  const val = typeof raw === 'number' ? raw : (parseOctalMode(raw) ?? 0);
  const roleFlags = (shift) => {
    const bits = (val >> shift) & 7;
    return { r: Boolean(bits & 4), w: Boolean(bits & 2), x: Boolean(bits & 1) };
  };
  return {
    owner: roleFlags(ROLE_SHIFTS.owner),
    group: roleFlags(ROLE_SHIFTS.group),
    other: roleFlags(ROLE_SHIFTS.other),
    suid: Boolean(val & SPECIAL_BITS.suid),
    sgid: Boolean(val & SPECIAL_BITS.sgid),
    sticky: Boolean(val & SPECIAL_BITS.sticky),
  };
}

export function flagsToMode(flags) {
  if (!flags || typeof flags !== 'object') return 0;
  let val = 0;
  for (const [role, shift] of Object.entries(ROLE_SHIFTS)) {
    const f = flags[role] || {};
    let bits = 0;
    for (const [perm, bit] of Object.entries(PERM_BITS)) {
      if (f[perm]) bits |= bit;
    }
    val |= bits << shift;
  }
  if (flags.suid) val |= SPECIAL_BITS.suid;
  if (flags.sgid) val |= SPECIAL_BITS.sgid;
  if (flags.sticky) val |= SPECIAL_BITS.sticky;
  return val & 0o7777;
}

export function formatSymbolicFromOctal(raw, entryType = 'file') {
  const val = parseOctalMode(raw);
  if (val === null) return '—';
  const typeChar = entryType === 'directory' ? 'd'
    : entryType === 'symlink' ? 'l'
      : entryType === 'char_device' ? 'c'
        : entryType === 'block_device' ? 'b'
          : entryType === 'fifo' ? 'p'
            : entryType === 'socket' ? 's' : '-';
  const bit = (mask, ch) => (val & mask ? ch : '-');
  const execBit = (xMask, sMask, lo, hi) => (val & sMask ? (val & xMask ? lo : hi) : (val & xMask ? 'x' : '-'));
  return [
    typeChar,
    bit(0o400, 'r'), bit(0o200, 'w'), execBit(0o100, 0o4000, 's', 'S'),
    bit(0o040, 'r'), bit(0o020, 'w'), execBit(0o010, 0o2000, 's', 'S'),
    bit(0o004, 'r'), bit(0o002, 'w'), execBit(0o001, 0o1000, 't', 'T'),
  ].join('');
}

export function formatExactBytes(n) {
  const num = Number(n);
  if (!Number.isFinite(num) || num < 0) return '—';
  const formatted = Math.round(num).toLocaleString('en-US');
  if (num < 1024) return `${formatted} B`;
  const units = ['KiB', 'MiB', 'GiB', 'TiB'];
  let v = num / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i += 1; }
  return `${v.toFixed(2)} ${units[i]} (${formatted} 字节)`;
}

export function formatTimestamp(value) {
  if (!value) return '—';
  const d = new Date(value);
  if (Number.isNaN(d.getTime()) || d.getFullYear() <= 1970) return '—';
  const pad = (x) => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export const ENTRY_TYPE_LABELS = Object.freeze({
  file: '普通文件',
  directory: '文件夹',
  symlink: '符号链接',
  char_device: '字符设备',
  block_device: '块设备',
  fifo: '命名管道 (FIFO)',
  socket: '套接字 (Socket)',
});
