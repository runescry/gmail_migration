// Execute unsubscribes via RFC 8058 POST, HTTP GET, mailto, or browser fallback.
const gmail = require('../gmail');
const ulog = require('../unsubscribe-logger');
const safelist = require('./safelist');
const jobs = require('./job-queue');
const { runBrowserUnsubscribe } = require('./browser-worker');
const { findBodyUnsubscribeLink } = require('./unsubscribe-parse');

const POST_DELAY_MS = 1500;

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function executeOneClickPost(url) {
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'List-Unsubscribe': 'One-Click',
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: 'List-Unsubscribe=One-Click',
    redirect: 'follow',
  });
  const body = await res.text().catch(() => '');
  return {
    ok: res.ok,
    status: res.status,
    bodySnippet: body.slice(0, 200),
  };
}

async function executeHttpGet(url) {
  const res = await fetch(url, { method: 'GET', redirect: 'follow' });
  const body = await res.text().catch(() => '');
  return {
    ok: res.ok,
    status: res.status,
    bodySnippet: body.slice(0, 200),
  };
}

function parseMailto(mailtoUrl, userEmail) {
  const u = new URL(mailtoUrl);
  const to = u.pathname;
  const subject = u.searchParams.get('subject') || 'unsubscribe';
  const body = u.searchParams.get('body') || `Please unsubscribe ${userEmail}`;
  return { to, subject, body };
}

async function executeMailto(email, mailtoUrl) {
  const { to, subject, body } = parseMailto(mailtoUrl, email);
  const raw = [
    `To: ${to}`,
    `Subject: ${subject}`,
    'Content-Type: text/plain; charset=utf-8',
    '',
    body,
  ].join('\r\n');
  const sent = await gmail.sendRaw(email, raw);
  return { ok: true, messageId: sent.id };
}

function fromQueryForSender(sender, groupBy) {
  return groupBy === 'domain' ? `{from:*@${sender.key}}` : `{from:${sender.fromEmail || sender.key}}`;
}

async function findSenderBodyUnsubscribeUrl(email, sender, groupBy) {
  const ids = await gmail.listMessageIds(email, fromQueryForSender(sender, groupBy), 5);
  for (const id of ids) {
    const full = await gmail.getMessageFull(email, id);
    const body = gmail.decodeBody(full.payload);
    const link = findBodyUnsubscribeLink(body);
    if (link) {
      ulog.info('Found body unsubscribe link', { sender: sender.key, url: link, messageId: id });
      return link;
    }
  }
  return null;
}

async function runBrowserForSender(email, sender, url) {
  const result = await runBrowserUnsubscribe(url);
  ulog.info('Browser unsubscribe', { sender: sender.key, ...result });
  if (result.status === 'manual_required') {
    jobs.setJob(email, sender.key, {
      status: 'manual_required',
      mechanism: 'browser',
      message: result.message,
      unsubscribeUrl: url,
      screenshot: result.screenshot,
    });
    return { done: true, job: jobs.getJob(email, sender.key) };
  }
  if (result.status !== 'success') {
    throw new Error(result.message || 'Browser unsubscribe failed');
  }
  sender.mechanism = 'browser';
  sender.unsubscribeUrl = url;
  return { done: false, result };
}

async function archiveSenderMessages(email, sender, groupBy) {
  const fromQuery =
    groupBy === 'domain' ? `{from:*@${sender.key}}` : `{from:${sender.fromEmail || sender.key}}`;
  const ids = await gmail.listMessageIds(email, `${fromQuery} in:inbox`, 5000);
  if (ids.length) await gmail.batchModify(email, ids, [], ['INBOX']);
  return { archived: ids.length };
}

async function executeSender(email, sender, options = {}) {
  const { postAction = 'none', groupBy = 'address', useBrowser = true, allowHttpGet = false } =
    options;

  if (safelist.isBlocked(sender.key, 'unsubscribe')) {
    const job = jobs.setJob(email, sender.key, {
      status: 'skipped_safelist',
      mechanism: sender.mechanism,
      message: 'Sender is on safelist',
    });
    return job;
  }

  jobs.setJob(email, sender.key, {
    status: 'pending',
    mechanism: sender.mechanism,
    message: 'Starting',
  });

  let result;
  try {
    if (sender.mechanism === 'oneClickPost' && sender.unsubscribeUrl) {
      await sleep(POST_DELAY_MS);
      result = await executeOneClickPost(sender.unsubscribeUrl);
      ulog.info('One-click POST', { sender: sender.key, ...result });
      if (!result.ok) throw new Error(`POST failed: HTTP ${result.status}`);
    } else if (sender.mechanism === 'mailto' && sender.mailtoUrl) {
      result = await executeMailto(email, sender.mailtoUrl);
      ulog.info('Mailto unsubscribe sent', { sender: sender.key, messageId: result.messageId });
    } else if (sender.mechanism === 'httpGet' && sender.unsubscribeUrl) {
      if (!allowHttpGet) {
        jobs.setJob(email, sender.key, {
          status: 'manual_required',
          mechanism: sender.mechanism,
          message: 'HTTP GET requires explicit opt-in',
          unsubscribeUrl: sender.unsubscribeUrl,
        });
        return jobs.getJob(email, sender.key);
      }
      result = await executeHttpGet(sender.unsubscribeUrl);
      ulog.info('HTTP GET unsubscribe', { sender: sender.key, ...result });
      if (!result.ok) throw new Error(`GET failed: HTTP ${result.status}`);
    } else if (useBrowser) {
      let url = sender.unsubscribeUrl;
      if (!url && (sender.mechanism === 'unknown' || sender.mechanism === 'bodyLink')) {
        jobs.setJob(email, sender.key, {
          status: 'pending',
          mechanism: sender.mechanism,
          message: 'Looking for unsubscribe link in message body',
        });
        url = await findSenderBodyUnsubscribeUrl(email, sender, groupBy);
      }
      if (!url) {
        throw new Error(`No unsubscribe mechanism available for ${sender.key}`);
      }
      if (url.startsWith('mailto:')) {
        result = await executeMailto(email, url);
        ulog.info('Mailto unsubscribe sent from body link', { sender: sender.key, messageId: result.messageId });
      } else {
        const browser = await runBrowserForSender(email, sender, url);
        if (browser.done) return browser.job;
        result = browser.result;
      }
    } else {
      throw new Error(`No unsubscribe mechanism available for ${sender.key}`);
    }

    let archiveResult = null;
    if (postAction === 'archive') {
      archiveResult = await archiveSenderMessages(email, sender, groupBy);
      ulog.info('Archived sender messages', { sender: sender.key, ...archiveResult });
    }

    jobs.setJob(email, sender.key, {
      status: 'success',
      mechanism: sender.mechanism,
      message: 'Unsubscribed successfully',
      archiveResult,
    });
  } catch (e) {
    ulog.error('Unsubscribe failed', { sender: sender.key, error: e.message });
    jobs.setJob(email, sender.key, {
      status: 'failed',
      mechanism: sender.mechanism,
      message: e.message,
      unsubscribeUrl: sender.unsubscribeUrl,
    });
  }

  return jobs.getJob(email, sender.key);
}

async function executeBatch(email, senders, options = {}) {
  const results = [];
  jobs.setExecuteProgress(email, {
    phase: 'running',
    total: senders.length,
    done: 0,
    current: null,
    currentLabel: null,
  });

  try {
    for (let i = 0; i < senders.length; i++) {
      const sender = senders[i];
      jobs.setExecuteProgress(email, {
        done: i,
        current: sender.key,
        currentLabel: sender.displayName || sender.key,
      });
      results.push(await executeSender(email, sender, options));
      jobs.setExecuteProgress(email, { done: i + 1 });
    }
    return { results, dashboard: jobs.getDashboard(email) };
  } finally {
    jobs.clearExecuteProgress(email);
  }
}

async function deleteSenderMessages(email, sender, action, groupBy) {
  if (safelist.isBlocked(sender.key, 'delete')) {
    return { status: 'skipped_safelist', deleted: 0, trashed: 0 };
  }
  const fromQuery =
    groupBy === 'domain' ? `{from:*@${sender.key}}` : `{from:${sender.fromEmail || sender.key}}`;
  const ids = await gmail.listMessageIds(email, fromQuery, 5000);
  if (!ids.length) return { status: 'success', deleted: 0, trashed: 0 };

  if (action === 'trash') {
    const { trashed } = await gmail.trashMessages(email, ids);
    ulog.info('Trashed messages', { sender: sender.key, trashed });
    return { status: 'success', trashed };
  }
  const { deleted } = await gmail.deleteMessages(email, ids);
  ulog.info('Deleted messages permanently', { sender: sender.key, deleted });
  return { status: 'success', deleted };
}

async function blockSender(email, sender, groupBy) {
  if (safelist.isBlocked(sender.key, 'blocklist')) {
    return { status: 'skipped', message: 'Already blocklisted' };
  }
  const from = groupBy === 'domain' ? `@${sender.key}` : sender.fromEmail || sender.key;
  const criteria = groupBy === 'domain' ? { query: `from:*@${sender.key}` } : { from };
  const filter = await gmail.createFilter(email, criteria, {
    removeLabelIds: ['INBOX'],
    addLabelIds: [],
  });
  safelist.addToList('blocklist', sender.key);
  ulog.info('Created block filter', { sender: sender.key, filterId: filter.id });
  return { status: 'success', filterId: filter.id };
}

async function deleteBatch(email, senders, action, confirmPhrase, groupBy = 'address') {
  const expected = `DELETE ${senders.length} SENDERS`;
  if (confirmPhrase !== expected) {
    throw new Error(`Confirmation phrase must be exactly: ${expected}`);
  }
  const results = [];
  for (const sender of senders) {
    const result = await deleteSenderMessages(email, sender, action, groupBy);
    results.push({ senderKey: sender.key, ...result });
  }
  return { results };
}

module.exports = {
  executeSender,
  executeBatch,
  deleteSenderMessages,
  deleteBatch,
  blockSender,
  archiveSenderMessages,
};
