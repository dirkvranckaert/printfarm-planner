// Run identity + timing freshness across partial Bambu MQTT frames.
//
// One model (bambu.js parseMessage + ongoing-print.js derivePrefill):
//   identity      = task:<task_id>#<run generation>. The generation is a
//                   monotonic counter in the status cache (run_gen), +1 at every
//                   true boundary, never on pause/resume or a late subtask_id.
//   run boundary  = (a) a stable task_id differs from the LAST STABLE one (an
//                   invalid id, 0 / blank, never overwrites it), or
//                   (b) FINISH / FAILED / IDLE -> PREPARE / RUNNING, unless an
//                   ID boundary already opened the run since the terminal stage.
//                   PAUSE <-> RUNNING is never a boundary. A boundary drops ALL
//                   run-scoped fields (bambu.RUN_SCOPED_FIELDS: ids, name, file,
//                   ETA + stamp, progress); the same frame's own fields then apply.
//   eligibility   = RUNNING + stable current task_id + ETA stamped <= 120 s ago
//                   (server clock) + progress received since the boundary.
//
// Each case is a frame sequence: [secondsSincePreviousFrame, print payload,
// expectation after the frame]. expect.ok = canCreateJob, expect.id = the task
// part of the token GET hands out / POST must echo (null = no identity),
// expect.gen = the run generation in it, expect.remaining = the cached ETA the
// next prefill would use, expect.name / expect.file = cached run metadata.
const bambu = require('../bambu.js');
const ongoing = require('../ongoing-print');

const T0 = new Date('2026-12-01T10:00:00.000Z');
// Full snapshot of run N: 50% done, 40 min left.
const full = (task, over = {}) => ({ gcode_state: 'RUNNING', task_id: task, mc_percent: 50, mc_remaining_time: 40, ...over });

const CASES = [
  ['full frame is eligible', [
    [0, full('1'), { ok: true, id: 'task:1', remaining: 40 }],
  ]],
  ['PAUSE -> RUNNING resume without ids keeps the same run + identity (finding 1)', [
    [0, full('1', { subtask_id: '9' }), { ok: true, id: 'task:1' }],
    [10, { gcode_state: 'PAUSE' }, { ok: false, id: 'task:1' }],
    [10, { gcode_state: 'RUNNING' }, { ok: true, id: 'task:1', remaining: 40 }],
  ]],
  ['resume after a long pause: ETA is stale until a new remaining sample', [
    [0, full('1'), { ok: true, id: 'task:1' }],
    [0, { gcode_state: 'PAUSE' }, { ok: false, id: 'task:1' }],
    [600, { gcode_state: 'RUNNING' }, { ok: false, id: 'task:1' }],
    [5, { mc_remaining_time: 30 }, { ok: true, id: 'task:1', remaining: 30 }],
  ]],
  ['late subtask_id never changes the token (finding 3)', [
    [0, full('12'), { ok: true, id: 'task:12' }],
    [5, { subtask_id: '34' }, { ok: true, id: 'task:12' }],
  ]],
  ['new run: progress but no ETA does not inherit the old ETA (finding 2)', [
    [0, full('1'), { ok: true, id: 'task:1', remaining: 40 }],
    [5, { gcode_state: 'FINISH' }, { ok: false, id: 'task:1' }],
    [5, { gcode_state: 'RUNNING', task_id: '2', mc_percent: 5 }, { ok: false, id: 'task:2', remaining: undefined }],
    [5, { mc_remaining_time: 100 }, { ok: true, id: 'task:2', remaining: 100 }],
  ]],
  ['progress-only frame cannot revive an expired ETA (finding 2)', [
    [0, full('1'), { ok: true, id: 'task:1' }],
    [200, { mc_percent: 51 }, { ok: false, id: 'task:1' }],
    [5, { mc_remaining_time: 38 }, { ok: true, id: 'task:1', remaining: 38 }],
  ]],
  ['temperature-only frame does not refresh anything', [
    [0, full('1'), { ok: true, id: 'task:1' }],
    [130, { nozzle_temper: 210, bed_temper: 60 }, { ok: false, id: 'task:1' }],
  ]],
  ['task_id changes mid-RUNNING (no terminal stage): old ETA + progress dropped', [
    [0, full('1'), { ok: true, id: 'task:1' }],
    [5, { task_id: '2', mc_percent: 3 }, { ok: false, id: 'task:2', remaining: undefined }],
    [5, { mc_remaining_time: 90 }, { ok: true, id: 'task:2', remaining: 90 }],
  ]],
  ['task_id changes mid-RUNNING with ETA + progress in the same frame: eligible at once', [
    [0, full('1'), { ok: true, id: 'task:1' }],
    [5, full('2', { mc_percent: 4, mc_remaining_time: 95 }), { ok: true, id: 'task:2', remaining: 95 }],
  ]],
  ['task_id changes while PAUSED is a boundary too', [
    [0, full('1'), { ok: true, id: 'task:1' }],
    [5, { gcode_state: 'PAUSE' }, { ok: false, id: 'task:1' }],
    [5, { task_id: '2' }, { ok: false, id: 'task:2', remaining: undefined }],
    [5, { gcode_state: 'RUNNING', mc_percent: 1, mc_remaining_time: 70 }, { ok: true, id: 'task:2', remaining: 70 }],
  ]],
  ['FINISH -> RUNNING with the SAME task_id / file: previous ETA is still dropped', [
    [0, full('1', { gcode_file: '/data/Metadata/plate_1.gcode' }), { ok: true, id: 'task:1' }],
    [5, { gcode_state: 'FINISH' }, { ok: false, id: 'task:1' }],
    [5, { gcode_state: 'RUNNING' }, { ok: false, id: null, remaining: undefined }],
    [5, { task_id: '1', mc_percent: 0, mc_remaining_time: 60 }, { ok: true, id: 'task:1', remaining: 60 }],
  ]],
  ['FINISH -> RUNNING started from the printer (no ids): never eligible, ids not inherited', [
    [0, full('1', { subtask_id: '9' }), { ok: true, id: 'task:1' }],
    [5, { gcode_state: 'FINISH' }, { ok: false, id: 'task:1' }],
    [5, { gcode_state: 'RUNNING', mc_percent: 2, mc_remaining_time: 50 }, { ok: false, id: null }],
  ]],
  ['FAILED -> RUNNING and IDLE -> RUNNING are boundaries', [
    [0, full('1'), { ok: true, id: 'task:1' }],
    [5, { gcode_state: 'FAILED' }, { ok: false, id: 'task:1' }],
    [5, { gcode_state: 'RUNNING', task_id: '2' }, { ok: false, id: 'task:2', remaining: undefined }],
    [5, { gcode_state: 'IDLE' }, { ok: false, id: 'task:2' }],
    [5, { gcode_state: 'RUNNING' }, { ok: false, id: null, remaining: undefined }],
  ]],
  ['FINISH -> PREPARE -> RUNNING: PREPARE is the boundary, PREPARE -> RUNNING is not', [
    [0, full('1'), { ok: true, id: 'task:1' }],
    [5, { gcode_state: 'FINISH' }, { ok: false, id: 'task:1' }],
    [5, { gcode_state: 'PREPARE', task_id: '2' }, { ok: false, id: 'task:2' }],
    [5, { mc_percent: 0, mc_remaining_time: 80 }, { ok: false, id: 'task:2' }],
    [5, { gcode_state: 'RUNNING' }, { ok: true, id: 'task:2', remaining: 80 }],
  ]],
  ['ETA-only frame after a boundary: not eligible until progress arrives', [
    [0, full('1'), { ok: true, id: 'task:1' }],
    [5, { gcode_state: 'FINISH' }, { ok: false, id: 'task:1' }],
    [5, { gcode_state: 'RUNNING', task_id: '2', mc_remaining_time: 70 }, { ok: false, id: 'task:2', remaining: 70 }],
    [5, { mc_percent: 1 }, { ok: true, id: 'task:2', remaining: 70 }],
  ]],
  ['identity-only frame after a boundary: not eligible until ETA + progress arrive', [
    [0, full('1'), { ok: true, id: 'task:1' }],
    [5, { gcode_state: 'FINISH' }, { ok: false, id: 'task:1' }],
    [5, { gcode_state: 'RUNNING' }, { ok: false, id: null }],
    [5, { task_id: '3' }, { ok: false, id: 'task:3' }],
    [5, { mc_percent: 2, mc_remaining_time: 55 }, { ok: true, id: 'task:3', remaining: 55 }],
  ]],
  ['task_id first arrives for a run that had none: not a boundary, ETA + progress kept', [
    [0, { gcode_state: 'RUNNING', mc_percent: 10, mc_remaining_time: 50 }, { ok: false, id: null }],
    [5, { task_id: '5' }, { ok: true, id: 'task:5', remaining: 50 }],
  ]],
  ['same task_id repeated is not a boundary', [
    [0, full('1'), { ok: true, id: 'task:1' }],
    [5, { task_id: '1' }, { ok: true, id: 'task:1', remaining: 40 }],
    [5, { task_id: 1 }, { ok: true, id: 'task:1', remaining: 40 }],
  ]],
  ['task_id reported as 0 (printer lost the cloud task): identity gone, never eligible', [
    [0, full('1'), { ok: true, id: 'task:1' }],
    [5, { task_id: '0' }, { ok: false, id: null }],
  ]],
  ['blank / zero task_id frame never counts as a different run', [
    [0, full('7'), { ok: true, id: 'task:7' }],
    [5, { task_id: '' }, { ok: false, id: null }],
    [5, { task_id: '7' }, { ok: true, id: 'task:7', remaining: 40 }],
  ]],
  ['genuinely different run: the token changes (POST would 409)', [
    [0, full('1'), { ok: true, id: 'task:1' }],
    [5, full('2'), { ok: true, id: 'task:2' }],
  ]],
  ['ETA/progress frames arriving while still FINISH are pre-boundary: dropped when RUNNING starts', [
    [0, full('1'), { ok: true, id: 'task:1' }],
    [5, { gcode_state: 'FINISH' }, { ok: false, id: 'task:1' }],
    [5, { mc_percent: 100, mc_remaining_time: 0 }, { ok: false, id: 'task:1' }],
    [5, { gcode_state: 'RUNNING', task_id: '2' }, { ok: false, id: 'task:2', remaining: undefined }],
  ]],
  // --- round 4 (verbatim Codex sequences) + adversarial rows ---
  ['r4-1: same task_id FINISH -> RUNNING gets a NEW generation (old modal token dies)', [
    [0, full('7'), { ok: true, id: 'task:7', gen: 0 }],
    [5, { gcode_state: 'FINISH' }, { ok: false, id: 'task:7', gen: 0 }],
    [5, full('7'), { ok: false, id: 'task:7', gen: 1 }],       // same id may be the stale carry: pending
    [5, { task_id: '7' }, { ok: true, id: 'task:7', gen: 1 }], // id repeated (pushall): resolved
  ]],
  ['generation survives pause/resume, repeated id and late subtask_id', [
    [0, full('7'), { ok: true, id: 'task:7', gen: 0 }],
    [5, { gcode_state: 'PAUSE' }, { gen: 0 }],
    [5, { gcode_state: 'RUNNING', task_id: '7', subtask_id: '3' }, { ok: true, id: 'task:7', gen: 0 }],
    [5, { subtask_id: '4' }, { ok: true, id: 'task:7', gen: 0 }],
  ]],
  ['generation is monotonic across three runs', [
    [0, full('1'), { gen: 0 }],
    [5, full('2'), { gen: 1 }],
    [5, { gcode_state: 'FINISH' }, { gen: 1 }],
    [5, full('2'), { gen: 2 }],
  ]],
  ['r4-2: task 1 -> task_id 0 -> task 2: task 2 is a boundary, task 1 telemetry dropped', [
    [0, full('1', { mc_percent: 90, mc_remaining_time: 40 }), { ok: true, id: 'task:1', gen: 0 }],
    [5, { task_id: '0' }, { ok: false, id: null, gen: 0 }],
    [5, { task_id: '2' }, { ok: false, id: 'task:2', gen: 1, remaining: undefined }],
    [5, { mc_remaining_time: 60, mc_percent: 2 }, { ok: true, id: 'task:2', gen: 1, remaining: 60 }],
  ]],
  ['invalid id twice in a row still compares against the last stable id', [
    [0, full('1'), { ok: true, id: 'task:1', gen: 0 }],
    [5, { task_id: '0' }, { ok: false, id: null, gen: 0 }],
    [5, { task_id: '' }, { ok: false, id: null, gen: 0 }],
    [5, { task_id: '3' }, { ok: false, id: 'task:3', gen: 1, remaining: undefined }],
  ]],
  ['invalid id then the SAME stable id again: no boundary, telemetry + generation kept', [
    [0, full('1'), { ok: true, id: 'task:1', gen: 0 }],
    [5, { task_id: '0' }, { ok: false, id: null, gen: 0 }],
    [5, { task_id: '1' }, { ok: true, id: 'task:1', gen: 0, remaining: 40 }],
  ]],
  ['r4-3: FINISH, task 2 + progress + ETA, then PREPARE: no second reset', [
    [0, full('1'), { ok: true, id: 'task:1', gen: 0 }],
    [5, { gcode_state: 'FINISH' }, { ok: false, id: 'task:1', gen: 0 }],
    [5, { task_id: '2', mc_percent: 3, mc_remaining_time: 80 }, { ok: false, id: 'task:2', gen: 1, remaining: 80 }],
    [5, { gcode_state: 'PREPARE' }, { ok: false, id: 'task:2', gen: 1, remaining: 80 }],
    [5, { gcode_state: 'RUNNING' }, { ok: true, id: 'task:2', gen: 1, remaining: 80 }],
  ]],
  ['r4-3b: same split frames but stage-only frame is RUNNING directly', [
    [0, full('1'), { ok: true, id: 'task:1', gen: 0 }],
    [5, { gcode_state: 'FAILED' }, { gen: 0 }],
    [5, { task_id: '2', mc_percent: 3, mc_remaining_time: 80 }, { gen: 1 }],
    [5, { gcode_state: 'RUNNING' }, { ok: true, id: 'task:2', gen: 1, remaining: 80 }],
  ]],
  ['after an ID-opened run ends, the NEXT terminal -> active is a boundary again', [
    [0, full('1'), { gen: 0 }],
    [5, { gcode_state: 'FINISH' }, { gen: 0 }],
    [5, { task_id: '2', mc_percent: 3, mc_remaining_time: 80 }, { gen: 1 }],
    [5, { gcode_state: 'RUNNING' }, { gen: 1 }],
    [5, { gcode_state: 'FINISH' }, { gen: 1 }],
    [5, { gcode_state: 'RUNNING', task_id: '2', mc_percent: 1, mc_remaining_time: 70 }, { ok: false, id: 'task:2', gen: 2, remaining: 70 }],
    [5, { task_id: '2' }, { ok: true, id: 'task:2', gen: 2, remaining: 70 }],
  ]],
  ['terminal -> terminal (FINISH -> IDLE) after an ID boundary does not re-arm the stage boundary', [
    [0, full('1'), { gen: 0 }],
    [5, { gcode_state: 'FINISH' }, { gen: 0 }],
    [5, { task_id: '2', mc_percent: 3, mc_remaining_time: 80 }, { gen: 1 }],
    [5, { gcode_state: 'IDLE' }, { gen: 1 }],
    [5, { gcode_state: 'RUNNING' }, { ok: true, id: 'task:2', gen: 1, remaining: 80 }],
  ]],
  ['frame carrying FINISH + a new task_id: boundary once, later RUNNING is not another', [
    [0, full('1'), { gen: 0 }],
    [5, { gcode_state: 'FINISH', task_id: '2', mc_percent: 3, mc_remaining_time: 80 }, { gen: 1, id: 'task:2' }],
    [5, { gcode_state: 'RUNNING' }, { ok: true, id: 'task:2', gen: 1, remaining: 80 }],
  ]],
  ['stage boundary then the id arrives later: that id is the first stable id, no second boundary', [
    [0, full('1'), { gen: 0 }],
    [5, { gcode_state: 'FINISH' }, { gen: 0 }],
    [5, { gcode_state: 'RUNNING', mc_percent: 2, mc_remaining_time: 55 }, { ok: false, id: null, gen: 1, remaining: 55 }],
    [5, { task_id: '2' }, { ok: true, id: 'task:2', gen: 1, remaining: 55 }],
  ]],
  ['stage boundary with an invalid id, then a stable id: still one boundary', [
    [0, full('1'), { gen: 0 }],
    [5, { gcode_state: 'FINISH' }, { gen: 0 }],
    [5, { gcode_state: 'RUNNING', task_id: '0', mc_percent: 2, mc_remaining_time: 55 }, { ok: false, id: null, gen: 1 }],
    [5, { task_id: '1' }, { ok: true, id: 'task:1', gen: 1, remaining: 55 }],
  ]],
  ['r4-4: new run sends id + progress + ETA before name/file: no old name/plate in the cache', [
    [0, full('1', { subtask_name: 'Benchy', gcode_file: 'Metadata/plate_2.gcode' }), { ok: true, id: 'task:1', name: 'Benchy', file: 'Metadata/plate_2.gcode' }],
    [5, { task_id: '2', mc_percent: 3, mc_remaining_time: 80 }, { ok: true, id: 'task:2', gen: 1, name: undefined, file: undefined }],
    [5, { subtask_name: 'Cube', gcode_file: 'Metadata/plate_1.gcode' }, { ok: true, id: 'task:2', name: 'Cube', file: 'Metadata/plate_1.gcode' }],
  ]],
  ['run metadata cleared at a stage boundary too (same task_id restart)', [
    [0, full('1', { subtask_name: 'Benchy', gcode_file: 'Metadata/plate_2.gcode' }), { name: 'Benchy' }],
    [5, { gcode_state: 'FINISH' }, { name: 'Benchy', file: 'Metadata/plate_2.gcode' }],
    [5, { gcode_state: 'RUNNING' }, { name: undefined, file: undefined }],
  ]],
  ['run metadata survives pause/resume and an invalid-id blip', [
    [0, full('1', { subtask_name: 'Benchy', gcode_file: 'Metadata/plate_2.gcode' }), { name: 'Benchy' }],
    [5, { gcode_state: 'PAUSE' }, { name: 'Benchy' }],
    [5, { gcode_state: 'RUNNING', task_id: '0' }, { name: 'Benchy', file: 'Metadata/plate_2.gcode' }],
  ]],
  ['printer-scoped fields survive a boundary (temperatures, AMS slots)', [
    [0, full('1', { nozzle_temper: 210, bed_temper: 60 }), { gen: 0 }],
    [5, full('2'), { gen: 1, nozzle: 210, bed: 60 }],
  ]],
  // --- round 5 (verbatim Codex sequences) + adversarial rows ---
  ['r5-1: FINISH -> PAUSE -> RUNNING (same task 7): latched boundary, new token (old modal dies)', [
    [0, full('7'), { ok: true, id: 'task:7', gen: 0 }],
    [5, { gcode_state: 'FINISH' }, { ok: false, id: 'task:7', gen: 0 }],
    [5, { gcode_state: 'PAUSE' }, { ok: false, id: 'task:7', gen: 0 }],
    [5, full('7'), { ok: false, id: 'task:7', gen: 1 }],
    [5, { task_id: '7' }, { ok: true, id: 'task:7', gen: 1 }],
  ]],
  ['r5-1b: latch survives PAUSE + stage-less frames; old ETA/progress dropped at the boundary', [
    [0, full('7', { subtask_name: 'Benchy' }), { ok: true, id: 'task:7', gen: 0, name: 'Benchy' }],
    [5, { gcode_state: 'FINISH' }, { gen: 0 }],
    [5, { gcode_state: 'PAUSE' }, { gen: 0 }],
    [5, { nozzle_temper: 200 }, { gen: 0 }],
    [5, { gcode_state: 'RUNNING' }, { ok: false, id: null, gen: 1, remaining: undefined, name: undefined }],
    [5, { task_id: '7', mc_percent: 1, mc_remaining_time: 60 }, { ok: true, id: 'task:7', gen: 1, remaining: 60 }],
  ]],
  ['r5-1c: latch consumed exactly once (PAUSE/RUNNING cycles after the boundary do not bump)', [
    [0, full('7'), { gen: 0 }],
    [5, { gcode_state: 'FINISH' }, { gen: 0 }],
    [5, { gcode_state: 'PAUSE' }, { gen: 0 }],
    [5, full('7'), { gen: 1 }],
    [5, { task_id: '7' }, { gen: 1 }],
    [5, { gcode_state: 'PAUSE' }, { gen: 1 }],
    [5, { gcode_state: 'RUNNING' }, { ok: true, id: 'task:7', gen: 1, remaining: 40 }],
  ]],
  ['r5-1d: ID boundary during the pause clears the latch (no double reset)', [
    [0, full('1'), { gen: 0 }],
    [5, { gcode_state: 'FINISH' }, { gen: 0 }],
    [5, { gcode_state: 'PAUSE' }, { gen: 0 }],
    [5, { task_id: '2', mc_percent: 3, mc_remaining_time: 80 }, { gen: 1, id: 'task:2', remaining: 80 }],
    [5, { gcode_state: 'RUNNING' }, { ok: true, id: 'task:2', gen: 1, remaining: 80 }],
  ]],
  ['r5-1e: FINISH -> PAUSE -> FINISH -> RUNNING: still one boundary', [
    [0, full('7'), { gen: 0 }],
    [5, { gcode_state: 'FINISH' }, { gen: 0 }],
    [5, { gcode_state: 'PAUSE' }, { gen: 0 }],
    [5, { gcode_state: 'FINISH' }, { gen: 0 }],
    [5, full('7'), { ok: false, gen: 1 }],
    [5, { task_id: '7' }, { ok: true, gen: 1 }],
  ]],
  ['r5-1f: FAILED -> PAUSE -> PREPARE (same id) -> RUNNING: PREPARE consumes the latch', [
    [0, full('7'), { gen: 0 }],
    [5, { gcode_state: 'FAILED' }, { gen: 0 }],
    [5, { gcode_state: 'PAUSE' }, { gen: 0 }],
    [5, { gcode_state: 'PREPARE', task_id: '7' }, { gen: 1, id: 'task:7' }],
    [5, { mc_percent: 0, mc_remaining_time: 70 }, { gen: 1 }],
    [5, { gcode_state: 'RUNNING' }, { ok: false, id: 'task:7', gen: 1, remaining: 70 }],
    [5, { task_id: '7' }, { ok: true, id: 'task:7', gen: 1, remaining: 70 }],
  ]],
  ['r5-1g: IDLE -> stage-less frames -> PAUSE -> RUNNING: boundary at RUNNING', [
    [0, full('7'), { gen: 0 }],
    [5, { gcode_state: 'IDLE' }, { gen: 0 }],
    [5, { bed_temper: 30 }, { gen: 0 }],
    [5, { gcode_state: 'PAUSE' }, { gen: 0 }],
    [5, { gcode_state: 'RUNNING' }, { ok: false, id: null, gen: 1 }],
  ]],
  ['r5-1h: PAUSE without a preceding terminal stage is never a boundary', [
    [0, full('7'), { gen: 0 }],
    [5, { gcode_state: 'PAUSE' }, { gen: 0 }],
    [5, { gcode_state: 'RUNNING' }, { ok: true, gen: 0, remaining: 40 }],
  ]],
  ['r5-2: RUNNING -> FINISH -> PREPARE (task 1 carried) -> ETA/progress -> task 2 -> RUNNING: one reset, timing kept', [
    [0, full('1'), { ok: true, id: 'task:1', gen: 0 }],
    [5, { gcode_state: 'FINISH' }, { gen: 0 }],
    [5, { gcode_state: 'PREPARE', task_id: '1' }, { ok: false, id: 'task:1', gen: 1 }],
    [5, { mc_percent: 2, mc_remaining_time: 80 }, { ok: false, gen: 1, remaining: 80 }],
    [5, { task_id: '2' }, { id: 'task:2', gen: 1, remaining: 80 }],
    [5, { gcode_state: 'RUNNING' }, { ok: true, id: 'task:2', gen: 1, remaining: 80 }],
  ]],
  ['r5-2b: stage-boundary carry-over id repeated later (same file restarted): no bump', [
    [0, full('1'), { gen: 0 }],
    [5, { gcode_state: 'FINISH' }, { gen: 0 }],
    [5, { gcode_state: 'PREPARE', task_id: '1' }, { gen: 1 }],
    [5, { mc_percent: 2, mc_remaining_time: 80 }, { gen: 1 }],
    [5, { task_id: '1' }, { gen: 1, remaining: 80 }],
    [5, { gcode_state: 'RUNNING' }, { ok: true, id: 'task:1', gen: 1, remaining: 80 }],
  ]],
  ['r5-2c: the carry-over allowance is spent once: a SECOND different id is a real boundary', [
    [0, full('1'), { gen: 0 }],
    [5, { gcode_state: 'FINISH' }, { gen: 0 }],
    [5, { gcode_state: 'PREPARE', task_id: '1' }, { gen: 1 }],
    [5, { task_id: '2', mc_percent: 2, mc_remaining_time: 80 }, { gen: 1, remaining: 80 }],
    [5, { task_id: '3' }, { gen: 2, id: 'task:3', remaining: undefined }],
  ]],
  ['r5-2d: carry-over id, same id again, then a different id: the different id IS a boundary', [
    [0, full('1'), { gen: 0 }],
    [5, { gcode_state: 'FINISH' }, { gen: 0 }],
    [5, { gcode_state: 'PREPARE', task_id: '1' }, { gen: 1 }],
    [5, { task_id: '1' }, { gen: 1 }],
    [5, { task_id: '2' }, { gen: 2, id: 'task:2' }],
  ]],
  ['r5-2e: invalid id between carry-over and the new id does not spend the allowance', [
    [0, full('1'), { gen: 0 }],
    [5, { gcode_state: 'FINISH' }, { gen: 0 }],
    [5, { gcode_state: 'RUNNING', task_id: '1', mc_percent: 2, mc_remaining_time: 80 }, { gen: 1, remaining: 80 }],
    [5, { task_id: '0' }, { gen: 1, id: null }],
    [5, { task_id: '2' }, { ok: true, id: 'task:2', gen: 1, remaining: 80 }],
  ]],
  ['r5-2f: stage boundary frame with a DIFFERENT id is one boundary; a later different id is another', [
    [0, full('1'), { gen: 0 }],
    [5, { gcode_state: 'FINISH' }, { gen: 0 }],
    [5, { gcode_state: 'PREPARE', task_id: '2' }, { gen: 1, id: 'task:2' }],
    [5, { task_id: '3' }, { gen: 2, id: 'task:3' }],
  ]],
  ['r5-2g: carry-over allowance cleared by a new terminal stage', [
    [0, full('1'), { gen: 0 }],
    [5, { gcode_state: 'FINISH' }, { gen: 0 }],
    [5, { gcode_state: 'PREPARE', task_id: '1' }, { gen: 1 }],
    [5, { gcode_state: 'FAILED' }, { gen: 1 }],
    [5, { task_id: '2' }, { gen: 2, id: 'task:2' }],
    [5, { gcode_state: 'RUNNING' }, { gen: 2, id: 'task:2' }],
  ]],
  ['r5-2h: FINISH -> PAUSE -> RUNNING (id carried) -> ETA -> id 2: both fixes together, one boundary', [
    [0, full('1'), { gen: 0 }],
    [5, { gcode_state: 'FINISH' }, { gen: 0 }],
    [5, { gcode_state: 'PAUSE' }, { gen: 0 }],
    [5, { gcode_state: 'RUNNING', task_id: '1' }, { gen: 1, id: 'task:1' }],
    [5, { mc_percent: 4, mc_remaining_time: 75 }, { gen: 1 }],
    [5, { task_id: '2' }, { ok: true, id: 'task:2', gen: 1, remaining: 75 }],
  ]],
  ['r5-2i: id arrives WITH the timing frame, after a stage boundary without id', [
    [0, full('1'), { gen: 0 }],
    [5, { gcode_state: 'FINISH' }, { gen: 0 }],
    [5, { gcode_state: 'PREPARE' }, { gen: 1, id: null }],
    [5, { task_id: '2', mc_percent: 1, mc_remaining_time: 90 }, { gen: 1, id: 'task:2', remaining: 90 }],
    [5, { gcode_state: 'RUNNING' }, { ok: true, id: 'task:2', gen: 1, remaining: 90 }],
  ]],
  // --- round 6 (verbatim Codex sequence) + adversarial rows ---
  ['r6-1: stale-id frame carries A name/plate; B id-only then RUNNING timing: B never shows A metadata', [
    [0, full('1', { subtask_name: 'Benchy', gcode_file: 'Metadata/plate_2.gcode' }), { ok: true, id: 'task:1', name: 'Benchy', file: 'Metadata/plate_2.gcode' }],
    [5, { gcode_state: 'FINISH' }, { gen: 0 }],
    [5, { gcode_state: 'PREPARE', task_id: '1', subtask_name: 'Benchy', gcode_file: 'Metadata/plate_2.gcode' }, { gen: 1, id: 'task:1' }],
    [5, { task_id: '2' }, { gen: 1, id: 'task:2', name: undefined, file: undefined }],
    [5, { gcode_state: 'RUNNING', mc_percent: 3, mc_remaining_time: 80 }, { ok: true, id: 'task:2', gen: 1, remaining: 80, name: undefined, file: undefined }],
  ]],
  ['r6-1b: B metadata arriving after the spend is kept', [
    [0, full('1', { subtask_name: 'Benchy', gcode_file: 'Metadata/plate_2.gcode' }), { name: 'Benchy' }],
    [5, { gcode_state: 'FINISH' }, { gen: 0 }],
    [5, { gcode_state: 'PREPARE', task_id: '1', subtask_name: 'Benchy', gcode_file: 'Metadata/plate_2.gcode' }, { gen: 1 }],
    [5, { task_id: '2', mc_percent: 3, mc_remaining_time: 80 }, { gen: 1, remaining: 80, name: undefined, file: undefined }],
    [5, { subtask_name: 'Cube', gcode_file: 'Metadata/plate_1.gcode' }, { id: 'task:2', name: 'Cube', file: 'Metadata/plate_1.gcode', remaining: 80 }],
  ]],
  ['r6-2: same id carries metadata (same file restarted): spending by the SAME id keeps name + plate', [
    [0, full('1', { subtask_name: 'Benchy', gcode_file: 'Metadata/plate_2.gcode' }), { name: 'Benchy' }],
    [5, { gcode_state: 'FINISH' }, { gen: 0 }],
    [5, { gcode_state: 'PREPARE', task_id: '1', subtask_name: 'Benchy', gcode_file: 'Metadata/plate_2.gcode' }, { gen: 1, name: 'Benchy' }],
    [5, { mc_percent: 2, mc_remaining_time: 80 }, { gen: 1, remaining: 80, name: 'Benchy' }],
    [5, { task_id: '1' }, { gen: 1, id: 'task:1', remaining: 80, name: 'Benchy', file: 'Metadata/plate_2.gcode' }],
    [5, { gcode_state: 'RUNNING' }, { ok: true, id: 'task:1', gen: 1, name: 'Benchy', file: 'Metadata/plate_2.gcode' }],
  ]],
  ['r6-3: different id WITH B metadata in the same frame keeps B metadata, timing kept', [
    [0, full('1', { subtask_name: 'Benchy', gcode_file: 'Metadata/plate_2.gcode' }), { name: 'Benchy' }],
    [5, { gcode_state: 'FINISH' }, { gen: 0 }],
    [5, { gcode_state: 'PREPARE', task_id: '1', subtask_name: 'Benchy', gcode_file: 'Metadata/plate_2.gcode' }, { gen: 1 }],
    [5, { mc_percent: 2, mc_remaining_time: 80 }, { gen: 1, remaining: 80 }],
    [5, { task_id: '2', subtask_name: 'Cube', gcode_file: 'Metadata/plate_1.gcode', subtask_id: '77' }, { gen: 1, id: 'task:2', remaining: 80, name: 'Cube', file: 'Metadata/plate_1.gcode' }],
    [5, { gcode_state: 'RUNNING' }, { ok: true, id: 'task:2', gen: 1, remaining: 80, name: 'Cube', file: 'Metadata/plate_1.gcode' }],
  ]],
  ['r6-4: invalid id does not spend the allowance, so provisional metadata is not cleared by it', [
    [0, full('1', { subtask_name: 'Benchy' }), { name: 'Benchy' }],
    [5, { gcode_state: 'FINISH' }, { gen: 0 }],
    [5, { gcode_state: 'PREPARE', task_id: '1', subtask_name: 'Benchy' }, { gen: 1, name: 'Benchy' }],
    [5, { task_id: '0' }, { gen: 1, name: 'Benchy' }],
    [5, { task_id: '2' }, { gen: 1, id: 'task:2', name: undefined }],
  ]],
  // --- round 7: not eligible while the carry allowance is pending (fail closed) ---
  ['r7-1: Codex sequence: B RUNNING with fresh ETA but no id yet -> not eligible; id 2 -> eligible, A metadata gone', [
    [0, full('1', { subtask_name: 'Benchy', gcode_file: 'Metadata/plate_2.gcode' }), { ok: true, name: 'Benchy' }],
    [5, { gcode_state: 'FINISH' }, { gen: 0 }],
    [5, { gcode_state: 'PREPARE', task_id: '1', subtask_name: 'Benchy', gcode_file: 'Metadata/plate_2.gcode' }, { ok: false, gen: 1, id: 'task:1', name: 'Benchy' }],
    [5, { gcode_state: 'RUNNING', mc_percent: 3, mc_remaining_time: 80 }, { ok: false, gen: 1, id: 'task:1', remaining: 80, name: 'Benchy', file: 'Metadata/plate_2.gcode' }],
    [5, { mc_remaining_time: 79 }, { ok: false, remaining: 79 }],
    [5, { task_id: '2' }, { ok: true, gen: 1, id: 'task:2', remaining: 79, name: undefined, file: undefined }],
  ]],
  ['r7-2: same id arrives later: eligible, A metadata kept (same file restarted)', [
    [0, full('1', { subtask_name: 'Benchy', gcode_file: 'Metadata/plate_2.gcode' }), { ok: true }],
    [5, { gcode_state: 'FINISH' }, { gen: 0 }],
    [5, { gcode_state: 'PREPARE', task_id: '1', subtask_name: 'Benchy', gcode_file: 'Metadata/plate_2.gcode' }, { ok: false, gen: 1 }],
    [5, { gcode_state: 'RUNNING', mc_percent: 3, mc_remaining_time: 80 }, { ok: false, gen: 1, name: 'Benchy' }],
    [5, { task_id: '1' }, { ok: true, gen: 1, id: 'task:1', remaining: 80, name: 'Benchy', file: 'Metadata/plate_2.gcode' }],
  ]],
  ['r7-3: invalid id (0) keeps the allowance pending: still not eligible', [
    [0, full('1'), { ok: true }],
    [5, { gcode_state: 'FINISH' }, { gen: 0 }],
    [5, { gcode_state: 'RUNNING', task_id: '1', mc_percent: 3, mc_remaining_time: 80 }, { ok: false, gen: 1 }],
    [5, { task_id: '0' }, { ok: false, gen: 1 }],
    [5, { task_id: '2' }, { ok: true, gen: 1, id: 'task:2' }],
  ]],
  ['r7-4: a new terminal stage clears the pending allowance; the next fresh run is eligible', [
    [0, full('1'), { ok: true }],
    [5, { gcode_state: 'FINISH' }, { gen: 0 }],
    [5, { gcode_state: 'RUNNING', task_id: '1', mc_percent: 3, mc_remaining_time: 80 }, { ok: false, gen: 1 }],
    [5, { gcode_state: 'FAILED' }, { ok: false, gen: 1 }],
    [5, { gcode_state: 'RUNNING', task_id: '3', mc_percent: 1, mc_remaining_time: 50 }, { ok: true, gen: 2, id: 'task:3', remaining: 50 }],
  ]],
  ['a print that hangs after RUNNING (MQTT silent) is not eligible after the window', [
    [0, full('1'), { ok: true, id: 'task:1' }],
    [119, { nozzle_temper: 200 }, { ok: true, id: 'task:1' }],
    [2, { nozzle_temper: 201 }, { ok: false, id: 'task:1' }],
  ]],
];

describe('ongoing-print: run identity + timing across partial frames', () => {
  beforeEach(() => { jest.useFakeTimers({ now: T0 }); });
  afterEach(() => { jest.useRealTimers(); });

  test.each(CASES.map((c, i) => [i, c[0], c[1]]))('#%i %s', (i, _name, steps) => {
    const serial = `SER-FRAMES-${i}`;
    let got = null;
    bambu.onUpdate((s, st) => { if (s === serial) got = st; });
    steps.forEach(([dt, print, exp], n) => {
      jest.setSystemTime(new Date(Date.now() + dt * 1000));
      bambu._parseMessage(serial, Buffer.from(JSON.stringify({ print })));
      const where = `step ${n} ${JSON.stringify(print)}`;
      const token = ongoing.printRunId(got);
      if ('ok' in exp) expect({ where, ok: ongoing.canCreateJob(got, new Date()) }).toEqual({ where, ok: exp.ok });
      if ('id' in exp) expect({ where, id: token && token.replace(/#\d+$/, '') }).toEqual({ where, id: exp.id });
      if ('gen' in exp) expect({ where, gen: got.run_gen }).toEqual({ where, gen: exp.gen });
      if ('remaining' in exp) expect({ where, remaining: got.remaining }).toEqual({ where, remaining: exp.remaining });
      if ('name' in exp) expect({ where, name: got.job_name }).toEqual({ where, name: exp.name });
      if ('file' in exp) expect({ where, file: got.gcode_file }).toEqual({ where, file: exp.file });
      if ('nozzle' in exp) expect({ where, nozzle: got.nozzle_temp }).toEqual({ where, nozzle: exp.nozzle });
      if ('bed' in exp) expect({ where, bed: got.bed_temp }).toEqual({ where, bed: exp.bed });
    });
  });

  // Every field derivePrefill reads from the cache is either run-scoped
  // (cleared at a boundary) or printer-scoped/live. Pins the sweep so a new
  // prefill input cannot be added without a decision.
  test('sweep: every cache field prefill reads is run-scoped or on the printer-scoped list', () => {
    const fs = require('fs');
    const src = fs.readFileSync(require.resolve('../ongoing-print.js'), 'utf8');
    const read = new Set([...src.matchAll(/\bstatus\.([a-z_]+)/g)].map(m => m[1]));
    // live state, the generation itself, the carry-pending flag (recomputed every frame)
    const printerScoped = new Set(['stage', 'run_gen', 'provisional']);
    for (const f of read) expect({ f, ok: bambu.RUN_SCOPED_FIELDS.includes(f) || printerScoped.has(f) }).toEqual({ f, ok: true });
  });

  test('modal flow: GET token survives resume + late subtask_id, POST of a different run mismatches', () => {
    const serial = 'SER-FRAMES-FLOW';
    let got = null;
    bambu.onUpdate((s, st) => { if (s === serial) got = st; });
    const send = print => bambu._parseMessage(serial, Buffer.from(JSON.stringify({ print })));
    send(full('12'));
    const token = ongoing.derivePrefill(got, new Date()).prefill.printRunId;     // GET
    send({ gcode_state: 'PAUSE' });
    send({ gcode_state: 'RUNNING' });
    send({ subtask_id: '34' });
    expect(ongoing.derivePrefill(got, new Date()).prefill.printRunId).toBe(token); // POST still matches
    send({ gcode_state: 'FINISH' });
    send(full('13', { gcode_state: 'RUNNING' }));
    expect(ongoing.derivePrefill(got, new Date()).prefill.printRunId).not.toBe(token); // different run -> 409
  });

  test('modal flow (round 4 #1): same task_id restarted after FINISH -> token mismatch (POST 409)', () => {
    const serial = 'SER-FRAMES-FLOW2';
    let got = null;
    bambu.onUpdate((s, st) => { if (s === serial) got = st; });
    const send = print => bambu._parseMessage(serial, Buffer.from(JSON.stringify({ print })));
    send(full('12'));
    const tokenA = ongoing.derivePrefill(got, new Date()).prefill.printRunId;
    send({ gcode_state: 'FINISH' });
    send(full('12'));                                   // run B, same task_id
    send({ task_id: '12' });                            // id repeated (pushall): allowance resolved, eligible
    const tokenB = ongoing.derivePrefill(got, new Date()).prefill.printRunId;
    expect(tokenB).not.toBe(tokenA);                    // route compares body.printRunId !== prefill.printRunId -> 409
  });
});
