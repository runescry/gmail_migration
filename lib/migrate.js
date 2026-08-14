// Step 4: migrate filtered events from source calendars into the target account.
const google = require('./google');
const store = require('./store');
const logger = require('./logger');
const { planCalendar } = require('./calendar-plan');
const migrationState = require('./migration-state');
const { dedupeTarget, adoptOrDedupeExisting, loadTargetContext } = require('./dedupe-target');
const {
  shouldTransferInvite,
  transferInvite,
  repairInviteTransfers,
} = require('./invite-transfer');

function isBirthdayType(event) {
  return event.eventType === 'birthday';
}

function eventBodyFromSource(source, { recurringEventId, originalStartTime, cancelled } = {}) {
  const body = {};
  if (source.summary) body.summary = source.summary;
  if (source.description) body.description = source.description;
  if (source.location) body.location = source.location;
  if (source.start) body.start = { ...source.start };
  if (source.end) body.end = { ...source.end };
  if (source.colorId) body.colorId = source.colorId;
  if (source.visibility) body.visibility = source.visibility;
  if (source.reminders) body.reminders = source.reminders;
  if (isBirthdayType(source)) {
    body.eventType = 'birthday';
    body.transparency = 'transparent';
  } else if (source.eventType && source.eventType !== 'default') {
    body.eventType = source.eventType;
  }
  if (source.transparency && !isBirthdayType(source)) body.transparency = source.transparency;
  if (source.attendees && source.attendees.length) {
    body.attendees = source.attendees.map((a) => ({
      email: a.email,
      displayName: a.displayName,
      optional: a.optional,
      responseStatus: a.responseStatus,
    }));
  }
  if (recurringEventId) {
    body.recurringEventId = recurringEventId;
    body.originalStartTime = originalStartTime;
    if (cancelled) body.status = 'cancelled';
    else if (source.status === 'cancelled') body.status = 'cancelled';
  } else if (source.recurrence && source.recurrence.length) {
    body.recurrence = source.recurrence;
  }
  return body;
}

async function createOnTarget(targetEmail, targetCalendarId, body) {
  return google.createEvent(targetEmail, targetCalendarId, body, { sendUpdates: 'none' });
}

async function migrateOne(sourceEmail, calendarId, item, targetEmail, targetCalendarId, stats, ctx) {
  const sourceId = item.source.id;
  const existing = migrationState.getMapping(sourceEmail, calendarId, sourceId);
  if (existing) {
    stats.alreadyMigrated += 1;
    logger.info('Skipping already migrated event', {
      source: sourceEmail,
      sourceId,
      targetId: existing.targetEventId,
    });
    return;
  }

  if (item.kind === 'single' && shouldTransferInvite(item.source, sourceEmail, targetEmail)) {
    try {
      await transferInvite(sourceEmail, calendarId, item.source, targetEmail, stats);
      return;
    } catch (e) {
      if (e.status === 403 || e.status === 401) {
        throw new Error(
          `Cannot transfer invite for "${item.source.summary}" — need edit access on Zoe's invitation.`
        );
      }
      throw e;
    }
  }

  if (item.kind === 'single') {
    const adopted = await adoptOrDedupeExisting(
      sourceEmail,
      calendarId,
      item.source,
      targetEmail,
      targetCalendarId,
      ctx
    );
    if (adopted) {
      stats.adopted += 1;
      logger.info('Adopted existing target event (no duplicate created)', {
        source: sourceEmail,
        title: item.source.summary,
        sourceId,
        targetId: adopted,
      });
      return;
    }
    const body = eventBodyFromSource(item.source);
    const created = await createOnTarget(targetEmail, targetCalendarId, body);
    migrationState.recordMapping(sourceEmail, calendarId, sourceId, created.id, { action: 'created' });
    stats.created += 1;
    logger.info('Migrated single event', {
      source: sourceEmail,
      title: item.source.summary,
      sourceId,
      targetId: created.id,
    });
    return;
  }

  const adoptedMaster = await adoptOrDedupeExisting(
    sourceEmail,
    calendarId,
    item.source,
    targetEmail,
    targetCalendarId,
    ctx
  );
  let createdMasterId = adoptedMaster;
  if (adoptedMaster) {
    stats.adopted += 1;
    logger.info('Adopted existing recurring series on target', {
      source: sourceEmail,
      title: item.source.summary,
      sourceId,
      targetId: adoptedMaster,
    });
  } else {
    const masterBody = eventBodyFromSource(item.source);
    const createdMaster = await createOnTarget(targetEmail, targetCalendarId, masterBody);
    createdMasterId = createdMaster.id;
    migrationState.recordMapping(sourceEmail, calendarId, sourceId, createdMaster.id, { action: 'created' });
    stats.created += 1;
    logger.info('Migrated recurring series', {
      source: sourceEmail,
      title: item.source.summary,
      sourceId,
      targetId: createdMaster.id,
      exceptions: item.exceptions.length,
    });
  }

  for (const ex of item.exceptions) {
    const exSourceId = ex.source.id;
    const exExisting = migrationState.getMapping(sourceEmail, calendarId, exSourceId);
    if (exExisting) {
      stats.alreadyMigrated += 1;
      continue;
    }
    const exBody = eventBodyFromSource(ex.source, {
      recurringEventId: createdMasterId,
      originalStartTime: ex.source.originalStartTime,
      cancelled: ex.cancelled,
    });
    const createdEx = await createOnTarget(targetEmail, targetCalendarId, exBody);
    migrationState.recordMapping(sourceEmail, calendarId, exSourceId, createdEx.id, { action: 'created' });
    stats.exceptionsApplied += 1;
    logger.info('Applied series exception', {
      source: sourceEmail,
      title: ex.source.summary || '(cancelled instance)',
      sourceId: exSourceId,
      targetId: createdEx.id,
      cancelled: ex.cancelled,
    });
  }
}

async function migrateCalendar(sourceEmail, calendarId, targetEmail, targetCalendarId, ctx) {
  const { migratable, counts } = await planCalendar(sourceEmail, calendarId, targetEmail);
  const stats = {
    created: 0,
    adopted: 0,
    transferred: 0,
    exceptionsApplied: 0,
    alreadyMigrated: 0,
    planned: counts.toMigrate,
  };

  for (const item of migratable) {
    await migrateOne(sourceEmail, calendarId, item, targetEmail, targetCalendarId, stats, ctx);
  }
  return stats;
}

async function migrate(selections) {
  const target = store.getTarget();
  if (!target) throw new Error('Connect the target account first.');

  const targetCalendars = await google.listCalendars(target.email);
  const primary = targetCalendars.find((c) => c.primary) || targetCalendars[0];
  if (!primary) throw new Error(`No calendars found for target account ${target.email}.`);

  logger.info('Migration started', {
    target: target.email,
    targetCalendar: primary.summary || primary.id,
    selections,
  });

  const dedupe = await dedupeTarget(selections);
  const ctx = await loadTargetContext();

  const totals = {
    created: 0,
    adopted: 0,
    transferred: 0,
    exceptionsApplied: 0,
    alreadyMigrated: 0,
    planned: 0,
    duplicatesDeleted: dedupe.stats.deleted,
  };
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
      const stats = await migrateCalendar(sel.email, calendarId, target.email, primary.id, ctx);
      for (const k of Object.keys(totals)) {
        if (k !== 'duplicatesDeleted') totals[k] += stats[k] || 0;
      }
      calendars.push({
        calendarId,
        calendarSummary: (meta && (meta.summaryOverride || meta.summary)) || calendarId,
        stats,
      });
    }
    sources.push({ email: sel.email, calendars });
  }

  logger.info('Migration finished', { totals });
  return {
    target: target.email,
    targetCalendar: primary.summary || primary.id,
    dedupe,
    sources,
    totals,
  };
}

module.exports = { migrate, shouldTransferInvite, dedupeTarget, repairInviteTransfers };
