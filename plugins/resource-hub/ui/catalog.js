// Only use identifiers extracted from known official paths. Never interpret a
// signal URL as an instruction to download a file.
export function signalQuery(item) {
  const url = String(item.canonical_url || '');
  if (/^https:\/\/www\.gov\.cn\/zhengce\/[a-zA-Z0-9_./-]+\.htm$/.test(url)) {
    return { source: 'gov-cn', type: 'policy', keyword: url };
  }
  const federal = /^https:\/\/www\.federalregister\.gov\/documents\/\d{4}\/\d{2}\/\d{2}\/(\d{4}-\d+)\//.exec(url);
  if (federal) return { source: 'federal-register', type: 'policy', keyword: federal[1] };
  const arxiv = /^https?:\/\/arxiv\.org\/abs\/(\d{4}\.\d{4,5}v[1-9]\d*)$/.exec(url);
  if (arxiv) return { source: 'arxiv', type: 'paper', keyword: arxiv[1] };
  const rfc = /^https?:\/\/(?:www\.)?rfc-editor\.org\/(?:info|rfc)\/rfc([1-9]\d{0,5})(?:\.txt|\.html)?$/.exec(url);
  if (rfc) return { source: 'rfc-editor', type: 'standard', keyword: 'RFC ' + rfc[1] };
  return { keyword: String(item.title || '').slice(0, 256) };
}

export function formatMetadata(resource, types) {
  const fields = types.find(t => t.id === resource.type)?.fields || [];
  return Object.entries(resource.metadata || {}).map(([k, v]) =>
    (fields.find(f => f.key === k)?.label || k) + '：' + v
  ).join(' · ');
}

export function renderFilters(container, type) {
  container.replaceChildren();
  for (const field of type?.fields || []) {
    if (!field.filter) continue;
    const input = document.createElement(field.type === 'enum' ? 'select' : 'input');
    if (field.type === 'enum') {
      input.add(new Option(field.label + '（全部）', ''));
      for (const v of field.values) input.add(new Option(v, v));
    } else {
      input.type = ['date', 'number'].includes(field.type) ? field.type : 'text';
      input.placeholder = field.label + '（精确匹配）';
    }
    input.setAttribute('aria-label', field.label);
    input.dataset.field = field.key;
    container.append(input);
  }
}

export function buildCatalogDraft(values, type) {
  const endpoint = new URL(values.endpoint);
  if (endpoint.protocol !== 'https:' || endpoint.username || endpoint.password ||
      endpoint.search || endpoint.hash || endpoint.port) {
    throw new Error('请填写不含凭据、查询参数和片段的 HTTPS 地址');
  }
  const mapping = { externalId: values.externalId, title: values.title };
  if (values.detailUrl) mapping.detailUrl = values.detailUrl;
  for (const field of type.fields || []) {
    const path = values['metadata.' + field.key];
    if (field.required && !path) throw new Error('缺少必填映射：' + field.label);
    if (path) mapping['metadata.' + field.key] = path;
  }
  if (![values.itemsPath, ...Object.values(mapping)].every(p => p?.startsWith('$.') || p === '$')) {
    throw new Error('请使用 $.字段名，根数组使用 $');
  }
  if (values.parameter && !/^[a-zA-Z][a-zA-Z0-9_.-]*$/.test(values.parameter)) {
    throw new Error('关键词参数名格式不正确');
  }
  return {
    schemaVersion: 1, id: values.id, name: values.name, enabled: false,
    adapter: 'rest-json', resourceTypes: [type.id], capabilities: ['search', 'jump'],
    rightsStatus: 'unknown', baseUrl: endpoint.origin, path: endpoint.pathname,
    allowedHosts: [endpoint.hostname], itemsPath: values.itemsPath, mapping,
    ...(values.parameter ? { query: { [values.parameter]: '{{keyword}}' } }
      : { options: { localFilter: 'title' } }),
  };
}
