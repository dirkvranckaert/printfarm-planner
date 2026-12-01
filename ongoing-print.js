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
 * remaining <= 0 is rejected: Bambu reports 0 during the first frames of a
 * print (heating / prep) and a real ETA is needed to size the block.
 *
 * @returns {{ok:true, prefill:object}|{ok:false, code:number, error:string}}
 */
function derivePrefill(status, now) {
  if (!status) return fail(422, 'No live status for this printer.');
  if (status.stage !== 'RUNNING') return fail(422, 'Printer is not printing.');
  const remaining = Number(status.remaining);
  if (!Number.isFinite(remaining) || remaining <= 0) {
    return fail(422, 'Printer has not reported a remaining time yet. Try again in a moment.');
  }
  const pct = Number(status.progress);
  let elapsed = 0;
  if (Number.isFinite(pct) && pct > 0 && pct < 100) {
    elapsed = Math.round(remaining / (1 - pct / 100) - remaining);
  }
  const remainingMins = Math.round(remaining);
  const durationMins = elapsed + remainingMins;
  const nowMs = now.getTime();
  const plate = /plate_(\d+)\.gcode/i.exec(status.gcode_file || '');
  return {
    ok: true,
    prefill: {
      name: (status.job_name || '').trim(),
      plate_name: plate ? `Plate ${plate[1]}` : null,
      elapsedMins: elapsed,
      remainingMins,
      durationMins,
      start: new Date(nowMs - elapsed * 60000).toISOString(),
      end: new Date(nowMs + remainingMins * 60000).toISOString(),
    },
  };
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

module.exports = { STATUS, derivePrefill, findLinkedJob, check, createJob };
