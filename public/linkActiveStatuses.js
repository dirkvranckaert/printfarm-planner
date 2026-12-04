// Only these statuses occupy a printer through linked_printer_id.
const LINK_ACTIVE_STATUSES = new Set(['Awaiting Printer', 'Printing', 'Paused']);

if (typeof module !== 'undefined') module.exports = LINK_ACTIVE_STATUSES;
