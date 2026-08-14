// Read-only scan: group promotional/newsletter senders and detect unsubscribe mechanisms.
const gmail = require('../gmail');
const ulog = require('../unsubscribe-logger');
const {
  classifyMechanism,
  findBodyUnsubscribeLink,
  parseFromHeader,
  senderKey,
  mergeMechanism,
} = require('./unsubscribe-parse');

const DEFAULT_QUERY = '(category:promotions OR has:unsubscribe) newer_than:1y';
const METADATA_CONCURRENCY = 20;
const GOOD_MECHANISMS = new Set(['oneClickPost', 'mailto', 'httpGet']);

// In-memory progress for the active scan (one per email).
const scanProgress = new Map();

function setProgress(email, update) {
  scanProgress.set(email, { ...scanProgress.get(email), ...update, updatedAt: Date.now() });
}

function getProgress(email) {
  return scanProgress.get(email) || null;
}

function clearProgress(email) {
  scanProgress.delete(email);
}

async function fetchMessageMetadata(email, messageId) {
  const meta = await gmail.getMessageMetadata(email, messageId);
  const headers = meta.payload.headers;
  const mechanism = classifyMechanism(headers);
  return {
    from: gmail.headerValue(headers, 'From'),
    subject: gmail.headerValue(headers, 'Subject') || '(no subject)',
    mechanism,
    messageId,
  };
}

async function fetchMessageBodyLink(email, messageId) {
  const full = await gmail.getMessageFull(email, messageId);
  const headers = full.payload.headers;
  const mechanism = classifyMechanism(headers);
  if (mechanism.mechanism === 'unknown') {
    const body = gmail.decodeBody(full.payload);
    const bodyLink = findBodyUnsubscribeLink(body);
    if (bodyLink) {
      mechanism.mechanism = 'bodyLink';
      mechanism.unsubscribeUrl = bodyLink;
      mechanism.risk = 'medium';
    }
  }
  return {
    from: gmail.headerValue(headers, 'From'),
    subject: gmail.headerValue(headers, 'Subject') || '(no subject)',
    mechanism,
    messageId,
  };
}

function needsBodyLookup(mechanism, senderHasGoodMechanism) {
  return mechanism.mechanism === 'unknown' && !senderHasGoodMechanism;
}

async function scanSenders(email, options = {}) {
  const { groupBy = 'address', maxMessages = 150, query = DEFAULT_QUERY } = options;
  ulog.info('Starting unsubscribe scan', { email, groupBy, maxMessages, query });

  setProgress(email, { phase: 'listing', total: 0, done: 0 });

  const messageIds = await gmail.listMessageIds(email, query, maxMessages);
  ulog.info('Found messages to scan', { email, count: messageIds.length });
  setProgress(email, { phase: 'metadata', total: messageIds.length, done: 0 });

  const senders = new Map();
  const senderHasGoodMechanism = new Set();
  let done = 0;

  // Pass 1: fetch headers in parallel (fast).
  const metadataResults = await gmail.mapConcurrent(messageIds, METADATA_CONCURRENCY, async (messageId) => {
    const detail = await fetchMessageMetadata(email, messageId);
    done++;
    if (done % 10 === 0 || done === messageIds.length) {
      setProgress(email, { phase: 'metadata', total: messageIds.length, done });
    }
    return detail;
  });

  // Pass 2: body lookup only for unknown mechanisms where sender lacks a good one yet.
  const bodyCandidates = [];
  for (const detail of metadataResults) {
    const { email: fromEmail } = parseFromHeader(detail.from);
    const key = senderKey(fromEmail, groupBy);
    if (needsBodyLookup(detail.mechanism, senderHasGoodMechanism.has(key))) {
      bodyCandidates.push({ messageId: detail.messageId, key });
    } else if (GOOD_MECHANISMS.has(detail.mechanism.mechanism)) {
      senderHasGoodMechanism.add(key);
    }
  }

  const bodyByMessageId = new Map();
  if (bodyCandidates.length) {
    setProgress(email, { phase: 'body', total: bodyCandidates.length, done: 0 });
    let bodyDone = 0;
    await gmail.mapConcurrent(bodyCandidates, 8, async ({ messageId, key }) => {
      if (senderHasGoodMechanism.has(key)) return;
      const detail = await fetchMessageBodyLink(email, messageId);
      bodyByMessageId.set(messageId, detail);
      if (GOOD_MECHANISMS.has(detail.mechanism.mechanism) || detail.mechanism.mechanism === 'bodyLink') {
        senderHasGoodMechanism.add(key);
      }
      bodyDone++;
      if (bodyDone % 5 === 0 || bodyDone === bodyCandidates.length) {
        setProgress(email, { phase: 'body', total: bodyCandidates.length, done: bodyDone });
      }
    });
  }

  // Aggregate by sender.
  for (const detail of metadataResults) {
    const resolved = bodyByMessageId.get(detail.messageId) || detail;
    const { email: fromEmail, displayName } = parseFromHeader(resolved.from);
    const key = senderKey(fromEmail, groupBy);

    if (!senders.has(key)) {
      senders.set(key, {
        key,
        displayName: groupBy === 'domain' ? key : displayName,
        fromEmail,
        messageCount: 0,
        mechanism: resolved.mechanism.mechanism,
        unsubscribeUrl: resolved.mechanism.unsubscribeUrl,
        mailtoUrl: resolved.mechanism.mailtoUrl,
        risk: resolved.mechanism.risk,
        sampleSubjects: [],
      });
    }
    const sender = senders.get(key);
    sender.messageCount++;
    if (sender.sampleSubjects.length < 3 && !sender.sampleSubjects.includes(resolved.subject)) {
      sender.sampleSubjects.push(resolved.subject);
    }
    const merged = mergeMechanism(
      {
        mechanism: sender.mechanism,
        unsubscribeUrl: sender.unsubscribeUrl,
        mailtoUrl: sender.mailtoUrl,
        risk: sender.risk,
      },
      resolved.mechanism
    );
    sender.mechanism = merged.mechanism;
    sender.unsubscribeUrl = merged.unsubscribeUrl || sender.unsubscribeUrl;
    sender.mailtoUrl = merged.mailtoUrl || sender.mailtoUrl;
    sender.risk = merged.risk;
  }

  const result = [...senders.values()].sort((a, b) => b.messageCount - a.messageCount);

  ulog.info('Scan complete', { email, senders: result.length, messagesScanned: messageIds.length });
  clearProgress(email);
  return { senders: result, messagesScanned: messageIds.length, query };
}

async function verifySender(email, senderKeyValue, groupBy = 'address') {
  const fromQuery =
    groupBy === 'domain' ? `{from:*@${senderKeyValue}}` : `{from:${senderKeyValue}}`;
  const query = `${fromQuery} newer_than:7d`;
  const ids = await gmail.listMessageIds(email, query, 10);
  return { stillReceiving: ids.length > 0, recentCount: ids.length };
}

module.exports = { scanSenders, verifySender, getProgress, DEFAULT_QUERY };
