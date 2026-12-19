export function buildFileBreadcrumbs(path) {
  const nativeRoot = path.match(/^[a-zA-Z]:\//)?.[0] || path.match(/^\/\/[^/]+\/[^/]+\//)?.[0];
  const root = nativeRoot || '/';
  const parts = [{ name: nativeRoot ? '磁盘' : '/', path: '/' }];
  if (nativeRoot) parts.push({ name: root, path: root });
  let current = root.replace(/\/$/, '');
  for (const name of path.slice(root.length).split('/').filter(Boolean)) {
    current += '/' + name;
    parts.push({ name, path: current });
  }
  return parts;
}

// 判断面包屑第 index 项前是否需要绘制 "/" 分隔符（避免 root="/" 或 "C:/" 后出现双斜杠 "/ /"）
export function shouldShowBreadcrumbSeparator(breadcrumbs, index) {
  if (!Array.isArray(breadcrumbs) || index <= 0 || index >= breadcrumbs.length) return false;
  const prevName = String(breadcrumbs[index - 1]?.name ?? '');
  return prevName !== '' && !prevName.endsWith('/');
}

export function normalizeSlashes(path) {
  if (!path) return '';
  return path.replace(/\\+/g, '/').replace(/\/+/g, '/');
}

// 规范化浏览器/选择器路径：收敛重复斜杠、去尾斜杠，同时保留 Windows 盘符与 UNC 根语义
export function normalizeBrowsePath(raw) {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) return '/';
  const isUnc = /^(\/\/|\\\\)[^/\\]+[/\\][^/\\]+/.test(trimmed);
  const slashed = normalizeSlashes(trimmed);
  if (isUnc) {
    const uncPath = ('/' + slashed).replace(/\/+$/, '');
    const segments = uncPath.slice(2).split('/').filter(Boolean);
    return segments.length <= 2 ? `${uncPath}/` : uncPath;
  }
  if (/^[a-zA-Z]:\/?$/.test(slashed)) return `${slashed[0]}:/`;
  if (/^[a-zA-Z]:\//.test(slashed)) return slashed.replace(/\/+$/, '');
  const withLead = slashed.startsWith('/') ? slashed : `/${slashed}`;
  return withLead.replace(/\/+$/, '') || '/';
}

export function getRelativePath(basePath, fullPath) {
  const normBase = normalizeSlashes(basePath || '').replace(/\/+$/, '');
  const normFull = normalizeSlashes(fullPath || '').replace(/\/+$/, '');
  if (!normBase || !normFull) return normFull;
  if (normFull.toLowerCase() === normBase.toLowerCase()) return '';
  if (normFull.toLowerCase().startsWith(normBase.toLowerCase() + '/')) {
    return normFull.slice(normBase.length + 1);
  }
  return normFull;
}

export function inferExcludeRuleOptions(basePath, entry) {
  const rel = getRelativePath(basePath, entry.path);
  const isDir = Boolean(entry.isDir || entry.isDirectory);
  const name = entry.name || (rel ? rel.split('/').pop() : '');
  const options = [];

  if (isDir) {
    options.push({
      label: `全局目录: ${name}/`,
      pattern: `${name}/`,
      description: `排除任意层级名为 "${name}" 的整个子目录`
    });
    if (rel && rel !== name) {
      options.push({
        label: `指定路径: ${rel}/`,
        pattern: `${rel}/`,
        description: `仅排除相对根路径下的 "${rel}/" 目录`
      });
    }
  } else {
    options.push({
      label: `指定文件: ${rel}`,
      pattern: rel,
      description: `仅排除位于 "${rel}" 的特定文件`
    });
    if (rel !== name) {
      options.push({
        label: `全局同名: ${name}`,
        pattern: name,
        description: `排除任意层级下名为 "${name}" 的文件`
      });
    }
    const extIdx = name.lastIndexOf('.');
    if (extIdx > 0 && extIdx < name.length - 1) {
      const ext = name.slice(extIdx);
      options.push({
        label: `同类后缀: *${ext}`,
        pattern: `*${ext}`,
        description: `排除所有后缀为 "${ext}" 的文件`
      });
    }
  }

  return {
    relPath: rel,
    name,
    isDir,
    options
  };
}
