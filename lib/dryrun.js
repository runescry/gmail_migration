// Step 3: dry run. Read-only — fetches everything that WOULD be migrated
// and builds a report. No writes happen here.
const store = require('./store');
const logger = require('./logger');
const { planCalendar } = require('./calendar-plan');

async function dryRunCalendar(sourceEmail, calendarId, targetEmail) {
  const { events, counts } = await planCalendar(sourceEmail, calendarId, targetEmail);
  return { events, counts };
}

// selections: [{ email, calendarIds: [...] }]
async function dryRun(selections) {
  const target = store.getTarget();
  if (!target) throw new Error('Connect the target account first — duplicate detection needs its email.');

  logger.info('Dry run started', { target: target.email, selections });

  const google = require('./google');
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

  const totals = {
    total: 0,
    toMigrate: 0,
    skipped: 0,
    hidden: 0,
    recurringSeries: 0,
    modifiedInstances: 0,
    cancelledInstances: 0,
    keepBirthday: 0,
    keepSchool: 0,
    keepFromAug2026: 0,
  };
  for (const s of sources)
    for (const c of s.calendars)
      for (const k of Object.keys(totals)) totals[k] += c.counts[k];

  logger.info('Dry run finished', { totals });
  return {
    target: target.email,
    filter: {
      cutoff: '2026-08-01',
      summary:
        'Keeps events on/after August 2026, plus school-related items and birthdays from 2026 onwards. Pre-2026 birthdays (including one-off parties) and older school items are hidden.',
    },
    sources,
    totals,
  };
}

module.exports = { dryRun };
