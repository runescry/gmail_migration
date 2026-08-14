// Per-sender job state with persistence for resume-after-restart.
const fs = require('fs');
const path = require('path');

const STATE_FILE = path.join(__dirname, '..', '..', 'unsubscribe-state.json');

function loadState() {
  if (!fs.existsSync(STATE_FILE)) return { jobs: {}, lastScan: null };
  try {
    return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
  } catch {
    return { jobs: {}, lastScan: null };
  }
}

function saveState(state) {
  fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
}

function jobId(email, senderKey) {
  return `${email}::${senderKey}`;
}

function getJob(email, senderKey) {
  const state = loadState();
  return state.jobs[jobId(email, senderKey)] || null;
}

function setJob(email, senderKey, job) {
  const state = loadState();
  state.jobs[jobId(email, senderKey)] = {
    ...job,
    email,
    senderKey,
    updatedAt: new Date().toISOString(),
  };
  saveState(state);
  return state.jobs[jobId(email, senderKey)];
}

function setLastScan(email, scanResult) {
  const state = loadState();
  state.lastScan = { email, at: new Date().toISOString(), senderCount: scanResult.senders.length };
  saveState(state);
}

function listJobs(email) {
  const state = loadState();
  return Object.values(state.jobs).filter((j) => j.email === email);
}

function getDashboard(email) {
  const jobs = listJobs(email);
  const counts = { pending: 0, success: 0, failed: 0, skipped_safelist: 0, manual_required: 0 };
  for (const j of jobs) {
    if (counts[j.status] !== undefined) counts[j.status]++;
  }
  return { jobs, counts, total: jobs.length };
}

function clearJobs(email) {
  const state = loadState();
  for (const [id, job] of Object.entries(state.jobs)) {
    if (job.email === email) delete state.jobs[id];
  }
  saveState(state);
}

// In-memory progress for an active unsubscribe batch (one per email).
const executeProgress = new Map();

function setExecuteProgress(email, update) {
  executeProgress.set(email, { ...executeProgress.get(email), ...update, updatedAt: Date.now() });
}

function getExecuteProgress(email) {
  return executeProgress.get(email) || null;
}

function clearExecuteProgress(email) {
  executeProgress.delete(email);
}

module.exports = {
  loadState,
  saveState,
  getJob,
  setJob,
  setLastScan,
  listJobs,
  getDashboard,
  clearJobs,
  setExecuteProgress,
  getExecuteProgress,
  clearExecuteProgress,
  STATE_FILE,
};
