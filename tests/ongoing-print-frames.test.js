// Run identity + timing freshness across partial Bambu MQTT frames.
//
// One model (bambu.js parseMessage + ongoing-print.js derivePrefill):
//   identity      = task_id only
//   run boundary  = (a) a stable task_id differs from the cached stable one, or
//                   (b) FINISH / FAILED / IDLE -> PREPARE / RUNNING.
//                   PAUSE <-> RUNNING is never a boundary. A boundary drops the
//                   cached task_id, subtask_id, mc_remaining_time, mc_percent
//                   and the ETA stamp (the same frame's own fields then apply).
//   eligibility   = RUNNING + task_id + ETA stamped <= 120 s ago (server clock)
//                   + progress received since the boundary.
//
// Each case is a frame sequence: [secondsSincePreviousFrame, print payload,
// expectation after the frame]. expect.ok = canCreateJob, expect.id = the token
// GET hands out / POST must echo (null = no identity). expect.remaining = the
// cached ETA the next prefill would use.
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
      expect({ where, ok: ongoing.canCreateJob(got, new Date()) }).toEqual({ where, ok: exp.ok });
      expect({ where, id: ongoing.printRunId(got) }).toEqual({ where, id: exp.id });
      if ('remaining' in exp) expect({ where, remaining: got.remaining }).toEqual({ where, remaining: exp.remaining });
    });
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
});
