// /api/doses  (dispense / dosage history)
//   GET ?patient=key&limit=500  -> { doses: [...] }  newest first
//   POST {doses: [...]}         -> { saved: n }
//   DELETE                      -> { ok: true }      clears the whole history
'use strict';
const store = require('./_lib/store');

module.exports = store.route({
  GET: async ({ query }) => ({ doses: await store.listDoses(query.get('patient'), query.get('limit')) }),
  POST: async ({ body }) => ({ saved: (await store.addDoses(body && (body.doses || body.dose))).length }),
  DELETE: async () => { await store.clearDoses(); return { ok: true }; },
});
