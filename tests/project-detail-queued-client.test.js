/**
 * @jest-environment jsdom
 *
 * Project detail dialog: a leading QUEUED section lists the project's queued jobs
 * (queued=1) and reuses the main queue's right-click scheduling menu. A printer-bound
 * row opens #queue-ctx-menu; an unassigned row gets no menu. After a queue action the
 * open project views refresh so the job leaves the QUEUED section.
 *
 * Interaction tests drive the REAL menu (right-click row -> click menu item) against
 * a stateful fake server, so the row id, the POST target and the re-rendered rows
 * are all exercised end to end.
 */
const fs = require('fs');
const path = require('path');

const HTML = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
const APP = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
const RESHOVE = fs.readFileSync(path.join(__dirname, '..', 'public', 'reshoveMove.js'), 'utf8');

const PROJECT = { id: 'kerst', label: 'Kerst', status: 'open' };
// Both queued fixtures are Planned (like the scheduled one) on purpose: a partition
// bug that also lists a queued job under "Planned" must be caught.
const mkJobs = () => [
  { id: 1, name: 'Sched job', queued: 0, status: 'Planned', printerId: 1, start: '2026-08-04T08:00', end: '2026-08-04T09:00' },
  { id: 2, name: 'Bound queued', queued: 1, status: 'Planned', printerId: 1, start: '', end: '', durationMins: 90, orderNr: 'D33', customerName: 'Marieken' },
  { id: 3, name: 'Free queued', queued: 1, status: 'Planned', printerId: null, start: '', end: '', durationMins: 30 },
];

const flush = () => new Promise(r => setTimeout(r, 0));
const sleep = ms => new Promise(r => setTimeout(r, ms));

// fake: { jobs, calls, postResult, postGate, getFails }
function boot() {
  document.open(); document.write(HTML); document.close();
  window.fetch = () => Promise.resolve({ ok: true, status: 200, text: async () => '', json: async () => ({}) });
  window.matchMedia = () => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} });
  window.requestAnimationFrame = cb => setTimeout(cb, 0);
  window.EventSource = class { close() {} addEventListener() {} };
  window.alert = jest.fn();
  window.confirm = jest.fn(() => true);
  window.eval(RESHOVE + ';' + APP + `
    ;window.__T__ = {
      renderProjectDetail, scheduleQueueJob, refreshOpenProjectViews, scheduleProjectViewsRefresh,
      openProjectDetail, refreshProjectDetailIfOpen, openProjectsModal, refreshProjectsModalIfOpen,
      pushBackJob, pullForwardJob, confirmReshove, closeReshoveModal,
      inFlightSize(){ return _scheduleInFlight.size; },
      pdId(){ return pdProjectId; },
      realRenderCalendar: renderCalendar,
      setupListeners,
      setPrinters(p){ printers = p; },
      setCollapsed(s){ pdCollapsed = s; },
      setApi(fn){ api = fn; },
      openDetail(id){ pdProjectId = id; },
      setCalendar(fn){ renderCalendar = fn; },
      stubChrome(){
        init = function(){}; initImport3mf = function(){}; initAttach3mf = function(){};
        renderTodayPanel = async function(){}; renderQueuePanel = async function(){};
        renderDay = async function(){}; updateStatusOverviewBadge = function(){};
        updateHeader = function(){};
      },
      queueCtxId(){ return queueCtxJobId; },
    };`);
  const T = window.__T__;
  T.stubChrome();
  T.setCalendar(async function () {});
  T.setPrinters([{ id: 1, name: 'P1S', color: '#ff0000' }]);
  T.setCollapsed(new Set());
  try { T.setupListeners(); } catch (e) { /* only the qctx listeners matter here */ }
  return T;
}

// Stateful fake backend for the interaction tests.
function makeFake(over = {}) {
  const fake = {
    jobs: mkJobs(), calls: [], bodies: [], postResult: {}, postGate: null, getFails: false, ...over,
  };
  fake.api = async (method, url, body) => {
    fake.calls.push(`${method} ${url}`);
    const m = /^\/api\/jobs\/(\d+)\/schedule-from-queue$/.exec(url);
    if (method === 'POST' && m) {
      fake.bodies.push(body);
      if (fake.postGate) await fake.postGate;
      const j = fake.jobs.find(x => x.id === Number(m[1]));
      j.queued = 0; j.start = '2026-08-05T08:00'; j.end = '2026-08-05T09:30';
      return fake.postResult;
    }
    if (method === 'GET' && url === '/api/projects/kerst') {
      if (fake.getFails) throw new Error('500 Internal Server Error');
      return { project: PROJECT, jobs: fake.jobs.map(j => ({ ...j })) };
    }
    return {};
  };
  return fake;
}

// Open the project dialog on the fake's current jobs (modal visible, id set).
function openDialog(T, fake) {
  T.setApi(fake.api);
  T.openDetail('kerst');
  document.getElementById('project-detail-modal').classList.remove('hidden');
  T.renderProjectDetail({ project: PROJECT, jobs: fake.jobs.map(j => ({ ...j })) });
}

const rightClick = el => el.dispatchEvent(new window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 10, clientY: 10 }));
const row = id => document.querySelector(`#project-detail-body .so-row[data-job-id="${id}"]`);
const posts = fake => fake.calls.filter(c => c.startsWith('POST'));

describe('project detail QUEUED section', () => {
  test('is the first section, with count, listing only queued jobs', () => {
    const T = boot();
    T.renderProjectDetail({ project: PROJECT, jobs: mkJobs() });
    const sections = document.querySelectorAll('#project-detail-body .so-section');
    expect(sections[0].classList.contains('so-section-queued')).toBe(true);
    expect(sections[0].querySelector('.so-section-header').textContent).toContain('Queued');
    expect(sections[0].querySelector('.so-section-header').textContent).toContain('2');
    const names = [...sections[0].querySelectorAll('.so-row-name')].map(n => n.textContent);
    expect(names).toEqual(['Bound queued', 'Free queued']);
  });

  test('every job id appears in exactly one section (partition, no double listing)', () => {
    const T = boot();
    const jobs = mkJobs();
    T.renderProjectDetail({ project: PROJECT, jobs });
    const body = document.getElementById('project-detail-body');
    const where = {}; // id -> [section label, ...]
    body.querySelectorAll('.so-section').forEach(sec => {
      const label = sec.classList.contains('so-section-queued') ? 'Queued' : 'status';
      sec.querySelectorAll('.so-row[data-job-id]').forEach(r => {
        (where[r.dataset.jobId] = where[r.dataset.jobId] || []).push(label);
      });
    });
    for (const j of jobs) {
      expect(where[j.id]).toEqual([j.queued ? 'Queued' : 'status']); // exactly once, right section
    }
    expect(Object.keys(where).sort()).toEqual(jobs.map(j => String(j.id)).sort()); // nothing extra
  });

  test('empty project shows the QUEUED section with an empty hint', () => {
    const T = boot();
    T.renderProjectDetail({ project: PROJECT, jobs: [mkJobs()[0]] });
    const first = document.querySelector('#project-detail-body .so-section');
    expect(first.querySelector('.so-section-header').textContent).toContain('0');
    expect(first.querySelector('.so-empty').textContent).toContain('No queued jobs');
  });

  test('section collapses via its header', () => {
    const T = boot();
    T.renderProjectDetail({ project: PROJECT, jobs: mkJobs() });
    document.querySelector('.so-section-queued .so-section-header').click();
    expect(document.querySelector('.so-section-queued .so-section-body').classList.contains('hidden')).toBe(true);
  });

  test('right-click on a printer-bound queued row opens the queue schedule menu', () => {
    const T = boot();
    T.renderProjectDetail({ project: PROJECT, jobs: mkJobs() });
    rightClick(row(2));
    expect(document.getElementById('queue-ctx-menu').classList.contains('hidden')).toBe(false);
    expect(T.queueCtxId()).toBe(2);
  });

  test('right-click on an unassigned queued row opens no menu', () => {
    const T = boot();
    T.renderProjectDetail({ project: PROJECT, jobs: mkJobs() });
    rightClick(row(3));
    expect(document.getElementById('queue-ctx-menu').classList.contains('hidden')).toBe(true);
  });
});

describe('scheduling from the project dialog (real menu action)', () => {
  test('right-click row + choose Earliest POSTs for THAT job and the row leaves Queued', async () => {
    const T = boot();
    const fake = makeFake();
    openDialog(T, fake);
    rightClick(row(2));
    document.getElementById('qctx-earliest').click();
    await flush(); await flush();
    expect(posts(fake)).toEqual(['POST /api/jobs/2/schedule-from-queue']);
    expect(fake.bodies).toEqual([{ mode: 'earliest' }]);
    // Real refresh (GET + re-render): row 2 is no longer a queued row, the other stays.
    expect(document.querySelector('.so-row-queued[data-job-id="2"]')).toBeNull();
    expect(document.querySelector('.so-row-queued[data-job-id="3"]')).not.toBeNull();
    expect(row(2)).not.toBeNull(); // now listed under its status section
    expect(document.querySelector('.so-section-queued .so-section-header').textContent).toContain('1');
    expect(window.alert).not.toHaveBeenCalled();
  });

  test('each menu action sends its own body: earliest / now / date & time', async () => {
    const T = boot();
    const fake = makeFake();
    openDialog(T, fake);
    const reopen = () => { fake.jobs = mkJobs(); openDialog(T, fake); };

    rightClick(row(2));
    document.getElementById('qctx-earliest').click();
    await flush(); await flush();
    expect(fake.bodies[0]).toEqual({ mode: 'earliest' });

    reopen();
    rightClick(row(2));
    document.getElementById('qctx-now').click();
    await flush(); await flush();
    expect(fake.bodies[1]).toEqual({ mode: 'at' }); // no `to`: server uses "now"

    reopen();
    rightClick(row(2));
    document.getElementById('qctx-at').click();
    document.getElementById('queue-at-datetime').value = '2026-08-06T10:15';
    document.getElementById('queue-at-confirm').click();
    await flush(); await flush();
    expect(fake.bodies[2]).toEqual({ mode: 'at', to: '2026-08-06T10:15' });
    expect(fake.bodies).toHaveLength(3);
  });

  test('refresh failure AFTER a successful schedule keeps the conflict warning, no "Scheduling failed"', async () => {
    const T = boot();
    const fake = makeFake({ postResult: { activeConflict: true }, getFails: true });
    openDialog(T, fake);
    rightClick(row(2));
    document.getElementById('qctx-now').click();
    await flush(); await flush();
    const msgs = window.alert.mock.calls.map(c => String(c[0]));
    expect(msgs.some(m => m.includes('overlaps a running print'))).toBe(true);
    expect(msgs.some(m => m.includes('Scheduling failed'))).toBe(false);
  });

  test('calendar re-render failure after a successful schedule is isolated too', async () => {
    const T = boot();
    const fake = makeFake({ postResult: { activeConflict: true } });
    openDialog(T, fake);
    T.setCalendar(async () => { throw new Error('calendar 500'); });
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    await T.scheduleQueueJob(2, 'earliest');
    const msgs = window.alert.mock.calls.map(c => String(c[0]));
    expect(msgs.some(m => m.includes('overlaps a running print'))).toBe(true);
    expect(msgs.some(m => m.includes('Scheduling failed'))).toBe(false);
    warn.mockRestore();
  });

  test('a real scheduling failure (POST rejects) still reports "Scheduling failed"', async () => {
    const T = boot();
    T.setApi(async () => { throw new Error('boom'); });
    await T.scheduleQueueJob(2, 'earliest');
    expect(window.alert.mock.calls.map(c => String(c[0]))).toEqual(['Scheduling failed: boom']);
  });

  test('re-opening the menu while a schedule is pending sends no second request', async () => {
    const T = boot();
    let release;
    const fake = makeFake({ postGate: new Promise(r => { release = r; }) });
    openDialog(T, fake);
    rightClick(row(2));
    document.getElementById('qctx-earliest').click();          // POST #1 pending
    await flush();
    rightClick(row(2));                                        // row still rendered: menu reopens
    expect(document.getElementById('queue-ctx-menu').classList.contains('hidden')).toBe(false);
    document.getElementById('qctx-earliest').click();          // would be POST #2
    await flush();
    expect(posts(fake)).toHaveLength(1);
    release(); await flush(); await flush();
    expect(posts(fake)).toHaveLength(1);
  });

  test('re-rendering the dialog closes a menu opened on an old row', () => {
    const T = boot();
    T.renderProjectDetail({ project: PROJECT, jobs: mkJobs() });
    rightClick(row(2));
    expect(T.queueCtxId()).toBe(2);
    T.renderProjectDetail({ project: PROJECT, jobs: mkJobs().slice(0, 1) }); // row 2 gone
    expect(document.getElementById('queue-ctx-menu').classList.contains('hidden')).toBe(true);
    expect(T.queueCtxId()).toBeNull();
  });
});

describe('open project dialog stays in sync on every job change', () => {
  test('refreshOpenProjectViews is a safe no-op when no project modal is open', async () => {
    const T = boot();
    const fake = makeFake();
    T.setApi(fake.api);
    await expect(T.refreshOpenProjectViews()).resolves.toBeUndefined();
    expect(fake.calls).toEqual([]);
  });

  test('refreshOpenProjectViews swallows a failing GET (post-commit, best-effort)', async () => {
    const T = boot();
    const fake = makeFake({ getFails: true });
    openDialog(T, fake);
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    await expect(T.refreshOpenProjectViews()).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  test('a calendar render (edit, delete, drag, SSE, other client) refreshes the open dialog, debounced', async () => {
    const T = boot();
    const fake = makeFake();
    openDialog(T, fake);
    // Another client schedules job 2 and deletes job 3 behind our back.
    fake.jobs = fake.jobs.filter(j => j.id !== 3);
    fake.jobs.find(j => j.id === 2).queued = 0;
    fake.jobs.find(j => j.id === 2).start = '2026-08-05T08:00';
    T.setCalendar(T.realRenderCalendar);
    T.setApi(async (m, u) => (u === '/api/closures' ? [] : fake.api(m, u)));
    for (let i = 0; i < 5; i++) await T.realRenderCalendar(); // SSE burst
    expect(fake.calls.filter(c => c === 'GET /api/projects/kerst')).toHaveLength(0); // debounced, not yet
    await sleep(450);
    expect(fake.calls.filter(c => c === 'GET /api/projects/kerst')).toHaveLength(1); // one refresh for the burst
    expect(document.querySelector('.so-row-queued')).toBeNull();                      // queued rows gone
    expect(row(2)).not.toBeNull();
    expect(row(3)).toBeNull();
  });

  test('renderCalendar wires the debounced project refresh (source guard)', () => {
    const body = APP.slice(APP.indexOf('async function renderCalendar()'), APP.indexOf('function updateHeader()'));
    expect(body).toContain('scheduleProjectViewsRefresh()');
  });
});

// Manually settled promise.
const deferred = () => { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };
const titleText = () => document.getElementById('project-detail-title').textContent;
// Dismiss through the real header X control (same handler as Close / backdrop).
const closeViaX = id => document.querySelector(`#${id} .modal-close[data-close="${id}"]`).click();
const OTHER = { id: 'other', label: 'Other', status: 'open' };

describe('concurrent reshove prompts (shared confirmReshove)', () => {
  // Both queued jobs need the reshove confirm: the first POST answers needsReshove,
  // the retry (reshove:true) succeeds.
  function reshoveFake() {
    const fake = makeFake({ jobs: [...mkJobs(), { id: 4, name: 'Bound queued 2', queued: 1, status: 'Planned', printerId: 1, start: '', end: '', durationMins: 60 }] });
    const base = fake.api;
    fake.api = async (method, url, body) => {
      const m = /^\/api\/jobs\/(\d+)\/schedule-from-queue$/.exec(url);
      if (method === 'POST' && m && !(body && body.reshove)) {
        fake.calls.push(`${method} ${url}`); fake.bodies.push(body);
        return { needsReshove: true, target: '2026-08-05T08:00' };
      }
      return base(method, url, body);
    };
    return fake;
  }
  const modalHidden = () => document.getElementById('reshove-modal').classList.contains('hidden');

  test('two overlapping prompts both settle, in-flight set empties, retry works', async () => {
    const T = boot();
    const fake = reshoveFake();
    T.setApi(fake.api);
    const a = T.scheduleQueueJob(2, 'earliest');
    const b = T.scheduleQueueJob(4, 'earliest');
    await flush(); await flush();
    expect(T.inFlightSize()).toBe(2);
    expect(modalHidden()).toBe(false);
    T.closeReshoveModal(true);          // answers prompt #1 (job 2)
    await flush(); await flush();
    expect(modalHidden()).toBe(false);  // prompt #2 (job 4) now shown, not lost
    T.closeReshoveModal(true);          // answers prompt #2
    await Promise.all([a, b]);          // would hang forever if a prompt were overwritten
    expect(T.inFlightSize()).toBe(0);
    expect(fake.bodies.filter(x => x && x.reshove)).toHaveLength(2);
    // Retrying a job later is not silently swallowed.
    fake.jobs.find(j => j.id === 2).queued = 1;
    const before = posts(fake).length;
    const c = T.scheduleQueueJob(2, 'earliest');
    await flush(); await flush();
    T.closeReshoveModal(false);
    await c;
    expect(posts(fake).length).toBeGreaterThan(before);
    expect(T.inFlightSize()).toBe(0);
  });

  test('cancelling the first prompt still shows and settles the second', async () => {
    const T = boot();
    const fake = reshoveFake();
    T.setApi(fake.api);
    const a = T.scheduleQueueJob(2, 'earliest');
    const b = T.scheduleQueueJob(4, 'earliest');
    await flush(); await flush();
    T.closeReshoveModal(false);
    await flush(); await flush();
    expect(modalHidden()).toBe(false);
    T.closeReshoveModal(true);
    await Promise.all([a, b]);
    expect(T.inFlightSize()).toBe(0);
    expect(fake.bodies.filter(x => x && x.reshove)).toHaveLength(1); // only job 4 retried
  });

  test('a prompt whose setup throws rejects its caller but does not poison later prompts', async () => {
    const T = boot();
    const el = document.getElementById('reshove-modal');
    el.id = 'reshove-modal-gone';                               // DOM op inside the executor throws
    await expect(T.confirmReshove()).rejects.toThrow();
    el.id = 'reshove-modal';
    const next = T.confirmReshove();
    await flush(); await flush();
    expect(modalHidden()).toBe(false);                          // next prompt still shows
    T.closeReshoveModal(true);
    await expect(next).resolves.toBe(true);                     // and settles
  });

  test('push-back and pull-forward share the same serialized prompt', async () => {
    const T = boot();
    const seen = [];
    T.setApi(async (method, url, body) => {
      seen.push(`${url} ${JSON.stringify(body)}`);
      return body && body.reshove ? { reshoved: true, updatedCount: 1 } : { needsReshove: true, target: '2026-08-05T08:00' };
    });
    const a = T.pushBackJob(7, null);
    const b = T.pullForwardJob(8, null, null);
    await flush(); await flush();
    T.closeReshoveModal(true);
    await flush(); await flush();
    T.closeReshoveModal(true);
    await Promise.all([a, b]);             // both settle
    expect(seen.filter(s => s.includes('"reshove":true'))).toHaveLength(2);
    expect(modalHidden()).toBe(true);
  });
});

describe('post-commit isolation for push-back / pull-forward', () => {
  test.each([
    ['pushBackJob', 'Push back failed'],
    ['pullForwardJob', 'Pull forward failed'],
  ])('%s: calendar failure after a committed move keeps the warning, no "%s"', async (fn, failMsg) => {
    const T = boot();
    T.setApi(async () => ({ activeConflict: true, updatedCount: 1 }));
    T.setCalendar(async () => { throw new Error('calendar 500'); });
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    await T[fn](5, null, null);
    const msgs = window.alert.mock.calls.map(c => String(c[0]));
    expect(msgs.some(m => m.includes('overlaps a running print'))).toBe(true);
    expect(msgs.some(m => m.includes(failMsg))).toBe(false);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  test.each([['pushBackJob', 'Push back failed: boom'], ['pullForwardJob', 'Pull forward failed: boom']])(
    '%s: a real move failure (POST rejects) is still reported', async (fn, msg) => {
      const T = boot();
      T.setApi(async () => { throw new Error('boom'); });
      await T[fn](5, null, null);
      expect(window.alert.mock.calls.map(c => String(c[0]))).toEqual([msg]);
    });
});

describe('project detail: stale async responses are dropped', () => {
  test('A -> B swap: slow GET for A never repaints B', async () => {
    const T = boot();
    const gateA = deferred();
    const staleA = { project: PROJECT, jobs: mkJobs().map(j => ({ ...j })) };
    T.setApi(async (m, url) => {
      if (url === '/api/projects/kerst') { await gateA.promise; return staleA; }
      if (url === '/api/projects/other') return { project: OTHER, jobs: [] };
      return {};
    });
    T.openDetail('kerst');
    document.getElementById('project-detail-modal').classList.remove('hidden');
    T.renderProjectDetail({ project: PROJECT, jobs: [] });
    const refreshA = T.refreshProjectDetailIfOpen();           // slow GET for A in flight
    await T.openProjectDetail('other');                        // user opens B meanwhile
    expect(titleText()).toBe('Other');
    expect(T.pdId()).toBe('other');
    gateA.resolve(); await refreshA;                           // A's response lands late
    expect(titleText()).toBe('Other');                         // B is not overwritten
    expect(document.querySelector('.so-row-queued')).toBeNull();
    expect(document.getElementById('project-detail-body').textContent).not.toContain('Bound queued');
  });

  test('responses arriving out of order: the older one never restores a stale Queued row', async () => {
    const T = boot();
    const gates = [deferred(), deferred()];
    let n = 0;
    const stale = { project: PROJECT, jobs: mkJobs().map(j => ({ ...j })) };                       // job 2 still queued
    const fresh = { project: PROJECT, jobs: mkJobs().map(j => (j.id === 2 ? { ...j, queued: 0, start: '2026-08-05T08:00' } : { ...j })) };
    T.setApi(async (m, url) => {
      if (url !== '/api/projects/kerst') return {};
      const i = n++; await gates[i].promise; return i === 0 ? stale : fresh;
    });
    T.openDetail('kerst');
    document.getElementById('project-detail-modal').classList.remove('hidden');
    T.renderProjectDetail(stale);
    const r1 = T.refreshProjectDetailIfOpen();
    const r2 = T.refreshProjectDetailIfOpen();
    gates[1].resolve(); await r2;                              // newer response first
    expect(document.querySelector('.so-row-queued[data-job-id="2"]')).toBeNull();
    gates[0].resolve(); await r1;                              // older one lands late
    expect(document.querySelector('.so-row-queued[data-job-id="2"]')).toBeNull();
    expect(row(2)).not.toBeNull();
  });

  test('closing the dialog during the GET: the response is dropped', async () => {
    const T = boot();
    const gate = deferred();
    T.setApi(async () => { await gate.promise; return { project: PROJECT, jobs: mkJobs() }; });
    T.openDetail('kerst');
    document.getElementById('project-detail-modal').classList.remove('hidden');
    document.getElementById('project-detail-body').innerHTML = '<i id="sentinel"></i>';
    const r = T.refreshProjectDetailIfOpen();
    document.getElementById('project-detail-modal').classList.add('hidden');
    gate.resolve(); await r;
    expect(document.getElementById('sentinel')).not.toBeNull(); // not repainted
  });

  test('close + reopen the same project during the GET: the older response is dropped', async () => {
    const T = boot();
    const gate = deferred();
    let calls = 0;
    T.setApi(async () => {
      const i = calls++;
      if (i === 0) { await gate.promise; return { project: PROJECT, jobs: mkJobs() }; } // stale refresh
      return { project: PROJECT, jobs: [] };                                              // reopen
    });
    T.openDetail('kerst');
    document.getElementById('project-detail-modal').classList.remove('hidden');
    const r = T.refreshProjectDetailIfOpen();
    closeViaX('project-detail-modal');                          // real dismissal first
    expect(document.getElementById('project-detail-modal').classList.contains('hidden')).toBe(true);
    await T.openProjectDetail('kerst');                         // then reopen
    expect(document.getElementById('project-detail-modal').classList.contains('hidden')).toBe(false);
    gate.resolve(); await r;
    expect(document.querySelector('.so-row-queued')).toBeNull(); // stale rows never painted
  });

  // One token: a slow OPEN for the same project must not overwrite a newer refresh.
  test('slow open for A, newer refresh for A resolves first: the stale open is dropped', async () => {
    const T = boot();
    const gate = deferred();
    let n = 0;
    const stale = { project: PROJECT, jobs: mkJobs().map(j => ({ ...j })) };   // job 2 still queued
    const fresh = { project: PROJECT, jobs: mkJobs().map(j => (j.id === 2 ? { ...j, queued: 0, start: '2026-08-05T08:00' } : { ...j })) };
    T.setApi(async () => { if (n++ === 0) { await gate.promise; return stale; } return fresh; });
    T.openDetail('kerst');
    document.getElementById('project-detail-modal').classList.remove('hidden');
    const open = T.openProjectDetail('kerst');                  // slow open (captured queued job)
    await T.refreshProjectDetailIfOpen();                       // post-schedule refresh lands first
    expect(document.querySelector('.so-row-queued[data-job-id="2"]')).toBeNull();
    gate.resolve(); await open;                                 // stale open lands late
    expect(document.querySelector('.so-row-queued[data-job-id="2"]')).toBeNull();
    expect(row(2)).not.toBeNull();
  });

  test('dismissing the dialog while an open is pending: the response never re-shows it', async () => {
    const T = boot();
    const gate = deferred();
    T.setApi(async () => { await gate.promise; return { project: PROJECT, jobs: mkJobs() }; });
    T.openDetail('kerst');
    document.getElementById('project-detail-modal').classList.remove('hidden');
    const open = T.openProjectDetail('kerst');
    closeViaX('project-detail-modal');
    gate.resolve(); await open;
    expect(document.getElementById('project-detail-modal').classList.contains('hidden')).toBe(true);
    expect(document.querySelector('.so-row-queued')).toBeNull();
  });

  test('dialog project changed during the GET: the response for the old project is dropped', async () => {
    const T = boot();
    const gate = deferred();
    T.setApi(async () => { await gate.promise; return { project: PROJECT, jobs: mkJobs() }; });
    T.openDetail('kerst');
    document.getElementById('project-detail-modal').classList.remove('hidden');
    document.getElementById('project-detail-body').innerHTML = '<i id="sentinel"></i>';
    const r = T.refreshProjectDetailIfOpen();
    T.openDetail('other');
    gate.resolve(); await r;
    expect(document.getElementById('sentinel')).not.toBeNull();
  });

  test('two rapid opens: the slower first open does not win', async () => {
    const T = boot();
    const g = deferred();
    T.setApi(async (m, url) => {
      if (url === '/api/projects/kerst') { await g.promise; return { project: PROJECT, jobs: [] }; }
      return { project: OTHER, jobs: [] };
    });
    const first = T.openProjectDetail('kerst');
    await T.openProjectDetail('other');
    g.resolve(); await first;
    expect(T.pdId()).toBe('other');
    expect(titleText()).toBe('Other');
  });
});

describe('background refresh never changes visibility of the Projecten list', () => {
  const LIST = [{ id: 'kerst', label: 'Kerst', status: 'open', done: 1, total: 2, busy: 0 }];
  const modal = () => document.getElementById('projects-modal');

  test('closing the list during a background refresh keeps it closed', async () => {
    const T = boot();
    const gate = deferred();
    let n = 0;
    T.setApi(async () => { if (n++ === 0) return LIST; await gate.promise; return LIST; });
    await T.openProjectsModal();
    expect(modal().classList.contains('hidden')).toBe(false);
    document.getElementById('projects-body').innerHTML = '<i id="sentinel"></i>';
    const r = T.refreshProjectsModalIfOpen();                   // GET in flight
    modal().classList.add('hidden');                            // user closes it
    gate.resolve(); await r;
    expect(modal().classList.contains('hidden')).toBe(true);    // not re-shown
    expect(document.getElementById('sentinel')).not.toBeNull(); // nor repainted
  });

  test('close + reopen during a refresh: only the reopen paints (no stale repaint)', async () => {
    const T = boot();
    const gate = deferred();
    let n = 0;
    const OLD = [{ id: 'old', label: 'OldList', status: 'open', done: 0, total: 1, busy: 0 }];
    T.setApi(async () => {
      const i = n++;
      if (i === 0) return LIST;
      if (i === 1) { await gate.promise; return OLD; }          // slow refresh
      return LIST;                                              // reopen
    });
    await T.openProjectsModal();
    const r = T.refreshProjectsModalIfOpen();
    modal().classList.add('hidden');
    await T.openProjectsModal();
    gate.resolve(); await r;
    expect(document.getElementById('projects-body').textContent).toContain('Kerst');
    expect(document.getElementById('projects-body').textContent).not.toContain('OldList');
  });

  test('refresh on a never-opened list does nothing (no GET, stays hidden)', async () => {
    const T = boot();
    const fake = makeFake();
    T.setApi(fake.api);
    await T.refreshProjectsModalIfOpen();
    expect(fake.calls).toEqual([]);
    expect(modal().classList.contains('hidden')).toBe(true);
  });

  test('pending open followed by a newer refresh: the older open never overwrites it', async () => {
    const T = boot();
    const gate = deferred();
    let n = 0;
    const OLD = [{ id: 'old', label: 'OldList', status: 'open', done: 0, total: 1, busy: 0 }];
    T.setApi(async () => {
      const i = n++;
      if (i === 0) return LIST;                                 // first open
      if (i === 1) { await gate.promise; return OLD; }          // second open (slow, stale)
      return LIST;                                              // refresh (newer counters)
    });
    await T.openProjectsModal();
    const open = T.openProjectsModal();
    await T.refreshProjectsModalIfOpen();                       // newer data paints first
    gate.resolve(); await open;
    expect(document.getElementById('projects-body').textContent).toContain('Kerst');
    expect(document.getElementById('projects-body').textContent).not.toContain('OldList');
  });

  test('dismissing the list while an open is pending: the response keeps it hidden', async () => {
    const T = boot();
    const gate = deferred();
    let n = 0;
    T.setApi(async () => { if (n++ === 0) return LIST; await gate.promise; return LIST; });
    await T.openProjectsModal();
    const open = T.openProjectsModal();
    closeViaX('projects-modal');
    gate.resolve(); await open;
    expect(modal().classList.contains('hidden')).toBe(true);
  });

  test('older refresh response arriving after a newer one is dropped', async () => {
    const T = boot();
    const gates = [deferred(), deferred()];
    let n = 0;
    const OLD = [{ id: 'old', label: 'OldList', status: 'open', done: 0, total: 1, busy: 0 }];
    T.setApi(async () => {
      const i = n++;
      if (i === 0) return LIST;
      await gates[i - 1].promise;
      return i === 1 ? OLD : LIST;
    });
    await T.openProjectsModal();
    const r1 = T.refreshProjectsModalIfOpen();
    const r2 = T.refreshProjectsModalIfOpen();
    gates[1].resolve(); await r2;
    gates[0].resolve(); await r1;
    expect(document.getElementById('projects-body').textContent).toContain('Kerst');
    expect(document.getElementById('projects-body').textContent).not.toContain('OldList');
  });
});
