const RCLONE_BACKENDS = new Set(['webdav', 'sftp', 's3']);
const BOOLEAN_FLAGS = new Set([
  '--allow-other', '--no-check-bucket', '--read-only', '--no-modtime', '--no-seek', '--no-checksum',
  '--dirs-only', '--files-only', '--no-traverse', '--fast-list', '--use-mmap', '--dry-run',
]);
const RESERVED_SMB = new Set(['credentials', 'password']);
const RESERVED_RCLONE = new Set(['--config', '--daemon', '--cache-dir']);
const CACHE_MODES = ['off', 'minimal', 'writes', 'full'].map((v) => ({ Value: v, Label: v }));

export const FALLBACK_SCHEMAS = {
  smb: {
    backend: 'smb', label: 'SMB 挂载选项', fields: [
      { Key: 'vers', Label: 'SMB 协议版本', Type: 'select', DefaultValue: '3.0', Help: '选择 NAS 支持的 SMB 协议版本', Group: '协议', Options: [['1.0', 'SMB 1.0'], ['2.0', 'SMB 2.0'], ['2.1', 'SMB 2.1'], ['3.0', 'SMB 3.0'], ['3.1.1', 'SMB 3.1.1']].map(([Value, Label]) => ({ Value, Label })) },
      { Key: 'iocharset', Label: '字符集', Type: 'select', DefaultValue: 'utf8', Help: '文件名编码，默认 utf8', Group: '协议', Options: [{ Value: 'utf8', Label: 'UTF-8' }] },
      { Key: 'uid', Label: 'UID', Type: 'number', DefaultValue: null, Help: '挂载文件属主 UID', Group: '权限', Validation: { Min: 0 } },
      { Key: 'gid', Label: 'GID', Type: 'number', DefaultValue: null, Help: '挂载文件属组 GID', Group: '权限', Validation: { Min: 0 } },
      { Key: 'file_mode', Label: '文件权限', Type: 'text', DefaultValue: '0755', Help: '八进制权限位，如 0644', Group: '权限', Validation: { Pattern: '^[0-7]{3,4}$', Message: '文件权限须为 3~4 位八进制数字' } },
      { Key: 'dir_mode', Label: '目录权限', Type: 'text', DefaultValue: '0755', Help: '八进制权限位，如 0755', Group: '权限', Validation: { Pattern: '^[0-7]{3,4}$', Message: '目录权限须为 3~4 位八进制数字' } },
      { Key: 'ro', Label: '只读挂载', Type: 'checkbox', DefaultValue: 'false', Help: '以只读方式挂载共享', Group: '权限' },
      { Key: 'echo_interval', Label: '心跳间隔（秒）', Type: 'number', DefaultValue: '10', Help: '缩短远端失联时内核阻塞窗口', Group: '可靠性', Validation: { Min: 1, Max: 600 } },
      { Key: 'nobrl', Label: '禁用字节范围锁', Type: 'checkbox', DefaultValue: 'false', Help: '避免部分 NAS 的锁协商卡死', Group: '可靠性' },
    ],
  },
  webdav: {
    backend: 'webdav', label: 'WebDAV 挂载选项', fields: [
      { Key: '--vfs-cache-mode', Label: 'VFS 缓存模式', Type: 'select', DefaultValue: 'writes', Help: '写缓存模式，writes 兼顾性能与安全', Group: '缓存', Options: CACHE_MODES },
      { Key: '--vfs-cache-max-size', Label: '最大缓存大小', Type: 'text', DefaultValue: '1G', Help: '例如 512M / 1G / 10G', Group: '缓存' },
      { Key: '--dir-cache-time', Label: '目录缓存时间', Type: 'text', DefaultValue: '5m', Help: '例如 5m / 1h', Group: '缓存' },
      { Key: '--poll-interval', Label: '轮询间隔', Type: 'text', DefaultValue: '0', Help: '远端变更轮询间隔，0 表示禁用', Group: '缓存' },
      { Key: '--vfs-write-back', Label: '写回延迟', Type: 'text', DefaultValue: '5s', Help: '延迟写回远端的时间窗口', Group: '缓存' },
      { Key: '--timeout', Label: '远端超时', Type: 'text', DefaultValue: '1m', Help: '远端请求超时时间', Group: '网络' },
      { Key: '--allow-other', Label: '允许其他用户访问', Type: 'checkbox', DefaultValue: 'false', Help: '允许非挂载进程访问该挂载点', Group: '访问' },
    ],
  },
  sftp: {
    backend: 'sftp', label: 'SFTP 挂载选项', fields: [
      { Key: '--vfs-cache-mode', Label: 'VFS 缓存模式', Type: 'select', DefaultValue: 'writes', Help: '写缓存模式', Group: '缓存', Options: CACHE_MODES },
      { Key: '--vfs-cache-max-size', Label: '最大缓存大小', Type: 'text', DefaultValue: '1G', Help: '例如 512M / 1G / 10G', Group: '缓存' },
      { Key: '--sftp-concurrency', Label: 'SFTP 并发数', Type: 'number', DefaultValue: '64', Help: '并发请求上限', Group: '传输', Validation: { Min: 1, Max: 1024 } },
      { Key: '--sftp-chunk-size', Label: 'SFTP 分块大小', Type: 'text', DefaultValue: '32Ki', Help: '上传/下载分块大小', Group: '传输' },
      { Key: '--dir-cache-time', Label: '目录缓存时间', Type: 'text', DefaultValue: '5m', Help: '例如 5m / 1h', Group: '缓存' },
      { Key: '--timeout', Label: '远端超时', Type: 'text', DefaultValue: '1m', Help: '远端请求超时时间', Group: '网络' },
      { Key: '--allow-other', Label: '允许其他用户访问', Type: 'checkbox', DefaultValue: 'false', Help: '允许非挂载进程访问该挂载点', Group: '访问' },
    ],
  },
  s3: {
    backend: 's3', label: 'S3 挂载选项', fields: [
      { Key: '--vfs-cache-mode', Label: 'VFS 缓存模式', Type: 'select', DefaultValue: 'writes', Help: '写缓存模式', Group: '缓存', Options: CACHE_MODES },
      { Key: '--vfs-cache-max-size', Label: '最大缓存大小', Type: 'text', DefaultValue: '1G', Help: '例如 512M / 1G / 10G', Group: '缓存' },
      { Key: '--s3-chunk-size', Label: 'S3 分块大小', Type: 'text', DefaultValue: '5Mi', Help: '上传分块大小，至少 5Mi', Group: '传输' },
      { Key: '--s3-upload-concurrency', Label: '上传并发数', Type: 'number', DefaultValue: '4', Help: '并发上传分块数量', Group: '传输', Validation: { Min: 1, Max: 64 } },
      { Key: '--dir-cache-time', Label: '目录缓存时间', Type: 'text', DefaultValue: '5m', Help: '例如 5m / 1h', Group: '缓存' },
      { Key: '--allow-other', Label: '允许其他用户访问', Type: 'checkbox', DefaultValue: 'false', Help: '允许非挂载进程访问该挂载点', Group: '访问' },
      { Key: '--no-check-bucket', Label: '跳过存储桶检查', Type: 'checkbox', DefaultValue: 'false', Help: '避免无 ListBucket 权限时启动失败', Group: '访问' },
    ],
  },
};

export function getFallbackSchema(backend) {
  return FALLBACK_SCHEMAS[String(backend || '').toLowerCase()] || FALLBACK_SCHEMAS.smb;
}

export function isRcloneBackend(backend) {
  return RCLONE_BACKENDS.has(String(backend || '').toLowerCase());
}

function normalizeRcloneKey(key) {
  const trimmed = String(key || '').trim();
  if (trimmed.startsWith('--')) return '--' + trimmed.slice(2).toLowerCase();
  if (trimmed.startsWith('-')) return '-' + trimmed.slice(1).toLowerCase();
  return '--' + trimmed.toLowerCase();
}

function parseBool(value) {
  if (typeof value === 'boolean') return value;
  const normalized = String(value ?? '').trim().toLowerCase();
  return normalized === 'true' || normalized === '1' || normalized === 'yes' || normalized === 'on';
}

function isBoolText(value) {
  const normalized = String(value ?? '').trim().toLowerCase();
  return ['true', 'false', '1', '0', 'yes', 'no', 'on', 'off'].includes(normalized);
}

function splitCliTokens(raw) {
  const result = [];
  let current = '';
  let quote = null;
  for (const ch of String(raw || '')) {
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (/\s/.test(ch)) {
      if (current) { result.push(current); current = ''; }
      continue;
    }
    current += ch;
  }
  if (current) result.push(current);
  return result;
}

export function parseMountOptions(backend, raw) {
  const tokens = [];
  if (!raw || !String(raw).trim()) return tokens;
  if (!isRcloneBackend(backend)) {
    for (const entry of String(raw).split(',').map((s) => s.trim()).filter(Boolean)) {
      const index = entry.indexOf('=');
      if (index < 0) tokens.push({ raw: entry, key: entry.toLowerCase(), value: null });
      else tokens.push({ raw: entry, key: entry.slice(0, index).trim().toLowerCase(), value: entry.slice(index + 1).trim() });
    }
    return tokens;
  }
  const parts = splitCliTokens(raw);
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i];
    if (!part.startsWith('-')) { tokens.push({ raw: part, key: '', value: null }); continue; }
    const equals = part.indexOf('=');
    if (equals > 0) {
      tokens.push({ raw: part, key: normalizeRcloneKey(part.slice(0, equals)), value: part.slice(equals + 1) });
      continue;
    }
    const key = normalizeRcloneKey(part);
    if (!BOOLEAN_FLAGS.has(key) && i + 1 < parts.length && !parts[i + 1].startsWith('-')) {
      const value = parts[++i];
      tokens.push({ raw: `${part} ${value}`, key, value });
    } else {
      tokens.push({ raw: part, key, value: null });
    }
  }
  return tokens;
}

export function serializeMountOptions(backend, tokens) {
  return tokens.map((t) => t.raw).filter(Boolean).join(isRcloneBackend(backend) ? ' ' : ',');
}

export function applyMountOption(backend, raw, field, value) {
  const tokens = parseMountOptions(backend, raw);
  const key = String(field.Key).toLowerCase();
  const isCheckbox = field.Type === 'checkbox';
  const enabled = isCheckbox ? parseBool(value) : (value !== null && value !== undefined && String(value).trim() !== '');
  const textValue = isCheckbox ? null : String(value ?? '').trim();
  const newRaw = enabled ? (isCheckbox ? field.Key : `${field.Key}=${textValue}`) : null;
  const next = [];
  let replaced = false;
  for (const token of tokens) {
    if (token.key === key) {
      if (!replaced && newRaw !== null) {
        next.push({ raw: newRaw, key, value: textValue });
        replaced = true;
      }
      continue;
    }
    next.push(token);
  }
  if (!replaced && newRaw !== null) next.push({ raw: newRaw, key, value: textValue });
  return serializeMountOptions(backend, next);
}

export function defaultOptionsForBackend(backend) {
  const schema = getFallbackSchema(backend);
  const tokens = [];
  for (const field of schema.fields) {
    if (field.DefaultValue === null || field.DefaultValue === undefined) continue;
    if (field.Type === 'checkbox') {
      if (parseBool(field.DefaultValue)) tokens.push({ raw: field.Key, key: field.Key.toLowerCase(), value: null });
      continue;
    }
    tokens.push({ raw: `${field.Key}=${field.DefaultValue}`, key: field.Key.toLowerCase(), value: String(field.DefaultValue) });
  }
  return serializeMountOptions(schema.backend, tokens);
}

export function validateMountOptions(backend, raw) {
  const rclone = isRcloneBackend(backend);
  const schema = getFallbackSchema(backend);
  const reserved = rclone ? RESERVED_RCLONE : RESERVED_SMB;
  const unknown = [];
  const invalid = [];
  if (raw && /[\u0000-\u001f]/.test(String(raw))) invalid.push('挂载选项不能包含控制字符');
  for (const token of parseMountOptions(backend, raw)) {
    if (!token.key) {
      if (rclone) invalid.push(`仅支持 --flag 或 --flag=value 形式：${token.raw}`);
      continue;
    }
    if (reserved.has(token.key)) { invalid.push(`禁止覆盖系统保留选项：${token.key}`); continue; }
    const field = schema.fields.find((f) => String(f.Key).toLowerCase() === token.key);
    if (!field) { unknown.push(token.raw); continue; }
    if (field.Type === 'checkbox') {
      if (token.value !== null && !isBoolText(token.value)) invalid.push(`选项 ${token.key} 须为布尔值`);
      continue;
    }
    if (token.value === null || token.value === '') {
      invalid.push(`选项 ${token.key} 缺少取值`);
      continue;
    }
    if (field.Type === 'number') {
      const number = Number(token.value);
      if (Number.isNaN(number)) invalid.push(`选项 ${token.key} 须为数字`);
      else if (field.Validation?.Min !== undefined && number < field.Validation.Min) invalid.push(`选项 ${token.key} 不能小于 ${field.Validation.Min}`);
      else if (field.Validation?.Max !== undefined && number > field.Validation.Max) invalid.push(`选项 ${token.key} 不能大于 ${field.Validation.Max}`);
      continue;
    }
    if (field.Type === 'select') {
      if (field.Options?.length && !field.Options.some((o) => String(o.Value).toLowerCase() === token.value.toLowerCase())) {
        invalid.push(`选项 ${token.key} 取值不合法：${token.value}`);
      }
      continue;
    }
    if (field.Validation?.Pattern) {
      try {
        if (!new RegExp(field.Validation.Pattern).test(token.value)) {
          invalid.push(field.Validation.Message || `选项 ${token.key} 格式不正确`);
        }
      } catch { /* 忽略无法编译的 schema 正则 */ }
    }
  }
  return { unknown, invalid };
}
