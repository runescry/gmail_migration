// Match events by title + time + recurrence for duplicate detection.
function normalizeRecurrence(recurrence) {
  if (!recurrence || !recurrence.length) return '';
  return recurrence
    .slice()
    .map((l) => l.trim())
    .sort()
    .join('|');
}

function eventFingerprint(event) {
  const title = (event.summary || '').trim().toLowerCase();
  const start = (event.start && (event.start.date || event.start.dateTime)) || '';
  const end = (event.end && (event.end.date || event.end.dateTime)) || '';
  const rec = normalizeRecurrence(event.recurrence);
  const original =
    (event.originalStartTime && (event.originalStartTime.date || event.originalStartTime.dateTime)) ||
    '';
  if (event.recurringEventId || original) {
    return `ex|${title}|${original}|${start}`;
  }
  return `ev|${title}|${start}|${end}|${rec}`;
}

module.exports = { eventFingerprint, normalizeRecurrence };
