// "Create job from ongoing print": derive a job from a printer's live Bambu
// state when it is printing with NO linked job, and link it immediately.
//   1. ongoing-print.js unit tests (prefill derivation, plate parse, guards)
//   2. GET/POST /api/printers/:id/ongoing-print(/job) route tests (supertest)
//   3. client wiring (public/app.js): button only when printing + no linked job
const fs = require('fs');
const path = require('path');
const request = require('supertest');
const { listenLocal, closeServer } = require('./helpers/listen-local');
const ongoing = require('../ongoing-print');
const linkTransition = require('../link-transition');

const NOW = new Date('2026-12-01T10:00:00.000Z');
// Fresh telemetry by default (updated_at = NOW); tests override it explicitly.
// Fresh timing + a stable run id by default; tests override explicitly.
const derive = (s, now = NOW) => ongoing.derivePrefill(s && { progress: 0, updated_at: NOW.toISOString(), remaining_at: NOW.toISOString(), task_id: '100', ...s }, now);

describe('ongoing-print.derivePrefill', () => {
  test('RUNNING at 25% with 90 min left → elapsed 30, duration 120', () => {
    const r = derive({ stage: 'RUNNING', progress: 25, remaining: 90, job_name: 'Benchy' }, NOW);
    expect(r.ok).toBe(true);
    expect(r.prefill.elapsedMins).toBe(30);
    expect(r.prefill.remainingMins).toBe(90);
    expect(r.prefill.durationMins).toBe(120);
    expect(r.prefill.start).toBe('2026-12-01T09:30:00.000Z');
    expect(r.prefill.end).toBe('2026-12-01T11:30:00.000Z');
    expect(r.prefill.name).toBe('Benchy');
  });

  test('progress 0 → elapsed 0, block starts now', () => {
    const r = derive({ stage: 'RUNNING', progress: 0, remaining: 60 }, NOW);
    expect(r.prefill.elapsedMins).toBe(0);
    expect(r.prefill.start).toBe(NOW.toISOString());
    expect(r.prefill.durationMins).toBe(60);
  });

  test.each([undefined, null, 'x'])('progress not reported for this run (%p) → 422, never assumed 0', (progress) => {
    const r = derive({ stage: 'RUNNING', remaining: 45, progress }, NOW);
    expect(r.ok).toBe(false);
    expect(r.code).toBe(422);
  });

  test('remaining <= 0 (print just started, ETA not populated) is not usable', () => {
    for (const remaining of [0, -1, null, undefined]) {
      const r = derive({ stage: 'RUNNING', progress: 3, remaining }, NOW);
      expect(r.ok).toBe(false);
      expect(r.code).toBe(422);
    }
  });

  test.each(['IDLE', 'FINISH', 'FAILED', 'PAUSE', undefined])('stage %s is not printing', (stage) => {
    const r = derive({ stage, progress: 50, remaining: 30 }, NOW);
    expect(r.ok).toBe(false);
    expect(r.code).toBe(422);
  });

  test('stale telemetry (no update within the window) → 422', () => {
    const base = { stage: 'RUNNING', progress: 50, remaining: 60 };
    const old = new Date(NOW.getTime() - ongoing.MAX_STATUS_AGE_MS - 1000).toISOString();
    const edge = new Date(NOW.getTime() - ongoing.MAX_STATUS_AGE_MS).toISOString();
    expect(derive({ ...base, remaining_at: old }).code).toBe(422);
    expect(derive({ ...base, remaining_at: edge }).ok).toBe(true);
    for (const remaining_at of [undefined, null, 'garbage']) {
      const r = ongoing.derivePrefill({ ...base, task_id: '1', updated_at: NOW.toISOString(), remaining_at }, NOW);
      expect(r.ok).toBe(false);
      expect(r.code).toBe(422);
    }
  });

  test('100% with time left is rejected (would discard the whole elapsed print)', () => {
    const r = derive({ stage: 'RUNNING', progress: 100, remaining: 1 });
    expect(r.ok).toBe(false);
    expect(r.code).toBe(422);
    expect(derive({ stage: 'RUNNING', progress: 99, remaining: 1 }).ok).toBe(true);
  });

  test('absurd remaining → 422 instead of an invalid Date (no throw)', () => {
    for (const remaining of [1e12, ongoing.MAX_REMAINING_MINS + 1, Infinity]) {
      const r = derive({ stage: 'RUNNING', progress: 10, remaining });
      expect(r.ok).toBe(false);
      expect(r.code).toBe(422);
    }
    // derived elapsed overflow (tiny remaining share + huge total)
    expect(() => derive({ stage: 'RUNNING', progress: 99.999999999, remaining: 40000 })).not.toThrow();
  });

  test('printRunId is the printer task_id only; subtask_id never changes it', () => {
    const base = { stage: 'RUNNING', remaining: 10 };
    const a = derive({ ...base, task_id: '1' }).prefill.printRunId;
    const b = derive({ ...base, task_id: '2' }).prefill.printRunId;
    const c = derive({ ...base, task_id: '1', subtask_id: '5' }).prefill.printRunId;
    expect(a).not.toBe(b);
    expect(c).toBe(a);
  });

  test('name / plate / file are display only: they never change the identity', () => {
    const base = { stage: 'RUNNING', remaining: 10, task_id: '7' };
    const early = derive(base).prefill.printRunId;                        // before subtask_name arrives
    const late = derive({ ...base, job_name: 'Vase', gcode_file: '/d/plate_3.gcode' }).prefill.printRunId;
    expect(late).toBe(early);
  });

  test.each([undefined, null, '', '   ', 0, '0', '000'])('missing/zero task_id (%p) → 422, no identity', (task_id) => {
    const r = derive({ stage: 'RUNNING', remaining: 10, job_name: 'Same', gcode_file: 'plate_1.gcode', task_id });
    expect(r.ok).toBe(false);
    expect(r.code).toBe(422);
    expect(ongoing.printRunId({ task_id, job_name: 'Same' })).toBeNull();
    expect(ongoing.canCreateJob({ stage: 'RUNNING', remaining: 10, remaining_at: NOW.toISOString(), task_id }, NOW)).toBe(false);
  });

  test('subtask_id (zero or real) is not part of the identity', () => {
    expect(ongoing.printRunId({ task_id: '4', subtask_id: '0' })).toBe('task:4#0');
    expect(ongoing.printRunId({ task_id: '4', subtask_id: '9' })).toBe('task:4#0');
  });

  test('the run generation is part of the identity: same task_id, new generation = new token', () => {
    expect(ongoing.printRunId({ task_id: '4', run_gen: 0 })).toBe('task:4#0');
    expect(ongoing.printRunId({ task_id: '4', run_gen: 1 })).toBe('task:4#1');
  });

  test('canCreateJob / withEligibility are decided server-side from fresh timing + identity', () => {
    const s = { stage: 'RUNNING', progress: 10, remaining: 50, task_id: '9', remaining_at: NOW.toISOString(), updated_at: NOW.toISOString() };
    expect(ongoing.canCreateJob(s, NOW)).toBe(true);
    expect(ongoing.withEligibility(s, NOW).canCreateJob).toBe(true);
    const later = new Date(NOW.getTime() + ongoing.MAX_STATUS_AGE_MS + 1000);
    expect(ongoing.canCreateJob(s, later)).toBe(false);
    expect(ongoing.withEligibility(null, NOW)).toBeNull();
  });

  test('freshness follows timing inputs, not the cache-wide updated_at', () => {
    const old = new Date(NOW.getTime() - ongoing.MAX_STATUS_AGE_MS - 5000).toISOString();
    // a temperature-only frame refreshed updated_at but the ETA is old
    const r = ongoing.derivePrefill({ stage: 'RUNNING', progress: 50, remaining: 30, task_id: '3', remaining_at: old, updated_at: NOW.toISOString() }, NOW);
    expect(r.ok).toBe(false);
    expect(r.code).toBe(422);
  });

  test('no live status at all → 422', () => {
    expect(derive(null, NOW).ok).toBe(false);
  });

  test('plate parsed from gcode_file, job name falls back to a generic label', () => {
    const r = derive({ stage: 'RUNNING', progress: 10, remaining: 50, gcode_file: '/data/Metadata/plate_3.gcode' }, NOW);
    expect(r.prefill.plate_name).toBe('Plate 3');
    expect(r.prefill.name).toBe('');
    const r2 = derive({ stage: 'RUNNING', progress: 10, remaining: 50, gcode_file: 'weird.gcode' }, NOW);
    expect(r2.prefill.plate_name).toBeNull();
  });
});

describe('bambu.js ingest of gcode_file', () => {
  test('gcode_file and task_id are kept in the live status', () => {
    const bambu = require('../bambu.js');
    let got;
    bambu.onUpdate((s, st) => { got = st; });
    bambu._parseMessage('SER-GCODE', Buffer.from(JSON.stringify({
      print: { gcode_state: 'RUNNING', mc_remaining_time: 10, gcode_file: '/data/Metadata/plate_4.gcode', task_id: '77' },
    })));
    expect(got.gcode_file).toBe('/data/Metadata/plate_4.gcode');
    expect(got.task_id).toBe('77');
  });

  test('remaining_at moves only with mc_remaining_time, not temperature / progress-only frames', async () => {
    const bambu = require('../bambu.js');
    let got;
    bambu.onUpdate((s, st) => { if (s === 'SER-TIMING') got = st; });
    bambu._parseMessage('SER-TIMING', Buffer.from(JSON.stringify({ print: { gcode_state: 'RUNNING', mc_remaining_time: 10, mc_percent: 5 } })));
    const t0 = got.remaining_at;
    expect(t0).toBeTruthy();
    await new Promise(r => setTimeout(r, 5));
    bambu._parseMessage('SER-TIMING', Buffer.from(JSON.stringify({ print: { nozzle_temper: 200 } })));
    expect(got.remaining_at).toBe(t0);
    expect(got.updated_at).not.toBe(t0);
    await new Promise(r => setTimeout(r, 5));
    bambu._parseMessage('SER-TIMING', Buffer.from(JSON.stringify({ print: { mc_percent: 6 } })));
    expect(got.remaining_at).toBe(t0);
    bambu._parseMessage('SER-TIMING', Buffer.from(JSON.stringify({ print: { mc_remaining_time: 9 } })));
    expect(got.remaining_at).not.toBe(t0);
  });
  // Run identity / timing across partial frames: tests/ongoing-print-frames.test.js
});

describe('ongoing-print routes', () => {
  const TOKEN = 'ongoing-print-session-token';
  const cookie = `pf_session=${TOKEN}`;
  let server, app, appDb, brands, printerId, liveStatus;

  const running = (over = {}) => ({ stage: 'RUNNING', progress: 50, remaining: 60, job_name: 'Vase', gcode_file: '/data/Metadata/plate_2.gcode', task_id: '42', updated_at: new Date().toISOString(), remaining_at: new Date().toISOString(), ...over });
  const mkPrinter = (over = {}) => appDb.prepare(
    'INSERT INTO printers (name, color, brand, bambu_serial, warm_up_mins, cool_down_mins) VALUES (?,?,?,?,?,?)'
  ).run(over.name || 'P1', '#f00', 'bambulab', over.serial || 'SER1', over.warm ?? 7, over.cool ?? 11).lastInsertRowid;

  beforeAll(async () => {
    appDb = require('../db');
    app = require('../server');
    brands = require('../brands');
    require('../push').init(appDb); // applyProjectToJob consults the push toggle
    server = await listenLocal(app);
    appDb.prepare('INSERT OR REPLACE INTO sessions (token, expires_at) VALUES (?,?)').run(TOKEN, Date.now() + 3_600_000);
  });
  afterAll(() => closeServer(server));
  beforeEach(() => {
    appDb.exec('DELETE FROM jobs; DELETE FROM printers; DELETE FROM projects;');
    printerId = mkPrinter();
    liveStatus = running();
    brands.getStatusForPrinter = jest.fn(() => liveStatus);
  });

  const get = (id = printerId) => request(server).get(`/api/printers/${id}/ongoing-print`).set('Cookie', cookie);
  // POST echoes the print identity from the live status (what GET would hand out)
  const runId = () => ongoing.printRunId(liveStatus || {}) || 'none';
  const post = (body = {}, id = printerId) => request(server).post(`/api/printers/${id}/ongoing-print/job`).set('Cookie', cookie)
    .send({ printRunId: runId(), ...body });
  const jobCount = () => appDb.prepare('SELECT COUNT(*) c FROM jobs').get().c;

  test('GET returns prefill when printing with no linked job', async () => {
    const res = await get();
    expect(res.status).toBe(200);
    expect(res.body.name).toBe('Vase');
    expect(res.body.plate_name).toBe('Plate 2');
    expect(res.body.durationMins).toBe(120);
    expect(res.body.elapsedMins).toBe(60);
    expect(res.body.printRunId).toBe(runId());
  });

  test('POST with a print identity from another print → 409, nothing created', async () => {
    const stale = runId();                       // modal opened for print A
    liveStatus = running({ job_name: 'Other', gcode_file: '/data/Metadata/plate_9.gcode', task_id: '43' }); // B started
    const res = await post({ printRunId: stale, name: 'A name' });
    expect(res.status).toBe(409);
    expect(jobCount()).toBe(0);
    expect((await post({ printRunId: undefined })).status).toBe(409); // missing id
    expect((await post({ printRunId: 5 })).status).toBe(400);         // wrong type
    expect(jobCount()).toBe(0);
  });

  test('round 4 finding 1: modal opened for run A, same task_id FINISH -> RUNNING (run B) → POST 409, nothing created', async () => {
    const bambu = require('../bambu.js');
    const serial = 'SER-ROUTE-GEN';
    let live = null;
    bambu.onUpdate((s, st) => { if (s === serial) live = st; });
    const send = print => bambu._parseMessage(serial, Buffer.from(JSON.stringify({ print })));
    const runningFrame = { gcode_state: 'RUNNING', task_id: '88', mc_percent: 50, mc_remaining_time: 40, subtask_name: 'Run A' };
    send(runningFrame);
    liveStatus = live;
    const opened = (await get()).body.printRunId;                    // modal for run A
    send({ gcode_state: 'PAUSE' }); send({ gcode_state: 'RUNNING' }); send({ subtask_id: '5' });
    liveStatus = live;
    expect((await get()).body.printRunId).toBe(opened);               // pause/resume + late subtask: same run
    send({ gcode_state: 'FINISH' });
    send({ ...runningFrame, subtask_name: 'Run B' });                 // same task_id, new run
    liveStatus = live;
    expect((await get()).status).toBe(422);                           // allowance pending: id may be A's carry
    send({ task_id: '88' });                                          // id repeated (pushall): resolved
    liveStatus = live;
    expect((await get()).status).toBe(200);                           // B is eligible again
    const res = await post({ printRunId: opened, name: 'A fields' });
    expect(res.status).toBe(409);
    expect(jobCount()).toBe(0);
    expect((await post({})).status).toBe(201);                        // reopened modal (B's token) works
  });

  test('round 7: carry allowance pending (stale A id/metadata, B fresh ETA, no id yet) → GET 422, POST 422, nothing created; id frame resolves', async () => {
    const bambu = require('../bambu.js');
    const serial = 'SER-ROUTE-R7';
    let live = null;
    bambu.onUpdate((s, st) => { if (s === serial) live = st; });
    const send = print => bambu._parseMessage(serial, Buffer.from(JSON.stringify({ print })));
    send({ gcode_state: 'RUNNING', task_id: '5', mc_percent: 50, mc_remaining_time: 40, subtask_name: 'Run A', gcode_file: 'Metadata/plate_2.gcode' });
    send({ gcode_state: 'FINISH' });
    send({ gcode_state: 'PREPARE', task_id: '5', subtask_name: 'Run A', gcode_file: 'Metadata/plate_2.gcode' });
    send({ gcode_state: 'RUNNING', mc_percent: 3, mc_remaining_time: 80 });   // B: fresh timing, no id
    liveStatus = live;
    expect(live.provisional).toBe(true);
    expect((await get()).status).toBe(422);
    expect((await post({ name: 'A name' })).status).toBe(422);
    expect(jobCount()).toBe(0);
    send({ task_id: '6' });                                                    // B's own id: resolved, A metadata dropped
    liveStatus = live;
    const res = await get();
    expect(res.status).toBe(200);
    expect(res.body.name).toBe('');
    expect(res.body.plate_name).toBeNull();
    expect((await post({})).status).toBe(201);
  });

  test('stale telemetry: GET and POST → 422, nothing created', async () => {
    liveStatus = running({ remaining_at: new Date(Date.now() - ongoing.MAX_STATUS_AGE_MS - 5000).toISOString() });
    expect((await get()).status).toBe(422);
    expect((await post({})).status).toBe(422);
    expect(jobCount()).toBe(0);
  });

  test('100% with time left and absurd ETA → 422 on both routes (no 500)', async () => {
    liveStatus = running({ progress: 100, remaining: 1 });
    expect((await get()).status).toBe(422);
    expect((await post({})).status).toBe(422);
    liveStatus = running({ remaining: 1e12 });
    expect((await get()).status).toBe(422);
    expect((await post({})).status).toBe(422);
    expect(jobCount()).toBe(0);
  });

  test.each([
    ['customerName object', { customerName: { a: 1 } }],
    ['orderNr number', { orderNr: 5 }],
    ['name array', { name: ['x'] }],
    ['plate_name number', { plate_name: 3 }],
    ['project object', { project: { a: 1 } }],
    ['items boolean', { items: true }],
    ['items negative', { items: -1 }],
    ['items fractional', { items: 1.5 }],
    ['items junk string', { items: 'abc' }],
    ['items whitespace + junk', { items: ' x ' }],
    ['items object', { items: {} }],
  ])('untyped override (%s) → 400, nothing created', async (_l, body) => {
    const res = await post(body);
    expect(res.status).toBe(400);
    expect(jobCount()).toBe(0);
    expect(appDb.prepare('SELECT COUNT(*) c FROM projects').get().c).toBe(0);
  });

  test('items accepts integer, numeric string, empty and null', async () => {
    expect((await post({ items: '3' })).status).toBe(201);
    appDb.exec('DELETE FROM jobs');
    expect((await post({ items: '' })).status).toBe(201);
    appDb.exec('DELETE FROM jobs');
    appDb.exec('DELETE FROM jobs');
    expect((await post({ items: null })).status).toBe(201);
  });

  test.each(['   ', '\t', ' \n '])('whitespace-only items (%j) is blank → null, never a tracked zero', async (items) => {
    const res = await post({ items });
    expect(res.status).toBe(201);
    expect(appDb.prepare('SELECT items FROM jobs WHERE id=?').get(res.body.id).items).toBeNull();
  });

  test('run id cannot be established (no task_id) → GET and POST 422, nothing created', async () => {
    for (const task_id of [undefined, '0']) {
      liveStatus = running({ task_id });
      expect((await get()).status).toBe(422);
      expect((await post({ printRunId: '' })).status).toBe(422);
    }
    expect(jobCount()).toBe(0);
  });

  test('name-only frame after the modal opened does not change the identity (confirm still 201)', async () => {
    liveStatus = running({ job_name: undefined, gcode_file: undefined });
    const opened = (await get()).body.printRunId;
    liveStatus = running({ job_name: 'Late name', gcode_file: '/d/plate_1.gcode' });
    expect((await post({ printRunId: opened })).status).toBe(201);
  });

  test('two runs of the same file/name without ids are refused, with ids they get distinct tokens', async () => {
    liveStatus = running({ task_id: undefined });
    expect((await get()).status).toBe(422);
    const a = ongoing.printRunId(running({ task_id: '1' }));
    const b = ongoing.printRunId(running({ task_id: '2' }));
    expect(a).not.toBe(b);
  });


  test('createJob itself refuses an already-linked printer (transaction branch)', () => {
    const printer = appDb.prepare('SELECT * FROM printers WHERE id=?').get(printerId);
    const prefill = ongoing.derivePrefill(running(), new Date()).prefill;
    const args = { db: appDb, printer, prefill, fields: { name: 'Direct' }, coolDownMins: 0, warmUpMins: 0, items: null };
    const first = ongoing.createJob(args);
    expect(first.ok).toBe(true);
    expect(jobCount()).toBe(1);
    const second = ongoing.createJob(args);   // bypasses the route precheck
    expect(second.ok).toBe(false);
    expect(second.code).toBe(409);
    expect(jobCount()).toBe(1);
  });

  test('POST creates a Printing job linked to the printer, with snapshots', async () => {
    const res = await post({});
    expect(res.status).toBe(201);
    const job = appDb.prepare('SELECT * FROM jobs WHERE id=?').get(res.body.id);
    expect(job.status).toBe('Printing');
    expect(job.linked_printer_id).toBe(printerId);
    expect(job.printerId).toBe(printerId);
    expect(job.name).toBe('Vase');
    expect(job.plate_name).toBe('Plate 2');
    expect(job.queued).toBe(0);
    expect(job.durationMins).toBe(120);
    expect(job.warm_up_mins).toBe(7);
    expect(job.cool_down_mins).toBe(11);
    expect(job.items).toBeNull();
    expect(job.items_lost).toBe(0);
    // block spans [now - elapsed, now + remaining]
    const span = (new Date(job.end) - new Date(job.start)) / 60000;
    expect(span).toBe(120);
    const toEnd = (new Date(job.end) - Date.now()) / 60000;
    expect(Math.abs(toEnd - 60)).toBeLessThan(1);
  });

  test('link invariant: created job status is link-active', () => {
    expect(linkTransition.LINK_ACTIVE_STATUSES.has(ongoing.STATUS)).toBe(true);
  });

  test('user overrides: name, items, project, customer, order', async () => {
    const res = await post({ name: 'My vase', items: 4, project: 'Garden set', customerName: 'ACME', orderNr: 'A-1' });
    expect(res.status).toBe(201);
    const job = appDb.prepare('SELECT * FROM jobs WHERE id=?').get(res.body.id);
    expect(job.name).toBe('My vase');
    expect(job.items).toBe(4);
    expect(job.customerName).toBe('ACME');
    expect(job.orderNr).toBe('A-1');
    expect(job.project_id).not.toBeNull();
    expect(res.body.project_id).toBe(job.project_id);
  });

  test('blank name and no live job_name → falls back to a generic printer label', async () => {
    liveStatus = running({ job_name: undefined });
    const res = await post({ name: '   ' });
    expect(res.status).toBe(201);
    expect(appDb.prepare('SELECT name FROM jobs WHERE id=?').get(res.body.id).name).toMatch(/P1/);
  });

  test('409 when printer already has a linked job (GET and POST), nothing created', async () => {
    appDb.prepare("INSERT INTO jobs (printerId, name, start, end, status, linked_printer_id, queued) VALUES (?,?,?,?,?,?,0)")
      .run(printerId, 'Existing', '2026-12-01T09:00:00Z', '2026-12-01T11:00:00Z', 'Printing', printerId);
    expect((await get()).status).toBe(409);
    const res = await post({});
    expect(res.status).toBe(409);
    expect(appDb.prepare('SELECT COUNT(*) c FROM jobs').get().c).toBe(1);
  });

  test('a Done/Planned job on the printer (no link) does not block', async () => {
    appDb.prepare("INSERT INTO jobs (printerId, name, start, end, status, queued) VALUES (?,?,?,?,?,0)")
      .run(printerId, 'Old', '2026-11-30T09:00:00Z', '2026-11-30T11:00:00Z', 'Done');
    expect((await post({})).status).toBe(201);
  });

  test('second POST (double click) → 409, only one job', async () => {
    expect((await post({})).status).toBe(201);
    expect((await post({})).status).toBe(409);
    expect(appDb.prepare("SELECT COUNT(*) c FROM jobs WHERE linked_printer_id=?").get(printerId).c).toBe(1);
  });

  test('422 when printer not printing or ETA not yet known', async () => {
    liveStatus = running({ stage: 'IDLE' });
    expect((await get()).status).toBe(422);
    expect((await post({})).status).toBe(422);
    liveStatus = running({ remaining: 0 });
    expect((await post({})).status).toBe(422);
    expect(appDb.prepare('SELECT COUNT(*) c FROM jobs').get().c).toBe(0);
  });

  test('404 unknown printer; 422 printer without live status', async () => {
    expect((await get(999999)).status).toBe(404);
    liveStatus = null;
    expect((await post({})).status).toBe(422);
  });

  test('link start trims the previous job cool-down (same as other link paths)', async () => {
    // previous job ended 5 min before the ongoing print started (start = now-60)
    const prevEnd = new Date(Date.now() - 65 * 60000).toISOString();
    const prevStart = new Date(Date.now() - 185 * 60000).toISOString();
    const prev = appDb.prepare("INSERT INTO jobs (printerId, name, start, end, status, queued, cool_down_mins) VALUES (?,?,?,?,?,0,?)")
      .run(printerId, 'Prev', prevStart, prevEnd, 'Post Printing', 30).lastInsertRowid;
    expect((await post({})).status).toBe(201);
    // prev ends 5 min before the print starts but warm-up (7) reaches into its
    // cool-down window → trimmed to 0 (reduce-only, never negative)
    expect(appDb.prepare('SELECT cool_down_mins c FROM jobs WHERE id=?').get(prev).c).toBe(0);
  });
});

describe('client wiring (public/app.js)', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');

  function detailHtml(status, linkedJob) {
    const start = src.indexOf('function printerDetailHtml');
    const end = src.indexOf('function renderTopbarStatus');
    const body = src.slice(start, end);
    const helpers = { escHtml: s => String(s), slotCardHtml: () => '', jobsCache: linkedJob ? { 1: linkedJob } : {} };
    // eslint-disable-next-line no-new-func
    const fn = new Function('escHtml', 'slotCardHtml', 'jobsCache', `${body}; return printerDetailHtml;`)(helpers.escHtml, helpers.slotCardHtml, helpers.jobsCache);
    return fn(status, { id: 5 });
  }

  test('button shown when RUNNING with ETA and no linked job', () => {
    const out = detailHtml({ stage: 'RUNNING', progress: 20, remaining: 40, canCreateJob: true }, null);
    expect(out).toContain('spopup-create-job');
    expect(out).toContain('data-printer-id="5"');
  });
  test('button hidden when a job is linked', () => {
    const out = detailHtml({ stage: 'RUNNING', progress: 20, remaining: 40, canCreateJob: true }, { id: 1, name: 'X', linked_printer_id: 5 });
    expect(out).not.toContain('spopup-create-job');
  });
  test.each(['IDLE', 'FINISH', 'PAUSE', 'FAILED'])('button hidden when %s', (stage) => {
    const out = detailHtml({ stage, progress: 20, remaining: 40, canCreateJob: ongoing.canCreateJob({ stage, progress: 20, remaining: 40, task_id: '1', remaining_at: new Date().toISOString() }, new Date()) }, null);
    expect(out).not.toContain('spopup-create-job');
  });
  test('button follows the server flag only, never the browser clock', () => {
    const run = { stage: 'RUNNING', progress: 20, remaining: 40 };
    // any updated_at (browser clock ahead / behind) is irrelevant
    for (const updated_at of [new Date(Date.now() + 3 * 60000).toISOString(), new Date(Date.now() - 3 * 60000).toISOString(), undefined]) {
      expect(detailHtml({ ...run, updated_at, canCreateJob: true }, null)).toContain('spopup-create-job');
      expect(detailHtml({ ...run, updated_at, canCreateJob: false }, null)).not.toContain('spopup-create-job');
      expect(detailHtml({ ...run, updated_at }, null)).not.toContain('spopup-create-job');
    }
  });
  test('the client has no timestamp comparison for the button', () => {
    const start = src.indexOf('function printerDetailHtml');
    const body = src.slice(start, src.indexOf('function renderTopbarStatus', start));
    expect(body).not.toMatch(/Date\.now\(\)\s*-\s*Date\.parse/);
  });
  test('server sends the flag on SSE snapshot and updates', () => {
    const server = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
    expect((server.match(/ongoingPrint\.withEligibility\(/g) || []).length).toBeGreaterThanOrEqual(2);
  });
  test('modal markup exists', () => {
    expect(html).toContain('id="ongoing-job-modal"');
    expect(html).toContain('id="btn-ongoing-job-create"');
  });
  test('click handlers are wired: removing them breaks these assertions', () => {
    const start = src.indexOf('function setupListeners');
    const body = src.slice(start);
    // delegated click on the printer-popup button opens the modal for its printer
    expect(body).toMatch(/closest\('\.spopup-create-job\[data-printer-id\]'\)[\s\S]{0,120}openOngoingJobModal\(parseInt\(btn\.dataset\.printerId\)\)/);
    // confirm button is bound to confirmOngoingJob
    expect(body).toMatch(/getElementById\('btn-ongoing-job-create'\)\.addEventListener\('click',\s*confirmOngoingJob\)/);
    // the modal fetches the prefill and POSTs the print identity it was shown
    expect(src).toMatch(/api\('GET', `\/api\/printers\/\$\{printerId\}\/ongoing-print`\)/);
    expect(src).toMatch(/ongoing-print\/job`, \{\s*printRunId: m\.dataset\.printRunId/);
  });
});
