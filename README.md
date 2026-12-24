# Prezlab marketing reports

A small password-protected reporting app. It reads GA4, Search Console, Google Ads and Meta Ads through Windsor.ai and shows an overview plus one page per source, for the last 7, 28 or 90 complete days compared with the period before.

No dependencies: `node server.js` (Node 20 or newer).

## Settings (environment variables)

| Name | What it is |
|---|---|
| `DASHBOARD_PASSWORD` | Password for signing in |
| `WINDSOR_API_KEY` | Windsor.ai API key |
| `SESSION_SECRET` | Optional. Keeps people signed in across restarts |

Set these in the host's environment settings, never in code.

## Adding a client

Add an entry to `CLIENTS` at the top of `server.js` with the account IDs shown in Windsor.ai.

## Notes

- Answers from Windsor.ai are kept for 30 minutes to stay well inside its daily request limit.
- Search Console data arrives two to three days late.
