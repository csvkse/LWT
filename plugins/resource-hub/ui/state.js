// Pure ESM UI state store shared across desktop table and mobile card views.
// Designed for zero-dependency browser execution and direct Node.js unit testing.

export function createHubState() {
  return {
    activeTab: 'search',
    sessionExpired: false,
    types: [],
    providers: [],
    selectedSourceIds: new Set(),
    activeSearchToken: 0,
    activeSearchId: null,
    searchStatus: 'idle',
    sourceStatuses: {},
    results: [],
    selectedResourceIds: new Set(),
    selectedFormats: new Map(),
    selectedFileIds: new Set(),
    downloads: [],
    files: [],
    favorites: [],
    history: [],
    settings: null,
    capabilities: [],
    busyButtons: new Map(),
    buttonErrors: new Map(),
  };
}

export function beginSearchRequest(state) {
  state.activeSearchToken += 1;
  state.searchStatus = 'running';
  state.selectedResourceIds.clear();
  return state.activeSearchToken;
}

// applySearchSnapshot ignores stale responses from superseded search tokens.
export function applySearchSnapshot(state, token, session) {
  if (token !== state.activeSearchToken) {
    return false;
  }
  state.activeSearchId = session.id;
  state.searchStatus = session.status;
  state.sourceStatuses = session.sources || {};

  const flattened = [];
  for (const src of Object.values(state.sourceStatuses)) {
    if (Array.isArray(src.items)) {
      for (const item of src.items) {
        flattened.push(item);
      }
    }
  }
  state.results = flattened;
  // Prune selections no longer in current results.
  const validIds = new Set(flattened.map((r) => r.id));
  for (const id of [...state.selectedResourceIds]) {
    if (!validIds.has(id)) {
      state.selectedResourceIds.delete(id);
    }
  }
  for (const id of [...state.selectedFormats.keys()]) {
    if (!validIds.has(id)) {
      state.selectedFormats.delete(id);
    }
  }
  return true;
}

export function getSelectedFormat(state, resource) {
  if (!resource || !Array.isArray(resource.formats) || resource.formats.length === 0) {
    return '';
  }
  const chosen = state.selectedFormats.get(resource.id);
  if (chosen && resource.formats.some((f) => f.formatId === chosen)) {
    return chosen;
  }
  return resource.formats[0].formatId;
}

export function setSelectedFormat(state, resourceId, formatId) {
  if (formatId) {
    state.selectedFormats.set(resourceId, formatId);
  } else {
    state.selectedFormats.delete(resourceId);
  }
}

export function collectBatchDownloadItems(state, scriptConvert = '') {
  const items = [];
  let skipped = 0;
  for (const r of state.results) {
    if (!state.selectedResourceIds.has(r.id)) continue;
    if (r.rightsStatus === 'unknown' || !Array.isArray(r.formats) || r.formats.length === 0) {
      skipped += 1;
      continue;
    }
    const fmtId = getSelectedFormat(state, r);
    const options = { exportUtf8: true, keepOriginal: true };
    if (scriptConvert) {
      options.scriptConvert = scriptConvert;
    }
    items.push({
      resourceId: r.id,
      formatId: fmtId,
      options,
      idempotencyKey: `batch-${r.id}-${fmtId}-${scriptConvert || 'orig'}`,
    });
  }
  return { items, skipped };
}

export function toggleResourceSelection(state, resourceId, checked) {
  if (checked) {
    state.selectedResourceIds.add(resourceId);
  } else {
    state.selectedResourceIds.delete(resourceId);
  }
}

export function toggleSelectAllResources(state, checked) {
  state.selectedResourceIds.clear();
  if (checked) {
    for (const r of state.results) {
      state.selectedResourceIds.add(r.id);
    }
  }
}

export function setButtonBusy(state, key, busy, errorMsg = '') {
  if (busy) {
    state.busyButtons.set(key, true);
    state.buttonErrors.delete(key);
  } else {
    state.busyButtons.delete(key);
    if (errorMsg) {
      state.buttonErrors.set(key, errorMsg);
    } else {
      state.buttonErrors.delete(key);
    }
  }
}

export function buildRelativeApiPath(subpath) {
  const clean = String(subpath || '').replace(/^\/+/, '');
  return `./api/v1/${clean}`;
}
