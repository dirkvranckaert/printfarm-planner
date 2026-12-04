/**
 * @jest-environment jsdom
 *
 * Day-view job card: "open in slicer" printer icon for the retained .3mf (#4055).
 *   - shown only when printFile is an uploaded file (no '/'), on the RIGHT of the header row
 *   - a printer SVG button with a >=28px hit area
 *   - clicking it must not open the job modal; it mints a signed URL and navigates to the
 *     slicer scheme (per detected slicer) or falls back to a plain download
 */
const fs = require('fs');
const path = require('path');

const HTML = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
const APP = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
const LINK_STATUSES = fs.readFileSync(path.join(__dirname, '..', 'public', 'linkActiveStatuses.js'), 'utf8');
const CSS = fs.readFileSync(path.join(__dirname, '..', 'public', 'style.css'), 'utf8');

const JOBS = [
  { id: 1, printerId: 5, name: 'Cube v2', orderNr: 'A1', printFile: 'abc123.3mf',
    start: '2026-07-29T08:00:00.000Z', end: '2026-07-29T10:00:00.000Z', status: 'Planned',
    queued: 0, colors: null, bedType: 'Textured', durationMins: 120 },
  { id: 2, printerId: 5, name: 'No file', printFile: '/some/local/path.3mf',
    start: '2026-07-29T11:00:00.000Z', end: '2026-07-29T13:00:00.000Z', status: 'Planned',
    queued: 0, colors: null, bedType: 'Textured', durationMins: 120 },
];

let slicerLinkResponse;
let patchResponse;
let jobsResponse;
let streams;
const fetchCalls = [];

function boot(jobs = JOBS, printers) {
  document.open(); document.write(HTML); document.close();
  window.fetch = (url, opts) => {
    fetchCalls.push([url, opts]);
    if (/\/slicer-link$/.test(url)) return Promise.resolve(slicerLinkResponse);
    if (opts.method === 'PATCH' && patchResponse) return Promise.resolve(patchResponse);
    if (url === '/api/jobs' && jobsResponse) return jobsResponse;
    const data = {
      '/api/jobs': jobs, '/api/closures': [], '/api/printers': printers,
      '/api/jobs/1': { ...jobs[0], status: 'Awaiting Printer', linked_printer_id: 5 },
    };
    return Promise.resolve({ ok: true, status: 200, text: async () => '', json: async () => data[url] ?? null });
  };
  window.matchMedia = () => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} });
  window.requestAnimationFrame = cb => setTimeout(cb, 0);
  streams = [];
  window.EventSource = class {
    constructor() { streams.push(this); }
    close() {}
  };
  window.countAttentionJobs = require('../public/statusCount');
  window.eval(LINK_STATUSES + '\n' + APP + `
    ;window.__T__ = {
      renderDay, jobDownloadLink, slicerHref, setupListeners, jobLinkMenuState, applyLinkAction, connectSSE,
      waitForPageRefresh(){ return pageRefresh; },
      setPrinterStage(stage){ printerStatus['bambulab:test'] = { stage }; },
      setEnv(o){ if(o.printers) printers = o.printers; if(o.navDate) navDate = o.navDate; },
      setOpenRecorder(fn){ openJobModal = fn; },
      neutralize(){
        init = function(){}; initImport3mf = function(){}; initAttach3mf = function(){};
        renderMobilePrinterSwitcher = function(){}; applyMobilePrinterFilter = function(){};
        attachMobileDayViewSwipe = function(){}; scrollToNow = function(){};
      },
    };`);
  const T = window.__T__;
  T.neutralize();
  T.setEnv({
    printers: [{ id: 5, name: 'Bambulab H2C', color: '#0088cc', favourite: 1, warm_up_mins: 5, cool_down_mins: 15, brand: 'bambulab' }],
    navDate: new Date('2026-07-29T12:00:00'),
  });
  return T;
}

describe('jobDownloadLink', () => {
  const T = boot();

  test('empty when no uploaded file', () => {
    expect(T.jobDownloadLink({ id: 1, name: 'x' })).toBe('');
    expect(T.jobDownloadLink({ id: 1, name: 'x', printFile: '' })).toBe('');
    expect(T.jobDownloadLink({ id: 1, name: 'x', printFile: '/tmp/a.3mf' })).toBe('');
  });

  test('printer-icon button carrying the job id, no raw upload href, not the old box emoji', () => {
    const html = T.jobDownloadLink({ id: 7, name: 'My Cube/1', orderNr: 'A1', printFile: 'abc.3mf' });
    expect(html).toContain('<button');
    expect(html).toContain('data-job-id="7"');
    expect(html).toContain('<svg');
    expect(html).not.toContain('📦');
    expect(html).not.toContain('/api/uploads/');
    expect(html).toContain('A1_My_Cube_1.3mf'); // plain-download hint in the title
  });

  test('escapes HTML in the name', () => {
    expect(T.jobDownloadLink({ id: 1, name: '<b>', printFile: 'a.3mf' })).not.toContain('<b>');
  });

  test('subtle: 16px glyph, muted by default, full on card hover, tint on icon hover, no box', () => {
    expect(T.jobDownloadLink({ id: 1, name: 'x', printFile: 'a.3mf' })).toMatch(/width="16" height="16"/);
    const rule = /\.job-dl\s*\{([^}]*)\}/.exec(CSS)[1];
    expect(rule).toMatch(/opacity:\s*\.45/);
    expect(rule).toMatch(/background:\s*none/);
    expect(rule).toMatch(/border:\s*0/);
    expect(CSS).toMatch(/\.job-block:hover \.job-dl\s*\{\s*opacity:\s*1/);
    expect(CSS).toMatch(/\.job-dl:hover\s*\{[^}]*background:\s*rgba/);
  });

  test('hit area is at least 28px', () => {
    const rule = /\.job-dl\s*\{([^}]*)\}/.exec(CSS)[1];
    expect(rule).toMatch(/width:\s*28px/);
    expect(rule).toMatch(/height:\s*28px/);
  });
});

describe('Print offers to link on the next printer start', () => {
  const printer = { id: 5, name: 'Test printer', color: '#0088cc', favourite: 1, brand: 'bambulab', bambu_serial: 'test' };
  const job = JOBS[0];
  const dialog = () => document.getElementById('print-link-modal');
  const cancel = () => document.getElementById('print-link-cancel');
  const confirm = () => document.getElementById('print-link-confirm');
  const printButton = () => document.querySelector('.job-dl[data-job-id="1"]');
  const patches = () => fetchCalls.filter(([, opts]) => opts.method === 'PATCH');
  const flush = () => new Promise(resolve => setTimeout(resolve, 0));
  let download;
  let documentListeners;

  beforeEach(() => {
    fetchCalls.length = 0;
    patchResponse = null;
    jobsResponse = null;
    documentListeners = [];
    jest.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-07-29T09:00:00Z'));
    download = jest.spyOn(window.HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    jest.spyOn(window, 'alert').mockImplementation(() => {});
    slicerLinkResponse = { ok: true, status: 200, json: async () => ({ slicer: null, path: '/api/dl/signed/cube.3mf', filename: 'cube.3mf' }) };
  });
  afterEach(() => {
    for (const args of documentListeners) document.removeEventListener(...args);
    jest.restoreAllMocks();
  });

  async function pressPrint({ stage = 'IDLE', jobFields, otherJob, altKey } = {}) {
    const printedJob = { ...job, ...jobFields };
    const T = boot(otherJob ? [printedJob, otherJob] : [printedJob], [printer]);
    // jsdom has no modal top layer. Playwright covers native focus and keyboard behavior.
    dialog().showModal = function () { this.open = true; this.querySelector('[autofocus]').focus(); };
    dialog().close = function () { this.open = false; };
    const addListener = jest.spyOn(document, 'addEventListener');
    T.setupListeners();
    documentListeners = addListener.mock.calls;
    addListener.mockRestore();
    T.setEnv({ printers: [printer] });
    T.setPrinterStage(stage);
    await T.renderDay();
    printButton().focus();
    printButton().dispatchEvent(new MouseEvent('click', { bubbles: true, altKey }));
    await flush();
    return T;
  }

  test('continues Print immediately and arms only after confirmation', async () => {
    await pressPrint();
    expect(download).toHaveBeenCalledTimes(1);
    expect(dialog().open).toBe(true);
    expect(dialog().textContent).toContain('Link “Cube v2” when Test printer starts its next print?');
    expect(patches()).toEqual([]);
    const originalPrintButton = printButton();
    confirm().click();
    expect(dialog().open).toBe(false);
    expect(patches()).toEqual([['/api/jobs/1', expect.objectContaining({
      body: JSON.stringify({ linked_printer_id: 5, status: 'Awaiting Printer' }),
    })]]);
    await flush();
    expect(printButton()).not.toBe(originalPrintButton);
    expect(document.activeElement).toBe(printButton());
  });

  test('Cancel closes the prompt and leaves the job unarmed', async () => {
    await pressPrint();
    expect(dialog().open).toBe(true);
    cancel().click();
    expect(dialog().open).toBe(false);
    expect(download).toHaveBeenCalledTimes(1);
    expect(patches()).toEqual([]);
  });

  test.each([
    ['printer running', { stage: 'RUNNING' }],
    ['printer paused', { stage: 'PAUSE' }],
    ['printer preparing a print', { stage: 'PREPARE' }],
    ['no known printer stage', { stage: null }],
    ['job already printing', { jobFields: { status: 'Printing' } }],
    ['job already linked', { jobFields: { linked_printer_id: 5 } }],
    ['job already awaiting printer', { jobFields: { status: 'Awaiting Printer' } }],
    ['another pending link', { otherJob: { ...JOBS[1], linked_printer_id: 5, status: 'Awaiting Printer' } }],
    ['another active link', { otherJob: { ...JOBS[1], linked_printer_id: 5, status: 'Paused' } }],
    ['start outside link window', { jobFields: { start: '2026-07-27T08:00:00.000Z' } }],
    ['Alt-click download', { altKey: true }],
  ])('%s keeps Print silent about linking', async (_label, options) => {
    await pressPrint(options);
    expect(download).toHaveBeenCalledTimes(1);
    expect(dialog().open).toBe(false);
    expect(patches()).toEqual([]);
    expect(window.alert).not.toHaveBeenCalled();
  });

  test('printer starts while the dialog is open', async () => {
    const T = await pressPrint();
    expect(dialog().open).toBe(true);
    T.setPrinterStage('RUNNING');
    document.getElementById('print-link-confirm').click();
    expect(patches()).toEqual([]);
    expect(T.jobLinkMenuState(job)?.action).toBe('link');
  });

  function startForegroundRefresh(T) {
    T.connectSSE();
    jest.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    document.dispatchEvent(new Event('visibilitychange'));
    expect(streams).toHaveLength(2);
    return T.waitForPageRefresh();
  }

  function sendStage(stage) {
    streams[1].onmessage({ data: JSON.stringify({ 'bambulab:test': { stage } }) });
  }

  test.each(['IDLE', 'FINISH', 'RUNNING'])('first Confirm survives REST completion until fresh %s telemetry', async stage => {
    const T = await pressPrint();
    const originalPrintButton = printButton();
    await startForegroundRefresh(T);
    expect(printButton()).not.toBe(originalPrintButton);
    confirm().click();
    confirm().click();
    expect(dialog().open).toBe(true);
    expect(confirm().disabled).toBe(true);
    expect(patches()).toEqual([]);
    sendStage(stage);
    sendStage('IDLE');
    await flush();
    expect(dialog().open).toBe(false);
    expect(patches()).toHaveLength(stage === 'RUNNING' ? 0 : 1);
    expect(document.activeElement).toBe(printButton());
    expect(window.alert).not.toHaveBeenCalled();
  });

  test('Confirm during REST refresh waits for refreshed guards even if SSE arrives first', async () => {
    const T = await pressPrint();
    const refresh = startForegroundRefresh(T);
    confirm().click();
    sendStage('IDLE');
    expect(patches()).toEqual([]);
    await refresh;
    await flush();
    expect(dialog().open).toBe(false);
    expect(patches()).toHaveLength(1);
  });

  test('jobsUpdated keeps Confirm pending through IDLE until occupancy is refreshed', async () => {
    const competingJob = { ...JOBS[1] };
    const T = await pressPrint({ otherJob: competingJob });
    const refresh = startForegroundRefresh(T);
    confirm().click();
    await refresh;
    let finishJobs;
    jobsResponse = new Promise(resolve => { finishJobs = resolve; });
    const jobsFetches = () => fetchCalls.filter(([url]) => url === '/api/jobs').length;
    const before = jobsFetches();
    streams[1].onmessage({ data: JSON.stringify({ jobsUpdated: true }) });
    await flush();
    expect(jobsFetches()).toBeGreaterThan(before);
    sendStage('IDLE');
    expect(dialog().open).toBe(true);
    expect(patches()).toEqual([]);

    Object.assign(competingJob, { status: 'Awaiting Printer', linked_printer_id: printer.id });
    jobsResponse = null;
    finishJobs({ ok: true, json: async () => [job, competingJob] });
    await flush();
    expect(dialog().open).toBe(false);
    expect(patches()).toEqual([]);
    expect(document.activeElement).toBe(printButton());
    expect(window.alert).not.toHaveBeenCalled();
  });

  test('failed foreground jobs refresh preserves Confirm until a fresh jobs fetch succeeds', async () => {
    const T = await pressPrint();
    jest.spyOn(console, 'error').mockImplementation(() => {});
    jobsResponse = Promise.resolve({ ok: false, status: 500, text: async () => 'Jobs unavailable' });
    const refresh = startForegroundRefresh(T);
    confirm().click();
    await refresh;
    expect(console.error).toHaveBeenCalledWith(expect.objectContaining({ message: 'Jobs unavailable' }));

    jobsResponse = null;
    sendStage('IDLE');
    expect(dialog().open).toBe(true);
    expect(patches()).toEqual([]);
    await flush();
    expect(dialog().open).toBe(false);
    expect(patches()).toHaveLength(1);
    expect(document.activeElement).toBe(printButton());
  });

  test('Print downloads again while a link PATCH is pending and can retry after it settles', async () => {
    await pressPrint();
    let finishPatch;
    patchResponse = new Promise(resolve => { finishPatch = resolve; });
    confirm().click();
    expect(patches()).toHaveLength(1);

    printButton().click();
    await flush();
    expect(download).toHaveBeenCalledTimes(2);
    expect(dialog().open).toBe(false);
    expect(patches()).toHaveLength(1);

    finishPatch({ ok: false, status: 409, text: async () => 'Job is no longer eligible' });
    await flush();
    printButton().click();
    await flush();
    expect(dialog().open).toBe(true);
    expect(patches()).toHaveLength(1);
    expect(window.alert).not.toHaveBeenCalled();
  });

  test.each(['during REST refresh', 'after REST refresh'])('Cancel %s drops intent before eligible telemetry', async timing => {
    const T = await pressPrint();
    const refresh = startForegroundRefresh(T);
    if (timing === 'after REST refresh') await refresh;
    confirm().click();
    expect(dialog().open).toBe(true);
    cancel().click();
    sendStage('IDLE');
    await refresh;
    await flush();
    expect(dialog().open).toBe(false);
    expect(patches()).toEqual([]);
    expect(document.activeElement).toBe(printButton());
    expect(window.alert).not.toHaveBeenCalled();
  });

  test('refreshed occupancy drops Confirm before replacement telemetry arrives', async () => {
    const competingJob = { ...JOBS[1] };
    const T = await pressPrint({ otherJob: competingJob });
    const refresh = startForegroundRefresh(T);
    confirm().click();
    Object.assign(competingJob, { status: 'Awaiting Printer', linked_printer_id: printer.id });
    await refresh;
    expect(dialog().open).toBe(false);
    sendStage('IDLE');
    await flush();
    expect(patches()).toEqual([]);
    expect(window.alert).not.toHaveBeenCalled();
  });

  test.each([400, 409])('Print handles eligibility rejection %s silently and manual linking alerts', async status => {
    const T = await pressPrint();
    const error = 'Job is no longer eligible';
    patchResponse = { ok: false, status, text: async () => JSON.stringify({ error }) };
    confirm().click();
    await flush();
    expect(dialog().open).toBe(false);
    expect(patches()).toHaveLength(1);
    expect(window.alert).not.toHaveBeenCalled();

    expect(await T.applyLinkAction(1, 'prelink')).toBe(false);
    expect(window.alert).toHaveBeenCalledWith(error);
  });

  test('a server failure still alerts in the Print flow', async () => {
    await pressPrint();
    patchResponse = { ok: false, status: 500, text: async () => 'Server error' };
    confirm().click();
    await flush();
    expect(window.alert).toHaveBeenCalledWith('Server error');
  });

  test.each(['Post Printing', 'Done'])('stale %s link does not block the prompt', async status => {
    await pressPrint({ otherJob: { ...JOBS[1], linked_printer_id: 5, status } });
    expect(dialog().open).toBe(true);
  });

  test.each([
    ['Cancel', () => cancel().click()],
    ['backdrop', () => dialog().click()],
    ['Escape', () => dialog().dispatchEvent(new Event('cancel', { cancelable: true }))],
  ])('%s restores focus to the replacement Print button', async (_label, dismiss) => {
    const T = await pressPrint();
    const originalPrintButton = printButton();
    await T.renderDay();
    expect(printButton()).not.toBe(originalPrintButton);
    dismiss();
    expect(dialog().open).toBe(false);
    expect(document.activeElement).toBe(printButton());
    expect(patches()).toEqual([]);
  });

  test('restores focus to Day when the Print button is gone', async () => {
    await pressPrint();
    printButton().remove();
    cancel().click();
    expect(document.activeElement).toBe(document.getElementById('btn-day'));
  });
});

describe('slicerHref', () => {
  const T = boot();
  const url = 'https://planner.test/api/dl/tok.sig/A1_Cube.3mf';
  const enc = encodeURIComponent(url);

  test('bambustudio: macOS registers bambustudioopen://, elsewhere bambustudio://open?file=', () => {
    expect(T.slicerHref('bambustudio', url, true)).toBe(`bambustudioopen://${enc}`);
    expect(T.slicerHref('bambustudio', url, false)).toBe(`bambustudio://open?file=${enc}`);
  });
  test('orcaslicer', () => {
    expect(T.slicerHref('orcaslicer', url, true)).toBe(`orcaslicer://open?file=${enc}`);
    expect(T.slicerHref('orcaslicer', url, false)).toBe(`orcaslicer://open?file=${enc}`);
  });
  test('prusaslicer (host allow-list refuses us), unknown, null -> plain download', () => {
    expect(T.slicerHref('prusaslicer', url, true)).toBeNull();
    expect(T.slicerHref('cura', url, true)).toBeNull();
    expect(T.slicerHref(null, url, true)).toBeNull();
  });
});

describe('day view card', () => {
  let T;
  beforeAll(async () => { T = boot(); await T.renderDay(); });

  test('icon only on the job with an uploaded file', () => {
    expect(document.querySelector('.job-block[data-job-id="1"] button.job-dl')).not.toBeNull();
    expect(document.querySelector('.job-block[data-job-id="2"] button.job-dl')).toBeNull();
  });

  test('icon sits after the status badge (right side of the header row)', () => {
    const row = document.querySelector('.job-block[data-job-id="1"] > div');
    const kids = [...row.children];
    expect(kids.indexOf(row.querySelector('.job-dl'))).toBeGreaterThan(kids.indexOf(row.querySelector('.job-status-badge')));
    expect(kids[kids.length - 1]).toBe(row.querySelector('.job-dl'));
  });

  const click = (el, init = {}) => el.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true, button: 0, ...init }));
  const flush = () => new Promise(r => setTimeout(r, 20));

  test('clicking the icon does not open the job; clicking the card does', async () => {
    slicerLinkResponse = { ok: false, status: 404, json: async () => ({}) };
    window.alert = () => {};
    const opened = [];
    T.setOpenRecorder(id => opened.push(id));
    const block = document.querySelector('.job-block[data-job-id="1"]');
    click(block.querySelector('.job-dl'));
    await flush();
    expect(opened).toEqual([]);
    click(block);
    expect(opened).toEqual([1]);
  });

  test('click POSTs slicer-link for that job', async () => {
    fetchCalls.length = 0;
    slicerLinkResponse = { ok: false, status: 404, json: async () => ({}) };
    window.alert = () => {};
    click(document.querySelector('.job-block[data-job-id="1"] .job-dl'));
    await flush();
    expect(fetchCalls.find(c => /slicer-link/.test(c[0]))).toEqual(['/api/jobs/1/slicer-link', { method: 'POST' }]);
  });

  test('401 shows a session-expired message, not "No 3MF"', async () => {
    slicerLinkResponse = { ok: false, status: 401, json: async () => ({}) };
    const msgs = [];
    window.alert = m => msgs.push(m);
    click(document.querySelector('.job-block[data-job-id="1"] .job-dl'));
    await flush();
    expect(msgs).toHaveLength(1);
    expect(msgs[0]).toMatch(/session expired/i);
  });

  test('unknown slicer falls back to a plain download link click (no scheme navigation)', async () => {
    slicerLinkResponse = { ok: true, status: 200, json: async () => ({ slicer: null, filename: 'A1_Cube_v2.3mf', path: '/api/dl/t.s/A1_Cube_v2.3mf' }) };
    const clicked = [];
    const orig = window.HTMLAnchorElement.prototype.click;
    window.HTMLAnchorElement.prototype.click = function () { clicked.push([this.getAttribute('href'), this.getAttribute('download')]); };
    click(document.querySelector('.job-block[data-job-id="1"] .job-dl'));
    await flush();
    window.HTMLAnchorElement.prototype.click = orig;
    expect(clicked).toHaveLength(1);
    expect(clicked[0][0]).toMatch(/\/api\/dl\/t\.s\/A1_Cube_v2\.3mf$/);
    expect(clicked[0][1]).toBe('A1_Cube_v2.3mf');
  });

  test('Alt-click forces plain download even for a known slicer', async () => {
    slicerLinkResponse = { ok: true, status: 200, json: async () => ({ slicer: 'orcaslicer', filename: 'f.3mf', path: '/api/dl/t.s/f.3mf' }) };
    const clicked = [];
    const orig = window.HTMLAnchorElement.prototype.click;
    window.HTMLAnchorElement.prototype.click = function () { clicked.push(this.getAttribute('href')); };
    click(document.querySelector('.job-block[data-job-id="1"] .job-dl'), { altKey: true });
    await flush();
    window.HTMLAnchorElement.prototype.click = orig;
    expect(clicked).toHaveLength(1);
  });
});
