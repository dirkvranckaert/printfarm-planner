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

describe('ongoing-print.derivePrefill', () => {
  test('RUNNING at 25% with 90 min left → elapsed 30, duration 120', () => {
    const r = ongoing.derivePrefill({ stage: 'RUNNING', progress: 25, remaining: 90, job_name: 'Benchy' }, NOW);
    expect(r.ok).toBe(true);
    expect(r.prefill.elapsedMins).toBe(30);
    expect(r.prefill.remainingMins).toBe(90);
    expect(r.prefill.durationMins).toBe(120);
    expect(r.prefill.start).toBe('2026-12-01T09:30:00.000Z');
    expect(r.prefill.end).toBe('2026-12-01T11:30:00.000Z');
    expect(r.prefill.name).toBe('Benchy');
  });

  test('progress 0 → elapsed 0, block starts now', () => {
    const r = ongoing.derivePrefill({ stage: 'RUNNING', progress: 0, remaining: 60 }, NOW);
    expect(r.prefill.elapsedMins).toBe(0);
    expect(r.prefill.start).toBe(NOW.toISOString());
    expect(r.prefill.durationMins).toBe(60);
  });

  test('missing progress is treated as 0', () => {
    const r = ongoing.derivePrefill({ stage: 'RUNNING', remaining: 45 }, NOW);
    expect(r.ok).toBe(true);
    expect(r.prefill.elapsedMins).toBe(0);
  });

  test('remaining <= 0 (print just started, ETA not populated) is not usable', () => {
    for (const remaining of [0, -1, null, undefined]) {
      const r = ongoing.derivePrefill({ stage: 'RUNNING', progress: 3, remaining }, NOW);
      expect(r.ok).toBe(false);
      expect(r.code).toBe(422);
    }
  });

  test.each(['IDLE', 'FINISH', 'FAILED', 'PAUSE', undefined])('stage %s is not printing', (stage) => {
    const r = ongoing.derivePrefill({ stage, progress: 50, remaining: 30 }, NOW);
    expect(r.ok).toBe(false);
    expect(r.code).toBe(422);
  });

  test('no live status at all → 422', () => {
    expect(ongoing.derivePrefill(null, NOW).ok).toBe(false);
  });

  test('plate parsed from gcode_file, job name falls back to a generic label', () => {
    const r = ongoing.derivePrefill({ stage: 'RUNNING', progress: 10, remaining: 50, gcode_file: '/data/Metadata/plate_3.gcode' }, NOW);
    expect(r.prefill.plate_name).toBe('Plate 3');
    expect(r.prefill.name).toBe('');
    const r2 = ongoing.derivePrefill({ stage: 'RUNNING', progress: 10, remaining: 50, gcode_file: 'weird.gcode' }, NOW);
    expect(r2.prefill.plate_name).toBeNull();
  });
});

describe('bambu.js ingest of gcode_file', () => {
  test('gcode_file is kept in the live status', () => {
    const bambu = require('../bambu.js');
    let got;
    bambu.onUpdate((s, st) => { got = st; });
    bambu._parseMessage('SER-GCODE', Buffer.from(JSON.stringify({
      print: { gcode_state: 'RUNNING', mc_remaining_time: 10, gcode_file: '/data/Metadata/plate_4.gcode' },
    })));
    expect(got.gcode_file).toBe('/data/Metadata/plate_4.gcode');
  });
});

describe('ongoing-print routes', () => {
  const TOKEN = 'ongoing-print-session-token';
  const cookie = `pf_session=${TOKEN}`;
  let server, app, appDb, brands, printerId, liveStatus;

  const running = (over = {}) => ({ stage: 'RUNNING', progress: 50, remaining: 60, job_name: 'Vase', gcode_file: '/data/Metadata/plate_2.gcode', ...over });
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
  const post = (body = {}, id = printerId) => request(server).post(`/api/printers/${id}/ongoing-print/job`).set('Cookie', cookie).send(body);

  test('GET returns prefill when printing with no linked job', async () => {
    const res = await get();
    expect(res.status).toBe(200);
    expect(res.body.name).toBe('Vase');
    expect(res.body.plate_name).toBe('Plate 2');
    expect(res.body.durationMins).toBe(120);
    expect(res.body.elapsedMins).toBe(60);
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
    const out = detailHtml({ stage: 'RUNNING', progress: 20, remaining: 40, updated_at: new Date().toISOString() }, null);
    expect(out).toContain('spopup-create-job');
    expect(out).toContain('data-printer-id="5"');
  });
  test('button hidden when a job is linked', () => {
    const out = detailHtml({ stage: 'RUNNING', progress: 20, remaining: 40, updated_at: new Date().toISOString() }, { id: 1, name: 'X', linked_printer_id: 5 });
    expect(out).not.toContain('spopup-create-job');
  });
  test.each(['IDLE', 'FINISH', 'PAUSE', 'FAILED'])('button hidden when %s', (stage) => {
    const out = detailHtml({ stage, progress: 20, remaining: 40, updated_at: new Date().toISOString() }, null);
    expect(out).not.toContain('spopup-create-job');
  });
  test('modal markup + handlers exist', () => {
    expect(html).toContain('id="ongoing-job-modal"');
    expect(src).toContain('/ongoing-print');
  });
});
