/*
  MediDispense - text protocol shared by the web app and the tests.
  The ESP32 firmware understands lines like "D|2\n". See firmware header.
*/
(function (root) {
  'use strict';

  const NUS = {
    service: '6e400001-b5a3-f393-e0a9-e50e24dcca9e',
    rx: '6e400002-b5a3-f393-e0a9-e50e24dcca9e', // page writes here
    tx: '6e400003-b5a3-f393-e0a9-e50e24dcca9e', // board notifies here
  };

  // Limits match what the firmware keeps / what fits on the 20x4 LCD.
  const LIMITS = { name: 18, age: 3, gender: 10, id: 8, note: 60, tablet: 19 };

  // The LCD can only draw plain ASCII: strip accents, emoji and the '|' separator.
  function sanitize(value, max) {
    let s = String(value == null ? '' : value);
    if (s.normalize) s = s.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
    s = s.replace(/[^\x20-\x7E]/g, '').replace(/\|/g, '/').replace(/\s+/g, ' ').trim();
    return max ? s.slice(0, max).trim() : s;
  }

  function tubeNo(n) {
    const t = Number(n);
    if (!Number.isInteger(t) || t < 1 || t > 3) throw new Error('Tube must be 1, 2 or 3');
    return t;
  }

  function buildPatient(p) {
    p = p || {};
    const age = sanitize(p.age, LIMITS.age).replace(/[^0-9]/g, '');
    return ['P', sanitize(p.name, LIMITS.name), age, sanitize(p.gender, LIMITS.gender),
      sanitize(p.id, LIMITS.id), sanitize(p.note, LIMITS.note)].join('|') + '\n';
  }

  const buildClear = () => 'CLR\n';
  const buildGet = () => 'GET\n';
  const buildPing = () => 'PING\n';
  const buildHome = () => 'HOME\n';

  function buildTabletName(n, name) {
    const clean = sanitize(name, LIMITS.tablet);
    if (!clean) throw new Error('Tablet name is empty');
    return 'T|' + tubeNo(n) + '|' + clean + '\n';
  }

  function buildCount(n, count) {
    const c = Math.max(0, Math.min(999, Math.floor(Number(count) || 0)));
    return 'K|' + tubeNo(n) + '|' + c + '\n';
  }

  function buildDispense(n, force) {
    return 'D|' + tubeNo(n) + (force ? '|F' : '') + '\n';
  }

  function buildServo(n, angle) {
    const a = Math.max(0, Math.min(180, Math.round(Number(angle) || 0)));
    return 'SV|' + tubeNo(n) + '|' + a + '\n';
  }

  // Close (rest) and open (drop) angle for one servo, saved on the ESP32.
  function buildAngles(n, close, open) {
    const c = (v) => Math.max(0, Math.min(180, Math.round(Number(v) || 0)));
    return 'A|' + tubeNo(n) + '|' + c(close) + '|' + c(open) + '\n';
  }

  // 1 = one-way (each dispense turns once), 0 = turn and return
  const buildMode = (oneWay) => 'M|' + (oneWay ? 1 : 0) + '\n';

  const buildOpen = (n) => 'O|' + tubeNo(n) + '\n';
  const buildClose = (n) => 'C|' + tubeNo(n) + '\n';
  // n = 1..3 for one servo, 0 for all three in turn
  const buildTest = (n) => 'TEST|' + (Number(n) === 0 ? 0 : tubeNo(n)) + '\n';

  // BLE writes are safest at 20 bytes (the default MTU); the firmware
  // joins the pieces back together until it sees '\n'.
  function chunk(text, size) {
    size = size || 20;
    const out = [];
    for (let i = 0; i < text.length; i += size) out.push(text.slice(i, i + size));
    return out;
  }

  // One BLE notification = one message from the board.
  function parseMessage(raw) {
    const line = String(raw).replace(/[\r\n]+$/, '');
    const f = line.split('|');
    const type = f[0];
    switch (type) {
      case 'PONG': case 'READY': case 'BUSY':
        return { type };
      case 'PAT':
        return { type, patient: { name: f[1] || '', age: f[2] || '', gender: f[3] || '', id: f[4] || '', note: f.slice(5).join('|') } };
      case 'TUBE':
        return { type, tube: Number(f[1]), name: f[2] || '', count: Number(f[3]) };
      case 'DISP':
        return { type, tube: Number(f[1]), name: f[2] || '' };
      case 'DONE':
        return { type, tube: Number(f[1]), name: f[2] || '', count: Number(f[3]) };
      case 'ANG':
        return { type, tube: Number(f[1]), close: Number(f[2]), open: Number(f[3]) };
      case 'VER':
        return { type, version: f[1] || '' };
      case 'MODE':
        return { type, oneWay: f[1] === '1' };
      case 'EMPTY':
        return { type, tube: Number(f[1]) };
      case 'OK':
        return { type, what: f[1] || '', args: f.slice(2) };
      case 'ERR':
        return { type, what: f.slice(1).join(' ') };
      default:
        return { type: 'UNKNOWN', raw: line };
    }
  }

  function toCsv(rows) {
    const esc = (v) => {
      const s = String(v == null ? '' : v);
      return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
    };
    const head = ['Date', 'Time', 'Patient', 'Patient ID', 'Tube', 'Tablet', 'Left in tube'];
    const lines = [head.join(',')];
    rows.forEach((r) => {
      const d = new Date(r.at);
      lines.push([d.toLocaleDateString('en-GB'), d.toLocaleTimeString('en-GB'), r.patient, r.patientId,
        r.tube, r.tablet, r.left].map(esc).join(','));
    });
    return lines.join('\n');
  }

  const api = { NUS, LIMITS, sanitize, buildPatient, buildClear, buildGet, buildPing, buildHome,
    buildTabletName, buildCount, buildDispense, buildServo, buildOpen, buildClose, buildTest, buildAngles, buildMode, chunk, parseMessage, toCsv };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.Protocol = api;
})(typeof window !== 'undefined' ? window : globalThis);
