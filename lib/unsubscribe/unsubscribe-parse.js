// Parse List-Unsubscribe headers and body links from email messages.
const cheerio = require('cheerio');
const gmail = require('../gmail');

const UNSUBSCRIBE_LINK_RE =
  /unsub|opt[\s-]?out|optout|manage\s+(preferences|alerts|emails?)|email\s+(preferences|alerts)|remove\s+me|stop\s+(receiving|emails?)|update\s+preferences|click\s+here\s+to\s+unsub/i;

function parseListUnsubscribeHeader(value) {
  if (!value) return { httpUrls: [], mailtoUrls: [] };
  const httpUrls = [];
  const mailtoUrls = [];
  const angleRe = /<([^>]+)>/g;
  let m;
  while ((m = angleRe.exec(value))) {
    const url = m[1].trim();
    if (url.startsWith('mailto:')) mailtoUrls.push(url);
    else if (url.startsWith('http')) httpUrls.push(url);
  }
  const bare = value.replace(/<[^>]+>/g, ' ').trim();
  for (const part of bare.split(/[\s,]+/)) {
    if (part.startsWith('mailto:')) mailtoUrls.push(part);
    else if (part.startsWith('http')) httpUrls.push(part);
  }
  return { httpUrls: [...new Set(httpUrls)], mailtoUrls: [...new Set(mailtoUrls)] };
}

function classifyMechanism(headers) {
  const listUnsub = gmail.headerValue(headers, 'List-Unsubscribe');
  const listUnsubPost = gmail.headerValue(headers, 'List-Unsubscribe-Post');
  const { httpUrls, mailtoUrls } = parseListUnsubscribeHeader(listUnsub);

  if (httpUrls.length && listUnsubPost && /one-click/i.test(listUnsubPost)) {
    return {
      mechanism: 'oneClickPost',
      unsubscribeUrl: httpUrls[0],
      mailtoUrl: mailtoUrls[0] || null,
      risk: 'low',
    };
  }
  if (httpUrls.length) {
    return {
      mechanism: 'httpGet',
      unsubscribeUrl: httpUrls[0],
      mailtoUrl: mailtoUrls[0] || null,
      risk: 'medium',
    };
  }
  if (mailtoUrls.length) {
    return {
      mechanism: 'mailto',
      unsubscribeUrl: null,
      mailtoUrl: mailtoUrls[0],
      risk: 'low',
    };
  }
  return { mechanism: 'unknown', unsubscribeUrl: null, mailtoUrl: null, risk: 'high' };
}

function findBodyUnsubscribeLink(htmlOrText) {
  if (!htmlOrText) return null;
  const isHtml = /<[a-z][\s\S]*>/i.test(htmlOrText);
  if (isHtml) {
    const $ = cheerio.load(htmlOrText);
    let best = null;
    $('a[href]').each((_, el) => {
      const href = ($(el).attr('href') || '').trim();
      const text = $(el).text();
      const alt = $(el).find('img').attr('alt') || '';
      const title = $(el).attr('title') || '';
      if (!href) return;
      const haystack = `${text} ${href} ${alt} ${title}`;
      if (!UNSUBSCRIBE_LINK_RE.test(haystack)) return;
      if (href.startsWith('http')) {
        best = href;
        return false;
      }
      if (href.startsWith('mailto:') && !best) best = href;
    });
    if (best) return best;
  }
  const urlRe = /https?:\/\/[^\s"'<>]+/gi;
  const urls = htmlOrText.match(urlRe) || [];
  for (const url of urls) {
    if (UNSUBSCRIBE_LINK_RE.test(url)) return url.replace(/[).,]+$/, '');
  }
  return null;
}

function parseFromHeader(from) {
  if (!from) return { email: 'unknown', displayName: 'Unknown' };
  const m = from.match(/^(?:"?([^"]*)"?\s)?<?([^>]+@[^>]+)>?$/);
  if (m) return { displayName: (m[1] || m[2]).trim(), email: m[2].trim().toLowerCase() };
  return { displayName: from, email: from.toLowerCase() };
}

function senderKey(fromEmail, groupBy) {
  if (groupBy === 'domain') {
    const at = fromEmail.lastIndexOf('@');
    return at >= 0 ? fromEmail.slice(at + 1) : fromEmail;
  }
  return fromEmail;
}

function mergeMechanism(existing, incoming) {
  const priority = { oneClickPost: 5, mailto: 4, httpGet: 3, bodyLink: 2, unknown: 1 };
  if (!existing || priority[incoming.mechanism] > priority[existing.mechanism]) return incoming;
  return existing;
}

module.exports = {
  parseListUnsubscribeHeader,
  classifyMechanism,
  findBodyUnsubscribeLink,
  parseFromHeader,
  senderKey,
  mergeMechanism,
};
