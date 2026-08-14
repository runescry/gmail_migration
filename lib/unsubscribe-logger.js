// Append-only audit log for the bulk-unsubscribe workflow.
const fs = require('fs');
const path = require('path');

const LOG_FILE = path.join(__dirname, '..', 'unsubscribe-audit.log');

function log(level, message, data) {
  const line =
    `[${new Date().toISOString()}] ${level.toUpperCase()} ${message}` +
    (data !== undefined ? ` ${JSON.stringify(data)}` : '');
  fs.appendFileSync(LOG_FILE, line + '\n');
  console.log(line);
}

module.exports = {
  info: (msg, data) => log('info', msg, data),
  warn: (msg, data) => log('warn', msg, data),
  error: (msg, data) => log('error', msg, data),
  LOG_FILE,
};
