/**
 * @jest-environment jsdom
 *
 * Project detail dialog: a leading QUEUED section lists the project's queued jobs
 * (queued=1) and reuses the main queue's right-click scheduling menu. A printer-bound
 * row opens #queue-ctx-menu; an unassigned row gets no menu. After a queue action the
 * open project views refresh so the job leaves the QUEUED section.
 */
const fs = require('fs');
const path = require('path');

const HTML = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
const APP = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');

const PROJECT = { id: 'kerst', label: 'Kerst', status: 'open' };
const JOBS = [
  { id: 1, name: 'Sched job', queued: 0, status: 'Planned', printerId: 1, start: '2026-08-04T08:00', end: '2026-08-04T09:00' },
  { id: 2, name: 'Bound queued', queued: 1, status: 'Planned', printerId: 1, start: '', end: '', durationMins: 90, orderNr: 'D33', customerName: 'Marieken' },
  { id: 3, name: 'Free queued', queued: 1, status: 'Planned', printerId: null, start: '', end: '', durationMins: 30 },
];

function boot() {
  document.open(); document.write(HTML); document.close();
  window.fetch = () => Promise.resolve({ ok: true, status: 200, text: async () => '', json: async () => ({}) });
  window.matchMedia = () => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} });
  window.requestAnimationFrame = cb => setTimeout(cb, 0);
  window.EventSource = class { close() {} addEventListener() {} };
  window.eval(APP + `
    ;window.__T__ = {
      renderProjectDetail, scheduleQueueJob,
      setPrinters(p){ printers = p; },
      setCollapsed(s){ pdCollapsed = s; },
      stub(){
        init = function(){}; initImport3mf = function(){}; initAttach3mf = function(){};
        renderCalendar = async function(){};
        window.__refreshed = 0;
        refreshOpenProjectViews = async function(){ window.__refreshed++; };
        api = async function(){ return {}; };
      },
      queueCtxId(){ return queueCtxJobId; },
    };`);
  const T = window.__T__;
  T.stub();
  T.setPrinters([{ id: 1, name: 'P1S', color: '#ff0000' }]);
  T.setCollapsed(new Set());
  T.renderProjectDetail({ project: PROJECT, jobs: JOBS });
  return T;
}

describe('project detail QUEUED section', () => {
  test('is the first section, with count, listing only queued jobs', () => {
    boot();
    const sections = document.querySelectorAll('#project-detail-body .so-section');
    expect(sections[0].classList.contains('so-section-queued')).toBe(true);
    expect(sections[0].querySelector('.so-section-header').textContent).toContain('Queued');
    expect(sections[0].querySelector('.so-section-header').textContent).toContain('2');
    const names = [...sections[0].querySelectorAll('.so-row-name')].map(n => n.textContent);
    expect(names).toEqual(['Bound queued', 'Free queued']);
    // The scheduled job stays in its status section, not in QUEUED.
    expect(document.querySelectorAll('.so-row-queued')).toHaveLength(2);
    expect(document.querySelectorAll('.so-row[data-job-id="1"]:not(.so-row-queued)')).toHaveLength(1);
  });

  test('empty project shows the QUEUED section with an empty hint', () => {
    const T = boot();
    T.renderProjectDetail({ project: PROJECT, jobs: [JOBS[0]] });
    const first = document.querySelector('#project-detail-body .so-section');
    expect(first.querySelector('.so-section-header').textContent).toContain('0');
    expect(first.querySelector('.so-empty').textContent).toContain('No queued jobs');
  });

  test('section collapses via its header', () => {
    boot();
    document.querySelector('.so-section-queued .so-section-header').click();
    expect(document.querySelector('.so-section-queued .so-section-body').classList.contains('hidden')).toBe(true);
  });

  test('right-click on a printer-bound queued row opens the queue schedule menu', () => {
    const T = boot();
    const row = document.querySelector('.so-row-queued[data-job-id="2"]');
    row.dispatchEvent(new window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 10, clientY: 10 }));
    expect(document.getElementById('queue-ctx-menu').classList.contains('hidden')).toBe(false);
    expect(T.queueCtxId()).toBe(2);
  });

  test('right-click on an unassigned queued row opens no menu', () => {
    boot();
    const row = document.querySelector('.so-row-queued[data-job-id="3"]');
    row.dispatchEvent(new window.MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    expect(document.getElementById('queue-ctx-menu').classList.contains('hidden')).toBe(true);
  });

  test('scheduling from the queue menu refreshes open project views', async () => {
    const T = boot();
    await T.scheduleQueueJob(2, 'earliest');
    expect(window.__refreshed).toBe(1);
  });
});
