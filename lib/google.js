// Google OAuth2 + Calendar REST helpers. Zero dependencies: token exchange
// and API calls go through Node's built-in fetch (Node 18+).
const fs = require('fs');
const path = require('path');
const store = require('./store');
const logger = require('./logger');

const CREDENTIALS_FILE = path.join(__dirname, '..', 'credentials.json');

// Full read+write Calendar access (needed to create in target and delete
// from sources). openid+email so we can identify which account connected.
const SCOPES = ['https://www.googleapis.com/auth/calendar', 'openid', 'email'].join(' ');

const GMAIL_SCOPES = [
  'https://www.googleapis.com/auth/gmail.readonly',
  'https://www.googleapis.com/auth/gmail.modify',
  'https://www.googleapis.com/auth/gmail.send',
  'openid',
  'email',
].join(' ');

const AUTH_ENDPOINT = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token';
const CAL_API = 'https://www.googleapis.com/calendar/v3';

function loadCredentials() {
  if (!fs.existsSync(CREDENTIALS_FILE)) {
    throw new Error(
      'credentials.json not found. Copy credentials.example.json to credentials.json ' +
        'and fill in the OAuth client ID/secret from Google Cloud Console (see README).'
    );
  }
  const creds = JSON.parse(fs.readFileSync(CREDENTIALS_FILE, 'utf8'));
  if (!creds.client_id || !creds.client_secret || !creds.redirect_uri) {
    throw new Error('credentials.json must contain client_id, client_secret and redirect_uri.');
  }
  return creds;
}

function buildAuthUrl(state, scopes = SCOPES) {
  const creds = loadCredentials();
  const params = new URLSearchParams({
    client_id: creds.client_id,
    redirect_uri: creds.redirect_uri,
    response_type: 'code',
    scope: scopes,
    access_type: 'offline',
    // consent: force a refresh_token every time (Google omits it on re-auth
    // otherwise). select_account: let the user pick which Google account.
    prompt: 'consent select_account',
    state,
  });
  return `${AUTH_ENDPOINT}?${params}`;
}

function buildGmailAuthUrl(state) {
  return buildAuthUrl(state, GMAIL_SCOPES);
}

async function exchangeCode(code) {
  const creds = loadCredentials();
  const res = await fetch(TOKEN_ENDPOINT, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      code,
      client_id: creds.client_id,
      client_secret: creds.client_secret,
      redirect_uri: creds.redirect_uri,
      grant_type: 'authorization_code',
    }),
  });
  const data = await res.json();
  if (!res.ok) {
    throw new Error(`Token exchange failed: ${data.error || res.status} ${data.error_description || ''}`);
  }
  return data; // { access_token, refresh_token, expires_in, id_token, ... }
}

// The id_token is a JWT; its payload carries the account email. We only need
// to read it (it arrived over TLS directly from Google), not verify it.
function emailFromIdToken(idToken) {
  const payload = JSON.parse(Buffer.from(idToken.split('.')[1], 'base64url').toString('utf8'));
  return payload.email;
}

async function refreshAccessToken(account) {
  const creds = loadCredentials();
  const res = await fetch(TOKEN_ENDPOINT, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      refresh_token: account.refresh_token,
      client_id: creds.client_id,
      client_secret: creds.client_secret,
      grant_type: 'refresh_token',
    }),
  });
  const data = await res.json();
  if (!res.ok) {
    throw new Error(
      `Token refresh failed for ${account.email}: ${data.error || res.status}. Reconnect the account.`
    );
  }
  account.access_token = data.access_token;
  account.expiry = Date.now() + (data.expires_in - 60) * 1000;
  store.saveAccount(account);
  logger.info(`Refreshed access token for ${account.email}`);
  return account;
}

async function ensureFreshToken(email) {
  let account = store.getAccount(email);
  if (!account) throw new Error(`Account ${email} is not connected.`);
  if (!account.expiry || Date.now() >= account.expiry) {
    account = await refreshAccessToken(account);
  }
  return account;
}

async function ensureCalendarToken(email) {
  const account = await ensureFreshToken(email);
  if (!account.calendar_scopes_granted && account.role !== 'target' && account.role !== 'source') {
    throw new Error(`${email} has not granted Calendar access. Connect via the calendar migration tool.`);
  }
  return account;
}

// Authenticated Calendar API call on behalf of one connected account.
// Retries once after a refresh if Google rejects the access token.
async function calApi(email, pathAndQuery, options = {}) {
  let account = await ensureCalendarToken(email);
  const doFetch = () =>
    fetch(`${CAL_API}${pathAndQuery}`, {
      ...options,
      headers: {
        Authorization: `Bearer ${account.access_token}`,
        'Content-Type': 'application/json',
        ...(options.headers || {}),
      },
    });

  let res = await doFetch();
  if (res.status === 401) {
    account = await refreshAccessToken(account);
    res = await doFetch();
  }
  if (res.status === 204) return null; // e.g. DELETE success
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = (data.error && data.error.message) || `HTTP ${res.status}`;
    const err = new Error(`Calendar API error for ${email} on ${pathAndQuery}: ${msg}`);
    err.status = res.status;
    throw err;
  }
  return data;
}

// List all calendars visible to the account.
async function listCalendars(email) {
  const items = [];
  let pageToken;
  do {
    const qs = new URLSearchParams({ maxResults: '250' });
    if (pageToken) qs.set('pageToken', pageToken);
    const data = await calApi(email, `/users/me/calendarList?${qs}`);
    items.push(...(data.items || []));
    pageToken = data.nextPageToken;
  } while (pageToken);
  return items;
}

// Fetch ALL events of a calendar, paginated, WITHOUT expanding recurring
// series (singleEvents=false is the API default): recurring masters come
// back with their RRULE intact, and modified instances ("exceptions") come
// back as separate events carrying recurringEventId. showDeleted=true so
// cancelled instances of a series are visible (deleted standalone events
// also appear as cancelled stubs — callers must filter those out).
async function listAllEvents(email, calendarId) {
  const items = [];
  let pageToken;
  do {
    const qs = new URLSearchParams({ maxResults: '2500', showDeleted: 'true' });
    if (pageToken) qs.set('pageToken', pageToken);
    const data = await calApi(email, `/calendars/${encodeURIComponent(calendarId)}/events?${qs}`);
    items.push(...(data.items || []));
    pageToken = data.nextPageToken;
  } while (pageToken);
  return items;
}

async function createEvent(email, calendarId, event, query = {}) {
  const qs = new URLSearchParams(query);
  const suffix = qs.toString() ? `?${qs}` : '';
  return calApi(email, `/calendars/${encodeURIComponent(calendarId)}/events${suffix}`, {
    method: 'POST',
    body: JSON.stringify(event),
  });
}

async function updateEvent(email, calendarId, eventId, event, query = {}) {
  const qs = new URLSearchParams(query);
  const suffix = qs.toString() ? `?${qs}` : '';
  return calApi(
    email,
    `/calendars/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(eventId)}${suffix}`,
    {
      method: 'PATCH',
      body: JSON.stringify(event),
    }
  );
}

async function getEvent(email, calendarId, eventId) {
  return calApi(
    email,
    `/calendars/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(eventId)}`
  );
}

async function deleteEvent(email, calendarId, eventId, query = {}) {
  const qs = new URLSearchParams(query);
  const suffix = qs.toString() ? `?${qs}` : '';
  return calApi(
    email,
    `/calendars/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(eventId)}${suffix}`,
    { method: 'DELETE' }
  );
}

module.exports = {
  buildAuthUrl,
  buildGmailAuthUrl,
  exchangeCode,
  emailFromIdToken,
  loadCredentials,
  ensureFreshToken,
  refreshAccessToken,
  calApi,
  listCalendars,
  listAllEvents,
  createEvent,
  updateEvent,
  getEvent,
  deleteEvent,
  SCOPES,
  GMAIL_SCOPES,
};
