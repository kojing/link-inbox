// Minimal fake of Confluence Server content-property REST endpoints, enforcing 32KB per property.
// opts.perPage: ページごとに別の保存領域(同期用ページと本体ページを分けるテスト用)
// opts.fail(method, pageId, key): 'offline' か HTTPステータスを返すとその要求を失敗させる
function makeConfluence(opts = {}) {
  const pages = new Map();
  const page = (id) => { const k = opts.perPage ? String(id) : '*'; if (!pages.has(k)) pages.set(k, new Map()); return pages.get(k); };
  const props = page(opts.defaultPage || '100'); // key -> {value, version}
  const stats = { get: 0, list: 0, put: 0, post: 0, del: 0, conflict: 0, maxBytes: 0, log: [] };
  const LIMIT = opts.limit ?? 32768;
  const enc = (v) => new TextEncoder().encode(JSON.stringify(v)).length;
  const json = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body, text: async () => JSON.stringify(body) });
  async function fetch(url, init = {}) {
    await new Promise((r) => setTimeout(r, opts.delay ?? 1));
    const m = url.match(/^\/rest\/api\/content\/(\d+)\/property(\/[^?]*)?(\?.*)?$/);
    if (!m) return json(404, {});
    const key = m[2] ? decodeURIComponent(m[2].slice(1)) : null;
    const method = init.method || 'GET';
    const props = page(m[1]);
    stats.log.push(method + ' ' + m[1] + ' ' + (key || '(list)'));
    if (opts.fail) { const f = opts.fail(method, m[1], key); if (f === 'offline') throw new TypeError('Failed to fetch'); if (f) return json(f, { message: 'injected' }); }
    if (method === 'DELETE') { stats.del++; return props.delete(key) ? json(204, {}) : json(404, {}); }
    if (method === 'GET' && !key) {
      stats.list++;
      if (opts.noList) return json(500, {});
      const q = new URLSearchParams(m[3] || '');
      const start = +q.get('start') || 0, limit = +q.get('limit') || 10;
      const all = [...props].map(([k, p]) => ({ key: k, value: p.value, version: { number: p.version } }));
      return json(200, { results: all.slice(start, start + limit), size: Math.min(limit, all.length - start) });
    }
    if (method === 'GET') { stats.get++; const p = props.get(key); return p ? json(200, { key, value: p.value, version: { number: p.version } }) : json(404, {}); }
    const body = JSON.parse(init.body);
    if (enc(body.value) > LIMIT) return json(413, { message: 'too large ' + enc(body.value) });
    stats.maxBytes = Math.max(stats.maxBytes, enc(body.value));
    if (method === 'POST') {
      stats.post++;
      if (props.has(body.key)) { stats.conflict++; return json(409, { message: 'exists' }); }
      props.set(body.key, { value: body.value, version: 1 }); return json(200, { key: body.key, version: { number: 1 } });
    }
    if (method === 'PUT') {
      stats.put++;
      const p = props.get(key);
      if (!p || body.version.number !== p.version + 1) { stats.conflict++; return json(409, { message: 'stale' }); }
      p.value = body.value; p.version++; return json(200, { key, version: { number: p.version } });
    }
    return json(405, {});
  }
  return { fetch, props, page, stats, enc };
}
module.exports = { makeConfluence };
