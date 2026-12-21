// In-memory stand-in for the Upstash REST /pipeline endpoint, for tests and local dev.
'use strict';
function createFakeRedis() {
  const hashes = new Map(), lists = new Map();
  const run = ([cmd, key, ...a]) => {
    switch (cmd.toUpperCase()) {
      case 'HSET': { const h = hashes.get(key) || new Map(); for (let i = 0; i < a.length; i += 2) h.set(a[i], a[i + 1]); hashes.set(key, h); return 1; }
      case 'HGETALL': return [...(hashes.get(key) || new Map())].flat();
      case 'HDEL': { const h = hashes.get(key); return h && h.delete(a[0]) ? 1 : 0; }
      case 'LPUSH': { const l = lists.get(key) || []; a.forEach((v) => l.unshift(v)); lists.set(key, l); return l.length; }
      case 'LTRIM': { const l = lists.get(key) || []; lists.set(key, l.slice(Number(a[0]), Number(a[1]) + 1)); return 'OK'; }
      case 'LRANGE': return (lists.get(key) || []).slice(Number(a[0]), Number(a[1]) + 1);
      case 'DEL': hashes.delete(key); lists.delete(key); return 1;
      default: return { error: 'unknown ' + cmd };
    }
  };
  const fetchImpl = async (url, opts) => {
    if (opts.headers.Authorization !== 'Bearer test-token') return { ok: false, status: 401, json: async () => ({}) };
    const out = JSON.parse(opts.body).map((c) => { const r = run(c); return r && r.error ? r : { result: r }; });
    return { ok: true, status: 200, json: async () => out };
  };
  return { fetchImpl, hashes, lists };
}
module.exports = { createFakeRedis };
