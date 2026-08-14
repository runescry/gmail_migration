// Transfer Zoe-organized invites: add target, remove source calendar copy.
const google = require('./google');
const logger = require('./logger');
const migrationState = require('./migration-state');

const ZOE_ORGANIZER_EMAILS = new Set(['zoekbowles@gmail.com']);

function isZoeOrganizer(event) {
  const org = ((event.organizer && event.organizer.email) || '').toLowerCase();
  return ZOE_ORGANIZER_EMAILS.has(org) || /\bzoe\b/i.test(org);
}

function sourceIsAttendee(event, sourceEmail) {
  const src = sourceEmail.toLowerCase();
  return (event.attendees || []).some((a) => (a.email || '').toLowerCase() === src);
}

// Source still shows on the organizer's attendee list after decline/delete — only
// treat as active if their calendar copy is not cancelled/declined.
function sourceHasActiveCalendarCopy(event, sourceEmail) {
  if (!event || event.status === 'cancelled') return false;
  const src = sourceEmail.toLowerCase();
  const row = (event.attendees || []).find((a) => (a.email || '').toLowerCase() === src);
  if (!row) return false;
  if (row.self && row.responseStatus === 'declined') return false;
  return true;
}

function targetIsAttendee(event, targetEmail) {
  const tgt = targetEmail.toLowerCase();
  return (event.attendees || []).some((a) => (a.email || '').toLowerCase() === tgt);
}

function shouldTransferInvite(source, sourceEmail, targetEmail) {
  if (!isZoeOrganizer(source)) return false;
  if (!sourceIsAttendee(source, sourceEmail)) return false;
  if (targetIsAttendee(source, targetEmail)) return false;
  const org = ((source.organizer && source.organizer.email) || '').toLowerCase();
  if (org === sourceEmail.toLowerCase()) return false;
  return source.guestsCanModify !== false;
}

function buildTransferredAttendees(source, sourceEmail, targetEmail) {
  const src = sourceEmail.toLowerCase();
  const tgt = targetEmail.toLowerCase();
  const attendees = (source.attendees || []).filter((a) => (a.email || '').toLowerCase() !== src);
  if (!attendees.some((a) => (a.email || '').toLowerCase() === tgt)) {
    attendees.push({ email: targetEmail, responseStatus: 'needsAction' });
  }
  return attendees.map((a) => ({
    email: a.email,
    displayName: a.displayName,
    optional: a.optional,
    responseStatus: a.responseStatus,
  }));
}

// Guests cannot remove themselves via attendee PATCH — add target, then delete source copy.
async function completeInviteTransfer(sourceEmail, calendarId, event, targetEmail) {
  let current = event;
  if (!targetIsAttendee(current, targetEmail)) {
    const attendees = buildTransferredAttendees(current, sourceEmail, targetEmail);
    current = await google.updateEvent(
      sourceEmail,
      calendarId,
      current.id,
      { attendees },
      { sendUpdates: 'none' }
    );
    logger.info('Added target to invite', {
      source: sourceEmail,
      target: targetEmail,
      title: current.summary,
    });
  }

  await google.deleteEvent(sourceEmail, calendarId, current.id, { sendUpdates: 'none' });
  logger.info('Removed source calendar copy of invite', {
    source: sourceEmail,
    title: current.summary,
    iCalUID: current.iCalUID,
  });

  return {
    iCalUID: current.iCalUID,
    title: current.summary,
  };
}

async function transferInvite(sourceEmail, calendarId, source, targetEmail, stats) {
  const meta = await completeInviteTransfer(sourceEmail, calendarId, source, targetEmail);
  migrationState.recordMapping(sourceEmail, calendarId, source.id, source.id, {
    action: 'transferred',
    iCalUID: meta.iCalUID,
  });
  stats.transferred += 1;
}

async function repairInviteTransfers(selections) {
  const target = require('./store').getTarget();
  if (!target) throw new Error('Connect the target account first.');

  const mappings = migrationState
    .listMappingsForSelections(selections)
    .filter((m) => m.action === 'transferred');

  const stats = { repaired: 0, skipped: 0, errors: 0, details: [] };

  for (const m of mappings) {
    try {
      let event;
      try {
        event = await google.getEvent(m.sourceEmail, m.calendarId, m.sourceEventId);
      } catch (e) {
        if (e.status === 404 || e.status === 410) {
          stats.skipped += 1;
          stats.details.push({
            title: m.sourceEventId,
            result: 'already removed from source calendar',
          });
          continue;
        }
        throw e;
      }

      if (!sourceHasActiveCalendarCopy(event, m.sourceEmail) && targetIsAttendee(event, target.email)) {
        stats.skipped += 1;
        stats.details.push({
          title: event.summary,
          result: 'already transferred',
        });
        continue;
      }

      const meta = await completeInviteTransfer(
        m.sourceEmail,
        m.calendarId,
        event,
        target.email
      );
      migrationState.recordMapping(m.sourceEmail, m.calendarId, m.sourceEventId, m.sourceEventId, {
        action: 'transferred',
        iCalUID: meta.iCalUID,
      });
      stats.repaired += 1;
      stats.details.push({ title: meta.title, result: 'repaired — target added, source copy deleted' });
    } catch (e) {
      stats.errors += 1;
      stats.details.push({ title: m.sourceEventId, result: `error: ${e.message}` });
      logger.error('Failed to repair invite transfer', {
        source: m.sourceEmail,
        sourceId: m.sourceEventId,
        error: e.message,
      });
    }
  }

  return stats;
}

module.exports = {
  isZoeOrganizer,
  shouldTransferInvite,
  transferInvite,
  completeInviteTransfer,
  repairInviteTransfers,
  targetIsAttendee,
  sourceIsAttendee,
  sourceHasActiveCalendarCopy,
};
