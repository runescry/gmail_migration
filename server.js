// Local Google Calendar migration + Gmail bulk-unsubscribe tool.
// Run with: node server.js  (Node 18+)
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const google = require('./lib/google');
const store = require('./lib/store');
const logger = require('./lib/logger');
const { dryRun } = require('./lib/dryrun');
const { migrate, dedupeTarget, repairInviteTransfers } = require('./lib/migrate');
const { verify } = require('./lib/verify');
const { deleteFromSource } = require('./lib/delete-source');
const migrationState = require('./lib/migration-state');
const { scanSenders, verifySender, getProgress } = require('./lib/unsubscribe/sender-scan');
const { executeBatch, deleteBatch, blockSender } = require('./lib/unsubscribe/unsubscribe-execute');
const safelist = require('./lib/unsubscribe/safelist');
const jobs = require('./lib/unsubscribe/job-queue');

const PORT = process.env.PORT || 3000;
const PUBLIC_DIR = path.join(__dirname, 'public');

// Pending OAuth flows: state nonce -> { type, role?, created }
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

function expirePendingAuth() {
  for (const [s, v] of pendingAuth) if (Date.now() - v.created > 10 * 60 * 1000) pendingAuth.delete(s);
}

// ---------- Calendar OAuth ----------

function handleAuthStart(req, res, url) {
  const role = url.searchParams.get('role');
  if (role !== 'target' && role !== 'source') return json(res, 400, { error: 'role must be target or source' });
  const state = crypto.randomBytes(16).toString('hex');
  pendingAuth.set(state, { type: 'calendar', role, created: Date.now() });
  expirePendingAuth();
  logger.info(`OAuth flow started for role=${role}`);
  redirect(res, google.buildAuthUrl(state));
}

function handleGmailAuthStart(req, res) {
  const state = crypto.randomBytes(16).toString('hex');
  pendingAuth.set(state, { type: 'gmail', created: Date.now() });
  expirePendingAuth();
  logger.info('Gmail OAuth flow started');
  redirect(res, google.buildGmailAuthUrl(state));
}

async function handleOAuthCallback(req, res, url) {
  const state = url.searchParams.get('state');
  const code = url.searchParams.get('code');
  const oauthError = url.searchParams.get('error');
  const pending = state && pendingAuth.get(state);
  pendingAuth.delete(state);

  const isGmail = pending && pending.type === 'gmail';
  const fail = (msg) => {
    logger.error(`OAuth callback failed: ${msg}`);
    redirect(res, '/?autherror=' + encodeURIComponent(msg) + (isGmail ? '&tab=unsubscribe' : ''));
  };

  if (oauthError) return fail(`Google returned: ${oauthError}`);
  if (!pending) return fail('Unknown or expired OAuth state — start the connection again.');
  if (!code) return fail('No authorization code returned.');

  try {
    const tokens = await google.exchangeCode(code);
    const email = google.emailFromIdToken(tokens.id_token);

    if (pending.type === 'gmail') {
      const existing = store.getAccount(email);
      store.saveAccount({
        email,
        role: existing?.role || 'gmail',
        access_token: tokens.access_token,
        refresh_token: tokens.refresh_token,
        expiry: Date.now() + ((tokens.expires_in || 3600) - 60) * 1000,
        gmail_scopes_granted: true,
        calendar_scopes_granted: existing?.calendar_scopes_granted || false,
        connected_at: existing?.connected_at || new Date().toISOString(),
      });
      logger.info(`Connected Gmail account: ${email}`);
      redirect(res, '/?tab=unsubscribe&connected=' + encodeURIComponent(email));
      return;
    }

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
      calendar_scopes_granted: true,
      gmail_scopes_granted: existing?.gmail_scopes_granted || false,
      connected_at: existing?.connected_at || new Date().toISOString(),
    });
    logger.info(`Connected ${role} account: ${email}`);
    redirect(res, '/?connected=' + encodeURIComponent(email));
  } catch (e) {
    fail(e.message);
  }
}

function requireGmailAccount(email) {
  const account = store.getAccount(email);
  if (!account) throw new Error(`${email} is not connected`);
  if (!account.gmail_scopes_granted && account.role !== 'gmail') {
    throw new Error(`${email} has not granted Gmail access`);
  }
  return account;
}

// ---------- Routing ----------

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);
  try {
    if (req.method === 'GET' && url.pathname === '/auth/start') return handleAuthStart(req, res, url);
    if (req.method === 'GET' && url.pathname === '/auth/gmail/start') return handleGmailAuthStart(req, res);
    if (req.method === 'GET' && url.pathname === '/oauth2callback') return await handleOAuthCallback(req, res, url);

    if (req.method === 'GET' && url.pathname === '/api/status') {
      const target = store.getTarget();
      return json(res, 200, {
        target: target ? { email: target.email, connected_at: target.connected_at } : null,
        sources: store.getSources().map((a) => ({ email: a.email, connected_at: a.connected_at })),
        migratedCount: migrationState.countMappings(),
      });
    }

    if (req.method === 'GET' && url.pathname === '/api/gmail/status') {
      return json(res, 200, {
        accounts: store.getGmailAccounts().map((a) => ({
          email: a.email,
          connected_at: a.connected_at,
        })),
      });
    }

    if (req.method === 'POST' && url.pathname === '/api/disconnect') {
      const { email } = await readBody(req);
      store.removeAccount(email);
      logger.info(`Disconnected account: ${email}`);
      return json(res, 200, { ok: true });
    }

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
          writable: c.accessRole === 'owner' || c.accessRole === 'writer',
        })),
      });
    }

    if (req.method === 'POST' && url.pathname === '/api/dryrun') {
      const { selections } = await readBody(req);
      if (!Array.isArray(selections) || !selections.length) {
        return json(res, 400, { error: 'Select at least one calendar first.' });
      }
      const report = await dryRun(selections);
      return json(res, 200, report);
    }

    if (req.method === 'POST' && url.pathname === '/api/dedupe-target') {
      const { selections } = await readBody(req);
      if (!Array.isArray(selections) || !selections.length) {
        return json(res, 400, { error: 'Select at least one calendar first.' });
      }
      const result = await dedupeTarget(selections);
      return json(res, 200, result);
    }

    if (req.method === 'POST' && url.pathname === '/api/migrate') {
      const { selections } = await readBody(req);
      if (!Array.isArray(selections) || !selections.length) {
        return json(res, 400, { error: 'Select at least one calendar first.' });
      }
      const result = await migrate(selections);
      return json(res, 200, result);
    }

    if (req.method === 'POST' && url.pathname === '/api/repair-transfers') {
      const { selections } = await readBody(req);
      if (!Array.isArray(selections) || !selections.length) {
        return json(res, 400, { error: 'Select at least one calendar first.' });
      }
      const result = await repairInviteTransfers(selections);
      return json(res, 200, result);
    }

    if (req.method === 'POST' && url.pathname === '/api/verify') {
      const { selections } = await readBody(req);
      if (!Array.isArray(selections) || !selections.length) {
        return json(res, 400, { error: 'Select at least one calendar first.' });
      }
      const result = await verify(selections);
      return json(res, 200, result);
    }

    if (req.method === 'POST' && url.pathname === '/api/delete') {
      const { selections, confirmationPhrase, verifyToken } = await readBody(req);
      if (!Array.isArray(selections) || !selections.length) {
        return json(res, 400, { error: 'Select at least one calendar first.' });
      }
      const result = await deleteFromSource(selections, confirmationPhrase, verifyToken);
      return json(res, 200, result);
    }

    // ---------- Unsubscribe API ----------

    if (req.method === 'POST' && url.pathname === '/api/unsubscribe/scan') {
      const { email, groupBy, maxMessages, query } = await readBody(req);
      if (!email) return json(res, 400, { error: 'email is required' });
      requireGmailAccount(email);
      const report = await scanSenders(email, { groupBy, maxMessages, query });
      jobs.setLastScan(email, report);
      return json(res, 200, report);
    }

    if (req.method === 'GET' && url.pathname === '/api/unsubscribe/scan/progress') {
      const email = url.searchParams.get('email');
      if (!email) return json(res, 400, { error: 'email is required' });
      return json(res, 200, { progress: getProgress(email) });
    }

    if (req.method === 'GET' && url.pathname === '/api/unsubscribe/execute/progress') {
      const email = url.searchParams.get('email');
      if (!email) return json(res, 400, { error: 'email is required' });
      return json(res, 200, { progress: jobs.getExecuteProgress(email) });
    }

    if (req.method === 'POST' && url.pathname === '/api/unsubscribe/execute') {
      const { email, senders, postAction, groupBy, allowHttpGet, useBrowser } = await readBody(req);
      if (!email) return json(res, 400, { error: 'email is required' });
      if (!Array.isArray(senders) || !senders.length) {
        return json(res, 400, { error: 'Select at least one sender' });
      }
      requireGmailAccount(email);
      const result = await executeBatch(email, senders, {
        postAction: postAction || 'none',
        groupBy: groupBy || 'address',
        allowHttpGet: !!allowHttpGet,
        useBrowser: useBrowser !== false,
      });
      return json(res, 200, result);
    }

    if (req.method === 'POST' && url.pathname === '/api/unsubscribe/delete') {
      const { email, senders, action, confirmPhrase, groupBy } = await readBody(req);
      if (!email) return json(res, 400, { error: 'email is required' });
      if (!Array.isArray(senders) || !senders.length) {
        return json(res, 400, { error: 'Select at least one sender' });
      }
      if (!['trash', 'delete'].includes(action)) {
        return json(res, 400, { error: 'action must be trash or delete' });
      }
      requireGmailAccount(email);
      const result = await deleteBatch(email, senders, action, confirmPhrase, groupBy || 'address');
      return json(res, 200, result);
    }

    if (req.method === 'POST' && url.pathname === '/api/unsubscribe/block') {
      const { email, senders, groupBy } = await readBody(req);
      if (!email || !Array.isArray(senders)) return json(res, 400, { error: 'email and senders required' });
      requireGmailAccount(email);
      const results = [];
      for (const sender of senders) {
        results.push(await blockSender(email, sender, groupBy || 'address'));
      }
      return json(res, 200, { results });
    }

    if (req.method === 'POST' && url.pathname === '/api/unsubscribe/verify') {
      const { email, senderKeys, groupBy } = await readBody(req);
      if (!email || !Array.isArray(senderKeys)) return json(res, 400, { error: 'email and senderKeys required' });
      requireGmailAccount(email);
      const results = [];
      for (const key of senderKeys) {
        results.push({ senderKey: key, ...(await verifySender(email, key, groupBy || 'address')) });
      }
      return json(res, 200, { results });
    }

    if (req.method === 'GET' && url.pathname === '/api/unsubscribe/safelist') {
      return json(res, 200, safelist.getSafelist());
    }

    if (req.method === 'POST' && url.pathname === '/api/unsubscribe/safelist') {
      const { action, list, key } = await readBody(req);
      if (!['neverUnsubscribe', 'neverDelete', 'blocklist'].includes(list)) {
        return json(res, 400, { error: 'Invalid list name' });
      }
      if (action === 'add') return json(res, 200, safelist.addToList(list, key));
      if (action === 'remove') return json(res, 200, safelist.removeFromList(list, key));
      return json(res, 400, { error: 'action must be add or remove' });
    }

    if (req.method === 'GET' && url.pathname === '/api/unsubscribe/dashboard') {
      const email = url.searchParams.get('email');
      if (!email) return json(res, 400, { error: 'email is required' });
      requireGmailAccount(email);
      return json(res, 200, jobs.getDashboard(email));
    }

    if (req.method === 'GET') return serveStatic(res, url.pathname);
    json(res, 404, { error: 'Not found' });
  } catch (e) {
    logger.error(`Request failed: ${req.method} ${url.pathname}: ${e.message}`);
    json(res, e.status || 500, { error: e.message });
  }
});

server.listen(PORT, '127.0.0.1', () => {
  try {
    google.loadCredentials();
  } catch (e) {
    console.error('\n⚠️  ' + e.message + '\n');
  }
  logger.info(`Tool running at http://localhost:${PORT}`);
  console.log(`\nCalendar migration: http://localhost:${PORT}/`);
  console.log(`Bulk unsubscribe:   http://localhost:${PORT}/unsubscribe.html\n`);
});
