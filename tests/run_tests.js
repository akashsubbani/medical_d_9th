// npm test: protocol + API tests (no hardware, no real database needed)
'use strict';
const assert = require('assert');
const P = require('../js/protocol');
const { createFakeRedis } = require('./fake_redis');

let passed = 0, failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log('  ok   ' + name); }
  catch (e) { failed++; console.log('  FAIL ' + name + '\n       ' + e.message); }
}

// Minimal req/res pair for the Vercel-style handlers.
function call(handler, method, url, body, headers) {
  return new Promise((resolve) => {
    const req = { method, url, headers: headers || {}, body };
    const res = { statusCode: 200, setHeader() {}, end(s) { resolve({ status: this.statusCode, body: JSON.parse(s) }); } };
    handler(req, res);
  });
}

(async () => {
  console.log('Protocol');
  await test('sanitize strips accents, emoji and pipes', () => {
    assert.strictEqual(P.sanitize('José | Ñandú 💊', 30), 'Jose / Nandu');
  });
  await test('sanitize cuts to the LCD width', () => {
    assert.strictEqual(P.sanitize('Aaaaaaaaaaaaaaaaaaaaaaaaa', 18).length, 18);
  });
  await test('patient line', () => {
    assert.strictEqual(P.buildPatient({ name: 'Ravi Kumar', age: '45 yrs', gender: 'Male', id: 'P-001', note: 'No allergy' }),
      'P|Ravi Kumar|45|Male|P-001|No allergy\n');
  });
  await test('dispense lines', () => {
    assert.strictEqual(P.buildDispense(2), 'D|2\n');
    assert.strictEqual(P.buildDispense(3, true), 'D|3|F\n');
    assert.throws(() => P.buildDispense(4));
    assert.throws(() => P.buildDispense('x'));
  });
  await test('tablet name, count, servo lines', () => {
    assert.strictEqual(P.buildTabletName(1, 'Paracetamol 500mg'), 'T|1|Paracetamol 500mg\n');
    assert.throws(() => P.buildTabletName(1, '   '));
    assert.strictEqual(P.buildCount(2, 1200), 'K|2|999\n');
    assert.strictEqual(P.buildCount(2, -4), 'K|2|0\n');
    assert.strictEqual(P.buildServo(3, 270), 'SV|3|180\n');
  });
  await test('servo open / close / test lines', () => {
    assert.strictEqual(P.buildOpen(1), 'O|1\n');
    assert.strictEqual(P.buildClose(3), 'C|3\n');
    assert.strictEqual(P.buildTest(2), 'TEST|2\n');
    assert.strictEqual(P.buildTest(0), 'TEST|0\n');
    assert.throws(() => P.buildOpen(0));
  });
  await test('servo angle settings line and reply', () => {
    assert.strictEqual(P.buildAngles(1, 10, 170), 'A|1|10|170\n');
    assert.strictEqual(P.buildAngles(2, -5, 300), 'A|2|0|180\n');
    assert.deepStrictEqual(P.parseMessage('ANG|3|5|175'), { type: 'ANG', tube: 3, close: 5, open: 175 });
  });
  await test('dispense mode line and reply', () => {
    assert.strictEqual(P.buildMode(true), 'M|1\n');
    assert.strictEqual(P.buildMode(false), 'M|0\n');
    assert.deepStrictEqual(P.parseMessage('MODE|1'), { type: 'MODE', oneWay: true });
  });
  await test('chunking keeps every byte, 20 per piece', () => {
    const line = P.buildPatient({ name: 'Lakshmi Narayanan', age: 67, gender: 'Female', id: 'P-1002', note: 'Diabetic, take after food' });
    const parts = P.chunk(line, 20);
    assert.ok(parts.every((x) => x.length <= 20));
    assert.strictEqual(parts.join(''), line);
  });
  await test('parse board messages', () => {
    assert.deepStrictEqual(P.parseMessage('DONE|2|Cetirizine 10mg|7'), { type: 'DONE', tube: 2, name: 'Cetirizine 10mg', count: 7 });
    assert.deepStrictEqual(P.parseMessage('TUBE|1|Paracetamol 500mg|10'), { type: 'TUBE', tube: 1, name: 'Paracetamol 500mg', count: 10 });
    assert.strictEqual(P.parseMessage('PAT|Ravi|45|Male|P1|a|b').patient.note, 'a|b');
    assert.deepStrictEqual(P.parseMessage('EMPTY|3'), { type: 'EMPTY', tube: 3 });
    assert.strictEqual(P.parseMessage('hello').type, 'UNKNOWN');
  });
  await test('CSV export escapes commas and quotes', () => {
    const csv = P.toCsv([{ at: Date.UTC(2026, 11, 21, 10, 0), patient: 'Kumar, Ravi', patientId: 'P1', tube: 1, tablet: 'Para "500"', left: 9 }]);
    assert.ok(csv.split('\n')[1].includes('"Kumar, Ravi"'));
    assert.ok(csv.includes('"Para ""500"""'));
  });

  console.log('API');
  process.env.KV_REST_API_URL = 'http://fake-redis';
  process.env.KV_REST_API_TOKEN = 'test-token';
  global.fetch = createFakeRedis().fetchImpl;
  const health = require('../api/health'), patients = require('../api/patients'), doses = require('../api/doses');

  await test('health reports the database', async () => {
    const r = await call(health, 'GET', '/api/health');
    assert.strictEqual(r.body.storage, 'redis');
    assert.strictEqual(r.body.pinRequired, false);
  });
  await test('save, update and list patients', async () => {
    let r = await call(patients, 'POST', '/api/patients', { patient: { key: 'id:p1', name: 'Ravi', age: '45', updatedAt: 1 } });
    assert.strictEqual(r.status, 200);
    await call(patients, 'POST', '/api/patients', { patient: { key: 'id:p2', name: 'Asha', age: '30', updatedAt: 2 } });
    await call(patients, 'POST', '/api/patients', { patient: { key: 'id:p1', name: 'Ravi K', age: '46', updatedAt: 3 } });
    r = await call(patients, 'GET', '/api/patients');
    assert.deepStrictEqual(r.body.patients.map((p) => p.name), ['Ravi K', 'Asha']);
  });
  await test('patient without a name is refused', async () => {
    const r = await call(patients, 'POST', '/api/patients', { patient: { key: 'x' } });
    assert.strictEqual(r.status, 400);
  });
  await test('dosage history newest first, filter by patient', async () => {
    await call(doses, 'POST', '/api/doses', { doses: [
      { uid: 'a', at: 100, patientKey: 'id:p1', patient: 'Ravi', tube: 1, tablet: 'Paracetamol 500mg', left: 9 },
      { uid: 'b', at: 200, patientKey: 'id:p2', patient: 'Asha', tube: 2, tablet: 'Cetirizine 10mg', left: 9 },
    ] });
    await call(doses, 'POST', '/api/doses', { doses: [{ uid: 'c', at: 300, patientKey: 'id:p1', patient: 'Ravi', tube: 3, tablet: 'Vitamin C 500mg', left: 9 }] });
    let r = await call(doses, 'GET', '/api/doses');
    assert.deepStrictEqual(r.body.doses.map((d) => d.uid), ['c', 'b', 'a']);
    r = await call(doses, 'GET', '/api/doses?patient=id%3Ap1');
    assert.deepStrictEqual(r.body.doses.map((d) => d.uid), ['c', 'a']);
  });
  await test('bad tube number refused', async () => {
    const r = await call(doses, 'POST', '/api/doses', { doses: [{ tube: 7 }] });
    assert.strictEqual(r.status, 400);
  });
  await test('delete patient and clear history', async () => {
    await call(patients, 'DELETE', '/api/patients?key=id%3Ap2');
    let r = await call(patients, 'GET', '/api/patients');
    assert.strictEqual(r.body.patients.length, 1);
    await call(doses, 'DELETE', '/api/doses');
    r = await call(doses, 'GET', '/api/doses');
    assert.strictEqual(r.body.doses.length, 0);
  });
  await test('PIN blocks access when APP_PIN is set', async () => {
    process.env.APP_PIN = '4321';
    let r = await call(patients, 'GET', '/api/patients');
    assert.strictEqual(r.status, 401);
    r = await call(patients, 'GET', '/api/patients', null, { 'x-app-pin': '4321' });
    assert.strictEqual(r.status, 200);
    r = await call(health, 'GET', '/api/health');
    assert.strictEqual(r.body.pinRequired, true);
    assert.strictEqual(r.body.pinOk, false);
    delete process.env.APP_PIN;
  });
  await test('no database -> clear 503 error', async () => {
    const saved = process.env.KV_REST_API_URL; delete process.env.KV_REST_API_URL;
    const r = await call(patients, 'GET', '/api/patients');
    assert.strictEqual(r.status, 503);
    process.env.KV_REST_API_URL = saved;
  });

  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})();
