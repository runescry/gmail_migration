// Local, gitignored token storage: one JSON file per connected account
// under tokens/. Only lives for the duration of the migration.
const fs = require('fs');
const path = require('path');

const TOKENS_DIR = path.join(__dirname, '..', 'tokens');

function ensureDir() {
  fs.mkdirSync(TOKENS_DIR, { recursive: true });
}

function fileFor(email) {
  // Emails are safe-ish filenames apart from path separators; be strict anyway.
  return path.join(TOKENS_DIR, email.replace(/[^a-zA-Z0-9@._+-]/g, '_') + '.json');
}

function listAccounts() {
  ensureDir();
  return fs
    .readdirSync(TOKENS_DIR)
    .filter((f) => f.endsWith('.json'))
    .map((f) => JSON.parse(fs.readFileSync(path.join(TOKENS_DIR, f), 'utf8')));
}

function getAccount(email) {
  const file = fileFor(email);
  if (!fs.existsSync(file)) return null;
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function saveAccount(account) {
  ensureDir();
  fs.writeFileSync(fileFor(account.email), JSON.stringify(account, null, 2));
}

function removeAccount(email) {
  const file = fileFor(email);
  if (fs.existsSync(file)) fs.unlinkSync(file);
}

function getTarget() {
  return listAccounts().find((a) => a.role === 'target') || null;
}

function getSources() {
  return listAccounts().filter((a) => a.role === 'source');
}

function getGmailAccounts() {
  return listAccounts().filter((a) => a.role === 'gmail' || a.gmail_scopes_granted);
}

module.exports = {
  listAccounts,
  getAccount,
  saveAccount,
  removeAccount,
  getTarget,
  getSources,
  getGmailAccounts,
  TOKENS_DIR,
};
