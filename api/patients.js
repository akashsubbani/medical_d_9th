// /api/patients
//   GET               -> { patients: [...] }
//   POST {patient}    -> { patient }        (create or update by key)
//   DELETE ?key=...   -> { ok: true }
'use strict';
const store = require('./_lib/store');

module.exports = store.route({
  GET: async () => ({ patients: await store.listPatients() }),
  POST: async ({ body }) => ({ patient: await store.savePatient(body && body.patient) }),
  DELETE: async ({ query }) => { await store.deletePatient(query.get('key')); return { ok: true }; },
});
