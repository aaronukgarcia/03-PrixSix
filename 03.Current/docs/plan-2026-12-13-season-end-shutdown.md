# Season-end shutdown, 2026 → 2027: plan of 2026-12-13

Owner: Aaron (decisions). Written by Prix6-Bill. Aaron, 2026-12-13: "end of season so bring the site down, all of it and reduce all spending including canx the f1 subscription and stop the whats app ... we are going off line (from the users view point) ... stop user logons now".

Spending today, from docs/plan-2026-11-05-refactor-to-save.md: about GBP 14 a month off season (Google ~10, Azure ~4). Target after this plan: about GBP 1 to 4 a month, which is data at rest and nothing else running.

## Order matters

The wrap emails go out through the email queue, which a Cloud Function drains every 15 minutes. So the order is: **logons off (done) → wraps sent → site offline page → schedules paused → subscriptions cancelled**.

## Step 0: stop logons. DONE 2026-12-13

- Firebase Auth: 50 of 54 accounts disabled and their refresh tokens revoked, so existing sessions die within the hour. Still enabled: aaron@garcia.ltd (admin), Will (developer), aaron.garcia@hotmail.co.uk (a protected record) and the Billceleration bot (server-side only).
- The re-enable list is in Firestore `admin_configuration/season_end.authDisabledUids`, with an audit_logs row `season_end_auth_disabled`.
- `admin_configuration/global`: userLoginEnabled=false, newUserSignupEnabled=false.
- Found on the way: the admin "User Login" switch is **inert**. Nothing in the login path reads `userLoginEnabled`, so flipping it never stopped anyone. Google/Apple sign-in bypasses `/api/auth/login` altogether. BOW BUG-LOGIN-SWITCH-001.

## Step 1: send the wraps (waits for Aaron's OK on the drafts)

- Drafts: `temp/season-end/wrap-drafts.md`. One email per person (34), from aaron@garcia.ltd, so replies (the 1 to 5 feedback scores and invite names) land in Aaron's inbox.
- Route: write 34 `email_queue` docs (toEmail, subject, htmlContent, status pending). The queue processor sends them through Graph within 15 minutes and logs them to email_logs. No new code and no deploy.
- Send one to Aaron first as a proof, then the rest.

## Step 2: take the site offline (from the players' point of view)

Recommended: **a Cloudflare Worker on `prix6.win/*`** serving one static page ("Prix Six is in the pit lane until 2027 — see you next season"). It uses the free tier and the same wrangler route as www.garcia.ltd, takes effect in seconds, and is undone by removing the route. App Hosting stays deployed but receives no traffic, and with minScale 0 it costs nothing idle.
Alternative: build and deploy an "offline" version to App Hosting. That costs a build and changes the code; not recommended.
The `*.hosted.app` default URL stays reachable, but nobody can sign in (step 0).

## Step 3: stop everything that runs on a schedule

| What | Action | Saves |
|---|---|---|
| Cloud Scheduler, 15 jobs (email queue, WhatsApp watchdog, logon expiry, Billceleration 4x/hour, hot news, pub chat, session sync, token cleanup, backups) | `gcloud scheduler jobs pause` on each, **after** the wraps have gone and **after** a last verified backup | most of the ~GBP 10 Google bill (function invocations, Firestore reads, Vertex AI) |
| Billceleration | kill switch `admin_configuration/billceleration.enabled=false` | Vertex calls |
| WhatsApp worker (Azure container app prixsix-whatsapp) | WhatsApp alerts off in admin_configuration, race-window schedule removed, container app scaled to 0 replicas | ~GBP 0 off season already; prevents any wake-up |
| Nightly backup + weekly restore drill | Take one final backup and drill, then pause both. The data is frozen, so there is nothing new to protect. **Tell SAFE first:** invariants I6/I7 will otherwise raise ALERT.md every night | small; mainly clean dashboards |

## Step 4: subscriptions and fixed costs

| Item | Cost | Action | Who |
|---|---|---|---|
| **OpenF1 API subscription** (Stripe, since 18 Feb 2026, aaron.garcia.uk@gmail.com) | monthly | openf1.org → request a customer-portal login link → cancel at period end. Then retire the OpenF1 secrets (cost/deletion gate) | **Aaron** (Stripe login is emailed to him) |
| Azure registry prixsixacr (Basic) | GBP 3.68/month fixed | Option: `docker save` the worker image to project temp or GHCR, then delete the registry; rebuild in spring. Deletion gate | Aaron decides |
| Cloud Storage prix6-backups (29 GiB) | ~GBP 0.60 | Keep. Optionally trim retention to the last few exports | keep |
| Artifact Registry (App Hosting build images) | pennies to ~GBP 1 | Delete images older than the live one. Deletion gate | Aaron decides |
| Firestore data, Auth users, Secret Manager | pennies | Keep: next season starts from this data | keep |
| prix6.win domain, Cloudflare DNS | domain renewal only | **Keep**: needed for the offline page and for 2027 | keep |
| M365 / Graph email | none marginal | not Prix Six; untouched | n/a |

## Step 5: open questions for Aaron

1. Drafts: approve as written, or edit? Send to your own LREG/Team-Time account? Is Hamilton's heros (garcia.ltd address, late joiner) a real player?
2. Offline page via a Cloudflare Worker (recommended)?
3. Backups over the winter: final backup + drill, then pause (recommended), or keep a weekly backup?
4. The unpushed branches (7514266 v3.26.5 worker wake-on-demand + deps; 507ae14 v3.26.6 drill fix): park them for pre-season 2027 (recommended, nothing is live to protect), or deploy now?
5. prixsixacr: delete for the winter (saves ~GBP 44 a year, needs a rebuild in spring), or keep?

## Restart checklist for 2027 (the reverse)

Re-enable the Auth accounts from `admin_configuration/season_end.authDisabledUids`; set userLoginEnabled/newUserSignupEnabled; remove the Worker route; resume the schedules; re-subscribe OpenF1 and set new secrets; check the WhatsApp session (re-pair if expired); load the 2027 calendar into `data.ts` / race_schedule; land the parked branches; fix BUG-LOGIN-SWITCH-001 before the first login.

## Progress and decisions, 2026-12-16 (Aaron, by /interview)

Found done on 16 Dec: wraps sent (35 email_queue docs sent from 13 Dec, proofs included); final backup gs://prix6-backups/2026-12-15T145109 and its offsite twin prix6-2026-12-15T145109.zip.enc; final drill SUCCESS 2026-12-15 15:05Z, cleanup SUCCESS 15:10Z; all 15 Cloud Scheduler jobs PAUSED; WhatsApp master and Billceleration off, worker revision deactivated (details in admin_configuration/season_end).

Aaron's words: "all race related data belongning to the 2026 can be purged execpt for one \"archive\" copy."

| Question | Aaron's answer |
|---|---|
| Offline page | Publish it now. DONE 16 Dec: Worker prix6-offline, version 108522cf, routes prix6.win/* and www.prix6.win/* (www has no DNS record). Undo: delete the Worker |
| OpenF1 subscription | Yes, already cancelled |
| prixsixacr | Save image, then delete (image saved to the backup bucket) |
| v3.26.5 + v3.26.6 | Park until pre-season |
| Purge scope | Race data + season logs; accounts, team names, settings and the Book of Work stay |
| Archive | 15 Dec backup, both places (export 2026-12-15T145109 in GCS and its Azure offsite twin); every other backup deleted |
| Accounts | Keep accounts |
| "History kept safe" promise | Archive is enough |
| Purge when | Now |
| Old App Hosting build images | Keep only the live one |
| This plan doc | Commit on the parked branch, push that branch |

Assumed by default: archive export is 145109; the duplicate 145216 is deleted with the other backups; audit_logs rows recording season-end steps are kept; every deletion passes the deletion gate separately.

### Done 16 Dec

- Winter page live: Cloudflare Worker prix6-offline (version 108522cf) on prix6.win/*; cost token 20261216-182005-0b9d46. Verified: / and /login both serve "in the pit lane until 2027".
- 2026 purge: 62,583 Firestore docs deleted (deletion token 20261216-193434-93d285); recount shows 0 left; 3 season-end audit rows kept. Record in admin_configuration/season_end.purge2026.
- Worker image 2.2.8 exported without Docker as an OCI image layout tar (every blob digest checked) and uploaded: gs://prix6-backups/archive-2026/prixsix-whatsapp-worker-2.2.8.oci.tar, 179,292,160 bytes, sha256 a66b047b7c65f381d463844162603fc283d83b3f6c0fc19b29247dea264b2505 (cost token 20261216-194648-355ebc).

### Authorised by Aaron 16 Dec, run 16 Dec ~20:00Z (deletion token 20261216-195718-285c63, minted by Aaron with --operator after the auto-mode classifier refused Claude's mint)

- Delete 80 GCS export folders in gs://prix6-backups other than 2026-12-15T145109 (about 39.1 GB) and 60 offsite blobs in garcialtdstorage/prix6-offsite-backups other than prix6-2026-12-15T145109.zip.enc (about 2.1 GB).
- Delete Azure registry prixsixacr (rg garcia).
- Delete Artifact Registry repo us-central1 firebaseapphosting-images (one Firebase Studio image of 2025-12-07).
- Verified after: gs://prix6-backups holds only 2026-12-15T145109/ (838,117,525 bytes, unchanged) and archive-2026/ (1.02 GB total, was 39.9 GB); the Azure container holds only prix6-2026-12-15T145109.zip.enc; prixsixacr gone; the live europe-west4 build image kept.

### Added to the 2027 restart checklist

- Reload race_schedule and races for 2027 (both were purged with the 2026 data).
- If prixsixacr is gone: create a registry, push the worker image (gs://prix6-backups/archive-2026/...oci.tar, or rebuild 2.2.9 from source), and point the container app's registry config and image at it.
- Delete the prix6-offline Worker (or its routes) to bring the app back.
