/**
 * LWT Ingress & Auth Boundary Adapter for panorama-360.
 */
export class LwtApiAdapter {
  constructor() {
    this.token = new URLSearchParams(window.location.search).get('token') || '';
    this.baseUrl = this.resolveBaseUrl();
  }

  resolveBaseUrl() {
    const path = window.location.pathname || '';
    if (path.startsWith('/plugins/panorama-360')) {
      return '/plugins/panorama-360';
    }
    if (path.startsWith('/api/Plugins/')) {
      return '/plugins/panorama-360';
    }
    return '';
  }

  buildHeaders(extra = {}) {
    const headers = { ...extra };
    if (this.token) {
      headers.Authorization = `Bearer ${this.token}`;
    }
    return headers;
  }

  async requestJson(path, options = {}) {
    const resp = await fetch(`${this.baseUrl}${path}`, {
      ...options,
      headers: this.buildHeaders(options.headers || {}),
    });

    const text = await resp.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }

    if (!resp.ok) {
      const msg = data?.error || data?.message || `HTTP ${resp.status}`;
      throw new Error(msg);
    }
    return data;
  }

  listItems({ q = '', projection = 'all', page = 1, pageSize = 24 } = {}, signal) {
    const params = new URLSearchParams({
      q,
      projection,
      page: String(page),
      pageSize: String(pageSize),
    });
    return this.requestJson(`/api/items?${params.toString()}`, { signal });
  }

  uploadItem(file, { title = '', description = '', projection = 'auto', tags = '' } = {}, signal) {
    const form = new FormData();
    form.append('file', file);
    if (title) form.append('title', title);
    if (description) form.append('description', description);
    if (projection) form.append('projection', projection);
    if (tags) form.append('tags', tags);

    return this.requestJson('/api/items', {
      method: 'POST',
      body: form,
      signal,
    });
  }

  patchItem(id, payload, signal) {
    return this.requestJson(`/api/items/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal,
    });
  }

  deleteItem(id, signal) {
    return this.requestJson(`/api/items/${encodeURIComponent(id)}`, {
      method: 'DELETE',
      signal,
    });
  }

  async fetchBlob(path, signal) {
    const resp = await fetch(`${this.baseUrl}${path}`, {
      headers: this.buildHeaders(),
      signal,
    });
    if (!resp.ok) {
      throw new Error(`图像加载失败 (HTTP ${resp.status})`);
    }
    return resp.blob();
  }

  fetchImageBlob(id, signal) {
    return this.fetchBlob(`/api/items/${encodeURIComponent(id)}/image`, signal);
  }

  fetchThumbBlob(id, signal) {
    return this.fetchBlob(`/api/items/${encodeURIComponent(id)}/thumb`, signal);
  }

  listShares(itemId, signal) {
    const q = itemId ? `?itemId=${encodeURIComponent(itemId)}` : '';
    return this.requestJson(`/api/shares${q}`, { signal });
  }

  createShare(payload, signal) {
    return this.requestJson('/api/shares', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal,
    });
  }

  patchShare(id, payload, signal) {
    return this.requestJson(`/api/shares/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal,
    });
  }

  deleteShare(id, signal) {
    return this.requestJson(`/api/shares/${encodeURIComponent(id)}`, {
      method: 'DELETE',
      signal,
    });
  }

  async isPanoStitcherReady(signal) {
    try {
      const resp = await fetch('/plugins/pano-stitcher/health', {
        headers: this.buildHeaders(),
        signal,
      });
      if (!resp.ok) return false;
      const data = await resp.json().catch(() => null);
      return Boolean(data?.status === 'ok' && data?.opencv === true);
    } catch {
      return false;
    }
  }

  async stitchViaPanoStitcher(task, { signal, onProgress, params } = {}) {
    const tiles = task.tiles || [];
    const payload = { mode: task.mode, title: task.title, totalTiles: tiles.length };
    if (params && typeof params === 'object') payload.params = params;
    const createResp = await fetch('/plugins/pano-stitcher/api/jobs', {
      method: 'POST',
      headers: this.buildHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(payload),
      signal,
    });
    if (!createResp.ok) throw new Error(`创建拼接任务失败 (HTTP ${createResp.status})`);
    const { jobId } = await createResp.json();

    try {
      for (let i = 0; i < tiles.length; i++) {
        if (signal?.aborted) throw new DOMException('已取消拼接', 'AbortError');
        onProgress?.(i + 1, tiles.length, `上传瓦片 ${i + 1}/${tiles.length} (${tiles[i].name})`, Math.round(((i + 1) / tiles.length) * 45));
        const upResp = await fetch(`/plugins/pano-stitcher/api/jobs/${encodeURIComponent(jobId)}/tiles?name=${encodeURIComponent(tiles[i].name)}`, {
          method: 'POST',
          headers: this.buildHeaders({ 'Content-Type': tiles[i].type || 'image/jpeg' }),
          body: tiles[i],
          signal,
        });
        if (!upResp.ok) throw new Error(`上传瓦片 ${tiles[i].name} 失败 (HTTP ${upResp.status})`);
      }

      const runResp = await fetch(`/plugins/pano-stitcher/api/jobs/${encodeURIComponent(jobId)}/run`, {
        method: 'POST',
        headers: this.buildHeaders(),
        signal,
      });
      if (!runResp.ok) throw new Error(`启动 OpenCV 拼接失败 (HTTP ${runResp.status})`);

      while (true) {
        if (signal?.aborted) throw new DOMException('已取消拼接', 'AbortError');
        await new Promise((r) => setTimeout(r, 800));
        const stResp = await fetch(`/plugins/pano-stitcher/api/jobs/${encodeURIComponent(jobId)}`, {
          headers: this.buildHeaders(),
          signal,
        });
        if (!stResp.ok) throw new Error(`查询拼接进度失败 (HTTP ${stResp.status})`);
        const job = await stResp.json();
        const uiPct = 45 + Math.round((job.progress || 0) * 0.5);
        onProgress?.(tiles.length, tiles.length, job.message || 'OpenCV 拼接中...', uiPct);
        if (job.status === 'done') break;
        if (job.status === 'error') throw new Error(job.message || 'OpenCV 拼接失败');
      }

      const resResp = await fetch(`/plugins/pano-stitcher/api/jobs/${encodeURIComponent(jobId)}/result`, {
        headers: this.buildHeaders(),
        signal,
      });
      if (!resResp.ok) throw new Error(`拉取拼接结果失败 (HTTP ${resResp.status})`);
      const blob = await resResp.blob();
      return {
        file: new File([blob], `${task.title}.jpg`, { type: 'image/jpeg' }),
        initialView: { yaw: 0, pitch: 0, fov: 75 },
      };
    } finally {
      fetch(`/plugins/pano-stitcher/api/jobs/${encodeURIComponent(jobId)}`, {
        method: 'DELETE',
        headers: this.buildHeaders(),
      }).catch(() => {});
    }
  }
}
