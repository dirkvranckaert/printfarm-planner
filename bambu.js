'use strict';

// BambuLab cloud MQTT manager.
// Credentials are stored in the DB settings table (keys: bambu.token, bambu.userId, bambu.region).
// Use the Settings UI to configure the BambuLab connection.

let mqtt;
try { mqtt = require('mqtt'); } catch {
  // mqtt not installed — Bambu integration will be skipped
}

const statusMap = {};       // { [serial]: { stage, progress, remaining, nozzle_temp, bed_temp, updated_at } }
const AMS_DEBUG        = process.env.BAMBU_AMS_DEBUG === 'true';
const AMS_DEBUG_SERIAL = process.env.BAMBU_AMS_DEBUG_SERIAL || null; // e.g. "01P00A123456789"

function dbg(serial, ...args) {
  if (!AMS_DEBUG) return;
  if (AMS_DEBUG_SERIAL && serial !== AMS_DEBUG_SERIAL) return;
  console.log(`[Bambu:${serial}]`, ...args);
}
const updateCallbacks = [];

let mqttClient = null;
const subscribedSerials = new Set();
let _db = null;

function getSetting(key) {
  if (!_db) return null;
  const row = _db.prepare('SELECT value FROM settings WHERE key=?').get(key);
  if (!row) return null;
  try { return JSON.parse(row.value); } catch { return row.value; }
}

// Convert a Bambu RGBA hex string (e.g. "FF69B4FF") to CSS hex (e.g. "#FF69B4").
// Returns null for empty/unknown slots (all-zero or empty string).
function bambuColorToCss(rgba) {
  if (!rgba || rgba === '00000000' || rgba.length < 6) return null;
  return '#' + rgba.slice(0, 6).toUpperCase();
}

// Parse the AMS object from a Bambu MQTT message into a generic slots array.
// Each slot: { id, label, color, material, remainPct, k, active }
function parseAms(p) {
  const slots = [];

  // tray_now is a virtual slot index on multi-AMS printers (H2C).
  // The physical mapping is in p.mapping: mapping[virtualIdx] = (physicalAmsId << 8) | physicalSlotId
  const trayNowRaw = p.ams?.tray_now ?? p.tray_now;
  const trayNow    = trayNowRaw != null ? parseInt(String(trayNowRaw), 10) : null;
  const mapping    = Array.isArray(p.mapping) ? p.mapping : null;

  let activeAmsId = null, activeSlotId = null;
  if (mapping && trayNow != null && mapping[trayNow] != null) {
    // Physical mapping available (H2C / AMS Lite setup)
    const val    = mapping[trayNow];
    activeAmsId  = (val >> 8) & 0xFF;
    activeSlotId = val & 0xFF;
    if (AMS_DEBUG) console.log(`[Bambu] active slot via mapping: virtualTray=${trayNow} → amsId=${activeAmsId} slot=${activeSlotId}`);
  }

  const amsUnits = p.ams?.ams;
  if (Array.isArray(amsUnits)) {
    amsUnits.forEach((unit, arrayIdx) => {
      const unitId    = Number(unit.id ?? 0);
      const unitLabel = String.fromCharCode(65 + arrayIdx); // use array position: 0→A, 1→B, …
      (unit.tray || []).forEach(tray => {
        const slotIdx = Number(tray.id ?? 0);
        const id      = `${unitLabel}${slotIdx + 1}`;  // A1, A2, B1, …
        const color    = bambuColorToCss(tray.tray_color);
        const material = tray.tray_type || null;
        const isEmpty  = !material && !color;

        let active;
        if (activeAmsId != null) {
          // Physical mapping: match by the unit's own id field and slot id
          active = unitId === activeAmsId && slotIdx === activeSlotId;
        } else {
          // Fallback for single-AMS printers: tray_now is the global index
          active = trayNow != null && trayNow === unitId * 4 + slotIdx;
        }

        slots.push({
          id,
          label:     isEmpty ? 'Empty' : material,
          color:     color,
          material:  material,
          remainPct: tray.remain != null ? Number(tray.remain) : null,
          trayWeight: tray.tray_weight != null ? Number(tray.tray_weight) : null,
          k:         tray.k     != null ? Number(tray.k)      : null,
          active,
          empty:     isEmpty,
        });
      });
    });
  }

  // External spool (vt_tray)
  if (p.vt_tray != null) {
    const vt = p.vt_tray;
    const color    = bambuColorToCss(vt.tray_color);
    const material = vt.tray_type || null;
    const isEmpty  = !material && !color;
    slots.push({
      id:        'Ext',
      label:     isEmpty ? '?' : material,
      color:     color,
      material:  material,
      remainPct: vt.remain != null ? Number(vt.remain) : null,
      trayWeight: vt.tray_weight != null ? Number(vt.tray_weight) : null,
      k:         vt.k      != null ? Number(vt.k)      : null,
      active:    trayNow === 254,
      empty:     isEmpty,
    });
  }

  return slots.length ? slots : null;
}

// Run-boundary model for the ongoing-print feature (see parseMessage).
const TERMINAL_STAGES = new Set(['FINISH', 'FAILED', 'IDLE']);
const ACTIVE_STAGES = new Set(['PREPARE', 'RUNNING']);
// THE list of run-scoped cache fields: everything the ongoing-print prefill
// reads that describes ONE print run. All are dropped at every run boundary
// (the boundary frame's own fields are applied afterwards). Everything else in
// the cache is printer-scoped (stage, temperatures, AMS slots, updated_at) or
// boundary bookkeeping (run_gen, last_stable_task_id, pending_boundary, carry_task_id); a frame test
// pins that every field ongoing-print.js reads is in one of the groups.
const RUN_SCOPED_FIELDS = [
  'task_id', 'subtask_id',      // identity
  'job_name', 'gcode_file',     // display metadata (name + plate derive from these)
  'remaining', 'remaining_at',  // ETA + its stamp
  'progress',
];
// Split of the list above. Timing is what a boundary frame's split follow-ups
// legitimately deliver (ETA, progress); the rest is metadata, which a stale-id
// frame can carry over from the previous run (see carry in parseMessage).
const RUN_TIMING_FIELDS = ['remaining', 'remaining_at', 'progress'];
const RUN_METADATA_FIELDS = RUN_SCOPED_FIELDS.filter(f => !RUN_TIMING_FIELDS.includes(f));
// A usable id is non-blank and not all zeros (0 = print not started via cloud).
function stableTaskId(v) {
  if (v === undefined || v === null) return null;
  const s = String(v).trim();
  return s && !/^0+$/.test(s) ? s : null;
}

function parseMessage(serial, payload) {
  try {
    const msg = JSON.parse(payload.toString());
    const p = msg.print;
    dbg(serial, '← raw print keys:', p ? Object.keys(p).join(', ') : '(no print object)');
    if (!p) return;
    if (AMS_DEBUG && (!AMS_DEBUG_SERIAL || serial === AMS_DEBUG_SERIAL) &&
        (p.ams !== undefined || p.vt_tray !== undefined || p.tray_now !== undefined)) {
      console.log(`[Bambu:${serial}] ← full print payload:`, JSON.stringify(p, null, 2));
    }

    // Merge incremental fields into existing entry (Bambu sends partial updates)
    const prev = statusMap[serial] || {};
    const now = new Date().toISOString();
    const next = { ...prev, updated_at: now };

    // Run boundary (ongoing-print identity + timing, see ongoing-print.js).
    // A new run starts only when
    // TRANSITION TABLE. Bookkeeping per printer (cache fields):
    //   L = last_stable_task_id   P = pending_boundary (latch)
    //   C = carry_task_id (stale-id allowance)   G = run_gen   stage
    // Per frame, in this order (T = stable id in the frame, null if absent /
    // 0 / blank; "entering terminal" = frame stage FINISH|FAILED|IDLE while the
    // cached stage is not terminal):
    //  1. entering terminal         -> P = true, C = null
    //  2. id boundary  = T != null && L != null && T != L && C == null
    //  3. stage bound. = P && frame stage in {PREPARE, RUNNING}
    //  4. boundary (2 or 3)         -> G += 1, drop RUN_SCOPED_FIELDS, L = null,
    //                                  P = false;  C = (3 && T == old L) ? T : null
    //  5. else T != null            -> C = null   (allowance spent by any stable id);
    //                                  if C was set and T != C: drop RUN_METADATA_FIELDS
    //  6. T != null                 -> L = T
    // state                       frame                         effect
    // --------------------------  ----------------------------  -----------------------
    // any                         terminal stage (from non-term) P=1 C=0; no bump, UNLESS the same frame
    //                                                            carries a different stable id (rule 2:
    //                                                            G += 1, P = 0, run fields dropped)
    // P=1, any stage incl. PAUSE  PAUSE / stage-less / temps     latch survives, no bump
    // P=1                         PREPARE|RUNNING (T any)        BOUNDARY, P=0; C=T if T==old L
    // P=1                         T != L (even while PAUSE)      BOUNDARY, P=0 (no 2nd reset)
    // P=0                         PAUSE <-> RUNNING / PREPARE    nothing
    // C set                       T == C (first stable)          adopt T, C=0, NO bump, metadata kept
    // C set                       T != C (first stable)          adopt T, C=0, NO bump, drop provisional
    //                                                            metadata (RUN_METADATA_FIELDS), keep timing
    // C set                       invalid id (0 / blank)         nothing (C stays)
    // C=0, L set                  T != L                         BOUNDARY
    // L null                      T                              adopt, no bump
    // provisional = (C != null) after the frame: ongoing-print.js refuses to
    // create a job (GET/POST 422, button hidden) until a stable id resolves C.
    // Why C: the PREPARE frame after a finished print still repeats the previous
    // run's task_id; the real id of the new run follows in a later frame. That
    // later id (same or different) must not be a second boundary, so the new
    // run's ETA/progress survive. Spent by the first stable id after the boundary.
    // Why P: a terminal stage must stay "owed" across PAUSE / stage-less frames
    // until the run actually starts (FINISH -> PAUSE -> RUNNING).
    // PAUSE <-> RUNNING and a late subtask_id are never boundaries. Each
    // boundary bumps the monotonic run_gen (part of the POST token), drops
    // every RUN_SCOPED_FIELDS value; this frame's own fields apply below.
    const newTask = stableTaskId(p.task_id);
    const lastStable = prev.last_stable_task_id ?? null;
    const enteringTerminal = TERMINAL_STAGES.has(p.gcode_state) && !TERMINAL_STAGES.has(prev.stage);
    let pending = !!prev.pending_boundary || enteringTerminal;
    let carry = enteringTerminal ? null : (prev.carry_task_id ?? null);
    const idBoundary = newTask !== null && lastStable !== null && newTask !== lastStable && carry === null;
    const stageBoundary = pending && ACTIVE_STAGES.has(p.gcode_state);
    const newRun = idBoundary || stageBoundary;
    next.run_gen = prev.run_gen || 0;
    if (newRun) {
      for (const k of RUN_SCOPED_FIELDS) delete next[k];
      delete next.last_stable_task_id;   // re-adopted below from this frame, if stable
      next.run_gen += 1;
      pending = false;
      carry = (stageBoundary && newTask !== null && newTask === lastStable) ? newTask : null;
    } else if (newTask !== null) {
      // Allowance spent. Metadata applied while it was pending is provisional
      // (the stale-id frame carries the previous run's name/file): a DIFFERENT
      // id drops it (this frame's own metadata applies below); the SAME id
      // (same file restarted) keeps it. Timing is never dropped here.
      if (carry !== null && newTask !== carry) for (const k of RUN_METADATA_FIELDS) delete next[k];
      carry = null;
    }
    next.pending_boundary = pending;
    next.carry_task_id = carry;
    // Fail closed: while the allowance is pending, the cached id + metadata may
    // be the previous run's. ongoing-print.js treats provisional as not eligible.
    next.provisional = carry !== null;
    if (newTask !== null) next.last_stable_task_id = newTask;
    // Stamp for the ETA only: updated_at is refreshed by every frame
    // (temperatures, AMS, ...), so it cannot tell whether the ETA is current.
    // Progress has no stamp: it must merely have been received since the run
    // boundary (cleared above); a stale percent is off by at most ~1%.
    if (p.mc_remaining_time !== undefined) next.remaining_at = now;

    if (p.gcode_state              !== undefined) next.stage          = p.gcode_state;
    if (p.mc_percent               !== undefined) next.progress       = p.mc_percent;
    if (p.mc_remaining_time        !== undefined) next.remaining      = p.mc_remaining_time;
    if (p.nozzle_temper            !== undefined) next.nozzle_temp    = p.nozzle_temper;
    if (p.nozzle_target_temper     !== undefined) next.nozzle_target  = p.nozzle_target_temper;
    if (p.bed_temper               !== undefined) next.bed_temp       = p.bed_temper;
    if (p.bed_target_temper        !== undefined) next.bed_target     = p.bed_target_temper;
    if (p.subtask_name             !== undefined) next.job_name       = p.subtask_name;
    if (p.gcode_file               !== undefined) next.gcode_file     = p.gcode_file;
    if (p.task_id                  !== undefined) next.task_id        = p.task_id;
    if (p.subtask_id               !== undefined) next.subtask_id     = p.subtask_id;

    // Multi-color / AMS info — only update when the field is present
    if (p.ams !== undefined || p.vt_tray !== undefined) {
      dbg(serial, 'AMS print_info — tray_now:', p.tray_now,
        '| ams.tray_now:', p.ams?.tray_now,
        '| ams_status:', p.ams_status,
        '| ams:', JSON.stringify(p.ams),
        '| vt_tray:', JSON.stringify(p.vt_tray));
      const slots = parseAms(p);
      dbg(serial, 'parsed slots:', JSON.stringify(slots?.map(s => ({ id: s.id, active: s.active, material: s.material }))));
      if (slots) next.slots = slots;
    }

    // Infer RUNNING if we have remaining time but no explicit stage yet
    if (!next.stage && next.remaining > 0) next.stage = 'RUNNING';

    // Skip if we still have nothing meaningful
    if (!next.stage && !next.nozzle_temp && !next.bed_temp) return;

    statusMap[serial] = next;
    updateCallbacks.forEach(cb => cb(serial, next));
  } catch {
    // ignore parse errors
  }
}

async function connect(db) {
  if (!mqtt) {
    console.log('[Bambu] mqtt package not installed — skipping Bambu integration');
    return;
  }

  _db = db;

  const token  = getSetting('bambu.token');
  const uid    = getSetting('bambu.userId');
  const region = getSetting('bambu.region') || 'us';

  if (!token || !uid) {
    console.log('[Bambu] No credentials in DB — skipping MQTT connection');
    return;
  }

  const broker = `mqtts://${region}.mqtt.bambulab.com:8883`;

  mqttClient = mqtt.connect(broker, {
    username: `u_${uid}`,
    password: token,
    rejectUnauthorized: false,
    reconnectPeriod: 10000,
  });

  mqttClient.on('connect', () => {
    console.log('[Bambu] MQTT connected');
    subscribeAll(db);
    // Second pushall after 5s — catches printers that miss the immediate request
    setTimeout(() => {
      for (const serial of subscribedSerials) requestPushAll(serial);
    }, 5000);
  });

  mqttClient.on('message', (topic, payload) => {
    // topic: device/{serial}/report
    const parts = topic.split('/');
    if (parts.length === 3 && parts[0] === 'device' && parts[2] === 'report') {
      parseMessage(parts[1], payload);
    }
  });

  mqttClient.on('error', err => {
    console.error('[Bambu] MQTT error:', err.message);
  });

  mqttClient.on('offline', () => {
    console.log('[Bambu] MQTT offline — will reconnect...');
  });

  // Periodically re-request full status for all subscribed printers.
  // Covers mid-print server restarts and printers that miss the initial pushall.
  const POLL_INTERVAL = 60_000; // ms
  const pollTimer = setInterval(() => {
    if (AMS_DEBUG && (!AMS_DEBUG_SERIAL || subscribedSerials.has(AMS_DEBUG_SERIAL))) {
      console.log(`[Bambu] poll tick — requesting pushall for ${AMS_DEBUG_SERIAL ?? `${subscribedSerials.size} printer(s)`}`);
    }
    for (const serial of subscribedSerials) {
      requestPushAll(serial);
    }
  }, POLL_INTERVAL);
  // Clean up timer when the client is explicitly ended
  mqttClient.on('end', () => clearInterval(pollTimer));
}

function disconnect() {
  if (mqttClient) {
    mqttClient.end(true);
    mqttClient = null;
  }
  subscribedSerials.clear();
  console.log('[Bambu] Disconnected');
}

async function reinit(db) {
  disconnect();
  await connect(db);
}

function subscribeAll(db) {
  try {
    const printers = db.prepare(
      "SELECT bambu_serial FROM printers WHERE bambu_serial IS NOT NULL AND bambu_serial != ''"
    ).all();
    for (const { bambu_serial } of printers) {
      subscribeSerial(bambu_serial);
    }
  } catch (e) {
    console.error('[Bambu] subscribeAll error:', e.message);
  }
}

function requestPushAll(serial) {
  if (!mqttClient || !mqttClient.connected) return;
  dbg(serial, '→ sending pushall');
  mqttClient.publish(
    `device/${serial}/request`,
    JSON.stringify({ pushing: { command: 'pushall', push_target: 1, sequence_id: '1' } })
  );
}

function subscribeSerial(serial) {
  if (!mqttClient || subscribedSerials.has(serial)) return;
  mqttClient.subscribe(`device/${serial}/report`, err => {
    if (err) {
      console.error(`[Bambu] Subscribe error for ${serial}:`, err.message);
    } else {
      subscribedSerials.add(serial);
      console.log(`[Bambu] Subscribed to ${serial}`);
      // Request a full status dump immediately so we get current state (e.g. mid-print after restart)
      requestPushAll(serial);
    }
  });
}

function isConnected() {
  return mqttClient !== null && mqttClient.connected;
}

function getStatus(serial) {
  return statusMap[serial] ?? null;
}

function getAllStatuses() {
  return { ...statusMap };
}

function onUpdate(cb) {
  updateCallbacks.push(cb);
}

module.exports = { connect, disconnect, reinit, subscribeSerial, isConnected, getStatus, getAllStatuses, onUpdate, _parseMessage: parseMessage, RUN_SCOPED_FIELDS };
