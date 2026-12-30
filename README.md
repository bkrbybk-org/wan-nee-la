# wan-nee-la (วันนี้ลา)

[![CI](https://github.com/bkrbybk-org/wan-nee-la/actions/workflows/ci.yml/badge.svg)](https://github.com/bkrbybk-org/wan-nee-la/actions/workflows/ci.yml)

Employee leave tracker on Cloudflare Workers. "wan nee la" is Thai for *on leave today*.

- Global calendar — who is out, which day. A month grid at every width: names on a laptop, dots on a phone, and a panel for the chosen day — who is away, then what is coming up. Click a day to see it, its + to book it, an entry to open it, drag an entry to move it.
- Self-serve booking with half-day granularity, and a note that is private unless you share it. Edit or remove afterwards, undo a cancel or a move within ten minutes; every change is recorded. A refused booking comes back to the form with what you typed and the offending field marked.
- Personal dashboard — days remaining per leave type, and the year's days off month by month. An upcoming sidebar on the calendar, and a month/year jump for planning further out.
- A 09:00 Asia/Bangkok notification on weekdays, only on days someone is away — "วันนี้ Mai, Nok ลา" — to subscribed browsers (free). A LINE group post is built too but off by default (billed per member). A week-ahead post on Mondays.
- For admins: quotas, leave types, public holidays (paste a year's list), and a CSV export for HR.
- Behind Cloudflare Access. Material 3 interface in English or Thai, mobile and laptop layouts, System/Light/Dark themes.

Hono + Hono JSX (SSR) + D1. No frontend framework; the client bundle is ~18kb of progressive enhancement and every page works without it.

## Setup

Needs Node 24 (`.nvmrc`) — the test scripts import `.ts` directly via type stripping.

```bash
nvm use && npm install
```

`wrangler.jsonc` is committed as a **template**. Copy it and fill in your own values:

```bash
cp wrangler.jsonc wrangler.local.jsonc
```

Edit `wrangler.local.jsonc` and replace the `REPLACE_ME_*` placeholders:

| Placeholder | Where it comes from |
| --- | --- |
| `REPLACE_ME_ACCOUNT_ID` | Cloudflare dashboard, or drop the key and export `CLOUDFLARE_ACCOUNT_ID` |
| `REPLACE_ME_HOSTNAME` | the hostname staff will use; its zone must be in the same account |
| `REPLACE_ME_DATABASE_ID` | `wrangler d1 create wan-nee-la` |
| `ACCESS_TEAM_DOMAIN` / `ACCESS_AUD` | your Access application (see Deploying) |

`wrangler.local.jsonc` is gitignored, and every npm script prefers it when present. That keeps one company's account, hostname and Access application out of a public clone.

## Local development

```bash
npm run db:init && npm run db:seed
```

`db:init` applies the migrations this database has not had yet and records
them in its `applied_migrations` table, so it is safe to run again after
pulling a new one. A local database made before that table existed is refused
once; record it with `node scripts/migrate.mjs --local --baseline
0011_leave_type_active.sql` (or delete `.wrangler/state` and start over).

Cloudflare Access cannot run locally, so create `.dev.vars` (gitignored) to log in as a fixed user:

```bash
printf 'DEV_AUTH_BYPASS=1\nDEV_EMAIL=you@example.com\n' > .dev.vars
```

> `DEV_AUTH_BYPASS=1` skips identity verification entirely. It is for `wrangler dev` only, and it signs in only a caller on the same machine (`CF-Connecting-IP` is loopback) — left on in production it would sign in nobody, rather than hand every visitor a session as `DEV_EMAIL`. `/health` reports whether it is on.

```bash
npm run dev
```

The first account to sign in becomes the admin.

`npm run preview` is the same with nothing to set up but the database: it
builds the client bundle and the Swagger files, then serves the template config
on port 8799, signed in as `dev@example.com`. It is what `.claude/launch.json`
starts, for previewing a change in Claude Code's browser pane. It ignores
`wrangler.local.jsonc`, so a worktree without the real config previews the same
as the main checkout.

## Checks

```bash
npm run typecheck && npm run lint && npm test
```

`npm test` runs thirteen suites — date arithmetic, booking rules, carry-over, the LINE digest,
Web Push against RFC 8291's worked example, sending the digest, database writes
that two people make at once, holiday-list parsing, the leave
reports behind the HR export, the development sign-in bypass, migration
tracking, what `ship` refuses, and the string catalogue's own health — then checks that `public/openapi.yaml` accounts
for every route, that the committed `public/openapi.json` still matches it
(`npm run build:spec` regenerates it), and that the API Shield copy still
builds from it.

`npm run lint` is ESLint, tuned to the existing style rather than reshaping it.
CI runs it.

`npm run test:smoke` additionally boots a worker against a scratch database and
exercises the HTTP layer over all 44 routes — CSRF, ownership checks, note
visibility across two identities, booking rules, the audit trail, security
headers, the digest's decisions and the LINE webhook signature. It needs no
secrets and makes no outbound calls. Every `check(` and `eq(` written in the
file has to actually run, so a section that dies early fails the suite by name.

`npm run test:browser` covers what the smoke suite cannot see: the calendar's
own script. It boots the worker on a scratch database, starts headless Chrome
and drives it over the DevTools protocol — tapping and swiping the phone's day
card, the busy-day count, swiping months, the notification invitation, the
entry popup, dragging a booking to another day, removing one and undoing it,
booking from an empty day, and the Thai interface. No Playwright or Puppeteer:
Node's own WebSocket talks to Chrome. Chrome is found at `$CHROME_PATH`, the
macOS install location, or on `PATH`; with none the run fails rather than
passing on nothing. CI runs it.
`BROWSER_SHOTS=<dir> npm run test:browser` also saves screenshots of the phone
calendar, in English and in Thai.

It also runs axe-core's accessibility rules on nine pages, and compares nine
screenshots — the month on a phone (light, dark, Thai) and a laptop, the booking
dialog, My leave, a booking's page, and admin People on both — with references in `scripts/visual/<platform>/`, since fonts
differ between operating systems. They are of March 2030, with fixed bookings
and the date-dependent parts blanked, so they do not change with the calendar.
A failure writes the actual shot and a diff, with what moved in red. After a
deliberate visual change, `UPDATE_VISUAL=1 npm run test:browser` re-records
them; for Linux, take them from the `visual-<sha>` artifact of the CI run.

`npm run coverage` runs all of these again on a copy of the code with line
counters in it, prints a table and writes `coverage/lcov.info`, which CI hands to
SonarCloud. It builds only into `coverage/`, which is gitignored; nothing it
makes can be deployed.

`node scripts/palette.mjs` regenerates the Material 3 colour roles, checks every
pair the stylesheet paints against WCAG AA, and fails if the values in
`public/app.css` are not the ones it generates. CI runs it.

CI runs the same checks on every pull request, on every push to `main` and once a day, plus a client and Worker build, and asserts that no local-only file or credential-shaped string has been committed. It needs no secrets, so it also runs on pull requests from forks.

To fire the scheduled handler by hand against `npm run dev`:

```bash
curl "http://127.0.0.1:8787/cdn-cgi/local/scheduled"
```

It logs one JSON line per job. On a weekend or a public holiday that line says
so rather than sending — which is the expected result, not a failure.

## Carrying unused leave into the next year

Off: unused days are lost at New Year. To change that, open a leave type under
`/admin/types` and set **Carry-over of unused days**: the most days one person may
take along (0 is off), the month they must be used by, and the first year that
receives any. No deploy is needed.

- Days arrive on 1 January, not before: until then the old year can still be booked.
- They are used before the year's own days, pay only for leave that *starts* by the
  end of that month, and do not carry on a second time.
- Someone who had no allowance in the old year, such as a newcomer, carries nothing.
- Nothing is stored, so a change to the rule changes every year since the first one,
  and turning it off takes away days people may already have used.

## Deploying

```bash
npm run db:init:remote && npm run db:seed:remote && npm run deploy
```

That is the first deploy. After it, CI tests a change before it is live, and
`main` accepts only commits CI has passed:

1. Commit on a branch, push it and open a pull request.
2. When CI is green, ship that commit from the same checkout with the command below.
3. Commit the docs on the branch, push, and wait for CI again.
4. Move `main` to it with `git push origin HEAD:main`, which also closes the pull
   request as merged. Not the merge button's squash or rebase: those make a new
   commit, one that was neither tested nor shipped.

```bash
npm run ship
```

It asks GitHub whether CI passed on exactly the commit checked out here, with
nothing uncommitted, nothing on `main` missing from it, and the same packages
installed. It refuses a config that would open the app without
Access, deploys, then checks
production — the new version is the one serving, Access still fronts `/health`
and `/`, production D1 answers a read, and API Shield still blocks every
schema violation (`shield:probe`). It stops at the first failure. Run
from a git worktree, it borrows `wrangler.local.jsonc` from the main checkout
for the deploy and removes it afterwards. Production records which migrations
it has had, so `ship` knows what is pending — and refuses to deploy over a
pending one until told to apply it. Read the file first, then:

```bash
npm run ship -- --migrate
```

When GitHub is down, or for a security fix that must be live before anyone can
read it, test here instead. This allows uncommitted changes:

```bash
npm run ship -- --local-tests
```

`npm run db:status:remote` lists what production has had and what is pending.

**Every deploy replaces the Worker's vars with the ones in
`wrangler.local.jsonc`.** A var changed in the dashboard, or by a deploy from
another copy of the config, is silently overwritten (docs/ISSUES.md #40). Keep
that file the one source of truth. `npm run ship` compares it with the live
Worker before deploying and refuses if a var would be overwritten or deleted,
naming the vars but never printing their values. If the config is the one that
is right — a change you made on purpose — pass `-- --accept-var-changes`.
`npm run ship -- --check-drift` runs that comparison alone. A plain `npm run
deploy` still only warns.

Then, in order:

1. Create a **Cloudflare Access** application on your hostname. Put its team domain and AUD tag into `wrangler.local.jsonc` and redeploy. The app fails closed while they are empty, so nothing is served until this is done.
2. Leave `workers_dev` and `preview_urls` at `false`; `npm run ship` insists on both. Access protects the custom hostname only, so a `workers.dev` route would be an unauthenticated bypass to everyone's leave data. Verify after deploying: the `workers.dev` URL must 404.
3. Check `/health` — `accessConfigured` must be `true` and `devAuthBypass` must be `false`. It answers 503 if D1 is unreachable.
4. Sign in. **Whoever signs in first becomes the admin**, so make sure it is the right person.
5. Optionally, watch it. `.github/workflows/uptime.yml` checks `/health` every 15 minutes once the `HEALTH_URL` secret is set, and a failed run emails you. Access has to let it through: either a **Bypass** rule on `/health`, or an Access service token in the `CF_ACCESS_CLIENT_ID` and `CF_ACCESS_CLIENT_SECRET` secrets.

## Turning on the LINE post

Optional — the app is fully functional without it, and the channel is **off by default** behind `LINE_ENABLED`: an absent variable never starts it sending. LINE Notify was shut down on 2025-03-31, so this uses the Messaging API.

1. Create a LINE Official Account with a Messaging API channel, turn on **Allow bot to join group chats** (LINE Developers Console, Messaging API tab; off by default), invite the bot to the group, and in the OA Manager disable Auto-reply and enable Webhook.
2. Set the webhook URL to `https://<your-host>/line/webhook`, and add an Access **Bypass** rule for that path — otherwise LINE's requests are sent to the login page and the group id is never captured.
3. Set the two secrets. They never go in a config file:
   ```bash
   wrangler secret put LINE_CHANNEL_ACCESS_TOKEN
   ```
   ```bash
   wrangler secret put LINE_CHANNEL_SECRET
   ```
4. Post any message in the group. The webhook captures the group id, once; check it on `/admin/notifications`. The first group the bot hears from is the one taken, so do this before anyone else can add the bot, or pin the id in `LINE_GROUP_ID`, which always wins. To move to another group later, use **Forget this group** there.
5. Set `"LINE_ENABLED": "1"` in `wrangler.local.jsonc` and redeploy. Until then `/admin/notifications` reports the channel as switched off, whatever the secrets say.
6. Drop the "Not enabled yet" wording from the LINE tag and operation in `public/openapi.yaml`, then `npm run build:spec`. `/docs` says the channel is off until you do.
7. Use **Preview** on `/admin/notifications`, then **Send now**.

LINE bills a group push **per member**, so a 20-person group is up to ~520 messages a month (about 22 weekday posts plus four Monday week-ahead posts, × 20). The job skips weekends, public holidays, and days with nobody on leave. See [docs/ISSUES.md](docs/ISSUES.md) #2.

## Turning on browser notifications

Optional, free, and independent of LINE: subscribers get a notification at 09:00 on weekdays when someone is away — titled `วันนี้ <names> ลา`, three names then a count — from the same job that would post to LINE. Days nobody is away send nothing.

1. Generate a VAPID keypair. Once, ever — regenerating it silently invalidates every existing subscription, because a browser binds its subscription to the key that created it.

   ```
   npm run vapid
   ```

2. Put the **public** key and a contact address in `wrangler.local.jsonc`. The public key is not a secret; every subscribing browser is given it.

   ```jsonc
   "VAPID_PUBLIC_KEY": "B...",
   "VAPID_SUBJECT": "mailto:you@example.com"
   ```

3. Store the **private** key as a secret. Anyone holding it can push to every subscriber.

   ```
   npx wrangler secret put VAPID_PRIVATE_KEY --config wrangler.local.jsonc
   ```

4. Deploy, then click the **bell** beside the light/dark toggle and turn notifications on. **Send a test** proves the whole path without waiting for 09:00.

Leave `VAPID_PUBLIC_KEY` empty to keep the feature off: the bell disappears from the header and the digest skips the channel.

**On iPhone and iPad** this only works from an installed web app — Share → *Add to Home Screen*, then turn notifications on from there. Safari tabs have no Push API at all (docs/ISSUES.md #21). Android Chrome works in an ordinary tab.

## When someone leaves

Two steps, and both are needed:

1. **In Cloudflare Access**, remove them from the policy. They can no longer sign in.
2. **In the app**, open them under `/admin/people`, untick *Active* and save. They drop off the calendar, the feeds and the 09:00 notification, and their own browsers stop being notified.

Access alone does not stop notifications: a browser that subscribed keeps its subscription without signing in, and goes on being told who is away until step 2. Nothing is deleted; admins still see their history.

## The JSON feed

`GET /api/v1/leave?from=2026-01-01&to=2026-12-31` returns confirmed leave over a
range, and `&user=someone@example.com` narrows it to one person. Emails never
appear in that response; there, an address is input only.

`GET /api/v1/holidays?from=&to=` returns the public holidays in a range: the
days that cost nobody a day of leave, and the only feed here about no person at
all.

`GET /api/v1/balances?year=&user=` returns entitlement, days carried over, days
taken and days remaining per person per leave type. **Admins and service tokens only** — how
much sick leave a colleague has used is not company-wide reading. Your own
balances are on `/me`.

`GET /api/v1/leave/by-date?from=&to=` returns the same leave grouped by calendar
date instead of by booking — one entry per date, listing who is away and which
part of the day (`full_day`, `morning`, `afternoon`). This one **does** carry
email addresses, so that an integration has a stable identifier per person.
Capped at 366 days.

Full reference at `/docs`.

## Letting a machine read the feeds

A rota board or a bot cannot sign in: Access service tokens carry no email, and
every row here is keyed by one. Four read-only feeds accept them anyway,
under two gates that are deliberately in different places:

1. In Access, create a **service token** and add a policy on this application
   with a **Service Auth** include for it.
2. Name it in `SERVICE_TOKENS` in `wrangler.local.jsonc`, comma-separated, and
   deploy. Empty — the default — means no machine may call the app at all.

The caller then sends the token's two headers:

```bash
curl -H "CF-Access-Client-Id: $ID" -H "CF-Access-Client-Secret: $SECRET" \
  "https://<your-host>/api/v1/leave/by-date?from=2026-09-01&to=2026-09-30"
```

A service token may read four feeds — `/api/v1/leave`,
`/api/v1/leave/by-date`, `/api/v1/holidays` and `/api/v1/balances` — and
nothing else: no pages, no admin, no writes, and not the booking preview, which
costs a real person's quota to compute. It never receives a note — not even a
shared one, since a token is not the colleague it was shared with. Anything
else answers 403 naming the token.

## Cloudflare API Shield

`public/openapi.yaml` is OpenAPI 3.1. API Shield's schema validation accepts
only 3.0.x — uploading the 3.1 file fails with `cannot unmarshal !!seq into
string`. Upload the derived copy instead:

```bash
npm run openapi:shield
```

That writes `dist/wan-nee-la-openapi-<fingerprint>.json` — one file, replacing
any older one, named for the spec's validation fingerprint so the dashboard
row says which schema it is. OpenAPI 3.0.3, the ten JSON
operations, request schemas only (API Shield does not validate responses), and
`servers` set to your real hostname from `wrangler.local.jsonc`. It names the
hostname, so it stays in the gitignored `dist/`. `npm test` builds it from the
spec on every run, so a 3.1-only construct fails there rather than in the
dashboard.

The other 33 routes — HTML pages, the CSV export and form posts — are deliberately not in the
spec. So do **not** deploy API Shield's fallthrough rule ("mitigate requests to
unidentified endpoints") on this hostname: it would block the whole app.
Upload with a token that has the **API Gateway** permission, rather than by
hand:

```bash
export CLOUDFLARE_API_TOKEN=…
npm run openapi:shield && npm run shield:upload -- --activate --prune
```

`--activate` switches validation on for the new schema, `--prune` removes this
script's earlier uploads. It never creates the WAF rule: uploading supplies the
detection, and blocking stays a rule you deploy deliberately.

**A path or parameter change means a re-upload.** The schema names paths
exactly, so after any change to what the API accepts, run `npm run
openapi:shield` and upload the file again — until you do, those operations are
simply not validated. Moving to `/api/v1/…` on 2026-09-21 left the whole API
unvalidated until the re-upload, which `npm run shield:probe` shows plainly.

`npm run ship` warns when that has happened: it compares a fingerprint of what
the spec validates — paths, parameters, request bodies, not the prose — with
the one in `scripts/shield-uploaded.json`, the schema last known to be
uploaded. `shield:upload` updates that file; after a dashboard upload, run
`npm run openapi:shield -- --mark-uploaded`. Either way, commit it.

That file is only a record. To check what API Shield actually holds, fingerprint
the schema itself:

```bash
npm run shield:check -- ~/Downloads/wan-nee-la-openapi-<fingerprint>.json
```

with the file downloaded from the dashboard (**Uploaded schemas → ⋯ →
Download**), or with no arguments and `CLOUDFLARE_API_TOKEN` set (API Gateway:
Read), which fetches every upload in the zone. With no arguments and no token
it checks the file this checkout would upload, and prints its full path — the
quickest way to find what to upload; it says nothing about the edge. It prints each schema's
fingerprint beside the repo's, flags a file whose name claims a fingerprint its
content does not have, and exits non-zero when the repo's spec is not among
them. With a token in the environment, `ship` runs it too.

After a dashboard upload, check **API Shield → Schema validation** filtered to
this schema: all ten endpoints listed, a **new** endpoint added to Endpoint
Management (the upload offers it, and skipping that leaves it unvalidated), and
each one's action **Block** — the page's default action is Log, and an endpoint
left on the default blocks nothing. Then run the probe. On 2026-10-19 it took
three rounds to get all 16 violations blocked, and each intermediate state
looked fine in the dashboard.

An uploaded schema only *detects*: it sets
`cf.schema_validation.uploaded.violated` and blocks nothing. Enforcement is a
WAF custom rule on that field, scoped to this hostname — start it on **Log**,
switch to **Block** once the log is quiet.

```bash
npm run shield:probe
```

sends ~30 anonymous requests to production, at least one schema-compliant
and one schema-breaking request per operation, and prints each one's status and Ray ID.
Nothing it sends can change data. Compliant requests should get Access's 302;
with a blocking rule in place, breaking ones get a 403 from the edge instead.
On Log, both look the same from outside — look the Ray IDs up in Security →
Analytics.

### Checked daily

`.github/workflows/shield.yml` runs the probe every morning, because a dashboard
edit can switch enforcement off without a deploy. It needs the app's hostname in
the `PROBE_HOST` secret, and fails if that is missing.

## Dependency updates

`.github/dependabot.yml` opens a weekly pull request for Hono and Wrangler, and
one for the GitHub Actions the workflows use. Nothing else is bumped on a
timer. Security fixes for any package come from **Dependabot security
updates**, a switch under the repository's *Settings → Code security*, not
from this file.

## Docs

| File | What |
| --- | --- |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | Stack, auth model, D1 schema, routes, notification flow, bindings |
| [docs/PLAN.md](docs/PLAN.md) | Forward backlog, with an owner per item |
| [docs/PROGRESS.md](docs/PROGRESS.md) | Current state, decisions log, what was verified |
| [docs/ISSUES.md](docs/ISSUES.md) | Open risks, accepted trade-offs, unresolved questions |
