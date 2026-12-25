# wan-nee-la — Issues, risks, open questions

Status: `open` | `resolved` | `accepted` (known, living with it)

---

## #1 — LINE Notify is dead. Messaging API is the only path. `resolved`

LINE Notify terminated **2025-03-31**; all API access ended 2025-04-01 and the docs site was removed 2025-05-12. Any tutorial using a `notify-api.line.me` token no longer works.

Replacement: LINE Messaging API push.

```
POST https://api.line.me/v2/bot/message/push
Authorization: Bearer <LINE_CHANNEL_ACCESS_TOKEN>
X-Line-Retry-Key: <uuid>
{ "to": "<groupId>", "messages": [ ... ] }
```

Consequences vs. the old Notify flow:
- Needs a LINE Official Account + Messaging API channel, not a personal token.
- The bot must be **invited to the group**; it can only push to groups it belongs to.
- The group ID is not visible in the LINE app. It arrives in a webhook event (`join`, or any `message` event from the group) as `source.groupId`. Hence the `/line/webhook` route — capture it once, store in `app_config`, done.
- Push is metered; Notify was free. See #2.

Sources: [End of service for LINE Notify](https://notify-bot.line.me/closing-announce), [Messaging API overview](https://developers.line.biz/en/docs/messaging-api/overview/)

---

## #2 — LINE push cost: messages are billed **per group member**, not per message `open`

LINE counts a push to a group as one message *per person in the chat*. A push with 4 message objects to a 5-person group = 5 messages counted.

So a daily 09:00 post to a group of N people costs **N × (days with leave)** per month, not 30.

| Group size | Worst case (~26 posts/mo: 22 weekdays + 4 Mondays) |
| --- | --- |
| 10 | 260 |
| 20 | 520 |
| 40 | 1,040 |

Free allowance depends on the OA subscription plan and **varies by country** — Thailand's plan tiers differ from Japan's. Must be checked in the LINE OA Manager for the actual account (task 0.4).

Mitigations already in the design:
1. **Skip the push when nobody is on leave** (ARCHITECTURE.md, step 4). Realistically cuts volume 30–50%.
2. Skip weekends and company holidays entirely.
3. One push per day, never per-person.

If the allowance still doesn't fit: fall back to a Cloudflare Email Service digest, or upgrade the OA plan. Decide after 0.4.

Source: [Messaging API pricing](https://developers.line.biz/en/docs/messaging-api/pricing/)

**2026-10-18, checked again for Thailand** (secondary sources; confirm in the OA Manager): the free plan is about 300 messages a month, Basic about 1,280 THB for 15,000, Pro about 1,780 THB for 35,000, before VAT. A group of ten only just fits the free plan; anything larger needs a paid one. It has to be a LINE **Official Account** with the Messaging API — a personal account cannot be automated — with "Allow bot to join group chats" switched on in the LINE Developers Console, and a group holds only one Official Account. Replies are free; this app only pushes.

**2026-09-06:** moot for now. The channel sits behind `LINE_ENABLED`, off by default and fail-closed, so an absent variable can never start it sending. Browser push carries the digest for free.

---

## #3 — `workers.dev` route is an auth bypass `resolved by design`

Cloudflare Access protects the custom hostname only. If `workers_dev` is left on, `wan-nee-la.<sub>.workers.dev` serves every employee's leave data with no auth at all.

`wrangler.jsonc` must set `"workers_dev": false` and route via `custom_domain`. Same trap as a sibling Workers project. Verify after every deploy: the workers.dev URL must 404.

---

## #4 — `/line/webhook` is the one route Access cannot protect `open`

LINE's servers must reach it, so it has to sit outside the Access policy (Access Bypass rule for that path, or a separate hostname).

Therefore the route defends itself:
- Verify `X-Line-Signature` = base64(HMAC-SHA256(raw body, channel secret)) before parsing anything.
- Constant-time compare.
- Reject any unsigned request with 401 — never "log and continue" — and before reading its body.
- Stop reading at 256 KiB, counted as it arrives (since 2026-12-25).
- Read the raw body **once**, before `c.req.json()`; re-reading a consumed stream silently yields an empty body and the signature will pass over nothing.
- The only state it may write is the group ID. Nothing else, and only while there is none: a signature proves LINE sent the event, not which group is ours. Until 2026-12-25 every signed group event replaced it, so adding the bot to a second group moved the digest there. LINE was off throughout.

---

## #5 — Timezone off-by-one `resolved`

Workers run in UTC. Bangkok is UTC+7, no DST, ever.

- `new Date().toISOString().slice(0,10)` inside the cron at 01:00 UTC gives the **correct** Bangkok date only by luck of the offset — but at 17:00–23:59 UTC it gives yesterday's Bangkok date. Any admin action in that window would misfile.
- Fix: one helper `bangkokToday()` in `src/domain/dates.ts`, used everywhere. No raw `new Date()` for date logic anywhere else.
- Store dates as `YYYY-MM-DD` strings. Never `Date` objects, never UTC timestamps, for leave dates.

Done. `bangkokToday()` is the only clock read; `scripts/test-dates.mjs` pins the 16:59/17:00 UTC boundary, the 01:00 UTC cron hour, and the 31 Dec 18:00 UTC year rollover. Still worth a lint rule if `new Date()` starts creeping back into other modules.

---

## #6 — Half-day arithmetic `resolved`

`start_half`/`end_half` ∈ `full | am | pm`. The model was narrowed to keep it checkable:

- **Single day** (`start == end`): both halves must match. `full` → 1, `am`/`pm` → 0.5. A mismatched pair is rejected rather than guessed at.
- **Multi-day**: `start_half ∈ full | pm`, `end_half ∈ full | am`. The other combinations are meaningless and are rejected.

Covered by tests, including the cases that are easy to get wrong:

- `start_half = 'pm'` Friday → `end_half = 'am'` Monday = 1.0 days, weekend excluded.
- A half on a day that never counted (PM start on a Saturday, AM end on a Sunday) discounts nothing.
- A range with no workdays at all is rejected, not booked as 0 days.
- A range crossing New Year counts only its workdays.

The booking form hides the combinations the server rejects, so the rule is enforced in one place and merely reflected in the UI.

---

## #7 — Concurrent booking / double-spend of quota `accepted`

Two tabs submitting at once could both pass the balance check and overdraw the quota. D1 has no `SELECT … FOR UPDATE`.

Accepted for v1: the window is milliseconds, the population is small, and an overdrawn balance is visible and correctable in `/admin`. If it ever bites, the fix is a `UNIQUE` guard plus a re-check inside a D1 batch.

---

## #8 — Retroactive edit/cancel still reclaims quota `resolved`

Self-serve with no approval means a user can edit or cancel leave that has already been taken and get the days back. Nothing stops it, and the owner has since asked for edit and remove to be available on every booking, so the surface is now wider than when this was first written.

Mitigations in place:

- `MAX_BACKDATE_DAYS = 90` applies to edits as well as new bookings, so a booking cannot be *moved* further back than that either.
- Cancellation is a soft delete: `status` flips to `cancelled`, `cancelled_at` is stamped, the row survives.

Still true, and now on more paths: a past booking can be shortened, retyped, or removed, and the days come back.

Not fixed, and **deliberately not decided unilaterally** — this is a policy question about how much the company trusts self-reporting, not a technical one.

Options: (a) allow it, trust people; (b) freeze bookings whose end date has passed, admin override only; (c) allow but write an audit row on every edit and cancel, surfaced in `/admin`.

Leaning (c) now rather than (b): the owner explicitly wants correction to be easy, and an audit trail preserves that while making retroactive changes visible. Note that an edit currently overwrites the old values with no record of what they were, so (c) needs a new table.


**Resolved with an audit trail rather than a restriction.** Editing stays easy — sick leave is often entered after the fact and then corrected — and `leave_audit` records who changed what, on whose booking, with before and after snapshots. `/admin` shows it.

The write happens inside the same `db.batch()` as the change, in the repo layer, so a route cannot perform a mutation and forget to record it. Snapshots deliberately store *whether* a note existed rather than its text: copying notes into a second, admin-readable table would quietly undo #17.

---

## #9 — Access email vs. display name `resolved`

The Access JWT gives an email, no name. First login auto-provisions the user with a name derived from the email local-part: `chatchai.w@…` → "Chatchai W". Good enough to render, and the user can correct it on `/me/settings` under "Display name". Nothing blocks on it.

Related: **the first user to sign in becomes an admin**, because otherwise a fresh deployment has nobody who can reach `/admin` to promote anyone. Make sure the first sign-in is the right person. A last-admin guard then prevents that account from demoting or deactivating itself while it is the only admin.

---

## #10 — Thai public holidays are announced yearly, sometimes mid-year `open`

Substitution days and special government holidays get announced with weeks of notice. A hardcoded 2026 list will drift.

Hence the `holidays` table + admin editor, not a constant in the source.

`migrations/0002_seed.sql` seeds **fixed-date holidays only** — the rest of 2026 and all of 2027. Deliberately absent, because guessing them would be worse than leaving them out:

- Buddhist lunar holidays: Makha Bucha, Visakha Bucha, Asahna Bucha, Khao Phansa.
- Substitution days when a holiday falls on a weekend.
- Special one-off government holidays.

Add those via `/admin/holidays`. A missing holiday is not cosmetic: leave booked across it silently costs the employee a day of quota.

**2026-10-20: a reminder.** From 1 October to the end of January, an admin sees a banner on the calendar and on `/admin` while the coming year holds nothing but its fixed-date holidays, linking to the importer (`holidayGap` in `src/domain/holidays.ts`). The first version compared the count with the year before, and production showed why that fails on the first try: its 2026 starts in August, so the seeded 2027 already "had more". On 2026-10-20 production's 2027 was exactly the 15 seeded holidays, so the banner was showing; by 2026-12-24 the owner had entered the year (21 holidays, with Makha, Visakha and Asarnha Bucha and the substitution days). Still open in the sense that nothing *fetches* the announcement; the reminder makes forgetting it unlikely.


**Partly addressed.** `/admin` now accepts a pasted list — dates and names separated by a space, comma, tab or semicolon, `#` comments ignored — and refuses the whole import if any line fails to parse, since a half-imported holiday notice silently draws down everyone's quota on the days that were dropped.

Still open: nothing *fetches* the announcement. There is no machine-readable feed of Thai cabinet resolutions, so someone has to notice and paste. A yearly reminder would close it.

---

## #15 — WAF blocked the post-booking redirect `resolved`

**Symptom**: booking leave in a browser landed on a Cloudflare block page.

**Cause, ours not theirs.** The app used post-redirect-get with the message in the query string:

```
GET /?ok=Booked%205%20day(s)%20of%20annual%20leave.
```

The zone's custom rule `<rule-id>` — "Block Attacks (WAF Attack Score ≤ 20)" — scored that as an injection probe. Free prose in a query string carries the same punctuation as an attack payload: parentheses, colons, periods, percent-encoding. Confirmed against `firewallEventsAdaptive`: ray `<ray-id>`, `GET /`, browser user-agent, action `block`.

**Fix**: the message now travels in a short-lived cookie (`wnl_flash`, 30s, HttpOnly, Secure, SameSite=Lax, base64url-encoded), and the redirect target is a bare path. A flash is read once and the cookie expired on the same response, so it never resurfaces on refresh.

The WAF rule was right and was left alone. A flash message is UI state, not addressable content — it never belonged in a URL. The base64url encoding also keeps punctuation out of the cookie header, so the payload cannot trip the same rule from its new home.

**Watch for this again** anywhere user-visible prose would end up in a URL. Nothing in the app does that now.

---

## #13 — Zone rules override the Worker's security headers `open — owner's call`

The Worker sets `X-Frame-Options: DENY` and `Referrer-Policy: no-referrer`. Production serves `SAMEORIGIN` and `same-origin`.

Confirmed not an app bug: the same build on `wrangler dev` emits `DENY` / `no-referrer`, so something on the `example.com` zone — a Transform Rule or managed header setting — is rewriting them downstream. `X-Robots-Tag` and `X-Content-Type-Options` pass through untouched.

Impact is mild: `SAMEORIGIN` still blocks third-party framing, and `same-origin` still withholds the referrer cross-origin. But the app cannot enforce its own header policy, and it would be worth knowing that before relying on any header this Worker sets.

Owner's call: leave it, or find the zone rule and exempt this hostname. Fighting it from the Worker is not possible — the rewrite happens after the response leaves.


**Confirmed in production, 2026-08-26.** The Worker sends `X-Frame-Options: DENY`; the edge delivers `SAMEORIGIN`. Verified by comparing the same request against `wrangler dev` and against the live hostname.

Mitigated rather than urgent: the Content-Security-Policy added in #30 carries `frame-ancestors 'none'`, which modern browsers honour in preference to `X-Frame-Options`, and that header arrives intact. So framing is still refused; it is the legacy header, and only that, which the zone weakens.

Worth knowing because it applies to anything else the Worker sets. If a security header ever needs to be exact, check it at the hostname rather than trusting the code — a Transform Rule or the zone's "Security Headers" setting is rewriting on the way out.

---

## #14 — Service tokens cannot use the app `resolved by design`

An Access service token authenticates fine at the edge but carries `common_name`/`sub` and no `email` — it identifies a machine. wan-nee-la is a per-person leave record, so admitting one would create a user row named after a credential, with its own quota and balance.

`verifyAccessJwt` returns a typed `Rejection` for this case rather than a bare `null`, so the app can say "this is a valid service token, not a person" instead of "failed verification" — the latter sends people hunting a signature bug that does not exist.

Consequence for testing: **production cannot be smoke-tested end to end with a service token.** Anything past the identity check needs a real browser session.

Correction to an earlier note here: `/health` is *not* usable for an anonymous uptime check either. It sits above the app's own auth middleware, but Cloudflare Access fronts every path, so an unauthenticated monitor gets a 302 to the login page — verified against production. A monitor needs either an Access Bypass rule on `/health` or an Access service token. See #18.

---

## #11 — No CSRF token, only an Origin check `accepted, tightened`

Cloudflare Access authenticates but does not stop a cross-site form POST — its cookie rides along. `src/index.tsx` rejects any non-GET whose `Origin` host differs from the `Host` header.

Accepted rather than a token scheme because every mutation here is a same-origin form submit, and browsers have sent `Origin` on cross-site POSTs for years. The gap: a request with **no** `Origin` header at all is allowed through, which keeps non-browser clients (curl, the tests above) working. Revisit if this ever gets a public or API-key surface.

**Tightened 2026-08-25:** a request with no `Origin` is refused too.

**Tightened 2026-12-25**, version `26fc470c`: the scheme must be https as well (`isOwnOrigin`). Comparing hosts alone let `http://` on our own name through, a page anyone in the middle of a plain-http connection can serve. Not shown to be reachable, since that depends on the zone and the browser. Plain http is taken only from a loopback caller, for `wrangler dev`.


**Tightened.** The check used to allow a request whose `Origin` header was *absent*, which is the standard way this defence is quietly defeated. It now requires a matching Origin on every state-changing request. Every browser sends it on a POST, so absence means the request did not come from one of our pages.

The LINE webhook genuinely has no Origin. It is registered above this middleware and never reaches it — it proves itself with an HMAC signature instead. The smoke suite posts to it without an Origin and still expects 200, so that arrangement is covered.

---

## #12 — Concurrent-safe? Only as far as D1 allows `accepted`

Restating #7 with what shipped: the balance check and the insert are separate statements, so two simultaneous submits can both pass. See #7 — same reasoning, still accepted for a small team.

Cancellation *is* safe: the `UPDATE … WHERE status = 'confirmed'` guard makes a double submit a no-op rather than a second write.

---

## #16 — The repo is public, so infrastructure ids stay out of it `resolved`

The remote is a public GitHub repository. Nothing in the app is a credential — the Access team domain and AUD tag are readable from the unauthenticated login redirect, and the account, database and zone ids are inert without account access. But together they point at exactly which host holds a given company's leave data, and scanners found the hostname within minutes of its DNS record appearing, probing `.env`, `.git/HEAD` and `.ssh/id_rsa`.

So:

- `wrangler.jsonc` is committed as a template with `REPLACE_ME_*` placeholders.
- Real values live in `wrangler.local.jsonc`, gitignored. Every npm script prefers it and falls back to the template, so a fresh clone builds and a configured checkout deploys.
- Docs use placeholders (`<account-id>`, `<hostname>`, `<team>.cloudflareaccess.com`).
- CI fails if `.dev.vars`, `wrangler.local.jsonc` or the built bundle are ever tracked. Its patterns are generic on purpose: naming this company's hostname in a CI rule would put it back in the public repo.

**History was rewritten** on 2026-08-15 to purge those values from all earlier commits, including one commit message, and force-pushed. Caveat recorded at the time: GitHub keeps unreferenced commits reachable by direct SHA until it garbage-collects, so the old objects were not instantly destroyed. There were 0 forks and 0 clones, and the SHAs are no longer discoverable through any branch. Deleting and recreating the repository is the only way to remove them with certainty.

---

## #17 — Leave notes are visible to everyone, not just the booker `resolved`

The optional free-text note on a booking is shown to **every** authenticated user, not only the owner and admins. It reaches them three ways: the chip's `title` tooltip, the `data-note` attribute the detail popup reads, and the `note` field in `GET /api/v1/leave`.

Verified live: a user who is neither the booker nor an admin loaded the calendar and the JSON feed and saw a note reading "oncology follow-up" in both.

This may well be intended — it is a shared team calendar, and context for an absence is often the point. But two things suggest the exposure was not thought through:

- The LINE digest deliberately omits notes, so the spread was clearly considered somewhere.
- The comment above `entryData()` claimed these attributes "carry only what is already visible on the calendar", which was false: the grid cell shows a name, the note shows whatever the person typed. That comment has been corrected to point here.

The risk is that notes are exactly where someone writes a medical or family detail, because the field is right there and looks incidental.

Options: (a) leave it — a shared calendar, and people can simply not write anything private; (b) show the note only to its owner and admins; (c) keep it public but relabel the field and add a hint that everyone can read it, so the choice is informed; (d) two fields, one shared and one private.

Recommendation: **(c) now, (b) if anyone objects.** (c) is small, keeps the feature's usefulness, and fixes the real problem, which is that the field does not look like a broadcast. Not decided unilaterally — this is a privacy policy question for the company, not a technical one.


**Resolved.** Each note now carries its own answer, chosen on the booking form, and the default is private. The rule lives in one function (`visibleNote`) that the calendar, the entry popup and the JSON feed all go through, so a private note is *absent* from what reaches another colleague's browser rather than hidden by whatever renders it.

Notes written before the choice existed were made private. Their authors were never offered one, and restricting a note that was already visible loses some shared context, while publishing one written in confidence cannot be undone.

The original diagnosis was the right one: the problem was never that notes were shared, it was that the field gave no sign of it.

---

## #18 — `/health` is not reachable for an anonymous uptime check `mitigated — owner step left`

Access fronts every path, `/health` included, so a monitor without credentials receives a 302 to the Cloudflare Access login rather than the JSON. Confirmed against production.

Options: add an Access **Bypass** rule for `/health` (it deliberately exposes nothing about who works here or when they are away — only a version string, a D1 ping and two config booleans), or point the monitor at Access with a service token.

Worth doing whichever way, because right now nothing watches this deployment.

**2026-09-18:** the monitor exists — `.github/workflows/uptime.yml` checks `/health` every 15 minutes and fails, which emails, unless it gets a 200 with D1 up, Access configured and the dev bypass off. It supports both options above, and names which one is missing when it gets a 302. `/health` now answers 503 when D1 is down, so a status-code-only monitor would notice too. What is left is the owner's: the `HEALTH_URL` secret, plus either the Bypass rule or the two service-token secrets. Until `HEALTH_URL` exists the workflow passes and says it is not configured — still the case on 2026-12-24, so its unbroken run of green means "not checked", not "healthy".

---

## #19 — `/u/:email` confirms whether an address exists `accepted`

The per-person page returns 200 for a real user and 404 for an unknown one, so any signed-in employee can test whether an email address belongs to a colleague.

This was briefly specified as "return the same response either way", which is incoherent: the page's whole purpose is to render for people who exist. The distinction cannot be removed without removing the feature.

Accepted. Everyone who can probe it is an authenticated colleague, the staff **names** are already on the shared calendar, and the marginal gain is confirming an address someone had already guessed. If this ever matters, the fix is an opaque per-user id in the URL instead of the email — which would also keep addresses out of logs and referrers.

---

## #20 — Leave notes stay out of the per-person page `resolved by design`

`/u/:email` never renders the free-text note, for anyone, including the person themselves and admins.

The calendar shows a note only to its author, admins, and — when the booker chose to share it — colleagues (#17). A page that gathered one person's notes into a single chronological list would still turn scattered context into a readable history of why someone was away, so this page shows schedule and nothing else, for everyone.

Balances follow a different rule and are visible to the person and to admins only: "12 of 30 sick days used" is an aggregate the calendar does not reveal, and is closer to a medical fact than a scheduling one. Enforced in the route, which passes `undefined` to the view rather than letting the template decide, and covered by the smoke suite.


---

## #21 — Browser notifications need an installed web app on iPhone `accepted`

Safari exposes the Push API only to a web app added to the Home Screen. In an ordinary Safari tab there is no `PushManager` at all, so nothing on `/me` can turn notifications on — and this is still true in 2026, three years after iOS 16.4 introduced web push.

Android Chrome has no such requirement: a normal tab can subscribe.

Accepted, because the alternative is a native app. The mitigation is to say so plainly rather than show a button that cannot work: on iOS the card hides its controls and gives the Share → **Add to Home Screen** instruction instead. A web app manifest and real icons ship for exactly this reason, and the manifest link carries `crossorigin="use-credentials"` — without it the browser fetches the manifest anonymously, Access answers with a login redirect, and the app silently becomes uninstallable.

---

## #22 — A digest notification shows names on a lock screen `accepted`

The message is encrypted end to end: the push service forwards bytes it cannot read, and only the subscribed browser holds the key. What it cannot control is where the browser then displays it — a phone shows notification text on the lock screen by default, so "Somchai — Sick leave" can be read by anyone holding the handset.

Accepted. It is the same information the shared calendar shows to every colleague, and the recipient chose to subscribe. Free-text notes are never included, which is the one field that could carry something genuinely private. Anyone who would rather not have it on a lock screen can turn the notification off, or configure their phone to hide contents until unlocked.

---

## #23 — Delivery to a real push service is unverified `resolved`

The encryption is checked against RFC 8291's own worked example byte for byte, and the VAPID token is verified against its own key, so the bytes leaving the Worker are right. What has not been observed is a push service — FCM, Mozilla, Apple — accepting one and a device showing it.

It cannot be tested from a terminal: it needs a real browser subscription, which needs a real person granting permission. The automation browser used during development has notifications denied at the profile level.

`/docs` marked the three Push operations "Not verified yet" until 2026-10-18, when the markers came off: delivery was proven on 2026-10-14/15.

**As of 2026-09-13** `VAPID_PRIVATE_KEY` is set in production, together with a matching public key set directly on the Worker rather than in `wrangler.local.jsonc`. **The 2026-09-18 deploy overwrote that public key** with the older one the config file still held, so the pair no longer matches and a push would be refused (#40). No browser had subscribed yet, so nobody lost anything; `push_subscriptions` and `notification_runs` are both still empty. A local run with a throwaway keypair confirmed the rest of the path — card offered, subscription stored, run claimed, delivery attempted and recorded — so the remaining unknown is exactly a real push service and a real device.

Closing this is one click once the secret is set: sign in, turn notifications on from the bell in the header (it lived on `/me` until 2026-10-14), press **Send a test**. If a push service rejects the request its status and body are surfaced verbatim in the response and in `/admin`, which is where a wrong `VAPID_SUBJECT` or a malformed key would show up.

**Resolved 2026-10-14/15.** The owner generated a fresh keypair (`npm run vapid`), put the public half and a real `VAPID_SUBJECT` in `wrangler.local.jsonc`, stored the private half with `wrangler secret put`, and deployed. Browsers then subscribed through both Google (FCM, Chrome) and Apple (`web.push.apple.com`, iPhone and Safari), **Send a test** returned 200 three times — the route answers 200 only when a push service accepted the message — and the scheduled 09:00 digest on 2026-10-15 recorded `sent` for one person away. That is the whole chain observed in production: cron, digest, VAPID signature, RFC 8291 encryption, and two different push services accepting the result.

One bug surfaced on the way and is fixed: a browser keeps the subscription it made with the *old* public key after a rotation, and the panel then read "On" while every push to it was refused. `push.ts` now compares the subscription's key with the current one on every load and quietly re-subscribes when they differ (2026-10-14). The live log showed exactly that — each device dropping its old subscription and making a new one — the first time the pages were reloaded after the new key went out.

---

## #24 — `npm run db:init` fails on a second run `resolved`

`migrations/0003_week_start.sql` is a bare `ALTER TABLE users ADD COLUMN week_start`, which errors with "duplicate column name" if the column is already there. Since `db:init` replays every file in `migrations/` and stops at the first failure, running it twice against the same database fails.

Harmless in practice — the schema is already correct when it happens — but it makes a real failure indistinguishable from a no-op, and it means the command cannot be used to bring an existing database up to date.

Found while checking that `0004_push.sql`, which rebuilds a table, survives being replayed; it does. The fix for 0003 is to rebuild the table the same way, or to move to a migration runner that records what it has applied.

**Resolved 2026-10-20** by the second: `scripts/migrate.mjs` keeps an `applied_migrations` table in each database and runs only files it does not list, each followed in the same script by its own record. `db:init` and `db:init:remote` go through it, and a second run says "nothing pending". A database migrated before it existed — production, and any old local one — has the schema but no table; that is refused rather than guessed at, and recorded once with `--baseline <last file>`. Production was baselined through 0011 on 2026-10-20, after a read-only check that the effects of all eleven were there. `ship` reads the table: pending migrations refuse the deploy unless `--migrate` says to apply them. `scripts/test-migrate.mjs` replays the directory twice through wrangler, and baselines an old-style database.

---

## #25 — The Thai interface stops at the app's own edges `accepted`

The UI is fully translated and follows the reader between devices. Three things deliberately stay as they are:

- **The LINE and push digests.** One message goes to a whole group, so it is bilingual by construction — a Thai header and English body — rather than per reader. Translating per recipient would mean one push per language, and for LINE, which bills per member, one post per language in the same group.
- **Holiday names and leave-type labels.** These are data an admin types, not interface strings. Leave types already carry both languages from the seed and the interface picks the matching one; holiday names are shown exactly as entered.
- **Years stay Gregorian.** Both conventions are in daily use in Thailand — B.E. on official documents, C.E. in most software — and a calendar showing 2569 beside a native date field that fills in 2026 would be worse than one that is consistently plain. `THAI_YEAR_OFFSET` in `domain/dates.ts` flips it if the office disagrees.

---

## #26 — Nothing prunes the audit trail or the notification log `resolved`

`leave_audit` gains a row per booking change and `notification_runs` up to two per day, and nothing ever deletes either. At this scale that is years of headroom — a few thousand rows — so this is a note rather than a problem.

Worth doing together with the `notification_runs` pruning already listed in PLAN.md 4.4, in the same cron pass. The audit trail is the one to think about before deleting: a trail that quietly loses its oldest entries is worse than one that is explicitly kept for a stated period.

**Resolved 2026-09-18** with a stated period: the cron keeps audit rows for three years and notification runs for 90 days, after the digest and in its own `try`. The reasoning is next to the constants in `src/repo/db.ts` and in ARCHITECTURE.md. Covered by smoke, which triggers the real scheduled handler. Change `AUDIT_KEEP_YEARS` if company policy says otherwise.

---

## #27 — `referrerPath` could have been turned into an open redirect `resolved`

The post-booking redirect reads the `Referer` header to send someone back to the page they came from. It took `new URL(referer).pathname` and used it as a `Location` — and `new URL('https://evil.example//evil.example').pathname` is `//evil.example`, which a browser reads as a protocol-relative URL and follows off the site.

Reaching it needed a POST that carried an attacker-chosen Referer, which the CSRF check already refused. It was one mistake away from mattering, and it became easier to reach the moment the referrer policy changed (below), so it is fixed rather than argued about: the referrer's origin must match this site's, and the extracted path goes through `safePath` like every other redirect target.

Found while auditing the change that made `Referer` meaningful again — see #28.

---

## #28 — `Referrer-Policy: no-referrer` was disabling the app's own redirects `resolved`

The Worker sent `no-referrer`, so browsers sent no `Referer` at all — including on same-origin form posts. `referrerPath` therefore always returned null, and every booking made from the calendar redirected to `/me` instead of back to the month it was booked from.

Now `same-origin`: a URL like `/u/someone@example.com` still never reaches a third party, but our own pages keep the header they rely on. The fix for #27 landed with it, because that header is now genuinely load-bearing.

---

## #29 — The manual week-ahead send ignored the duplicate guard `resolved`

`runWeekAhead` had one `force` flag doing two jobs: run on a day that is not Monday, and discard an existing claim. `/admin/notify/send` needed the first, so it passed `force: true` — and silently got the second. Pressing "Send now" twice would have posted twice to the company LINE group, which is precisely what the claim exists to prevent, and the "resend if already logged" tick box had no effect on that path.

Split into `allowAnyDay` and `force`. Only the tick box sets `force`.

Not caught by the suite, and still not catchable there: claiming happens after a channel is found to be configured, and the smoke run has neither a LINE token nor a VAPID pair, so no claim is ever taken. Verified by reading the two call sites and the types.

---

## #30 — No security headers on any response `resolved`

The Worker sent `X-Content-Type-Options`, `Referrer-Policy` and `X-Frame-Options`, and nothing else. There was no Content-Security-Policy and no cache directive on authenticated HTML.

Now on every response the Worker returns:

| Header | Value | Why |
| --- | --- | --- |
| `Content-Security-Policy` | see below | An escaping mistake should not become script execution |
| `Cache-Control` | `private, no-store` on HTML | Shared office machines: the next person must not pull the last person's page out of the back/forward cache |
| `X-Content-Type-Options` | `nosniff` | |
| `X-Frame-Options` | `DENY` | With `frame-ancestors 'none'`, for older browsers |
| `Referrer-Policy` | `same-origin` | See #28 |
| `X-Robots-Tag` | `noindex, nofollow` | |

The policy is strict about scripts — `script-src 'self' 'sha256-…'`, where the hash covers the one inline script, the pre-paint theme switcher — and deliberately permissive about styles, because leave-type colours are rendered as `style="--chip: …"` on hundreds of elements. Script execution is what turns an escaping mistake into an account takeover; an inline style is not.

Verified in a browser: the theme script still runs before first paint, the client bundle loads, dialogs open, and the same-origin fetches the booking preview depends on are allowed. No violations reported.

Not covered: `Strict-Transport-Security`, which belongs at the zone rather than in the Worker (see #13).

---

## #31 — Service worker registration is unverified `resolved`

Same shape as #23: the browser used during development refuses to install service workers, so `/sw.js` has never actually registered. It is served correctly, and no CSP violation is raised when registration is attempted, so the failure is the environment's rather than the policy's — but that is an inference, not an observation.

Closed by the same single action as #23: sign in on a real browser, turn notifications on, press **Send a test**.

**Resolved 2026-10-14.** A push subscription can only be made through a registered service worker, and three were made — Chrome, iPhone and Safari — so `/sw.js` registered on all three under the production CSP.

---

## #32 — The admin page was unusable on a phone `resolved`

The quota table is two columns wide and sat inside a horizontal scroller. On a 375px screen that meant a row showing a person's name and checkboxes, a Save button clipped at the edge, and a large empty space where the quota fields were — off to the right, where nobody scrolls.

Below 768px the table now stacks: each person becomes a block with their quota fields in a two-up grid beneath. The `<table>` semantics are dropped at that width, which is a real trade — but this is a form laid out in a table rather than data read across rows, every control keeps its own label, and the headings ("Person", "Days allotted") say nothing the fields do not.

Two smaller things found in the same pass: the person row's inline form could not wrap, so its Save button was clipped rather than moving to the next line; and the calendar's "click any day to book it" hint described a month grid that does not exist on a phone, where the only affordances are the agenda list and the FAB. The hint is now desktop-only.

---

## #33 — Interface text that still read as unfinished `resolved`

Nine strings used "day(s)" and "person(s)". The catalogue now carries a plural form — `'{days} day|{days} days'`, chosen by a `count` variable — with the split done per language, since Thai has no plural and its side stays a single form.

Found while checking the phone layout, along with two other gaps: the half-day marker on calendar chips was hard-coded `½am` / `½pm` and stayed English in a Thai interface, and the holiday-import help text ran its example straight into the end of a sentence.

`test-i18n.mjs` now guards the catalogue itself: every key has both languages, no Thai value is a copy of its English, both halves of a plural use the same placeholders, and no English string falls back to "(s)".

---

## #34 — A booking could span more than a year `resolved`

Nothing capped the length of a single booking. The far-future guard bounds the *end* date against today (550 days) and the backdate window bounds the start, which together leave a range of well over a year perfectly acceptable — and for a leave type with no allowance there is no quota standing behind it either. A mistyped year in the end date would have blanketed the calendar until somebody noticed.

Found by review rather than by use: the string catalogue carried a message for this rule that nothing referenced, which is what gave it away. `countLeaveDays` now refuses a range longer than 366 days, and the message it was already carrying is finally the one it shows.

The same sweep found two smaller things: `/admin/holiday/delete` returned an untranslated English confirmation while the rest of the admin page spoke Thai, and a `Banner` component in `views/layout.tsx` that nothing had rendered for weeks.

---

## #35 — Documentation drift, found by cross-checking `resolved`

A review comparing the `.md` files against the code found several claims that had stopped being true:

- `ARCHITECTURE.md` described a `line_user_id` column and a partial index on `leave_requests`, neither of which any migration creates, and still documented `notification_log`, which `0008` replaced with `notification_runs`. The schema block is now the one nine migrations actually produce, checked against a migrated database rather than written from memory. This closes PLAN 4.5.
- `PROGRESS.md` and `README.md` both said the client bundle was ~6kb. It is ~10kb, and has been since browser notifications shipped.
- `PLAN.md` claimed smoke covered "16 of 20 routes". A recount says 27 of 27 — `/me/name` and `/admin/holiday/delete` were the last two, and are now covered.

Worth noting how each was found, because it says something about which claims rot: the schema drift was a known open item nobody had acted on, the bundle size was a number nobody re-measured, and the route coverage was a ratio that quietly went stale as routes were added. All three were the kind of fact that only stays true if something checks it.

---

## #36 — Leave was checked against the wrong year's quota `resolved`

Two bugs with one root: the code deciding which year a booking belongs to disagreed with the code recording it.

1. **2026-09-09.** The booking check read `today`'s year, while `usedByType` attributes a booking to its start date's year. Leave for next January was measured against this year's remaining days and recorded against next year's. Once this year was spent, next year's bookings were refused — "5 days requested, 1 remaining" for a March booking made in September — and while this year had room they consumed nothing. Fixed by deriving the year from the start date. That alone would have refused every future-year booking, because quota rows are seeded only for a year someone signs in during, so `allottedFor` supplies the type's `default_days` where no row exists.
2. **2026-09-13**, found by the review that updated this file. An edit credits a booking's own days back before checking the balance — correct within one year. After the first fix, the year checked is the booking's *new* start year, and the credit had no year check, so moving a booking across New Year subtracted days that had never been counted there. Reproduced against a real Worker: 8 days booked in 2027, a 5-day 2026 booking moved into March 2027, accepted — 13 days against a 10-day allowance. Now credited only when the booking already starts in the year being checked. Drag-to-move and undoing an edit share the path.

Both were reproduced before being fixed, and both are pinned by smoke tests. The second is the one worth remembering: correcting an attribution rule in one place moved the ground under a calculation elsewhere that had quietly assumed the old rule.

---

## #37 — The smoke suite failed on a public holiday, not a defect `resolved`

The Mon–Fri fixture is an offset from today, so it walks through the calendar as weeks pass, and nearly every assertion downstream counts on that week being five working days. On 2026-09-09 it landed on the week of 2026-10-12, where King Bhumibol Memorial Day falls on the Tuesday, and three assertions failed asking why five days had become four. Nothing was broken.

The harness now asks the seeded holidays for a clear week, searching up to eight weeks past the usual offset. Red that comes from the calendar rather than the code teaches people to ignore red.

---

## #38 — The linter is not enforced `resolved`

ESLint arrived on 2026-09-01 (PLAN 4.6), tuned to pass on the existing code. It is not in CI, and lint on `main` has since broken twice without anything noticing: a docs script added after the linter had no globals block, and the fix for that then linted the 1.5MB vendored Swagger bundle once `build:docs` had created it — clean on a fresh checkout, 27,101 errors after the first deploy. Both are fixed. The remaining gap was one CI step (PLAN 4.10), added 2026-09-18 beside Typecheck.

---

## #39 — A leave type with history cannot simply be deleted `mechanism shipped — owner's call`

There are no foreign keys, and `ENTRY_FROM` joins `leave_types` with an INNER JOIN. Deleting a type that has bookings raises no error anywhere; its bookings simply stop being returned by every entry query — the calendar, the feed, `/me`, the digest — while the rows sit in the table.

Migration 0010 removed unpaid leave safely because it had never been booked, and it refuses to delete a type that has: the DELETE is guarded by `NOT EXISTS`, and the guard was tested against a database holding an unpaid booking.

Personal leave was asked to go next, and it has one confirmed booking from 2026-08-21. The options are to retire the type — an `active` flag, hidden from the booking form, still rendered in history; recommended, and the mechanism any later removal will also need — to reassign that booking to another type first, which rewrites the record and draws a day from that type's balance, or to cancel it, which erases a day that was actually taken. PLAN 2.4.

**2026-09-18:** retiring now exists (migration 0011, `/admin` → Leave types), along with add, edit, and delete-if-never-booked. Nothing was retired by the migration. Personal leave is still offered: retiring it is one untick and **Save**, and is left to the owner because it changes what everyone can book.

---

## #40 — A deploy overwrites Worker vars set outside the config file `resolved`

`wrangler deploy` replaces every var on the Worker with the ones in the config it deploys. On 2026-09-13 a push keypair was set up: the private key as a secret, which a deploy leaves alone, and the public key as a var on the Worker, which it does not. `wrangler.local.jsonc` still held an older public key, so the next deploy — 2026-09-18, version `9dd99b38` — put that one back. Wrangler printed a warning that the local config "differs from the remote configuration", and the deploy went ahead anyway, as it always does. `VAPID_SUBJECT` went back to a different placeholder at the same time.

Effect: the public key browsers subscribe with no longer matches the private key the Worker signs with, so push services would refuse every send. Nobody had subscribed, so nothing that worked stopped working.

Fix, owner-side because it edits the real config: put the public key from version `b24169d9` into `VAPID_PUBLIC_KEY` in the main checkout's `wrangler.local.jsonc`, set a real `VAPID_SUBJECT`, and redeploy. `npx wrangler versions view b24169d9-666d-406d-aa23-f572c6e6ed07` shows the key. If there is any doubt the two halves match, `npm run vapid` for a fresh pair and set both — with no subscriptions there is nothing to invalidate.

**Fixed 2026-09-21.** The 09-13 public key was put back into `wrangler.local.jsonc` and deployed as version `b75c55f2`; `wrangler versions view` confirms the deployed `VAPID_PUBLIC_KEY` is byte-for-byte the one that was live alongside the private key. The value was recovered from the deploy warning that reported the overwrite, and checked before use: 87 characters, decoding to a 65-byte uncompressed P-256 point. Nobody had subscribed in the meantime, so nothing was lost.

What this does *not* prove is that the two halves match — only the deployment that set them both knows that, and no push has ever been sent. Subscribing from `/me` and pressing **Send a test** is the proof, and it also closes #23 and #31.

The lasting lesson is in the README: `wrangler.local.jsonc` is the only place a var may be changed, and a deploy's "differs from the remote configuration" warning is worth reading rather than scrolling past. Since 2026-10-19 `npm run ship` refuses on drift rather than warning (PLAN 4.13): it reads the serving version's vars with `wrangler versions view`, and stops before any migration or deploy if one would be overwritten or deleted, unless `--accept-var-changes` says the change is deliberate.

---

## #41 — API Shield rejected the OpenAPI spec `resolved`

Uploading `public/openapi.yaml` to Cloudflare API Shield failed with `failed parsing YAML document: line 87: cannot unmarshal !!seq into string`. Line 87 is `type: [string, 'null']` — valid OpenAPI 3.1, which is what the spec is, and API Shield accepts only 3.0.x with no plans for 3.1. The spec also used `examples:` arrays and `const:` in schemas and `info.summary`, all 3.1-only, and its `servers` entry was a `{hostname}` template defaulting to example.com, which API Shield would neither expand nor accept.

Resolved 2026-09-19 without downgrading the spec people read: `npm run openapi:shield` derives a 3.0.3 copy with the real hostname, drops response bodies (API Shield validates requests only), and checks its own output. `npm test` builds that copy from the spec on every run, so the next 3.1-only construct fails in CI rather than in the dashboard. Checked against the real client before relying on it: the preview endpoint's strict date pattern is safe to enforce, because the booking form never asks for a preview with an empty or partial date.

**Verified in production 2026-09-19** with `npm run shield:probe`, once a WAF custom rule on `cf.schema_validation.uploaded.violated` was set to Block: all 12 schema-breaking requests were refused with a 403 at the edge, all 7 compliant ones passed through to Access's 302, and a path outside the schema was untouched. The rule runs *before* Access, so validation covers anonymous traffic too. Before the rule existed, the same run got a 302 on every request — an uploaded schema detects, it does not block.

---

## #42 — `/docs` was blank: the zone refuses every `*.yaml` path `resolved`

Found 2026-09-19 while feature-testing production. `/docs` loaded `/openapi.yaml`, and the zone answers any `*.yaml` or `*.yml` path with a 403 at the edge — `/foo.yaml` included, signed in or not, before Access. That is a zone security rule matching the extension, not API Shield, which only checks the operations in the uploaded schema. Rather than weaken a sensible rule, the spec is also committed as `public/openapi.json` (`npm run build:spec`), and `npm test` fails if it no longer matches the YAML. `/docs` reads the JSON.

The same page had a second fault that predated this: the spec's `servers` entry is a `{hostname}` template defaulting to example.com, so "Try it out" would have sent requests there. The page now fetches the spec itself and sets the server to its own origin. Verified in production with a real "Try it out" of `/health`.

---

## #43 — The booking preview printed `[object Object]` `resolved`

Validation errors became message keys (`{ key, vars }`) so pure functions need not know the reader's language, and `/api/v1/leave/preview` returned that object as its `error`. The client still assigned `error` straight to `textContent`, so any refused preview — a weekend, a holiday, an end before the start — read `[object Object]`. On `/me` it showed on every weekend, since the form defaults to today. Found 2026-09-19 while feature-testing production.

The preview's `error` now carries `message` beside `key`: the same sentence, already in the reader's language. The key stays for programs. A smoke test pins both.

---

## #44 — The smoke suite's local server sometimes fails to stay up `resolved`

Since around 2026-09-21, roughly one local `npm run test:smoke` in two dies partway with `harness error -> fetch failed`, and the assertion-site check then reports the tests after that point as never run — which is the check doing its job, not a second fault. A rerun passes with every assertion green, and the same suite is green on CI, so this looks like the local `wrangler dev` child going away rather than anything the app does.

It reached CI on 2026-09-21, failing after `feed by user: an address nobody has…`, and a rerun of the same commit passed.

Ruled out so far: the request it stopped on is fine — `?user=not-an-email` answers 400 sixty times in a row against a local worker, which stays up and serving afterwards; the failure point moves between runs (37, 40 and 80 assertion sites missed on three occasions), so it is not tied to any one test; and three consecutive local runs afterwards were green.

The harness now prints, on a harness error, the server's pid, exit code, signal and whether it was killed, plus the last 25 lines it logged. That should say next time whether the worker died, the child was killed, or only the socket went. Remaining suspects: the jump to wrangler 4.135, and the `wrangler d1 execute` calls the suite makes against the same `--persist-to` directory the running dev server holds open.

**Diagnosed and fixed 2026-09-30.** The server never went down. CI failed twice in a row at the same request, and the added diagnostics showed the worker still running, the request never logged, and undici's cause as `UND_ERR_SOCKET` "other side closed": a stale keep-alive connection. The suite blocks for a second or more at a time on `wrangler d1 execute`, a connection left idle that long can be closed by the dev server just as the next request reuses it, and a slower CI runner makes that likelier. It moved around between runs because it depends on where those pauses fall.

The harness now retries once on that one error, which is what a browser does with a connection closed before the request was sent, and prints how many retries it made so a rising number is seen rather than absorbed. Any other fetch failure still fails the run, now with the method, URL and cause.

**2026-10-20: the pauses themselves are gone.** The suite now writes and reads the scratch database with Node's own SQLite, opening the same file the dev server uses, and runs `wrangler d1 execute` only once, for the first migration, so the file has the layout the server expects. The full run went from about twelve minutes to fifteen seconds, and the idle gaps that let a keep-alive connection go stale are now milliseconds. The retry stays.

---

## #45 — Drag-to-move did nothing in Chrome `resolved`

Found 2026-10-20 by `scripts/test-browser.mjs` on its first run. Dragging a booking to another day on the desktop calendar left it where it was, with no error and no request.

Chips and bars are `<a>` links, and a browser lets you drag a link — to the address bar, to another tab. A few pixels into the gesture Chrome started that native drag (`dragstart`), which cancels the pointer stream (`pointercancel`). `drag.ts` had already passed its threshold and marked the drag, but its `pointerup`, where the move is submitted, never came. The page's own event log in the test showed it plainly: `pointerdown`, `pointermove`, `dragstart`, `pointercancel`, and nothing else.

How long it was broken is not known: the smoke suite checks the HTML, not what the script does with it, and drag-to-move had only ever been checked by hand. Fixed by refusing the native drag on chips (`dragstart` → `preventDefault`), which leaves the pointer events flowing and a click still opening the link. The browser test now drags a bar from Tuesday to Thursday and reads the moved date back from the database, on every `npm run ship` and in CI.

---

## #46 — No digest had ever gone out on a Friday `resolved`

Found 2026-12-24 by checking the schedule against Cloudflare's documentation and production's own log.

The cron was `0 2 * * 1-5`, meant as Monday to Friday. Cloudflare counts weekdays from **1 = Sunday** to 7 = Saturday, unlike Unix cron, so it meant Sunday to Thursday. Its documentation says so, and gives `mon-fri` or `2-6` for weekdays.

What production shows, reading `notification_runs` for the ten weeks since push began working on 2026-10-15:

- 32 daily digests: eight each on Monday, Tuesday, Wednesday and Thursday, and none on a Friday.
- Six working Fridays with somebody away and nothing sent: 16 and 30 October, 27 November, 4, 11 and 18 December.
- The year-end reminder went out on **Sunday** 1 November at 09:01, not on the month's first weekday as designed. It has no weekend check of its own, since the cron was trusted to provide one.

Nothing reported it because silence is also what a day with nobody away looks like, and Sunday's extra run answers `skipped_weekend` in a log nobody reads. History pruning also skips Fridays, which does not matter.

**Fixed 2026-12-24**, version `d6148907`: `0 2 * * MON-FRI` in `wrangler.jsonc` and in the gitignored `wrangler.local.jsonc`, the one a deploy uses. Names rather than `2-6`, so nobody has to know the numbering, and `scripts/test-line.mjs` fails on anything else in either file. Wrangler reported the new schedule on deploy; no Friday has been observed yet. The next two Fridays, 25 December and 1 January, are holidays and rightly silent, so the first that can prove it is 8 January 2027, if somebody is away.

---

## #47 — Two smoke assertions failed for reasons that were not the app's `resolved`

**`a colleague can see someone's schedule`** fails from early December to the 31st. The fixtures book about four weeks ahead, which by then is January, while the check opens `/u/:email` without a year and so gets this year's page, where those bookings are not. Failing on 2026-12-24 with everything else green. While it does, `npm run ship` refuses to deploy and CI on any push goes red. **Fixed 2026-12-24:** the check asks for the fixture's own year (`?y=${MON.slice(0, 4)}`), as the one for the booked month already did.

**`consistency: days are written out, never "3d"`** fails about one run in 25. It looks for a digit, `d` and `<` anywhere on `/me`, and the footer prints the first eight characters of the version id: one ending in a digit and `d` matches. It failed Dependabot's PR #5 on 2026-11-08, and is a likely explanation for the one unexplained failure inside `ship` on 2026-10-21. **Fixed 2026-12-24:** the check leaves the footer out.

---

## #48 — Dependency advisories, December 2026 `resolved`

`npm audit` on 2026-12-24: 15 findings (1 critical, 3 high, 11 moderate). Only Hono reaches production; the rest are build and lint tools, which CI's Trivy gate does not count.

- **Hono 4.13.14** (moderate, affected through 4.13.24). The one that deserved a test is GHSA-h7mg-cq63-vhpq: the default router can skip wildcard middleware for a path holding an encoded line break, and here authentication, the admin gate and the cross-origin check are all wildcard middleware. Tried against the built Worker, with `%0A`, `%0D` and `%E2%80%A8` in ids and addresses, unsigned, signed in as a non-admin, and cross-origin: **every real route still refused**. The only effect found is that a path matching no route, such as `/admin/%0A`, answers a 404 without the security headers. The other advisories are in features this app does not use (`mount()`, `csrf()`, `validator()`, `css`, the Lambda adapters). Not exploitable as far as tested.
- **Wrangler / miniflare / ws** (high) and **cross-spawn** (critical, Windows only): local tooling.
- **typescript-eslint, minimatch, semver** (moderate): lint only.

Dependabot *alerts* are switched off for the repository, so nothing announces these. That is a setting under Settings → Code security.

**Resolved 2026-12-24**, version `f9ffd3b8`: Hono 4.13.28, Wrangler 4.177.0, typescript-eslint 8.77.0, eslint 10.17.0 and the in-range transitive fixes; `npm audit` reports none. The same requests were tried again: `/admin/%0A` is now refused by authentication, headers and all. eslint had been held at 10.9 because the npm registry refused `@keyv/serialize`; a clean install with an empty cache now succeeds. Hono 5 and TypeScript 7 are out and were left for their own review. Dependabot alerts are still off.

---

## #49 — `/u/:email` showed colleagues more than the calendar does `resolved`

Found 2026-12-25 by a security audit of the code. The page listed every booking of any address with a user row, whoever asked. So a signed-in colleague who knew the address could read the leave of someone deactivated, and anyone's cancelled bookings. The calendar, feed and digest leave both out, and the decision that a former colleague's history stays for admins was not applied here. No notes or balances were shown.

**Fixed 2026-12-25**, version `26fc470c`: a deactivated person's page is a 404 to anyone but an admin, and cancelled bookings go only to the person and admins. The smoke suite checks each case as a colleague, as the person and as an admin.

---

## #50 — Push: a shared browser, no limit, and long digests `resolved`

From the same audit, all fixed 2026-12-25 in version `26fc470c`:

- **A shared browser kept notifying the person before.** The browser's subscription outlives a change of person, the bell read "on" from the browser alone, and only pressing "Turn on" would have moved the row. The page now registers it again when the person changes.
- **No limit on subscriptions.** Anyone signed in could add rows without end, each a request at 09:00. Ten a person now.
- **A long digest would have reached nobody.** The text was limited to 4,900 characters for LINE, but a push carries 4,096 bytes and a Thai letter is three. It would have taken several dozen people away on one day, so it never happened. It is now cut to fit.

---

## #51 — Hardening from the December audit `resolved`

Things the audit of 2026-12-25 noted without calling any of them a vulnerability. All fixed the same day, version `21033cec`.

**Data**

- **A page left open could undo a later change.** The edit form and a drag sent back everything they were loaded with, so a note made private in one tab could be shared again from another. Both now say which version of the booking they show, and are refused if it has changed. A drag no longer sends the note.
- **An old person form could let someone back in.** Saving an allowance also wrote role and status as they were when the page was opened. Now only what was changed is written.
- **Two people at once.** The last-admin rule, the first-admin rule and the audit trail's "this happened" are now conditions inside the SQL statement, not a check made a moment before it. Recounting after a holiday import writes only the day count.
- **Undoing a removal** kept the old day count even if a holiday had been added since.

**Notifications**

- Someone deactivated was still told about changes to their own bookings.
- A failure in the daily post also skipped Monday's. A push service that never answered could hold up the rest: it now has 10 seconds, LINE 30.
- The log line for a digest held up to three names, in the title.
- Removing someone from Access does not stop their notifications; deactivating them in the app does. The README now has both steps, under "When someone leaves".

**HTTP**

- JSON answers are `private, no-store`, as pages were.
- `safePath` accepted a tab, which browsers drop from a URL, so `/<tab>/evil.example` would have left the site. No way for one person to feed that to another was found.
- `/u/%25`, and `by-date` up to 9999-12-31, answered 500.
- The message cookie is `__Host-wnl_flash`, which a sibling domain cannot set.

**Delivery**

- `.gitignore` covers `.env`, `.dev.vars.*` and key files.
- `npm run ship` refuses a config with `workers_dev` or `preview_urls` not set to `false`, or with `DEV_AUTH_BYPASS` on.
- The uptime workflow drops curl's own error text, which names the host in a public log, and prints its exit code instead.
- `allowScripts` names the installed workerd.
