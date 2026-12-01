'use strict';

// "Create job from ongoing print".
//
// A printer is printing (live Bambu MQTT state) but NO job is linked to it —
// e.g. Dirk started the print from the slicer / printer touchscreen without
// planning it first. This module derives the job's prefill from the live
// status and inserts it as a 'Printing' job linked to that printer in one step.
//
// Pure DB glue (db handle injected) so the Jest suite drives the production
// code. The status→link lifecycle stays owned by link-transition.js: the job is
// created directly in a LINK_ACTIVE status ('Printing') with linked_printer_id
// set, which is exactly the state applyRunningTransition produces.

const { trimPrevCoolDown } = require('./cooldown-trim');

const STATUS = 'Printing';
// Live telemetry older than this is not trusted: Bambu's cache keeps RUNNING +
// the last ETA forever if MQTT stops delivering. Age is measured on `remaining_at`
// (bambu.js: stamped only when mc_remaining_time arrives), never on
// the cache-wide updated_at that every partial frame refreshes. The server
// decides (canCreateJob); the browser clock is never compared.
const MAX_STATUS_AGE_MS = 120_000;
// Sanity cap on a reported ETA (30 days); anything beyond is garbage telemetry.
const MAX_REMAINING_MINS = 30 * 24 * 60;

function fail(code, error) { return { ok: false, code, error }; }

/**
 * Derive the prefill from a live printer status.
 *
 * Bambu reports no print start time, only `mc_percent` (integer %) and
 * `mc_remaining_time` (minutes). With progress p and remaining r:
 *   total = r / (1 - p/100), elapsed = total - r.
 * mc_percent is an integer, so elapsed carries up to ~0.5% of total as error;
 * the live realign (realign.js) keeps the END exact afterwards.
 *
 * Unusable telemetry is rejected with 422: stale (no update within
 * MAX_STATUS_AGE_MS), remaining <= 0 or absurdly large, progress >= 100 with
 * time still left (a 100% snapshot would collapse the elapsed part to 0 and
 * discard the whole print so far; the next frames settle it), or derived
 * timestamps outside the JS Date range.
 *
 * remaining <= 0 is rejected: Bambu reports 0 during the first frames of a
 * print (heating / prep) and a real ETA is needed to size the block.
 *
 * @returns {{ok:true, prefill:object}|{ok:false, code:number, error:string}}
 */
function derivePrefill(status, now) {
  if (!status) return fail(422, 'No live status for this printer.');
  if (status.stage !== 'RUNNING') return fail(422, 'Printer is not printing.');
  const nowMs = now.getTime();
  const timingMs = Date.parse(status.remaining_at);
  if (!Number.isFinite(timingMs) || Math.abs(nowMs - timingMs) > MAX_STATUS_AGE_MS) {
    return fail(422, 'Printer telemetry is stale. Wait for a fresh update from the printer.');
  }
  // bambu.js: the cached id/name/plate may still be the previous run's (carry
  // allowance pending). Not eligible until the printer reports its task id again.
  if (status.provisional) {
    return fail(422, 'Printer has not confirmed the new print yet. Try again in a moment.');
  }
  const runId = printRunId(status);
  if (!runId) {
    return fail(422, 'Cannot identify this print run (no task id from the printer, e.g. started from the printer itself). Plan the job manually.');
  }
  const remaining = Number(status.remaining);
  if (!Number.isFinite(remaining) || remaining <= 0 || remaining > MAX_REMAINING_MINS) {
    return fail(422, 'Printer has not reported a usable remaining time yet. Try again in a moment.');
  }
  // bambu.js drops progress at every run boundary, so a missing value means it
  // was not reported for THIS run yet: never size the block from an assumed 0.
  const pct = Number(status.progress);
  if (status.progress === undefined || status.progress === null || !Number.isFinite(pct)) {
    return fail(422, 'Printer has not reported progress for this print yet. Try again in a moment.');
  }
  if (pct >= 100) {
    return fail(422, 'Printer reports 100% but still has time left. Try again in a moment.');
  }
  let elapsed = 0;
  if (pct > 0) {
    elapsed = Math.round(remaining / (1 - pct / 100) - remaining);
  }
  const remainingMins = Math.round(remaining);
  const durationMins = elapsed + remainingMins;
  const startMs = nowMs - elapsed * 60000;
  const endMs = nowMs + remainingMins * 60000;
  if (Number.isNaN(new Date(startMs).getTime()) || Number.isNaN(new Date(endMs).getTime())) {
    return fail(422, 'Printer telemetry is not usable.');
  }
  const plate = /plate_(\d+)\.gcode/i.exec(status.gcode_file || '');
  return {
    ok: true,
    prefill: {
      name: (status.job_name || '').trim(),
      plate_name: plate ? `Plate ${plate[1]}` : null,
      elapsedMins: elapsed,
      remainingMins,
      durationMins,
      start: new Date(startMs).toISOString(),
      end: new Date(endMs).toISOString(),
      printRunId: runId,
    },
  };
}

// A usable id is non-blank and not all zeros (Bambu reports 0 for prints that
// were not started through the cloud).
function stableId(v) {
  if (v === undefined || v === null) return null;
  const s = String(v).trim();
  return s && !/^0+$/.test(s) ? s : null;
}

/**
 * Identity of the print currently on the printer: the printer's own task_id
 * plus the run generation (bambu.js run_gen: a monotonic counter bumped at every
 * true run boundary, so the SAME task_id restarted after FINISH is a new token).
 * subtask_id is optional and can arrive late for the same run, so it is never
 * part of the token (it would flip the token mid-modal); neither do pause/resume
 * change it. File / job name / plate are display data and never part of it.
 * null = identity cannot be established -> creation refused.
 * GET hands it out, POST must echo it, so a modal opened for print A can never
 * create a job from print B.
 */
function printRunId(status) {
  const task = stableId(status && status.task_id);
  if (!task) return null;
  return `task:${task}#${Number(status.run_gen) || 0}`;
}

/** Server-side eligibility for the "create job" button (no browser clock). */
function canCreateJob(status, now) {
  return derivePrefill(status, now).ok;
}

/** Status payload as sent to clients: live status + server-computed flag. */
function withEligibility(status, now) {
  return status && typeof status === 'object' ? { ...status, canCreateJob: canCreateJob(status, now) } : status;
}

/** Any job holding a link to this printer (inactive statuses never keep one). */
function findLinkedJob(db, printerId) {
  return db.prepare('SELECT * FROM jobs WHERE linked_printer_id=? ORDER BY id DESC').get(printerId) || null;
}

/**
 * Validate + derive in one go: printer must be printing with a known ETA and
 * have no linked job.
 */
function check({ db, printer, status, now }) {
  if (findLinkedJob(db, printer.id)) {
    return fail(409, 'This printer already has a linked job.');
  }
  return derivePrefill(status, now);
}

/**
 * Insert the job linked to the printer. Caller supplies the resolved
 * cool-down / warm-up snapshots, items and the (non-empty) name; the link
 * check + insert run in one transaction so a double submit cannot create two.
 *
 * @returns {{ok:true, id:number}|{ok:false, code:number, error:string}}
 */
function createJob({ db, printer, prefill, fields, coolDownMins, warmUpMins, items }) {
  const tx = db.transaction(() => {
    if (findLinkedJob(db, printer.id)) return fail(409, 'This printer already has a linked job.');
    const r = db.prepare(
      'INSERT INTO jobs (printerId, name, customerName, orderNr, start, end, status, queued, durationMins, cool_down_mins, warm_up_mins, items, items_lost, plate_name, linked_printer_id) VALUES (?,?,?,?,?,?,?,0,?,?,?,?,0,?,?)'
    ).run(
      printer.id, fields.name, fields.customerName ?? null, fields.orderNr ?? null,
      prefill.start, prefill.end, STATUS, prefill.durationMins,
      coolDownMins, warmUpMins, items, fields.plate_name ?? prefill.plate_name, printer.id,
    );
    // Linking = the print has started: an overlap with the previous job's
    // cool-down alone is not a conflict (same as every other link path).
    trimPrevCoolDown({ db, jobId: r.lastInsertRowid });
    return { ok: true, id: Number(r.lastInsertRowid) };
  });
  return tx();
}

module.exports = { STATUS, MAX_STATUS_AGE_MS, MAX_REMAINING_MINS, printRunId, canCreateJob, withEligibility, derivePrefill, findLinkedJob, check, createJob };
