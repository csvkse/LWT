// Browser offsets count UTF-16 units. Keep the original line endings on the wire.
export function rangeFor(text, start, end) {
  if (start === end) {
    const lines = text.split('\n');
    let index = 0, offset = 0, fenced = false;
    while (index < lines.length && offset + lines[index].length < start) {
      if (/^\s*(```|~~~)/.test(lines[index])) fenced = !fenced;
      offset += lines[index++].length + 1;
    }
    if (fenced || !lines[index]?.trim()) return null;
    let first = index, last = index;
    while (first && lines[first - 1].trim()) first--;
    while (lines[last + 1]?.trim()) last++;
    if (lines.slice(first, last + 1).some(line => /^\s*(```|~~~|[-*+] |\d+[.)] |>|#)|\|/.test(line))) return null;
    start = offset;
    for (let i = first; i < index; i++) start -= lines[i].length + 1;
    end = start + lines.slice(first, last + 1).join('\n').length;
  }
  const original = text.slice(start, end);
  return original.trim() ? { start, end, original } : null;
}

export function drafts(save, notify) {
  let serial = 0, saved = 0, pending, timer;
  async function drain() {
    while (saved !== serial) {
      const version = serial;
      notify('保存中…');
      await save();
      saved = version;
    }
    notify('已保存');
  }
  function flush() {
    clearTimeout(timer);
    if (pending) return pending;
    if (saved === serial) return Promise.resolve();
    pending = drain().catch(error => {
      notify('保存失败 · ' + error.message);
      throw error;
    }).finally(() => { pending = null; });
    return pending;
  }
  return {
    get dirty() { return saved !== serial; },
    get serial() { return serial; },
    edit() {
      serial++;
      notify('未保存');
      clearTimeout(timer);
      timer = setTimeout(() => flush().catch(() => {}), 800);
    },
    async settle() {
      clearTimeout(timer);
      await pending?.catch(() => {});
    },
    discard() {
      clearTimeout(timer);
      saved = serial;
    },
    flush,
  };
}

// Show only the differing span plus short context for long manuscripts.
export function comparison(before, after) {
  const a = Array.from(before || ''), b = Array.from(after || '');
  let left = 0, right = 0;
  while (left < Math.min(a.length, b.length) && a[left] === b[left]) left++;
  while (right < Math.min(a.length, b.length) - left && a.at(-1-right) === b.at(-1-right)) right++;
  return [a, b].map(chars => {
    const start = Math.max(0, left - 48), end = chars.length - Math.max(0, right - 48);
    return (start ? '…' : '') + chars.slice(start, end).join('') + (end < chars.length ? '…' : '');
  });
}
