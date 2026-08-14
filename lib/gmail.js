// Gmail REST helpers. Reuses OAuth token management from lib/google.js.
const google = require('./google');
const store = require('./store');

const GMAIL_API = 'https://gmail.googleapis.com/gmail/v1';

async function ensureFreshToken(email) {
  const account = store.getAccount(email);
  if (!account) throw new Error(`Account ${email} is not connected.`);
  if (!account.gmail_scopes_granted && account.role !== 'gmail') {
    throw new Error(`${email} has not granted Gmail access. Connect via the unsubscribe tool.`);
  }
  return google.ensureFreshToken(email);
}

async function gmailApi(email, pathAndQuery, options = {}) {
  let account = await ensureFreshToken(email);
  const doFetch = () =>
    fetch(`${GMAIL_API}${pathAndQuery}`, {
      ...options,
      headers: {
        Authorization: `Bearer ${account.access_token}`,
        ...(options.body && !(options.headers || {})['Content-Type']
          ? { 'Content-Type': 'application/json' }
          : {}),
        ...(options.headers || {}),
      },
    });

  let res = await doFetch();
  if (res.status === 401) {
    account = await google.refreshAccessToken(account);
    res = await doFetch();
  }
  if (res.status === 204) return null;
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = (data.error && data.error.message) || `HTTP ${res.status}`;
    const err = new Error(`Gmail API error for ${email} on ${pathAndQuery}: ${msg}`);
    err.status = res.status;
    throw err;
  }
  return data;
}

function headerValue(headers, name) {
  const h = (headers || []).find((x) => x.name.toLowerCase() === name.toLowerCase());
  return h ? h.value : null;
}

async function listMessageIds(email, query, maxMessages = 2000) {
  const ids = [];
  let pageToken;
  do {
    const qs = new URLSearchParams({ q: query, maxResults: '500' });
    if (pageToken) qs.set('pageToken', pageToken);
    const data = await gmailApi(email, `/users/me/messages?${qs}`);
    for (const m of data.messages || []) ids.push(m.id);
    pageToken = data.nextPageToken;
  } while (pageToken && ids.length < maxMessages);
  return ids.slice(0, maxMessages);
}

// Run async work over items with a fixed concurrency limit.
async function mapConcurrent(items, concurrency, fn) {
  if (!items.length) return [];
  const results = new Array(items.length);
  let nextIndex = 0;

  async function worker() {
    while (nextIndex < items.length) {
      const index = nextIndex++;
      results[index] = await fn(items[index], index);
    }
  }

  const workers = Math.min(concurrency, items.length);
  await Promise.all(Array.from({ length: workers }, worker));
  return results;
}

async function getMessageMetadata(email, messageId) {
  const qs = new URLSearchParams({
    format: 'metadata',
    metadataHeaders: 'From',
  });
  qs.append('metadataHeaders', 'Subject');
  qs.append('metadataHeaders', 'List-Unsubscribe');
  qs.append('metadataHeaders', 'List-Unsubscribe-Post');
  return gmailApi(email, `/users/me/messages/${messageId}?${qs}`);
}

async function getMessageFull(email, messageId) {
  return gmailApi(email, `/users/me/messages/${messageId}?format=full`);
}

function decodePartText(part) {
  if (!part) return '';
  if (part.body && part.body.data) {
    return Buffer.from(part.body.data.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
  }
  if (part.parts) {
    let html = '';
    let plain = '';
    for (const child of part.parts) {
      const mime = (child.mimeType || '').toLowerCase();
      const nested = decodePartText(child);
      if (!nested) continue;
      if (mime === 'text/html' || mime.includes('html')) html += nested;
      else if (mime === 'text/plain') plain += nested;
      else {
        html += nested;
      }
    }
    return html || plain;
  }
  return '';
}

function decodeBody(data) {
  if (!data) return '';
  return decodePartText(data);
}

async function batchModify(email, ids, addLabelIds = [], removeLabelIds = []) {
  if (!ids.length) return { modified: 0 };
  const chunkSize = 1000;
  let modified = 0;
  for (let i = 0; i < ids.length; i += chunkSize) {
    const chunk = ids.slice(i, i + chunkSize);
    await gmailApi(email, '/users/me/messages/batchModify', {
      method: 'POST',
      body: JSON.stringify({ ids: chunk, addLabelIds, removeLabelIds }),
    });
    modified += chunk.length;
  }
  return { modified };
}

async function trashMessages(email, ids) {
  if (!ids.length) return { trashed: 0 };
  // Batch-trash via label changes (up to 1000 per request).
  const { modified } = await batchModify(email, ids, ['TRASH'], ['INBOX']);
  return { trashed: modified };
}

async function deleteMessages(email, ids) {
  if (!ids.length) return { deleted: 0 };
  const chunkSize = 1000;
  let deleted = 0;
  for (let i = 0; i < ids.length; i += chunkSize) {
    const chunk = ids.slice(i, i + chunkSize);
    await gmailApi(email, '/users/me/messages/batchDelete', {
      method: 'POST',
      body: JSON.stringify({ ids: chunk }),
    });
    deleted += chunk.length;
  }
  return { deleted };
}

async function sendRaw(email, rawMessage) {
  const encoded = Buffer.from(rawMessage).toString('base64url');
  return gmailApi(email, '/users/me/messages/send', {
    method: 'POST',
    body: JSON.stringify({ raw: encoded }),
  });
}

async function createFilter(email, criteria, action) {
  return gmailApi(email, '/users/me/settings/filters', {
    method: 'POST',
    body: JSON.stringify({ criteria, action }),
  });
}

async function listFilters(email) {
  const data = await gmailApi(email, '/users/me/settings/filters');
  return data.filter || [];
}

module.exports = {
  gmailApi,
  headerValue,
  listMessageIds,
  mapConcurrent,
  getMessageMetadata,
  getMessageFull,
  decodeBody,
  batchModify,
  trashMessages,
  deleteMessages,
  sendRaw,
  createFilter,
  listFilters,
  GMAIL_API,
};
