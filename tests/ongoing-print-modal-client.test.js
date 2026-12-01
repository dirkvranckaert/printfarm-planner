/**
 * @jest-environment jsdom
 */
// Modal token round-trip (public/app.js): open the "create job from ongoing
// print" modal against a known GET prefill, confirm it, and assert the POST
// carries the exact printRunId the GET handed out. Runs the REAL
// openOngoingJobModal / confirmOngoingJob source (no regex on expressions), so
// dropping the m.dataset.printRunId assignment or the POST field fails here.
const fs = require('fs');
const path = require('path');

const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');

function sliceFn(name, nextName) {
  const start = src.indexOf(`async function ${name}`);
  const end = src.indexOf(nextName, start + 1);
  if (start < 0 || end < 0) throw new Error(`cannot slice ${name}`);
  return src.slice(start, end);
}

function setup(prefill) {
  const modal = html.slice(html.indexOf('<!-- ==================== Create job from ongoing print'), html.indexOf('<!--', html.indexOf('id="btn-ongoing-job-create"')));
  document.body.innerHTML = `<div id="printer-status-panel"></div>${modal}`;
  const calls = [];
  const api = jest.fn(async (method, url, body) => {
    calls.push({ method, url, body });
    return method === 'GET' ? prefill : { id: 1 };
  });
  const body = `${sliceFn('openOngoingJobModal', 'async function confirmOngoingJob')}
${sliceFn('confirmOngoingJob', 'async function openAssignProject')}
return { openOngoingJobModal, confirmOngoingJob };`;
  // eslint-disable-next-line no-new-func
  const fns = new Function('api', 'printers', 'document', 'alert', 'apiErrMsg', 'closeModal',
    'loadProjectSuggestions', 'renderCalendar', 'renderTopbarStatus', body)(
    api, [{ id: 3, name: 'P3' }], document, jest.fn(), String, jest.fn(), jest.fn(), jest.fn(), jest.fn());
  return { fns, calls };
}

test('POST carries the printRunId handed out by the GET (open -> confirm)', async () => {
  const { fns, calls } = setup({ name: 'Vase', plate_name: 'Plate 2', elapsedMins: 5, remainingMins: 5, durationMins: 10,
    start: '2026-12-01T10:00:00.000Z', end: '2026-12-01T10:10:00.000Z', printRunId: 'task:known-token-42' });
  await fns.openOngoingJobModal(3);
  expect(document.getElementById('ongoing-job-modal').classList.contains('hidden')).toBe(false);
  await fns.confirmOngoingJob();
  const post = calls.find(c => c.method === 'POST');
  expect(post.url).toBe('/api/printers/3/ongoing-print/job');
  expect(post.body.printRunId).toBe('task:known-token-42');
});

test('a different GET token is the one posted (no hard-coded / stale value)', async () => {
  const { fns, calls } = setup({ name: 'X', elapsedMins: 0, remainingMins: 1, durationMins: 1,
    start: '2026-12-01T10:00:00.000Z', end: '2026-12-01T10:01:00.000Z', printRunId: 'task:other|sub:9' });
  await fns.openOngoingJobModal(3);
  await fns.confirmOngoingJob();
  expect(calls.find(c => c.method === 'POST').body.printRunId).toBe('task:other|sub:9');
});
