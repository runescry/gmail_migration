'use strict';

const $u = (sel) => document.querySelector(sel);

async function unsubApi(path, options) {
  const res = await fetch(path, options);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

function unsubEl(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') node.className = v;
    else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, v);
  }
  for (const c of children) {
    if (c == null) continue;
    node.append(c.nodeType ? c : document.createTextNode(String(c)));
  }
  return node;
}

let gmailAccounts = [];
let connectedEmail = null;
let scanSenders = [];
let selectedKeys = new Set();
let jobStatus = {};
let unsubInitialized = false;
let pendingDeleteCount = 0;

function mechanismBadge(m) {
  const labels = {
    oneClickPost: ['One-click POST', 'recurring'],
    mailto: ['Mailto', 'keep'],
    httpGet: ['HTTP GET', 'skip'],
    bodyLink: ['Body link', 'skip'],
    unknown: ['Unknown', 'readonly'],
    browser: ['Browser', 'skip'],
  };
  const [text, cls] = labels[m] || [m, 'readonly'];
  return unsubEl('span', { class: `badge ${cls}` }, text);
}

function statusBadge(status) {
  if (!status) return unsubEl('span', { class: 'muted' }, '—');
  const cls = status === 'success' ? 'keep' : status === 'failed' ? 'skip' : 'readonly';
  return unsubEl('span', { class: `badge ${cls}` }, status);
}

async function refreshGmailStatus() {
  const data = await unsubApi('/api/gmail/status');
  gmailAccounts = data.accounts;
  connectedEmail = gmailAccounts[0]?.email || null;
  const box = $u('#unsub-gmail-status');
  if (!gmailAccounts.length) {
    box.replaceChildren(unsubEl('p', { class: 'muted' }, 'Not connected'));
    return;
  }
  box.replaceChildren(
    ...gmailAccounts.map((a) =>
      unsubEl(
        'div',
        { class: 'acct' },
        unsubEl('span', { class: 'dot' }, '●'),
        unsubEl('span', {}, a.email),
        unsubEl(
          'button',
          {
            class: 'secondary',
            onclick: async () => {
              await unsubApi('/api/disconnect', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ email: a.email }),
              });
              connectedEmail = null;
              scanSenders = [];
              refreshGmailStatus();
              renderSenderTable();
            },
          },
          'Disconnect'
        )
      )
    )
  );
  if (connectedEmail) await refreshDashboard();
}

async function refreshDashboard() {
  if (!connectedEmail) return;
  try {
    const dash = await unsubApi('/api/unsubscribe/dashboard?email=' + encodeURIComponent(connectedEmail));
    const box = $u('#unsub-dashboard');
    box.classList.remove('hidden');
    box.replaceChildren(
      unsubEl('b', {}, 'Jobs:'),
      ` ${dash.total} total — `,
      unsubEl('b', {}, `${dash.counts.success} success`),
      `, ${dash.counts.failed} failed, ${dash.counts.manual_required} manual, ${dash.counts.skipped_safelist} safelisted`
    );
    for (const j of dash.jobs) jobStatus[j.senderKey] = j.status;
  } catch {
    // dashboard optional until first execute
  }
}

function getSelectedSenders() {
  return scanSenders.filter((s) => selectedKeys.has(s.key));
}

function renderSenderTable(containerId = 'unsub-scan-results', showCheckboxes = false) {
  const box = $u(`#${containerId}`);
  if (!scanSenders.length) {
    box.replaceChildren(unsubEl('p', { class: 'muted' }, connectedEmail ? 'Run a scan to see senders.' : 'Connect Gmail first.'));
    return;
  }

  const table = unsubEl('table', {});
  table.append(
    unsubEl(
      'tr',
      {},
      ...(showCheckboxes
        ? [unsubEl('th', {}, unsubEl('input', { type: 'checkbox', onchange: toggleAll }))]
        : []),
      unsubEl('th', {}, 'Sender'),
      unsubEl('th', {}, 'Count'),
      unsubEl('th', {}, 'Mechanism'),
      unsubEl('th', {}, 'Risk'),
      unsubEl('th', {}, 'Status'),
      unsubEl('th', {}, 'Sample subjects')
    )
  );

  for (const s of scanSenders) {
    const checked = selectedKeys.has(s.key);
    table.append(
      unsubEl(
        'tr',
        {},
        ...(showCheckboxes
          ? [
              unsubEl(
                'td',
                {},
                unsubEl('input', {
                  type: 'checkbox',
                  checked,
                  onchange: (e) => {
                    if (e.target.checked) selectedKeys.add(s.key);
                    else selectedKeys.delete(s.key);
                  },
                })
              ),
            ]
          : []),
        unsubEl('td', {}, s.displayName, unsubEl('br'), unsubEl('span', { class: 'muted' }, s.key)),
        unsubEl('td', {}, String(s.messageCount)),
        unsubEl('td', {}, mechanismBadge(s.mechanism)),
        unsubEl('td', {}, s.risk),
        unsubEl('td', {}, statusBadge(jobStatus[s.key])),
        unsubEl('td', {}, s.sampleSubjects.join('; '))
      )
    );
  }

  box.replaceChildren(
    unsubEl(
      'div',
      { class: 'counts' },
      `${scanSenders.length} senders, ${scanSenders.reduce((n, s) => n + s.messageCount, 0)} messages scanned`
    ),
    table
  );
}

function toggleAll(e) {
  if (e.target.checked) scanSenders.forEach((s) => selectedKeys.add(s.key));
  else selectedKeys.clear();
  renderSenderTable('unsub-scan-results', true);
  renderSenderTable('unsub-unsubscribe-results', true);
}

async function runScan() {
  if (!connectedEmail) throw new Error('Connect Gmail first');
  const box = $u('#unsub-scan-results');
  const maxMessages = Number($u('#unsub-max-messages').value) || 150;
  const progressEl = unsubEl('p', { class: 'spinner', id: 'unsub-scan-progress' }, 'Finding messages…');
  box.replaceChildren(progressEl);

  const progressTimer = setInterval(async () => {
    try {
      const { progress } = await unsubApi(
        '/api/unsubscribe/scan/progress?email=' + encodeURIComponent(connectedEmail)
      );
      if (!progress) return;
      const labels = { listing: 'Finding messages', metadata: 'Reading headers', body: 'Checking body links' };
      const label = labels[progress.phase] || 'Scanning';
      const line =
        progress.total > 0 ? `${label}… ${progress.done} / ${progress.total}` : `${label}…`;
      const el = $u('#unsub-scan-progress');
      if (el) el.textContent = line;
    } catch {
      // ignore polling errors
    }
  }, 400);

  try {
    const report = await unsubApi('/api/unsubscribe/scan', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: connectedEmail,
        groupBy: $u('#unsub-group-by').value,
        maxMessages,
      }),
    });
    scanSenders = report.senders;
    selectedKeys = new Set(scanSenders.map((s) => s.key));
    renderSenderTable('unsub-scan-results', true);
    renderSenderTable('unsub-unsubscribe-results', true);
  } finally {
    clearInterval(progressTimer);
  }
}

async function runUnsubscribe() {
  const senders = getSelectedSenders();
  if (!senders.length) throw new Error('Select at least one sender');

  const box = $u('#unsub-unsubscribe-results');
  box.replaceChildren(unsubEl('p', { class: 'spinner', id: 'unsub-unsub-progress' }, 'Starting…'));

  const progressTimer = setInterval(async () => {
    try {
      const { progress } = await unsubApi(
        '/api/unsubscribe/execute/progress?email=' + encodeURIComponent(connectedEmail)
      );
      if (progress) {
        const { done, total, currentLabel } = progress;
        const line =
          total > 0
            ? `Unsubscribing… ${done} / ${total}${currentLabel ? ` — ${currentLabel}` : ''}`
            : 'Unsubscribing…';
        const el = $u('#unsub-unsub-progress');
        if (el) el.textContent = line;
      }

      const dashData = await unsubApi(
        '/api/unsubscribe/dashboard?email=' + encodeURIComponent(connectedEmail)
      );
      for (const j of dashData.jobs) jobStatus[j.senderKey] = j.status;
      renderSenderTable('unsub-unsubscribe-results', true);
      const dashBox = $u('#unsub-dashboard');
      dashBox.classList.remove('hidden');
      dashBox.replaceChildren(
        unsubEl('b', {}, 'Jobs:'),
        ` ${dashData.total} total — `,
        unsubEl('b', {}, `${dashData.counts.success} success`),
        `, ${dashData.counts.failed} failed, ${dashData.counts.manual_required} manual, ${dashData.counts.skipped_safelist} safelisted`
      );
    } catch {
      // ignore polling errors while batch runs
    }
  }, 500);

  try {
    const result = await unsubApi('/api/unsubscribe/execute', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: connectedEmail,
        senders,
        postAction: $u('#unsub-post-archive').checked ? 'archive' : 'none',
        allowHttpGet: $u('#unsub-allow-http-get').checked,
        groupBy: $u('#unsub-group-by').value,
      }),
    });
    for (const r of result.results) jobStatus[r.senderKey] = r.status;
    renderSenderTable('unsub-unsubscribe-results', true);
    await refreshDashboard();
  } finally {
    clearInterval(progressTimer);
  }
}

function showDeleteConfirm() {
  const senders = getSelectedSenders();
  const box = $u('#unsub-delete-results');
  if (!senders.length) {
    box.replaceChildren(unsubEl('p', { class: 'error' }, 'Select at least one sender in the scan results first.'));
    return;
  }
  pendingDeleteCount = senders.length;
  $u('#unsub-confirm-phrase').textContent = `DELETE ${pendingDeleteCount} SENDERS`;
  $u('#unsub-confirm-input').value = '';
  $u('#unsub-delete-confirm-box').classList.remove('hidden');
  box.replaceChildren();
  $u('#unsub-confirm-input').focus();
}

async function runDelete() {
  const senders = getSelectedSenders();
  const box = $u('#unsub-delete-results');
  const confirmBtn = $u('#unsub-confirm-delete-btn');

  if (!senders.length) {
    box.replaceChildren(unsubEl('p', { class: 'error' }, 'No senders selected.'));
    return;
  }

  const phrase = $u('#unsub-confirm-input').value.trim();
  const expected = `DELETE ${senders.length} SENDERS`;
  if (phrase !== expected) {
    box.replaceChildren(
      unsubEl('p', { class: 'error' }, `Type exactly: ${expected}`)
    );
    return;
  }

  const action = $u('#unsub-delete-action').value;
  confirmBtn.disabled = true;
  confirmBtn.textContent = 'Deleting…';
  box.replaceChildren(unsubEl('p', { class: 'spinner' }, `Deleting mail from ${senders.length} sender(s)…`));

  try {
    const result = await unsubApi('/api/unsubscribe/delete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: connectedEmail,
        senders,
        action,
        confirmPhrase: phrase,
        groupBy: $u('#unsub-group-by').value,
      }),
    });
    $u('#unsub-delete-confirm-box').classList.add('hidden');
    box.replaceChildren(
      unsubEl('p', { class: 'ok' }, `Cleanup complete for ${result.results.length} sender(s).`),
      unsubEl('pre', {}, JSON.stringify(result.results, null, 2))
    );
  } catch (e) {
    box.replaceChildren(unsubEl('p', { class: 'error' }, '⚠ ' + e.message));
  } finally {
    confirmBtn.disabled = false;
    confirmBtn.textContent = 'Confirm delete';
  }
}

async function runBlock() {
  const senders = getSelectedSenders();
  if (!senders.length) throw new Error('Select at least one sender');
  const result = await unsubApi('/api/unsubscribe/block', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: connectedEmail, senders, groupBy: $u('#unsub-group-by').value }),
  });
  $u('#unsub-delete-results').replaceChildren(
    unsubEl('p', { class: 'ok' }, `Block filters created for ${result.results.length} sender(s).`)
  );
  await renderSafelist();
}

async function runVerify() {
  const keys = [...selectedKeys];
  if (!keys.length) throw new Error('Select at least one sender');
  const result = await unsubApi('/api/unsubscribe/verify', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: connectedEmail, senderKeys: keys, groupBy: $u('#unsub-group-by').value }),
  });
  $u('#unsub-verify-results').replaceChildren(
    unsubEl(
      'table',
      {},
      unsubEl('tr', {}, unsubEl('th', {}, 'Sender'), unsubEl('th', {}, 'Still receiving'), unsubEl('th', {}, 'Recent count')),
      ...result.results.map((r) =>
        unsubEl(
          'tr',
          {},
          unsubEl('td', {}, r.senderKey),
          unsubEl('td', {}, r.stillReceiving ? 'Yes' : 'No'),
          unsubEl('td', {}, String(r.recentCount))
        )
      )
    )
  );
}

async function addSafelist(list) {
  for (const key of selectedKeys) {
    await unsubApi('/api/unsubscribe/safelist', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'add', list, key }),
    });
  }
  await renderSafelist();
}

async function renderSafelist() {
  const data = await unsubApi('/api/unsubscribe/safelist');
  $u('#unsub-safelist-display').replaceChildren(
    unsubEl('h3', {}, 'Safelist'),
    unsubEl('p', {}, unsubEl('b', {}, 'Never unsubscribe: '), data.neverUnsubscribe.join(', ') || '(none)'),
    unsubEl('p', {}, unsubEl('b', {}, 'Never delete: '), data.neverDelete.join(', ') || '(none)'),
    unsubEl('p', {}, unsubEl('b', {}, 'Blocklist: '), data.blocklist.join(', ') || '(none)')
  );
}

function showUnsubError(e) {
  const banner = $u('#banner');
  banner.replaceChildren(unsubEl('div', { class: 'error' }, '⚠ ' + e.message));
}

function initUnsubscribe() {
  if (unsubInitialized) return;
  unsubInitialized = true;

  const panel = document.getElementById('tab-unsubscribe');
  panel.addEventListener('click', (e) => {
    const id = e.target.id;
    if (id === 'unsub-run-scan') runScan().catch(showUnsubError);
    else if (id === 'unsub-run-unsubscribe') runUnsubscribe().catch(showUnsubError);
    else if (id === 'unsub-select-all') {
      scanSenders.forEach((s) => selectedKeys.add(s.key));
      renderSenderTable('unsub-scan-results', true);
      renderSenderTable('unsub-unsubscribe-results', true);
    } else if (id === 'unsub-select-none') {
      selectedKeys.clear();
      renderSenderTable('unsub-scan-results', true);
      renderSenderTable('unsub-unsubscribe-results', true);
    } else if (id === 'unsub-run-delete') showDeleteConfirm();
    else if (id === 'unsub-confirm-delete-btn') runDelete().catch(showUnsubError);
    else if (id === 'unsub-cancel-delete-btn') $u('#unsub-delete-confirm-box').classList.add('hidden');
    else if (id === 'unsub-run-block') runBlock().catch(showUnsubError);
    else if (id === 'unsub-run-verify') runVerify().catch(showUnsubError);
    else if (id === 'unsub-safelist-unsub') addSafelist('neverUnsubscribe').catch(showUnsubError);
    else if (id === 'unsub-safelist-delete') addSafelist('neverDelete').catch(showUnsubError);
  });

  panel.addEventListener('keydown', (e) => {
    if (e.target.id === 'unsub-confirm-input' && e.key === 'Enter') {
      e.preventDefault();
      runDelete().catch(showUnsubError);
    }
  });

  refreshGmailStatus().catch(showUnsubError);
  renderSafelist().catch(() => {});
}

window.initUnsubscribe = initUnsubscribe;

// app.js showBanner() runs before this script loads; init now if the unsubscribe tab is already active
const unsubTab = document.getElementById('tab-unsubscribe');
if (
  new URLSearchParams(location.search).get('tab') === 'unsubscribe' ||
  (unsubTab && !unsubTab.classList.contains('hidden'))
) {
  initUnsubscribe();
}
