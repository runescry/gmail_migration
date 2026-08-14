// Step 3: dry run. Read-only — fetches everything that WOULD be migrated
// and builds a report. No writes happen here.
const google = require('./google');
const store = require('./store');
const logger = require('./logger');
const { recurrenceToText } = require('./rrule-text');

function attendeeEmails(event) {
  return (event.attendees || []).map((a) => (a.email || '').toLowerCase());
}

function summarizeReminders(event) {
  if (!event.reminders) return null;
  if (event.reminders.useDefault) return 'calendar default';
  const overrides = event.reminders.overrides || [];
  if (!overrides.length) return 'none';
  return overrides.map((o) => `${o.method} ${o.minutes}m before`).join(', ');
}

function baseEventInfo(event) {
  return {
    id: event.id,
    title: event.summary || '(no title)',
    start: event.start || null,
    end: event.end || null,
    allDay: !!(event.start && event.start.date),
    timezone: (event.start && event.start.timeZone) || null,
    location: event.location || null,
    visibility: event.visibility || 'default',
    colorId: event.colorId || null,
    attendeesCount: (event.attendees || []).length,
    reminders: summarizeReminders(event),
    hasDescription: !!event.description,
  };
}

// Decide whether an event should be skipped rather than migrated.
function skipReasonFor(event, targetEmail) {
  const target = targetEmail.toLowerCase();
  if (attendeeEmails(event).includes(target)) {
    return 'target account is already an attendee — already visible on target calendar via the invite';
  }
  if (event.organizer && (event.organizer.email || '').toLowerCase() === target) {
    return 'organized by the target account — already lives on the target calendar';
  }
  if (event.eventType && event.eventType !== 'default') {
    return `special event type "${event.eventType}" (birthdays/out-of-office/etc.) — not migrated`;
  }
  return null;
}

// Build the dry-run report for one source calendar. Fetches with
// showDeleted=true so cancelled instances of recurring series are visible
// (they must be re-cancelled on the new series during migration), then
// discards cancelled standalone events (deleted stubs).
async function dryRunCalendar(sourceEmail, calendarId, targetEmail) {
  const raw = await google.listAllEvents(sourceEmail, calendarId);
  logger.info(`Dry run: fetched ${raw.length} raw events`, { source: sourceEmail, calendarId });

  const masters = new Map(); // recurring masters by id
  const singles = [];
  const orphanExceptions = [];
  const exceptionsByMaster = new Map();

  for (const ev of raw) {
    if (ev.recurringEventId) {
      // Modified or cancelled instance of a series.
      if (!exceptionsByMaster.has(ev.recurringEventId)) exceptionsByMaster.set(ev.recurringEventId, []);
      exceptionsByMaster.get(ev.recurringEventId).push(ev);
    } else if (ev.status === 'cancelled') {
      // Deleted standalone event stub — nothing to migrate.
      continue;
    } else if (ev.recurrence && ev.recurrence.length) {
      masters.set(ev.id, ev);
    } else {
      singles.push(ev);
    }
  }

  const events = [];

  for (const ev of singles) {
    const reason = skipReasonFor(ev, targetEmail);
    events.push({ ...baseEventInfo(ev), recurring: false, skip: !!reason, skipReason: reason });
  }

  for (const [id, ev] of masters) {
    const reason = skipReasonFor(ev, targetEmail);
    const exceptions = (exceptionsByMaster.get(id) || []).map((ex) => ({
      id: ex.id,
      title: ex.summary || '(no title)',
      originalStart: ex.originalStartTime || null,
      newStart: ex.status === 'cancelled' ? null : ex.start || null,
      cancelled: ex.status === 'cancelled',
    }));
    exceptionsByMaster.delete(id);
    events.push({
      ...baseEventInfo(ev),
      recurring: true,
      recurrence: ev.recurrence,
      recurrenceText: recurrenceToText(ev.recurrence),
      exceptions,
      skip: !!reason,
      skipReason: reason,
    });
  }

  // Exceptions whose master we never saw (series owned by another calendar,
  // or master outside access). Surface them so nothing silently disappears.
  for (const list of exceptionsByMaster.values()) {
    for (const ex of list) {
      if (ex.status === 'cancelled') continue;
      orphanExceptions.push({
        ...baseEventInfo(ex),
        recurring: false,
        orphanOfSeries: ex.recurringEventId,
        skip: true,
        skipReason: `instance of a recurring series (${ex.recurringEventId}) whose master is not in this calendar — review manually`,
      });
    }
  }
  events.push(...orphanExceptions);

  // Stable, human-scannable order: by start time.
  const startKey = (e) =>
    (e.start && (e.start.dateTime || e.start.date)) || '9999';
  events.sort((a, b) => startKey(a).localeCompare(startKey(b)));

  const counts = {
    total: events.length,
    toMigrate: events.filter((e) => !e.skip).length,
    skipped: events.filter((e) => e.skip).length,
    recurringSeries: events.filter((e) => e.recurring).length,
    modifiedInstances: events
      .filter((e) => e.recurring)
      .reduce((n, e) => n + e.exceptions.filter((x) => !x.cancelled).length, 0),
    cancelledInstances: events
      .filter((e) => e.recurring)
      .reduce((n, e) => n + e.exceptions.filter((x) => x.cancelled).length, 0),
  };

  return { events, counts };
}

// selections: [{ email, calendarIds: [...] }]
async function dryRun(selections) {
  const target = store.getTarget();
  if (!target) throw new Error('Connect the target account first — duplicate detection needs its email.');

  logger.info('Dry run started', { target: target.email, selections });

  const sources = [];
  for (const sel of selections) {
    const account = store.getAccount(sel.email);
    if (!account || account.role !== 'source') {
      throw new Error(`${sel.email} is not a connected source account.`);
    }
    const calendarList = await google.listCalendars(sel.email);
    const calendars = [];
    for (const calendarId of sel.calendarIds) {
      const meta = calendarList.find((c) => c.id === calendarId);
      const { events, counts } = await dryRunCalendar(sel.email, calendarId, target.email);
      calendars.push({
        calendarId,
        calendarSummary: (meta && (meta.summaryOverride || meta.summary)) || calendarId,
        counts,
        events,
      });
    }
    sources.push({ email: sel.email, calendars });
  }

  const totals = { total: 0, toMigrate: 0, skipped: 0, recurringSeries: 0, modifiedInstances: 0, cancelledInstances: 0 };
  for (const s of sources)
    for (const c of s.calendars)
      for (const k of Object.keys(totals)) totals[k] += c.counts[k];

  logger.info('Dry run finished', { totals });
  return { target: target.email, sources, totals };
}

module.exports = { dryRun };
