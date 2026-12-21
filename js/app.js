/* MediDispense web app: Bluetooth link to the ESP32, patient records and dosage history. */
(function () {
  'use strict';
  const P = window.Protocol;
  const $ = (id) => document.getElementById(id);
  const DEFAULT_TABLETS = ['Paracetamol 500mg', 'Cetirizine 10mg', 'Vitamin C 500mg'];
  const TUBE_CAPACITY = 20;

  // ------------------------------------------------------------------
  // Local storage (always used, so the app works offline too)
  // ------------------------------------------------------------------
  const LS = {
    get(key, fallback) { try { const v = JSON.parse(localStorage.getItem('md.' + key)); return v == null ? fallback : v; } catch (e) { return fallback; } },
    set(key, value) { localStorage.setItem('md.' + key, JSON.stringify(value)); },
  };

  const state = {
    oneWay: LS.get('oneWay', true),
    angles: LS.get('angles', [[0, 180], [0, 180], [0, 180]]),
    tubes: LS.get('tubes', DEFAULT_TABLETS.map((name) => ({ name, count: 10, cap: TUBE_CAPACITY }))),
    patients: LS.get('patients', []),
    doses: LS.get('doses', []),
    activeKey: LS.get('active', null),
    pending: LS.get('pending', { patients: [], doses: [] }),
    cloud: 'local', // local | cloud | pending | locked
    pin: LS.get('pin', ''),
    connected: false,
    busyTube: 0,
    lastTube: 0,
  };

  const save = () => {
    LS.set('tubes', state.tubes); LS.set('angles', state.angles); LS.set('oneWay', state.oneWay); LS.set('patients', state.patients); LS.set('doses', state.doses.slice(0, 5000));
    LS.set('active', state.activeKey); LS.set('pending', state.pending);
  };

  const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  const activePatient = () => state.patients.find((p) => p.key === state.activeKey) || null;

  // Next free ID like P-0001, P-0002 ... (looks at every saved patient)
  function nextPatientId() {
    let max = 0;
    state.patients.forEach((p) => { const m = /^P-(\d+)$/.exec(p.id || ''); if (m) max = Math.max(max, Number(m[1])); });
    return 'P-' + String(max + 1).padStart(4, '0');
  }

  function patientKey(p) {
    if (p.id) return 'id:' + p.id.trim().toLowerCase();
    return 'n:' + p.name.trim().toLowerCase().replace(/\s+/g, '-') + (p.age ? '-' + p.age : '');
  }

  // ------------------------------------------------------------------
  // Cloud storage (Vercel API + Upstash Redis). Silent fallback to local.
  // ------------------------------------------------------------------
  async function api(method, path, body) {
    const r = await fetch('/api/' + path, {
      method,
      headers: Object.assign({ 'Content-Type': 'application/json' }, state.pin ? { 'x-app-pin': state.pin } : {}),
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw Object.assign(new Error(data.error || 'HTTP ' + r.status), { status: r.status });
    return data;
  }

  async function initCloud() {
    try {
      const h = await api('GET', 'health');
      if (h.storage !== 'redis') return setCloud('local');
      if (h.pinRequired && !h.pinOk) return askPin();
      await syncCloud();
    } catch (e) {
      setCloud('local'); // no API (e.g. opened as a plain file): stay offline
    }
  }

  let syncing = null, syncAgain = false;
  async function syncCloud() {
    if (syncing) { syncAgain = true; return syncing; }
    syncing = doSync();
    try { await syncing; } finally { syncing = null; }
    if (syncAgain) { syncAgain = false; return syncCloud(); }
  }

  async function doSync() {
    try {
      // 1. Upload anything saved while offline.
      for (const p of state.pending.patients.slice()) {
        await api('POST', 'patients', { patient: p });
        state.pending.patients = state.pending.patients.filter((x) => x !== p);
      }
      if (state.pending.doses.length) {
        await api('POST', 'doses', { doses: state.pending.doses });
        state.pending.doses = [];
      }
      // 2. Download the shared records and merge them in.
      const [{ patients }, { doses }] = await Promise.all([api('GET', 'patients'), api('GET', 'doses?limit=5000')]);
      const byKey = new Map(state.patients.map((p) => [p.key, p]));
      patients.forEach((p) => { const mine = byKey.get(p.key); if (!mine || (p.updatedAt || 0) >= (mine.updatedAt || 0)) byKey.set(p.key, p); });
      state.patients = [...byKey.values()].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
      const byUid = new Map(state.doses.map((d) => [d.uid, d]));
      doses.forEach((d) => byUid.set(d.uid, d));
      state.doses = [...byUid.values()].sort((a, b) => b.at - a.at);
      save();
      setCloud('cloud');
    } catch (e) {
      if (e.status === 401) return askPin(true);
      setCloud('pending');
    }
    renderAll();
  }

  // Save locally now, upload in the background.
  function queueUpload(kind, item) {
    state.pending[kind].push(item);
    state.pending[kind] = state.pending[kind].slice(-2000);
    save();
    if (state.cloud === 'cloud' || state.cloud === 'pending') syncCloud();
  }

  function setCloud(mode) {
    state.cloud = mode;
    const chip = $('syncChip');
    const text = { local: 'Saved on this device', cloud: 'Saved online', pending: 'Offline - will upload later', locked: 'Locked - saved on this device' }[mode];
    chip.textContent = text;
    chip.className = 'sync ' + (mode === 'cloud' ? 'cloud' : mode === 'pending' ? 'pending' : 'local');
    $('savedWhere').textContent = mode === 'cloud' ? 'synced online' : 'kept on this device';
  }

  function askPin(wrong) {
    setCloud('locked');
    $('pinErr').hidden = !wrong;
    $('pinModal').hidden = false;
    $('pinInput').value = '';
    $('pinInput').focus();
  }

  $('pinForm').addEventListener('submit', (e) => {
    e.preventDefault();
    state.pin = $('pinInput').value.trim();
    LS.set('pin', state.pin);
    $('pinModal').hidden = true;
    syncCloud();
  });
  $('pinSkip').addEventListener('click', () => { $('pinModal').hidden = true; setCloud('locked'); });

  // ------------------------------------------------------------------
  // Bluetooth
  // ------------------------------------------------------------------
  let device = null, rxChar = null, writeChain = Promise.resolve();
  const enc = new TextEncoder(), dec = new TextDecoder();

  function logLine(dir, text) {
    const c = $('console');
    const t = new Date().toLocaleTimeString('en-GB');
    c.textContent += t + ' ' + dir + ' ' + text.trim() + '\n';
    if (c.textContent.length > 20000) c.textContent = c.textContent.slice(-15000);
    c.scrollTop = c.scrollHeight;
  }

  function send(line) {
    if (!rxChar) { toast('Connect to the dispenser first', 'bad'); return Promise.resolve(false); }
    logLine('>>', line);
    writeChain = writeChain.then(async () => {
      for (const piece of P.chunk(line, 20)) {
        const bytes = enc.encode(piece);
        if (rxChar.writeValueWithResponse) await rxChar.writeValueWithResponse(bytes);
        else await rxChar.writeValue(bytes);
      }
      return true;
    }).catch((e) => { logLine('!!', e.message); toast('Bluetooth send failed', 'bad'); return false; });
    return writeChain;
  }

  async function connect() {
    if (state.connected) { device.gatt.disconnect(); return; }
    try {
      setConn('busy', 'Searching...');
      device = await navigator.bluetooth.requestDevice({
        filters: [{ namePrefix: 'MediDispense' }, { services: [P.NUS.service] }],
        optionalServices: [P.NUS.service],
      });
      device.addEventListener('gattserverdisconnected', onDisconnected);
      await openLink();
    } catch (e) {
      setConn('off', 'Not connected');
      if (e.name !== 'NotFoundError') toast('Could not connect: ' + e.message, 'bad');
    }
  }

  async function openLink() {
    setConn('busy', 'Connecting...');
    const gatt = await device.gatt.connect();
    const svc = await gatt.getPrimaryService(P.NUS.service);
    rxChar = await svc.getCharacteristic(P.NUS.rx);
    const tx = await svc.getCharacteristic(P.NUS.tx);
    await tx.startNotifications();
    tx.addEventListener('characteristicvaluechanged', (ev) => onMessage(dec.decode(ev.target.value)));
    state.connected = true;
    setConn('on', 'Connected');
    toast('Dispenser connected', 'good');
    state.fwVersion = '';
    $('oldFw').hidden = true;
    send(P.buildGet());
  }

  function onDisconnected() {
    state.connected = false; rxChar = null; state.busyTube = 0;
    setConn('off', 'Disconnected');
    renderTubes();
    toast('Dispenser disconnected', 'bad');
  }

  function setConn(mode, text) {
    $('connChip').className = 'chip ' + mode;
    $('connText').textContent = text;
    $('connectBtn').querySelector('span').textContent = mode === 'on' ? 'Disconnect' : 'Connect';
    renderTubes();
  }

  // ------------------------------------------------------------------
  // Messages from the dispenser
  // ------------------------------------------------------------------
  let dispenseTimer = null;

  function onMessage(raw) {
    logLine('<<', raw);
    const m = P.parseMessage(raw);
    switch (m.type) {
      case 'PAT':
        // If the device already shows a patient we don't know about, add them.
        if (m.patient.name && !activePatient()) {
          const p = upsertPatient({ name: m.patient.name, age: m.patient.age, gender: m.patient.gender, id: m.patient.id, note: m.patient.note, doctor: '' });
          state.activeKey = p.key; save(); fillForm(p); renderPatients();
        }
        break;
      case 'TUBE': {
        const t = state.tubes[m.tube - 1];
        if (t) { t.name = m.name || t.name; t.count = m.count; t.cap = Math.max(t.cap || TUBE_CAPACITY, m.count); save(); renderTubes(); }
        break;
      }
      case 'ANG':
        if (m.tube >= 1 && m.tube <= 3) {
          lastDeviceAngles[m.tube - 1] = [m.close, m.open];
          // After a Save, show the dispenser's confirmation. On connect, keep the app's values (pushSettings sends them).
          if (state.savingTube === m.tube) { state.angles[m.tube - 1] = [m.close, m.open]; state.savingTube = 0; save(); renderAngles(m.tube); renderTubes(); }
        }
        break;
      case 'VER':
        state.fwVersion = m.version; $('oldFw').hidden = true;
        break;
      case 'READY':
        // Firmware from before the rotation feature never sends VER.
        if (!state.fwVersion) { $('oldFw').hidden = false; toast('Old firmware on the dispenser: re-flash the ESP32', 'bad'); }
        else pushSettings();
        break;
      case 'MODE':
        state.oneWay = m.oneWay; save(); $('modeSel').value = m.oneWay ? '1' : '0';
        break;
      case 'DISP':
        state.busyTube = m.tube; renderTubes(); renderLcd();
        break;
      case 'DONE': {
        clearTimeout(dispenseTimer);
        const t = state.tubes[m.tube - 1];
        t.count = m.count; state.busyTube = 0; state.lastTube = m.tube;
        recordDose(m.tube, m.name, m.count);
        renderAll();
        toast(m.name + ' dispensed from tube ' + m.tube, 'good');
        if (m.count <= 2) setTimeout(() => toast('Tube ' + m.tube + ' is running low (' + m.count + ' left)', 'bad'), 2500);
        break;
      }
      case 'EMPTY':
        clearTimeout(dispenseTimer); state.busyTube = 0; renderTubes();
        confirmEmpty(m.tube);
        break;
      case 'BUSY':
        toast('Dispenser is busy, try again in a second');
        break;
      case 'OK':
        if (m.what === 'P') toast('Patient shown on the dispenser', 'good');
        else if (m.what === 'O') toast('Servo ' + m.args[0] + ' opened', 'good');
        else if (m.what === 'C') toast('Servo ' + m.args[0] + ' closed', 'good');
        else if (m.what === 'TEST') toast('Servo ' + m.args[0] + ' test cycle done', 'good');
        break;
      case 'ERR':
        if (/^UNKNOWN/.test(m.what)) { $('oldFw').hidden = false; toast('The dispenser does not know this command: re-flash the ESP32 with the latest .ino', 'bad'); }
        else toast('Dispenser error: ' + m.what, 'bad');
        break;
      default: break;
    }
  }

  // ------------------------------------------------------------------
  // Patients
  // ------------------------------------------------------------------
  function readForm() {
    return {
      name: P.sanitize($('pName').value, P.LIMITS.name),
      age: $('pAge').value.replace(/[^0-9]/g, '').slice(0, 3),
      gender: $('pGender').value,
      id: P.sanitize($('pId').value, P.LIMITS.id),
      doctor: $('pDoctor').value.trim().slice(0, 40),
      note: $('pNote').value.trim().slice(0, 200),
    };
  }

  function fillForm(p) {
    $('pName').value = p ? p.name : '';
    $('pAge').value = p ? p.age : '';
    $('pGender').value = p ? p.gender : '';
    $('pId').value = p && p.id ? p.id : nextPatientId();
    $('pDoctor').value = p ? p.doctor || '' : '';
    $('pNote').value = p ? p.note || '' : '';
  }

  function upsertPatient(data) {
    const key = patientKey(data);
    const old = state.patients.find((p) => p.key === key);
    const p = Object.assign({ createdAt: Date.now() }, old || {}, data, { key, updatedAt: Date.now() });
    state.patients = [p, ...state.patients.filter((x) => x.key !== key)];
    queueUpload('patients', p);
    return p;
  }

  $('patientForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const data = readForm();
    if (!data.name) { toast('Enter the patient name', 'bad'); return; }
    if (!data.age) { toast('Enter the patient age', 'bad'); return; }
    if (!data.id) data.id = nextPatientId();
    const p = upsertPatient(data);
    state.activeKey = p.key; state.lastTube = 0;
    save(); renderAll();
    if (state.connected) await send(P.buildPatient(p));
    else toast('Patient saved. Connect to show them on the dispenser.');
  });

  $('clearPatientBtn').addEventListener('click', () => {
    fillForm(null); state.activeKey = null; state.lastTube = 0; save(); renderAll();
    if (state.connected) send(P.buildClear());
  });

  function renderPatients() {
    const ul = $('savedList');
    ul.innerHTML = '';
    if (!state.patients.length) { ul.innerHTML = '<li class="muted small" style="border:0;padding:0">No patients yet</li>'; }
    state.patients.forEach((p) => {
      const li = document.createElement('li');
      if (p.key === state.activeKey) li.className = 'active';
      const pick = document.createElement('button');
      pick.className = 'pick'; pick.type = 'button';
      pick.textContent = p.name + (p.age ? ', ' + p.age : '');
      pick.title = 'Load ' + p.name;
      pick.onclick = () => { fillForm(p); state.activeKey = p.key; state.lastTube = 0; save(); renderAll(); if (state.connected) send(P.buildPatient(p)); };
      const del = document.createElement('button');
      del.className = 'del'; del.type = 'button'; del.textContent = '\u00d7'; del.title = 'Remove ' + p.name;
      del.onclick = () => removePatient(p);
      li.append(pick, del);
      ul.append(li);
    });

    // Filter list for the history table
    const sel = $('logFilter'), cur = sel.value;
    sel.innerHTML = '<option value="">All patients</option>' +
      state.patients.map((p) => '<option value="' + esc(p.key) + '">' + esc(p.name) + '</option>').join('');
    sel.value = state.patients.some((p) => p.key === cur) ? cur : '';

    // Summary for the active patient
    const ap = activePatient(), box = $('patSummary');
    if (!ap) { box.hidden = true; return; }
    const mine = state.doses.filter((d) => d.patientKey === ap.key);
    const last = mine[0];
    box.hidden = false;
    box.innerHTML = 'Active patient: <b>' + esc(ap.name) + '</b> &middot; ' + mine.length + ' dose' + (mine.length === 1 ? '' : 's') + ' recorded' +
      (last ? ' &middot; last: ' + esc(last.tablet) + ' at ' + fmtDate(last.at) + ' ' + fmtTime(last.at) : '');
  }

  async function removePatient(p) {
    state.patients = state.patients.filter((x) => x.key !== p.key);
    state.pending.patients = state.pending.patients.filter((x) => x.key !== p.key);
    if (state.activeKey === p.key) { state.activeKey = null; fillForm(null); }
    save(); renderAll();
    if (state.cloud === 'cloud') { try { await api('DELETE', 'patients?key=' + encodeURIComponent(p.key)); } catch (e) { /* stays removed locally */ } }
    toast(p.name + ' removed (their dosage history is kept)');
  }

  // ------------------------------------------------------------------
  // Tubes and dispensing
  // ------------------------------------------------------------------
  function renderTubes() {
    const wrap = $('tubes');
    wrap.innerHTML = '';
    state.tubes.forEach((t, i) => {
      const n = i + 1;
      const pct = Math.min(100, Math.round((t.count / (t.cap || TUBE_CAPACITY)) * 100));
      const level = t.count <= 0 ? 'empty' : t.count <= 3 ? 'low' : '';
      const card = document.createElement('div');
      card.className = 'tube' + (state.busyTube === n ? ' working' : '');
      card.innerHTML =
        '<div class="tube-top"><span class="badge">' + n + '</span>' +
        '<input class="tube-name" maxlength="19" aria-label="Tablet in tube ' + n + '" value="' + esc(t.name) + '"></div>' +
        '<div class="stack"><div class="meter ' + level + '"><span style="width:' + pct + '%"></span></div>' +
        '<div class="count"><button type="button" data-d="-1" aria-label="One less">-</button>' +
        '<input type="number" min="0" max="999" aria-label="Tablets left in tube ' + n + '" value="' + t.count + '">' +
        '<button type="button" data-d="1" aria-label="One more">+</button></div></div>' +
        '<div class="turns muted small">Servo turns ' + Math.abs(state.angles[i][1] - state.angles[i][0]) + '&deg; per tablet</div>' +
        '<div class="status ' + (level || 'ok') + '">' +
        (state.busyTube === n ? 'Dispensing...' : level === 'empty' ? 'Empty: refill this tube' : level === 'low' ? 'Low: ' + t.count + ' left' : t.count + ' tablets left') +
        '</div>' +
        '<button type="button" class="btn btn-primary btn-dispense">Dispense from tube ' + n + '</button>';

      const nameIn = card.querySelector('.tube-name');
      nameIn.addEventListener('change', () => {
        const name = P.sanitize(nameIn.value, P.LIMITS.tablet);
        if (!name) { nameIn.value = t.name; return; }
        t.name = name; nameIn.value = name; save(); renderLcd();
        if (state.connected) send(P.buildTabletName(n, name));
      });
      const countIn = card.querySelector('.count input');
      const setCount = (c) => {
        t.count = Math.max(0, Math.min(999, c)); t.cap = Math.max(t.cap || TUBE_CAPACITY, t.count);
        save(); renderTubes();
        if (state.connected) send(P.buildCount(n, t.count));
      };
      countIn.addEventListener('change', () => setCount(parseInt(countIn.value, 10) || 0));
      card.querySelectorAll('.count button').forEach((b) => b.addEventListener('click', () => setCount(t.count + Number(b.dataset.d))));

      const btn = card.querySelector('.btn-dispense');
      btn.disabled = !state.connected || state.busyTube !== 0;
      btn.addEventListener('click', () => dispense(n, false));
      wrap.append(card);
    });
  }

  function dispense(n, force) {
    if (!activePatient()) { toast('Send the patient details first', 'bad'); $('pName').focus(); return; }
    state.busyTube = n; renderTubes();
    send(P.buildDispense(n, force));
    clearTimeout(dispenseTimer);
    dispenseTimer = setTimeout(() => { if (state.busyTube) { state.busyTube = 0; renderTubes(); toast('No reply from the dispenser', 'bad'); } }, 12000);
  }

  function confirmEmpty(n) {
    $('modalText').textContent = 'The app thinks tube ' + n + ' (' + state.tubes[n - 1].name + ') is empty. If you have refilled it, update the count. Dispense anyway?';
    $('modal').hidden = false;
    $('modalYes').onclick = () => { $('modal').hidden = true; dispense(n, true); };
    $('modalNo').onclick = () => { $('modal').hidden = true; };
  }

  function recordDose(tube, tablet, left) {
    const p = activePatient();
    const d = { uid: uid(), at: Date.now(), patientKey: p ? p.key : '', patient: p ? p.name : 'Unknown', patientId: p ? p.id : '', tube, tablet, left };
    state.doses.unshift(d);
    queueUpload('doses', d);
  }

  // ------------------------------------------------------------------
  // History table
  // ------------------------------------------------------------------
  function filteredDoses() {
    const key = $('logFilter').value;
    return key ? state.doses.filter((d) => d.patientKey === key) : state.doses;
  }

  function renderLog() {
    const rows = filteredDoses();
    $('logBody').innerHTML = rows.slice(0, 300).map((d) =>
      '<tr><td>' + fmtDate(d.at) + '</td><td>' + fmtTime(d.at) + '</td><td>' + esc(d.patient) + (d.patientId ? ' <span class="muted small">' + esc(d.patientId) + '</span>' : '') +
      '</td><td>' + d.tube + '</td><td>' + esc(d.tablet) + '</td><td>' + (d.left == null ? '-' : d.left) + '</td></tr>').join('');
    $('logEmpty').hidden = rows.length > 0;
  }

  $('logFilter').addEventListener('change', renderLog);

  $('csvBtn').addEventListener('click', () => {
    const rows = filteredDoses();
    if (!rows.length) { toast('Nothing to download yet'); return; }
    const blob = new Blob([P.toCsv(rows)], { type: 'text/csv' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'dosage-history-' + new Date().toISOString().slice(0, 10) + '.csv';
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  });

  let clearArmed = 0;
  $('clearLogBtn').addEventListener('click', async () => {
    // Two taps within 3 s, so history is not wiped by accident.
    if (Date.now() - clearArmed > 3000) { clearArmed = Date.now(); toast('Tap Clear again to delete all history' + (state.cloud === 'cloud' ? ' (also online)' : '')); return; }
    clearArmed = 0;
    state.doses = []; state.pending.doses = []; save(); renderAll();
    if (state.cloud === 'cloud') { try { await api('DELETE', 'doses'); } catch (e) { toast('Could not clear online history', 'bad'); return; } }
    toast('History cleared');
  });

  // ------------------------------------------------------------------
  // LCD preview (same layout as the firmware's drawScreen)
  // ------------------------------------------------------------------
  function renderLcd() {
    const fit = (s) => (s + ' '.repeat(20)).slice(0, 20);
    const p = activePatient();
    const bt = state.connected ? '\u16D2' : ' ';
    let rows;
    if (!p) {
      rows = [' + MediDispense', 'No patient set', 'Open the web app and', state.connected ? 'enter patient info' : 'connect Bluetooth'];
    } else {
      let r1 = 'Age:' + (p.age || '-');
      if (p.gender) r1 += ' ' + p.gender[0];
      if (p.id) r1 += ' ID:' + p.id;
      rows = [P.sanitize(p.name, 18), r1];
      if (state.busyTube) rows.push('Dispensing Tube ' + state.busyTube, state.tubes[state.busyTube - 1].name);
      else if (state.lastTube) rows.push('Dispensed: Tube ' + state.lastTube, state.tubes[state.lastTube - 1].name);
      else rows.push('Ready to dispense', state.connected ? 'App connected' : 'Waiting for app');
    }
    const out = rows.map(fit);
    out[0] = out[0].slice(0, 19) + bt;
    $('lcd').textContent = out.join('\n');
  }

  // ------------------------------------------------------------------
  // Servo test
  // ------------------------------------------------------------------
  $('svAngle').addEventListener('input', () => { $('svVal').textContent = $('svAngle').value; });
  $('svBtn').addEventListener('click', () => send(P.buildServo($('svTube').value, $('svAngle').value)));
  $('homeBtn').addEventListener('click', () => send(P.buildHome()));
  $('modeSel').value = state.oneWay ? '1' : '0';
  $('modeSel').addEventListener('change', async () => {
    state.oneWay = $('modeSel').value === '1'; save();
    if (await send(P.buildMode(state.oneWay))) toast(state.oneWay ? 'Each dispense now turns once and stays' : 'Each dispense now turns and returns');
  });
  document.querySelectorAll('[data-sv]').forEach((b) => b.addEventListener('click', () => {
    const n = Number(b.dataset.n), kind = b.dataset.sv;
    const line = kind === 'O' ? P.buildOpen(n) : kind === 'C' ? P.buildClose(n) : P.buildTest(n);
    send(line);
  }));

  // Close / open angle editor, one row per servo
  function renderAngles(flashTube) {
    const grid = $('angleGrid');
    grid.innerHTML = '';
    state.angles.forEach(([close, open], i) => {
      const n = i + 1;
      const start = Math.min(close, open), rot = Math.abs(open - close);
      const row = document.createElement('div');
      row.className = 'angle-row';
      row.innerHTML =
        '<span class="sv-label">Servo ' + n + '</span>' +
        '<label><span class="lab">Rotation: <span class="rot-val">' + rot + '&deg;</span></span><span class="range-line"><input type="range" min="10" max="180" value="' + rot + '" data-k="r">' +
        '<input type="number" min="10" max="180" value="' + rot + '" data-k="r"></span>' +
        '<span class="presets"><button type="button" data-p="45">45&deg;</button><button type="button" data-p="90">90&deg;</button><button type="button" data-p="120">120&deg;</button><button type="button" data-p="180">180&deg;</button></span></label>' +
        '<label>Start angle<span class="range-line"><input type="range" min="0" max="170" value="' + start + '" data-k="s">' +
        '<input type="number" min="0" max="170" value="' + start + '" data-k="s"></span></label>' +
        '<span class="row"><button type="button" class="btn btn-primary btn-sm save">Save</button><span class="saved-tag">' + (flashTube === n ? 'Saved' : '') + '</span></span>';
      const val = (k) => parseInt(row.querySelector('input[type=number][data-k=' + k + ']').value, 10) || 0;
      const setK = (k, v) => row.querySelectorAll('input[data-k=' + k + ']').forEach((o) => { o.value = v; });
      // Start + rotation may not pass 180 degrees.
      const clampAll = () => {
        let r = Math.max(10, Math.min(180, val('r'))), s = Math.max(0, Math.min(170, val('s')));
        if (s + r > 180) s = 180 - r;
        setK('r', r); setK('s', s);
        row.querySelector('.rot-val').textContent = r + '\u00b0';
        row.querySelector('.saved-tag').textContent = '';
      };
      row.querySelectorAll('input').forEach((inp) => inp.addEventListener('input', () => { setK(inp.dataset.k, inp.value); clampAll(); }));
      const saveBtn = row.querySelector('.save');
      row.querySelectorAll('[data-p]').forEach((b) => b.addEventListener('click', () => { setK('r', b.dataset.p); clampAll(); saveBtn.click(); }));
      // Save as soon as the slider is let go or a number is typed in.
      row.querySelectorAll('input').forEach((inp) => inp.addEventListener('change', () => saveBtn.click()));
      saveBtn.addEventListener('click', async () => {
        clampAll();
        const s = val('s'), r = val('r');
        state.angles[i] = [s, s + r]; state.savingTube = n; save(); renderTubes();
        if (await send(P.buildAngles(n, s, s + r))) toast('Servo ' + n + ': rotates ' + r + '\u00b0 (from ' + s + '\u00b0 to ' + (s + r) + '\u00b0)');
      });
      grid.append(row);
    });
  }

  // If the dispenser's angles differ from the ones set in the app, the app's win.
  let lastDeviceAngles = [];
  function pushSettings() {
    state.angles.forEach(([c, o], i) => {
      const dev = lastDeviceAngles[i];
      if (!dev || dev[0] !== c || dev[1] !== o) send(P.buildAngles(i + 1, c, o));
    });
  }

  // ------------------------------------------------------------------
  // Small helpers
  // ------------------------------------------------------------------
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
  function fmtDate(t) { return new Date(t).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' }); }
  function fmtTime(t) { return new Date(t).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' }); }

  let toastTimer = null;
  function toast(msg, kind) {
    const el = $('toast');
    el.textContent = msg; el.className = 'toast' + (kind ? ' ' + kind : ''); el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.hidden = true; }, 3200);
  }

  function renderAll() { renderPatients(); renderTubes(); renderLog(); renderLcd(); }
  renderAngles();

  // ------------------------------------------------------------------
  // Start
  // ------------------------------------------------------------------
  if (!navigator.bluetooth) { $('noBle').hidden = false; $('connectBtn').disabled = true; }
  $('connectBtn').addEventListener('click', connect);
  fillForm(activePatient());
  renderAll();
  setCloud('local');
  initCloud();
  window.addEventListener('online', () => { if (state.cloud === 'pending') syncCloud(); });
})();
