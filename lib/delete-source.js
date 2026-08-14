// Step 6: delete migrated events from source calendars after clean verification.
const google = require('./google');
const store = require('./store');
const logger = require('./logger');
const migrationState = require('./migration-state');

const CONFIRM_PHRASE = 'DELETE FROM SOURCE';

async function deleteFromSource(selections, confirmationPhrase, verifyToken) {
  if (confirmationPhrase !== CONFIRM_PHRASE) {
    throw new Error(`Confirmation phrase must be exactly: ${CONFIRM_PHRASE}`);
  }
  if (!migrationState.consumeVerifyPass(verifyToken, selections)) {
    throw new Error('Verification expired or invalid — run Step 5 again and pass clean before deleting.');
  }

  const mappings = migrationState.listMappingsForSelections(selections);
  if (!mappings.length) {
    throw new Error('No migrated events found for the selected calendars.');
  }

  logger.info('Source deletion started', { count: mappings.length });

  const stats = { deleted: 0, skippedTransferred: 0, skippedReadOnly: 0, notFound: 0, errors: 0 };
  const details = [];

  for (const sel of selections) {
    const calendarList = await google.listCalendars(sel.email);
    for (const calendarId of sel.calendarIds) {
      const meta = calendarList.find((c) => c.id === calendarId);
      const writable = meta && (meta.accessRole === 'owner' || meta.accessRole === 'writer');
      const calMappings = mappings.filter(
        (m) => m.sourceEmail === sel.email && m.calendarId === calendarId
      );

      for (const m of calMappings) {
        if (m.action === 'transferred') {
          stats.skippedTransferred += 1;
          details.push({
            title: m.sourceEventId,
            action: m.action,
            result: 'skipped — invite already transferred (source removed from attendees)',
          });
          continue;
        }
        if (!writable) {
          stats.skippedReadOnly += 1;
          details.push({
            title: m.sourceEventId,
            action: m.action,
            result: 'skipped — calendar is read-only',
          });
          continue;
        }
        try {
          const source = await google.getEvent(m.sourceEmail, m.calendarId, m.sourceEventId);
          await google.deleteEvent(m.sourceEmail, m.calendarId, m.sourceEventId);
          migrationState.removeMapping(m.sourceEmail, m.calendarId, m.sourceEventId);
          stats.deleted += 1;
          details.push({
            title: source.summary || m.sourceEventId,
            action: m.action,
            result: 'deleted from source',
          });
          logger.info('Deleted source event', {
            source: m.sourceEmail,
            title: source.summary,
            sourceId: m.sourceEventId,
          });
        } catch (e) {
          if (e.status === 404 || e.status === 410) {
            migrationState.removeMapping(m.sourceEmail, m.calendarId, m.sourceEventId);
            stats.notFound += 1;
            details.push({
              title: m.sourceEventId,
              action: m.action,
              result: 'already gone on source',
            });
          } else {
            stats.errors += 1;
            details.push({
              title: m.sourceEventId,
              action: m.action,
              result: `error: ${e.message}`,
            });
            logger.error('Failed to delete source event', {
              source: m.sourceEmail,
              sourceId: m.sourceEventId,
              error: e.message,
            });
          }
        }
      }
    }
  }

  logger.info('Source deletion finished', { stats });
  return {
    confirmPhrase: CONFIRM_PHRASE,
    stats,
    details,
    success: stats.errors === 0,
  };
}

module.exports = { deleteFromSource, CONFIRM_PHRASE };
