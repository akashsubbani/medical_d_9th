/*
  Tiny storage layer for the Vercel API.
  Uses an Upstash Redis database over its REST API (no npm packages needed).
  Add it in Vercel: Project > Storage > Create Database > Upstash for Redis.
  Vercel then sets KV_REST_API_URL and KV_REST_API_TOKEN (or the UPSTASH_* names).

  Optional: set APP_PIN in Vercel's Environment Variables. The app then asks
  for that PIN before it can read or write any patient data.
*/
'use strict';

const PATIENTS = 'md:patients'; // hash: patient key -> JSON
const DOSES = 'md:doses';       // list: newest first, JSON per dispense
const MAX_DOSES = 5000;

function redisConfig() {
  const url = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
  return url && token ? { url: url.replace(/\/$/, ''), token } : null;
}

async function pipeline(commands) {
  const cfg = redisConfig();
  if (!cfg) throw Object.assign(new Error('No database connected'), { status: 503 });
  const r = await fetch(cfg.url + '/pipeline', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + cfg.token, 'Content-Type': 'application/json' },
    body: JSON.stringify(commands),
  });
  if (!r.ok) throw Object.assign(new Error('Database error ' + r.status), { status: 502 });
  const out = await r.json();
  const bad = out.find((x) => x && x.error);
  if (bad) throw Object.assign(new Error('Database error: ' + bad.error), { status: 502 });
  return out.map((x) => x.result);
}

const str = (v, max) => String(v == null ? '' : v).slice(0, max).trim();

function cleanPatient(p) {
  p = p || {};
  const key = str(p.key, 60);
  if (!key) throw Object.assign(new Error('Patient key missing'), { status: 400 });
  if (!str(p.name, 40)) throw Object.assign(new Error('Patient name missing'), { status: 400 });
  return {
    key,
    name: str(p.name, 40), age: str(p.age, 3), gender: str(p.gender, 10),
    id: str(p.id, 12), doctor: str(p.doctor, 40), note: str(p.note, 200),
    createdAt: Number(p.createdAt) || Date.now(), updatedAt: Number(p.updatedAt) || Date.now(),
  };
}

function cleanDose(d) {
  d = d || {};
  const tube = Number(d.tube);
  if (![1, 2, 3].includes(tube)) throw Object.assign(new Error('Tube must be 1-3'), { status: 400 });
  return {
    uid: str(d.uid, 40) || (Date.now().toString(36) + Math.random().toString(36).slice(2, 8)),
    at: Number(d.at) || Date.now(),
    patientKey: str(d.patientKey, 60), patient: str(d.patient, 40), patientId: str(d.patientId, 12),
    tube, tablet: str(d.tablet, 40), left: Number.isFinite(Number(d.left)) ? Number(d.left) : null,
  };
}

const parse = (s) => { try { return JSON.parse(s); } catch (e) { return null; } };

async function listPatients() {
  const [flat] = await pipeline([['HGETALL', PATIENTS]]);
  const list = [];
  // Upstash returns HGETALL as [field, value, field, value, ...]
  for (let i = 1; i < (flat || []).length; i += 2) { const p = parse(flat[i]); if (p) list.push(p); }
  return list.sort((a, b) => b.updatedAt - a.updatedAt);
}

async function savePatient(p) {
  const c = cleanPatient(p);
  await pipeline([['HSET', PATIENTS, c.key, JSON.stringify(c)]]);
  return c;
}

async function deletePatient(key) {
  await pipeline([['HDEL', PATIENTS, str(key, 60)]]);
}

async function listDoses(patientKey, limit) {
  const [rows] = await pipeline([['LRANGE', DOSES, '0', String(MAX_DOSES - 1)]]);
  let list = (rows || []).map(parse).filter(Boolean);
  if (patientKey) list = list.filter((d) => d.patientKey === patientKey);
  return list.slice(0, Math.max(1, Math.min(MAX_DOSES, Number(limit) || 500)));
}

async function addDoses(items) {
  const clean = (Array.isArray(items) ? items : [items]).slice(0, 200).map(cleanDose);
  if (!clean.length) return [];
  clean.sort((a, b) => a.at - b.at); // oldest pushed first, so newest ends up at the head
  await pipeline([['LPUSH', DOSES, ...clean.map((d) => JSON.stringify(d))], ['LTRIM', DOSES, '0', String(MAX_DOSES - 1)]]);
  return clean;
}

async function clearDoses() {
  await pipeline([['DEL', DOSES]]);
}

// ---- request helpers ----
function checkPin(req) {
  const pin = process.env.APP_PIN;
  if (!pin) return true;
  return String(req.headers['x-app-pin'] || '') === String(pin);
}

function send(res, status, body) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(body));
}

async function readBody(req) {
  if (req.body !== undefined) return typeof req.body === 'string' ? parse(req.body) : req.body;
  let data = '';
  for await (const chunk of req) { data += chunk; if (data.length > 200000) break; }
  return data ? parse(data) : null;
}

// Wraps a handler with PIN check and error handling.
function route(handlers) {
  return async (req, res) => {
    try {
      if (!checkPin(req)) return send(res, 401, { error: 'Wrong or missing PIN' });
      const h = handlers[req.method];
      if (!h) return send(res, 405, { error: 'Method not allowed' });
      const query = new URL(req.url, 'http://x').searchParams;
      const body = ['POST', 'PUT'].includes(req.method) ? await readBody(req) : null;
      return send(res, 200, await h({ query, body }));
    } catch (e) {
      return send(res, e.status || 500, { error: e.message || 'Server error' });
    }
  };
}

module.exports = {
  redisConfig, listPatients, savePatient, deletePatient, listDoses, addDoses, clearDoses,
  checkPin, send, route, cleanPatient, cleanDose,
};
