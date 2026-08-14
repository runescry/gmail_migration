# Google Calendar migration + Gmail bulk unsubscribe (local)

Two local-first tools in one repo:

1. **Calendar migration** — consolidate events from multiple source Google accounts into one target account.
2. **Bulk unsubscribe** — scan promotional/newsletter mail, unsubscribe in bulk (List-Unsubscribe POST, mailto, or Chromium), and optionally trash/delete historical messages.

Runs entirely on your machine as a local web app. Nothing is sent anywhere except directly to Google's OAuth and API endpoints.

| Tool | Tab | Audit log |
|------|-----|-----------|
| Calendar migration | Calendar migration | `migration-audit.log` |
| Bulk unsubscribe | Bulk unsubscribe | `unsubscribe-audit.log` |

Both tools live on the same page at http://localhost:3000/ — switch tabs at the top.

## Requirements

- Node.js 18+
- npm (for unsubscribe dependencies: `cheerio`, `playwright`)

Calendar migration uses only Node built-ins. Bulk unsubscribe requires `npm install`.

## 1. Register an OAuth app in Google Cloud Console

You need one OAuth client; every account authenticates through it.

1. Go to <https://console.cloud.google.com/> and create a new project.
2. **Enable APIs**: APIs & Services → Library → enable:
   - Google Calendar API (for calendar migration)
   - Gmail API (for bulk unsubscribe)
3. **Configure the OAuth consent screen**: APIs & Services → OAuth consent screen:
   - User type: **External** (unless all accounts are in one Workspace org).
   - Fill in the app name and your email for required contact fields.
   - Scopes are requested at runtime by each tool separately.
   - **Test users**: add every Google account you will connect. Keep the app in *Testing* mode.
4. **Create credentials**: APIs & Services → Credentials → OAuth client ID:
   - Application type: **Web application**.
   - Authorized redirect URIs: `http://localhost:3000/oauth2callback`
   - Copy the **Client ID** and **Client secret**.

### Scopes by tool

| Tool | Scopes |
|------|--------|
| Calendar | `calendar`, `openid`, `email` |
| Unsubscribe | `gmail.readonly`, `gmail.modify`, `gmail.send`, `openid`, `email` |

## 2. Configure and run locally

```bash
cp credentials.example.json credentials.json
# edit credentials.json — paste in your client_id and client_secret

npm install
# installs cheerio + playwright; postinstall downloads Chromium

node server.js
# → Open http://localhost:3000/  (use tabs to switch tools)
```

To use a different port, run `PORT=3001 node server.js` and register `http://localhost:3001/oauth2callback` as the redirect URI.

---

## Calendar migration

| Step | Status |
|------|--------|
| 1. Connect accounts (OAuth, one target + N sources) | implemented |
| 2. Select source calendars | implemented |
| 3. Dry run — review every event | implemented (read-only) |
| 4. Migrate | implemented |
| 5. Verify | planned |
| 6. Delete from source (typed confirmation) | planned |

### Usage

1. Connect the **target** account first, then each **source** account.
2. Select calendars to migrate from each source.
3. Run the dry run to review events (read-only).
4. Run migration when ready.

Tokens are stored in `tokens/` (gitignored). Revoke access at <https://myaccount.google.com/permissions> when done.

---

## Bulk unsubscribe

| Step | Description |
|------|-------------|
| 1. Connect Gmail | Separate OAuth flow with Gmail scopes |
| 2. Scan (dry run) | Groups senders from Promotions / has:unsubscribe; read-only |
| 3. Unsubscribe | RFC 8058 POST, mailto, HTTP GET (opt-in), or Chromium fallback |
| 4. Bulk cleanup | Trash or permanently delete; typed confirmation required |
| 5. Verify & safelist | Check if still receiving; never-unsubscribe / never-delete lists |

### Unsubscribe mechanisms

- **One-click POST** — `List-Unsubscribe` + `List-Unsubscribe-Post: List-Unsubscribe=One-Click` (preferred)
- **Mailto** — sends unsubscribe email via Gmail API
- **HTTP GET** — only with explicit opt-in (may be tracking links)
- **Browser (Chromium)** — Playwright clicks through multi-step unsubscribe pages; captcha/login pages marked `manual_required`

### Safety properties

- Scan is strictly read-only
- Unsubscribe and delete require explicit per-sender selection
- Bulk delete requires typing `DELETE N SENDERS` exactly
- Safelist prevents touching protected senders
- Job state persisted in `unsubscribe-state.json` (resume after restart)
- Server binds to `127.0.0.1` only
- Screenshots from browser jobs saved to `unsubscribe-screenshots/` (gitignored)

### Playwright

If browser unsubscribes fail with "Playwright is not installed":

```bash
npx playwright install chromium
```

---

## Cleanup

```bash
rm -rf tokens/ unsubscribe-screenshots/
rm credentials.json unsubscribe-state.json safelist.json
rm migration-audit.log unsubscribe-audit.log
```

Revoke the app for each account at <https://myaccount.google.com/permissions>.

## Gitignored files

- `credentials.json`, `tokens/`
- `migration-audit.log`, `unsubscribe-audit.log`
- `migration-state.json`, `unsubscribe-state.json`, `safelist.json`
- `unsubscribe-screenshots/`, `node_modules/`
