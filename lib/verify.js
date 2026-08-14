// Step 5: verify migrated events match source (or invite transfer succeeded).
const google = require('./google');
const store = require('./store');
const logger = require('./logger');
const migrationState = require('./migration-state');
const { dedupeTarget } = require('./dedupe-target');
const { targetIsAttendee, sourceHasActiveCalendarCopy } = require('./invite-transfer');

function startKey(event) {
  const s = event && event.start;
  if (!s) return '';
  return s.date || s.dateTime || '';
}

function endKey(event) {
  const e = event && event.end;
  if (!e) return '';
  return e.date || e.dateTime || '';
}

function normalizeRecurrence(recurrence) {
  if (!recurrence || !recurrence.length) return '';
  return recurrence
    .slice()
    .map((l) => l.trim())
    .sort()
    .join('|');
}

function attendeeHas(event, email) {
  const want = email.toLowerCase();
  return (event.attendees || []).some((a) => (a.email || '').toLowerCase() === want);
}

function compareCreatedEvents(source, target) {
  const issues = [];
  if ((source.summary || '') !== (target.summary || '')) {
    issues.push(`title: "${source.summary || ''}" vs "${target.summary || ''}"`);
  }
  if (startKey(source) !== startKey(target)) {
    issues.push(`start: ${startKey(source)} vs ${startKey(target)}`);
  }
  if (endKey(source) !== endKey(target)) {
    issues.push(`end: ${endKey(source)} vs ${endKey(target)}`);
  }
  const srcRec = normalizeRecurrence(source.recurrence);
  const tgtRec = normalizeRecurrence(target.recurrence);
  if (srcRec !== tgtRec) {
    issues.push(`recurrence differs`);
  }
  return issues;
}

function verifyTransferred(event, sourceEmail, targetEmail) {
  const issues = [];
  if (!targetIsAttendee(event, targetEmail)) {
    issues.push(`target ${targetEmail} not on invite`);
  }
  if (sourceHasActiveCalendarCopy(event, sourceEmail)) {
    issues.push(`source ${sourceEmail} still has an active copy on their calendar — use Repair invite transfers in Step 5`);
  }
  return issues;
}

async function verifyTransferredMapping(m, targetEmail, targetCalendarId) {
  const issues = [];
  let title = m.sourceEventId;
  try {
    const event = await google.getEvent(m.sourceEmail, m.calendarId, m.sourceEventId);
    title = event.summary || title;
    issues.push(...verifyTransferred(event, m.sourceEmail, targetEmail));
    return { title, issues };
  } catch (e) {
    if (e.status !== 404 && e.status !== 410) throw e;
  }

  const iCalUID = m.iCalUID;
  if (!iCalUID) {
    issues.push('source copy gone but iCalUID missing — run Repair invite transfers');
    return { title, issues };
  }

  const targetEvents = await google.listAllEvents(targetEmail, targetCalendarId);
  const onTarget = targetEvents.find(
    (ev) => ev.iCalUID === iCalUID && targetIsAttendee(ev, targetEmail)
  );
  if (!onTarget) {
    issues.push(`target ${targetEmail} does not have this invite on their calendar`);
  } else {
    title = onTarget.summary || title;
  }
  return { title, issues };
}

async function verify(selections) {
  const target = store.getTarget();
  if (!target) throw new Error('Connect the target account first.');

  const targetCalendars = await google.listCalendars(target.email);
  const primary = targetCalendars.find((c) => c.primary) || targetCalendars[0];
  if (!primary) throw new Error(`No calendars found for target account ${target.email}.`);

  const mappings = migrationState.listMappingsForSelections(selections);
  if (!mappings.length) {
    throw new Error('No migrated events found for the selected calendars. Run migration first.');
  }

  const dedupe = await dedupeTarget(selections);

  logger.info('Verification started', { target: target.email, count: mappings.length });

  const checks = [];
  let passed = 0;
  let failed = 0;

  for (const m of mappings) {
    const titleGuess = m.sourceEventId;
    try {
      let issues = [];
      let title = titleGuess;

      if (m.action === 'transferred') {
        const r = await verifyTransferredMapping(m, target.email, primary.id);
        title = r.title;
        issues = r.issues;
      } else {
        const source = await google.getEvent(m.sourceEmail, m.calendarId, m.sourceEventId);
        title = source.summary || titleGuess;
        const targetEvent = await google.getEvent(target.email, primary.id, m.targetEventId);
        issues = compareCreatedEvents(source, targetEvent);
      }

      const ok = issues.length === 0;
      if (ok) passed += 1;
      else failed += 1;
      checks.push({
        title,
        action: m.action,
        sourceEmail: m.sourceEmail,
        ok,
        issues,
      });
    } catch (e) {
      failed += 1;
      checks.push({
        title: titleGuess,
        action: m.action,
        sourceEmail: m.sourceEmail,
        ok: false,
        issues: [e.message],
      });
    }
  }

  const clean = failed === 0;
  const result = {
    target: target.email,
    targetCalendar: primary.summary || primary.id,
    dedupe,
    total: checks.length,
    passed,
    failed,
    clean,
    checks,
  };

  if (clean) {
    result.verifyToken = migrationState.saveVerifyPass(selections);
    logger.info('Verification passed clean', { total: checks.length });
  } else {
    logger.warn('Verification found mismatches', { passed, failed });
  }

  return result;
}

module.exports = { verify };
