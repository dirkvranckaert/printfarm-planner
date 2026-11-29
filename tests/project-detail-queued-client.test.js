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
  window.eval(APP + `
    ;window.__T__ = {
      renderProjectDetail, scheduleQueueJob, refreshOpenProjectViews, scheduleProjectViewsRefresh,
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
    jobs: mkJobs(), calls: [], postResult: {}, postGate: null, getFails: false, ...over,
  };
  fake.api = async (method, url) => {
    fake.calls.push(`${method} ${url}`);
    const m = /^\/api\/jobs\/(\d+)\/schedule-from-queue$/.exec(url);
    if (method === 'POST' && m) {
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
    // Real refresh (GET + re-render): row 2 is no longer a queued row, the other stays.
    expect(document.querySelector('.so-row-queued[data-job-id="2"]')).toBeNull();
    expect(document.querySelector('.so-row-queued[data-job-id="3"]')).not.toBeNull();
    expect(row(2)).not.toBeNull(); // now listed under its status section
    expect(document.querySelector('.so-section-queued .so-section-header').textContent).toContain('1');
    expect(window.alert).not.toHaveBeenCalled();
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
