// Shared read-side planning: fetch source events and decide migrate / skip / hide.
const google = require('./google');
const logger = require('./logger');
const { recurrenceToText } = require('./rrule-text');
const { dateSchoolBirthdayDecision, isBirthday } = require('./migrate-filter');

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
    eventType: event.eventType || 'default',
  };
}

function decideEvent(event, targetEmail) {
  const filter = dateSchoolBirthdayDecision(event);
  if (filter.hide) {
    return { hide: true, skip: true, skipReason: null, keepReason: null };
  }

  const target = targetEmail.toLowerCase();
  if (attendeeEmails(event).includes(target)) {
    return {
      hide: false,
      skip: true,
      skipReason:
        'target account is already an attendee — already visible on target calendar via the invite',
      keepReason: null,
    };
  }
  if (event.organizer && (event.organizer.email || '').toLowerCase() === target) {
    return {
      hide: false,
      skip: true,
      skipReason: 'organized by the target account — already lives on the target calendar',
      keepReason: null,
    };
  }
  if (event.eventType && event.eventType !== 'default' && !isBirthday(event)) {
    return {
      hide: false,
      skip: true,
      skipReason: `special event type "${event.eventType}" (out-of-office/fromGmail/etc.) — not migrated`,
      keepReason: null,
    };
  }
  return {
    hide: false,
    skip: false,
    skipReason: null,
    keepReason: filter.keepReason || null,
  };
}

function parseRawEvents(raw) {
  const masters = new Map();
  const singles = [];
  const exceptionsByMaster = new Map();

  for (const ev of raw) {
    if (ev.recurringEventId) {
      if (!exceptionsByMaster.has(ev.recurringEventId)) exceptionsByMaster.set(ev.recurringEventId, []);
      exceptionsByMaster.get(ev.recurringEventId).push(ev);
    } else if (ev.status === 'cancelled') {
      continue;
    } else if (ev.recurrence && ev.recurrence.length) {
      masters.set(ev.id, ev);
    } else {
      singles.push(ev);
    }
  }
  return { masters, singles, exceptionsByMaster };
}

async function planCalendar(sourceEmail, calendarId, targetEmail) {
  const raw = await google.listAllEvents(sourceEmail, calendarId);
  logger.info(`Plan: fetched ${raw.length} raw events`, { source: sourceEmail, calendarId });

  const { masters, singles, exceptionsByMaster } = parseRawEvents(raw);
  const events = [];
  const migratable = [];
  let hidden = 0;

  for (const ev of singles) {
    const d = decideEvent(ev, targetEmail);
    if (d.hide) {
      hidden += 1;
      continue;
    }
    events.push({
      ...baseEventInfo(ev),
      recurring: false,
      skip: d.skip,
      skipReason: d.skipReason,
      keepReason: d.keepReason,
    });
    if (!d.skip) migratable.push({ kind: 'single', source: ev });
  }

  for (const [id, ev] of masters) {
    const d = decideEvent(ev, targetEmail);
    const rawExceptions = exceptionsByMaster.get(id) || [];
    if (d.hide) {
      hidden += 1;
      exceptionsByMaster.delete(id);
      continue;
    }
    const exceptions = rawExceptions.map((ex) => ({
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
      skip: d.skip,
      skipReason: d.skipReason,
      keepReason: d.keepReason,
    });
    if (!d.skip) {
      migratable.push({
        kind: 'recurring',
        source: ev,
        exceptions: rawExceptions.map((ex) => ({
          source: ex,
          cancelled: ex.status === 'cancelled',
        })),
      });
    }
  }

  for (const list of exceptionsByMaster.values()) {
    for (const ex of list) {
      if (ex.status === 'cancelled') continue;
      const d = decideEvent(ex, targetEmail);
      if (d.hide) {
        hidden += 1;
        continue;
      }
      events.push({
        ...baseEventInfo(ex),
        recurring: false,
        orphanOfSeries: ex.recurringEventId,
        skip: true,
        skipReason: `instance of a recurring series (${ex.recurringEventId}) whose master is not in this calendar — review manually`,
        keepReason: null,
      });
    }
  }

  const startKey = (e) => (e.start && (e.start.dateTime || e.start.date)) || '9999';
  events.sort((a, b) => startKey(a).localeCompare(startKey(b)));

  const migrating = events.filter((e) => !e.skip);
  const counts = {
    total: events.length,
    toMigrate: migrating.length,
    skipped: events.filter((e) => e.skip).length,
    hidden,
    recurringSeries: events.filter((e) => e.recurring).length,
    modifiedInstances: events
      .filter((e) => e.recurring)
      .reduce((n, e) => n + e.exceptions.filter((x) => !x.cancelled).length, 0),
    cancelledInstances: events
      .filter((e) => e.recurring)
      .reduce((n, e) => n + e.exceptions.filter((x) => x.cancelled).length, 0),
    keepBirthday: migrating.filter((e) => e.keepReason === 'birthday').length,
    keepSchool: migrating.filter((e) => e.keepReason === 'school-related').length,
    keepFromAug2026: migrating.filter(
      (e) => e.keepReason && e.keepReason.includes('August 2026')
    ).length,
  };

  return { events, counts, migratable };
}

module.exports = {
  decideEvent,
  baseEventInfo,
  planCalendar,
};
