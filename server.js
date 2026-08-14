// One-time local Google Calendar migration tool.
// Zero dependencies — run with:  node server.js  (Node 18+)
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const google = require('./lib/google');
const store = require('./lib/store');
const logger = require('./lib/logger');
const { dryRun } = require('./lib/dryrun');

const PORT = process.env.PORT || 3000;
const PUBLIC_DIR = path.join(__dirname, 'public');

// Pending OAuth flows: state nonce -> { role, created }
const pendingAuth = new Map();

function json(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

function redirect(res, location) {
  res.writeHead(302, { Location: location });
  res.end();
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (c) => {
      data += c;
      if (data.length > 5 * 1024 * 1024) reject(new Error('Body too large'));
    });
    req.on('end', () => {
      try {
        resolve(data ? JSON.parse(data) : {});
      } catch (e) {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.ico': 'image/x-icon' };

function serveStatic(res, urlPath) {
  const rel = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
  const file = path.join(PUBLIC_DIR, path.normalize(rel));
  if (!file.startsWith(PUBLIC_DIR) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not found');
    return;
  }
  res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
  res.end(fs.readFileSync(file));
}

// ---------- OAuth flow (Step 1) ----------

function handleAuthStart(req, res, url) {
  const role = url.searchParams.get('role');
  if (role !== 'target' && role !== 'source') return json(res, 400, { error: 'role must be target or source' });
  const state = crypto.randomBytes(16).toString('hex');
  pendingAuth.set(state, { role, created: Date.now() });
  // Expire stale states after 10 minutes.
  for (const [s, v] of pendingAuth) if (Date.now() - v.created > 10 * 60 * 1000) pendingAuth.delete(s);
  logger.info(`OAuth flow started for role=${role}`);
  redirect(res, google.buildAuthUrl(state));
}

async function handleOAuthCallback(req, res, url) {
  const state = url.searchParams.get('state');
  const code = url.searchParams.get('code');
  const oauthError = url.searchParams.get('error');
  const pending = state && pendingAuth.get(state);
  pendingAuth.delete(state);

  const fail = (msg) => {
    logger.error(`OAuth callback failed: ${msg}`);
    redirect(res, '/?autherror=' + encodeURIComponent(msg));
  };

  if (oauthError) return fail(`Google returned: ${oauthError}`);
  if (!pending) return fail('Unknown or expired OAuth state — start the connection again.');
  if (!code) return fail('No authorization code returned.');

  try {
    const tokens = await google.exchangeCode(code);
    const email = google.emailFromIdToken(tokens.id_token);
    const { role } = pending;

    const existing = store.getAccount(email);
    if (role === 'target' && existing && existing.role === 'source') {
      return fail(`${email} is already connected as a SOURCE account. Disconnect it first.`);
    }
    if (role === 'source') {
      const target = store.getTarget();
      if (target && target.email === email) {
        return fail(`${email} is the TARGET account — it cannot also be a source.`);
      }
    }
    if (role === 'target') {
      const oldTarget = store.getTarget();
      if (oldTarget && oldTarget.email !== email) {
        store.removeAccount(oldTarget.email);
        logger.warn(`Replaced target account ${oldTarget.email} with ${email}`);
      }
    }

    store.saveAccount({
      email,
      role,
      access_token: tokens.access_token,
      refresh_token: tokens.refresh_token,
      expiry: Date.now() + ((tokens.expires_in || 3600) - 60) * 1000,
      connected_at: new Date().toISOString(),
    });
    logger.info(`Connected ${role} account: ${email}`);
    redirect(res, '/?connected=' + encodeURIComponent(email));
  } catch (e) {
    fail(e.message);
  }
}

// ---------- Routing ----------

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);
  try {
    if (req.method === 'GET' && url.pathname === '/auth/start') return handleAuthStart(req, res, url);
    if (req.method === 'GET' && url.pathname === '/oauth2callback') return await handleOAuthCallback(req, res, url);

    if (req.method === 'GET' && url.pathname === '/api/status') {
      const target = store.getTarget();
      return json(res, 200, {
        target: target ? { email: target.email, connected_at: target.connected_at } : null,
        sources: store.getSources().map((a) => ({ email: a.email, connected_at: a.connected_at })),
      });
    }

    if (req.method === 'POST' && url.pathname === '/api/disconnect') {
      const { email } = await readBody(req);
      store.removeAccount(email);
      logger.info(`Disconnected account: ${email}`);
      return json(res, 200, { ok: true });
    }

    // Step 2: list a source account's calendars.
    if (req.method === 'GET' && url.pathname === '/api/calendars') {
      const email = url.searchParams.get('email');
      const account = store.getAccount(email);
      if (!account) return json(res, 404, { error: `${email} is not connected` });
      const items = await google.listCalendars(email);
      return json(res, 200, {
        calendars: items.map((c) => ({
          id: c.id,
          summary: c.summaryOverride || c.summary,
          primary: !!c.primary,
          accessRole: c.accessRole,
          backgroundColor: c.backgroundColor || null,
          // Deleting source events later needs write access on the calendar.
          writable: c.accessRole === 'owner' || c.accessRole === 'writer',
        })),
      });
    }

    // Step 3: dry run (read-only).
    if (req.method === 'POST' && url.pathname === '/api/dryrun') {
      const { selections } = await readBody(req);
      if (!Array.isArray(selections) || !selections.length) {
        return json(res, 400, { error: 'Select at least one calendar first.' });
      }
      const report = await dryRun(selections);
      return json(res, 200, report);
    }

    // Steps 4–6: intentionally not implemented yet. Built after the dry-run
    // output (especially RRULE handling) is verified.
    if (
      req.method === 'POST' &&
      ['/api/migrate', '/api/verify', '/api/delete'].includes(url.pathname)
    ) {
      return json(res, 501, {
        error: 'Not implemented yet — migrate/verify/delete are built after Steps 1–3 are verified.',
      });
    }

    if (req.method === 'GET') return serveStatic(res, url.pathname);
    json(res, 404, { error: 'Not found' });
  } catch (e) {
    logger.error(`Request failed: ${req.method} ${url.pathname}: ${e.message}`);
    json(res, 500, { error: e.message });
  }
});

server.listen(PORT, '127.0.0.1', () => {
  try {
    google.loadCredentials();
  } catch (e) {
    console.error('\n⚠️  ' + e.message + '\n');
  }
  logger.info(`Migration tool running at http://localhost:${PORT}`);
  console.log(`\nOpen http://localhost:${PORT} in your browser.\n`);
});
