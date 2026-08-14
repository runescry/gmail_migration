# Google Calendar migration tool (one-time, local)

Consolidates personal Google Calendar events from multiple **source**
accounts into a single **target** account, then (after an explicit,
verified confirmation) deletes them from the sources.

Runs entirely on your machine as a local web app. Zero npm dependencies —
only Node.js 18+ is required. Nothing is sent anywhere except directly to
Google's OAuth and Calendar APIs. Every action is appended to
`migration-audit.log`.

## Current state

| Step | Status |
|---|---|
| 1. Connect accounts (OAuth, one target + N sources) | ✅ implemented |
| 2. Select source calendars | ✅ implemented |
| 3. Dry run — review every event, RRULEs in plain language, skips flagged | ✅ implemented (read-only) |
| 4. Migrate | 🔜 built after Step 3 output is verified |
| 5. Verify | 🔜 |
| 6. Delete from source (typed confirmation) | 🔜 |

Steps 4–6 are deliberately not implemented yet so the RRULE handling and
dry-run UI can be verified first. The tool performs **no writes and no
deletes** in its current state.

## 1. Register an OAuth app in Google Cloud Console

You need one OAuth client; every account (target and sources) authenticates
through it.

1. Go to <https://console.cloud.google.com/> and create a new project
   (e.g. `calendar-migration`). Any Google account can own the project —
   it does not have to be one of the migration accounts.
2. **Enable the Calendar API**: APIs & Services → Library → search
   "Google Calendar API" → Enable.
3. **Configure the OAuth consent screen**: APIs & Services → OAuth consent
   screen:
   - User type: **External** (unless all accounts are in one Workspace org).
   - Fill in the app name (anything, e.g. "Calendar migration") and your
     email for the required contact fields.
   - Scopes: you can skip adding scopes here; the app requests them at
     runtime (`https://www.googleapis.com/auth/calendar`, `openid`, `email`).
   - **Test users**: add the email address of the target account AND every
     source account. Keep the app in *Testing* mode — do not publish it.
     (Testing-mode refresh tokens expire after 7 days, which is fine for a
     one-time migration.)
4. **Create credentials**: APIs & Services → Credentials → Create
   credentials → OAuth client ID:
   - Application type: **Web application**.
   - Authorized redirect URIs: `http://localhost:3000/oauth2callback`
   - Create, then copy the **Client ID** and **Client secret**.

## 2. Configure and run locally

```bash
cp credentials.example.json credentials.json
# edit credentials.json — paste in your client_id and client_secret

node server.js
# → Open http://localhost:3000
```

Requires Node.js 18 or newer (`node --version`). To use a different port,
run `PORT=3001 node server.js` and register
`http://localhost:3001/oauth2callback` as the redirect URI instead.

## 3. Use the web UI

1. **Step 1 — Connect accounts.** Connect the target account first, then
   each source account. Google's account chooser opens each time, so pick
   the right account. Tokens are stored per-account in `tokens/`
   (gitignored) and exist only for the duration of the migration — delete
   the `tokens/` directory when you're done, and/or revoke access at
   <https://myaccount.google.com/permissions>.
2. **Step 2 — Select calendars.** Each source account's calendars are
   listed with checkboxes (primary is preselected). Read-only calendars are
   flagged: they can be migrated from but not deleted from later.
3. **Step 3 — Dry run.** Fetches every event from the selected calendars
   (read-only) and shows what would be migrated:
   - Recurring series appear as **one row** with the RRULE translated to
     plain language (e.g. "weekly on Mondays until 31 Dec 2026") plus the
     raw RRULE underneath. They will be recreated as true recurring events,
     never expanded into one-offs.
   - Modified instances of a series (a moved/renamed occurrence) and
     cancelled instances are listed under their series and will be
     re-attached to the new series during migration.
   - Events where the target account is already an attendee (or the
     organizer) are flagged **SKIP** in yellow — they already appear on the
     target calendar via the invite and won't be duplicated.

## What gets preserved on migration (Step 4, upcoming)

Title, description, location, start/end time **with original timezone**,
attendees (as metadata, without emailing them), reminder overrides, colour,
visibility, and — critically — recurrence: the same RRULE/RDATE/EXDATE
lines are written to the target, and modified/cancelled instances are
re-applied to the new series.

## Safety properties

- Steps 1–3 are strictly read-only against Google Calendar.
- Deletion (Step 6) will only unlock after the verification pass (Step 5)
  is clean, and requires typing a confirmation phrase.
- `credentials.json`, `tokens/` and `migration-audit.log` are all
  gitignored — no secrets or personal data get committed.
- The server binds to `127.0.0.1` only.

## Cleanup after the migration

```bash
rm -rf tokens/            # local OAuth tokens
rm credentials.json       # your OAuth client secret
```

Then revoke the app for each account at
<https://myaccount.google.com/permissions> and delete (or keep) the Google
Cloud project.
