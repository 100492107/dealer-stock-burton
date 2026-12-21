# Dealer Stock Manager (Burton)

Shared stock list for **Pentagon Burton Upon Trent**, synced from the public website and hosted on Vercel.

## How it works
- **`index.html`**: the whole app (sign-in, stock list, search, filters, vehicle details, sales desk, notes). Open browsers refresh stock and team edits every 5 minutes, and straight away when a tab is reopened.
- **`api/sync-stock.js`**: scrapes Pentagon Burton (used cars, new cars in stock, vans). Cars that have left the website become **Sold**, and team edits are kept. It writes `vehicles.json`, `sold_cars.json` and `images_map.json` in **one commit** (no commit at all if nothing changed), which triggers one Vercel redeploy.
- **`api/save-override.js`**: saves team edits (notes, PEG, sales desk status, features, SPOTiCAR…) to `overrides.json`. **Managers only.**
- **`api/login.js`**: sign-in for Manager and Sales users. Tokens last 12 hours.
- **`lib/`**: shared sign-in and GitHub helpers used by the API functions.

## Sync schedule
Vercel runs the sync at **09:00 and 18:00 UTC** every day (`crons` in `vercel.json`). Vercel schedules are always UTC, so these times don't move with British Summer Time; in summer that's 10:00 and 19:00 UK time. Browsers never trigger a sync themselves. A signed-in manager can also press **Sync stock** at any time.

> On Vercel's Hobby plan a scheduled job can start at any point within its hour (e.g. 09:00–09:59). On Pro it runs on the minute.

## Data files
| File | Written by | Contents |
|------|-----------|----------|
| `vehicles.json` | sync | All stock, plus sold/delivered history |
| `sold_cars.json` | sync | Sold/delivered archive |
| `images_map.json` | sync | Registration → photo URL |
| `overrides.json` | team edits | Manual data per registration |

## Vercel environment variables
| Name | Required | Purpose |
|------|----------|---------|
| `GITHUB_TOKEN` | yes | Lets the API read/write the data files in this repo (contents: read & write) |
| `MANAGER_PASSWORD` | yes | Manager sign-in (username `manager`, or `MANAGER_USER`) |
| `SALES_PASSWORD` | yes | Sales sign-in (username `sales`, or `SALES_USER`) |
| `AUTH_USERS_JSON` | no | Extra users: `[{"username":"…","password":"…","role":"manager"\|"sales","name":"…"}]` |
| `AUTH_SECRET` | recommended | Long random string used to sign sign-in tokens. If unset, `MANAGER_PASSWORD` is used. Setting or changing it signs everyone out once. |
| `CRON_SECRET` | recommended | Long random string. When set, only Vercel's scheduler (which sends it automatically) and signed-in managers can run the sync. Without it, the scheduler is recognised by its user agent. |

## Permissions
| Action | Sales | Manager |
|--------|:-----:|:-------:|
| View stock, details, notes | ✓ | ✓ |
| Sales desk, PEG, notes, features, edit/add vehicles | | ✓ |
| Sync stock now | | ✓ |

These rules are enforced by the API, not just hidden in the page.
