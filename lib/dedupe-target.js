// Find and remove duplicate copies on the target calendar.
const google = require('./google');
const store = require('./store');
const logger = require('./logger');
const migrationState = require('./migration-state');
const { planCalendar } = require('./calendar-plan');
const { eventFingerprint } = require('./event-fingerprint');

function pickKeeper(candidates, mappedTargetIds) {
  const mapped = candidates.find((e) => mappedTargetIds.has(e.id));
  if (mapped) return mapped;
  return candidates
    .slice()
    .sort((a, b) => (a.created || '').localeCompare(b.created || ''))[0];
}

function indexTargetEvents(events) {
  const byFp = new Map();
  for (const e of events) {
    if (e.status === 'cancelled' && !e.recurrence) continue;
    const fp = eventFingerprint(e);
    if (!byFp.has(fp)) byFp.set(fp, []);
    byFp.get(fp).push(e);
  }
  return byFp;
}

function mappedTargetIds(selections) {
  const ids = new Set();
  for (const m of migrationState.listMappingsForSelections(selections)) {
    ids.add(m.targetEventId);
  }
  return ids;
}

async function loadTargetContext() {
  const target = store.getTarget();
  if (!target) throw new Error('Connect the target account first.');
  const targetCalendars = await google.listCalendars(target.email);
  const primary = targetCalendars.find((c) => c.primary) || targetCalendars[0];
  if (!primary) throw new Error(`No calendars found for target account ${target.email}.`);
  const events = await google.listAllEvents(target.email, primary.id);
  return {
    targetEmail: target.email,
    targetCalendarId: primary.id,
    targetCalendarSummary: primary.summary || primary.id,
    events,
    byFingerprint: indexTargetEvents(events),
  };
}

async function deleteTargetEvent(targetEmail, targetCalendarId, event, stats, reason) {
  try {
    await google.deleteEvent(targetEmail, targetCalendarId, event.id);
    stats.deleted += 1;
    stats.details.push({
      title: event.summary || event.id,
      eventId: event.id,
      result: `deleted duplicate (${reason})`,
    });
    logger.info('Deleted duplicate on target', {
      title: event.summary,
      eventId: event.id,
      reason,
    });
  } catch (e) {
    if (e.status === 404 || e.status === 410) {
      stats.alreadyGone += 1;
      return;
    }
    stats.errors += 1;
    stats.details.push({
      title: event.summary || event.id,
      eventId: event.id,
      result: `error: ${e.message}`,
    });
    logger.error('Failed to delete duplicate on target', {
      eventId: event.id,
      error: e.message,
    });
  }
}

// Remove extra copies on target for fingerprints expected from the migration plan.
async function dedupeTarget(selections) {
  const ctx = await loadTargetContext();
  const canonicalIds = mappedTargetIds(selections);
  const expectedFingerprints = new Set();

  for (const sel of selections) {
    for (const calendarId of sel.calendarIds) {
      const { migratable } = await planCalendar(sel.email, calendarId, ctx.targetEmail);
      for (const item of migratable) {
        expectedFingerprints.add(eventFingerprint(item.source));
        for (const ex of item.exceptions || []) {
          expectedFingerprints.add(eventFingerprint(ex.source));
        }
      }
    }
  }

  const stats = {
    duplicateGroups: 0,
    deleted: 0,
    adopted: 0,
    alreadyGone: 0,
    errors: 0,
    details: [],
  };

  logger.info('Target dedupe started', {
    target: ctx.targetEmail,
    expectedFingerprints: expectedFingerprints.size,
  });

  for (const fp of expectedFingerprints) {
    const group = ctx.byFingerprint.get(fp) || [];
    if (group.length <= 1) continue;

    stats.duplicateGroups += 1;
    const keeper = pickKeeper(group, canonicalIds);
    const extras = group.filter((e) => e.id !== keeper.id);

    for (const extra of extras) {
      await deleteTargetEvent(
        ctx.targetEmail,
        ctx.targetCalendarId,
        extra,
        stats,
        `kept ${keeper.id}`
      );
      ctx.byFingerprint.set(
        fp,
        (ctx.byFingerprint.get(fp) || []).filter((e) => e.id !== extra.id)
      );
    }
  }

  // Second pass: for each recorded migration, ensure only one target copy exists.
  for (const m of migrationState.listMappingsForSelections(selections)) {
    if (m.action === 'transferred') continue;
    let source;
    try {
      source = await google.getEvent(m.sourceEmail, m.calendarId, m.sourceEventId);
    } catch (e) {
      if (e.status === 404 || e.status === 410) continue;
      throw e;
    }
    const fp = eventFingerprint(source);
    const group = (ctx.byFingerprint.get(fp) || []).filter((e) => e.status !== 'cancelled' || e.recurrence);
    if (group.length <= 1) continue;

    const keeper = group.find((e) => e.id === m.targetEventId) || pickKeeper(group, canonicalIds);
    const extras = group.filter((e) => e.id !== keeper.id);
    if (!extras.length) continue;

    stats.duplicateGroups += 1;
    for (const extra of extras) {
      await deleteTargetEvent(
        ctx.targetEmail,
        ctx.targetCalendarId,
        extra,
        stats,
        `mapped keeper ${keeper.id}`
      );
      ctx.byFingerprint.set(
        fp,
        (ctx.byFingerprint.get(fp) || []).filter((e) => e.id !== extra.id)
      );
    }
    if (keeper.id !== m.targetEventId) {
      migrationState.recordMapping(m.sourceEmail, m.calendarId, m.sourceEventId, keeper.id, {
        action: 'created',
      });
    }
  }

  logger.info('Target dedupe finished', { stats: { ...stats, details: stats.details.length } });
  return {
    target: ctx.targetEmail,
    targetCalendar: ctx.targetCalendarSummary,
    stats,
  };
}

// Before creating, reuse an existing target event if it already matches the source.
async function adoptOrDedupeExisting(sourceEmail, calendarId, source, targetEmail, targetCalendarId, ctx) {
  const fp = eventFingerprint(source);
  const group = (ctx.byFingerprint.get(fp) || []).filter(
    (e) => e.status !== 'cancelled' || e.recurrence
  );
  if (!group.length) return null;

  const canonicalIds = new Set(
    migrationState.listMappingsForSelections([{ email: sourceEmail, calendarIds: [calendarId] }]).map(
      (m) => m.targetEventId
    )
  );
  const keeper = pickKeeper(group, canonicalIds);
  const extras = group.filter((e) => e.id !== keeper.id);

  for (const extra of extras) {
    await google.deleteEvent(targetEmail, targetCalendarId, extra.id).catch((e) => {
      if (e.status !== 404 && e.status !== 410) throw e;
    });
    ctx.byFingerprint.set(
      fp,
      (ctx.byFingerprint.get(fp) || []).filter((e) => e.id !== extra.id)
    );
    logger.info('Removed duplicate before adopt', { title: source.summary, deletedId: extra.id });
  }

  migrationState.recordMapping(sourceEmail, calendarId, source.id, keeper.id, { action: 'created' });
  return keeper.id;
}

module.exports = { dedupeTarget, adoptOrDedupeExisting, loadTargetContext };
