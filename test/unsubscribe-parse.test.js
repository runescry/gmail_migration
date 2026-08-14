// Unit tests for unsubscribe header/body parsing.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  classifyMechanism,
  findBodyUnsubscribeLink,
  parseFromHeader,
  mergeMechanism,
} = require('../lib/unsubscribe/unsubscribe-parse');

test('classifyMechanism detects one-click POST', () => {
  const headers = [
    { name: 'List-Unsubscribe', value: '<https://example.com/unsub?id=1>' },
    { name: 'List-Unsubscribe-Post', value: 'List-Unsubscribe=One-Click' },
  ];
  const r = classifyMechanism(headers);
  assert.equal(r.mechanism, 'oneClickPost');
  assert.equal(r.unsubscribeUrl, 'https://example.com/unsub?id=1');
});

test('classifyMechanism detects mailto', () => {
  const headers = [{ name: 'List-Unsubscribe', value: '<mailto:unsub@example.com?subject=unsubscribe>' }];
  const r = classifyMechanism(headers);
  assert.equal(r.mechanism, 'mailto');
  assert.ok(r.mailtoUrl.startsWith('mailto:'));
});

test('findBodyUnsubscribeLink finds anchor text', () => {
  const html = '<a href="https://brand.com/optout">Click here to unsubscribe</a>';
  assert.equal(findBodyUnsubscribeLink(html), 'https://brand.com/optout');
});

test('findBodyUnsubscribeLink matches href unsub path', () => {
  const html = '<a href="https://agent.crm.com/unsub?id=9">Click here</a>';
  assert.equal(findBodyUnsubscribeLink(html), 'https://agent.crm.com/unsub?id=9');
});

test('findBodyUnsubscribeLink matches manage alerts wording', () => {
  const html = '<a href="https://agent.crm.com/prefs">Manage email alerts</a>';
  assert.equal(findBodyUnsubscribeLink(html), 'https://agent.crm.com/prefs');
});

test('parseFromHeader extracts email and name', () => {
  const r = parseFromHeader('"Brand Newsletter" <news@brand.com>');
  assert.equal(r.email, 'news@brand.com');
  assert.equal(r.displayName, 'Brand Newsletter');
});

test('mergeMechanism prefers oneClickPost over unknown', () => {
  const a = { mechanism: 'unknown', risk: 'high' };
  const b = { mechanism: 'oneClickPost', risk: 'low', unsubscribeUrl: 'https://x.com' };
  assert.equal(mergeMechanism(a, b).mechanism, 'oneClickPost');
});
