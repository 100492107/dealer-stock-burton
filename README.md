# Dealer Stock Manager (Burton)

Shared stock list for **Pentagon Burton Upon Trent**, synced from the public website and hosted on Vercel.

## How it works
- **`index.html`**: the whole app (sign-in, stock list, search, filters, vehicle details, sales desk, notes). Open browsers refresh stock and team edits every 5 minutes, and straight away when a tab is reopened.
- **`api/sync-stock.js`**: scrapes Pentagon Burton (used cars, new cars in stock, vans). Cars that have left the website become **Sold**, and team edits are kept. It writes `vehicles.json`, `sold_cars.json` and `images_map.json` in **one commit** (no commit at all if nothing changed), which triggers one Vercel redeploy.
- **`api/save-override.js`**: saves team edits (notes, PEG, sales desk status, features, SPOTiCAR…) to `overrides.json`. **Managers only.**
- **`api/login.js`**: sign-in for Manager and Sales users. Tokens last 12 hours.
- **`lib/`**: shared sign-in and GitHub helpers used by the API functions.

## Sold → Delivered → removed
- A car that leaves the website (or that a manager marks Sold) is **Sold**.
- **7 days** after its sold date it moves to **Delivered** automatically.
- **7 days** after that it is **removed** from the list completely.
- Start-up: cars already sold for 7+ days when this went live moved to Delivered on **21 Dec 2026**, so they are removed on **28 Dec 2026** (`LIFECYCLE_START`). It stays in git history, and a registry in `removed.json` stops it reappearing.
- Managers can mark a car Delivered early, and can **Remove** any Sold, Delivered or hand-added car straight away. Cars still on the Pentagon website can't be removed; they move to Sold by themselves when they come off.

## Adding cars by hand
"+ Add vehicle" saves the car for the whole team. The sync keeps it (it isn't marked Sold for being missing from the website). If the same registration later appears on Pentagon, the website listing takes over.

## Managers changing website details
In **Edit vehicle**, a manager can change a website car's price, specification, mileage, year, gearbox, fuel, colour and "In stock since" date. The change is shared with everyone (`site_edits` in `overrides.json`, which stores the manager's value plus the website value at the time). It shows until Pentagon changes that same detail; then the website's value is used again. A lower manager price shows the website price as the WAS price. Setting a field back to the website value removes the edit. Registration, make, model, doors, body and photo always come from the website.

**Number of owners** is set by a manager in Edit vehicle (a whole number, 0–20) and shows on the card, the details screen and list view. Blank until a manager fills it in.

**Offers & benefits** is a free-text field in Edit vehicle. Leave it blank if the car has none.

## Sync safety checks
A sync is **skipped, with nothing changed** if:
- any Pentagon list (used cars, new cars, vans) fails to load,
- a list comes back exactly at its size limit (it may be cut short),
- no used cars come back, or fewer than half of the cars that were on the site.

A manager can choose "Sync anyway" for the last two, for example after a genuine big stock change. If a listing can't be read properly (no registration found), no cars are marked Sold on that run. The next sync tries again.

**Cars whose id changes.** New cars have no registration on Pentagon. Until a photo appears they're stored as `NEW<listing id>`; after that, as the stock number in the photo link. A car can also get a new registration (e.g. a private plate). The sync matches on Pentagon's listing id, so the car keeps its notes, peg and history under the new id and the old id is never marked Sold. A temporary `NEW…` id never replaces a better one.

## Sync schedule
Vercel runs the sync at **09:00 and 18:00 UTC** every day (`crons` in `vercel.json`). Vercel schedules are always UTC, so these times don't move with British Summer Time; in summer that's 10:00 and 19:00 UK time. Browsers never trigger a sync themselves. A signed-in manager can also press **Sync stock** at any time.

> On Vercel's Hobby plan a scheduled job can start at any point within its hour (e.g. 09:00–09:59). On Pro it runs on the minute.

## Data files
| File | Written by | Contents |
|------|-----------|----------|
| `vehicles.json` | sync | All stock, plus sold/delivered history |
| `sold_cars.json` | sync | Sold/delivered archive |
| `images_map.json` | sync | Registration → photo URL |
| `overrides.json` | team edits | Manual data per registration (incl. hand-added cars, removals) |
| `removed.json` | sync | Registrations removed in the last year, so they don't come back |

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
