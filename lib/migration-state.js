// Tracks source -> target event IDs so re-runs skip already-migrated items.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const STATE_FILE = path.join(__dirname, '..', 'migration-state.json');
const VERIFY_TTL_MS = 60 * 60 * 1000;

function load() {
  if (!fs.existsSync(STATE_FILE)) return { migrated: {} };
  return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
}

function save(state) {
  fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
}

function mapKey(sourceEmail, calendarId, sourceEventId) {
  return `${sourceEmail}|${calendarId}|${sourceEventId}`;
}

function getMapping(sourceEmail, calendarId, sourceEventId) {
  const state = load();
  return state.migrated[mapKey(sourceEmail, calendarId, sourceEventId)] || null;
}

function inferAction(sourceEventId, targetEventId, action) {
  if (action) return action;
  return sourceEventId === targetEventId ? 'transferred' : 'created';
}

function recordMapping(sourceEmail, calendarId, sourceEventId, targetEventId, meta = {}) {
  const state = load();
  const entry = {
    targetEventId,
    migratedAt: new Date().toISOString(),
    action: inferAction(sourceEventId, targetEventId, meta.action),
  };
  if (meta.iCalUID) entry.iCalUID = meta.iCalUID;
  state.migrated[mapKey(sourceEmail, calendarId, sourceEventId)] = entry;
  save(state);
}

function listMappingsForSelections(selections) {
  const state = load();
  const results = [];
  for (const sel of selections) {
    for (const calendarId of sel.calendarIds) {
      const prefix = `${sel.email}|${calendarId}|`;
      for (const [key, val] of Object.entries(state.migrated || {})) {
        if (!key.startsWith(prefix)) continue;
        results.push({
          sourceEmail: sel.email,
          calendarId,
          sourceEventId: key.slice(prefix.length),
          targetEventId: val.targetEventId,
          migratedAt: val.migratedAt,
          action: inferAction(key.slice(prefix.length), val.targetEventId, val.action),
          iCalUID: val.iCalUID || null,
        });
      }
    }
  }
  return results;
}

function selectionKey(selections) {
  return selections
    .map((s) => `${s.email}:${[...s.calendarIds].sort().join(',')}`)
    .sort()
    .join('|');
}

function saveVerifyPass(selections) {
  const state = load();
  const token = crypto.randomBytes(16).toString('hex');
  state.verifyPass = {
    token,
    selections: selectionKey(selections),
    at: new Date().toISOString(),
    expires: Date.now() + VERIFY_TTL_MS,
  };
  save(state);
  return token;
}

function consumeVerifyPass(token, selections) {
  const state = load();
  const pass = state.verifyPass;
  if (!pass || pass.token !== token) return false;
  if (Date.now() > pass.expires) return false;
  if (pass.selections !== selectionKey(selections)) return false;
  delete state.verifyPass;
  save(state);
  return true;
}

function removeMapping(sourceEmail, calendarId, sourceEventId) {
  const state = load();
  delete state.migrated[mapKey(sourceEmail, calendarId, sourceEventId)];
  save(state);
}

function countMappings() {
  return Object.keys(load().migrated || {}).length;
}

module.exports = {
  getMapping,
  recordMapping,
  listMappingsForSelections,
  saveVerifyPass,
  consumeVerifyPass,
  removeMapping,
  countMappings,
  STATE_FILE,
};
