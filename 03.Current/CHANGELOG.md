# Changelog

## v3.26.6 — 2026-12-04 (Cloud Functions)

### The weekly restore drill no longer runs out of time, and it empties the recovery project every week (BUG-RECOVERY-DRILL-001)

Every Sunday the backup system proves the latest backup can be restored: it imports it into a separate recovery project (`prix6-recovery-test`), checks the data arrived, then empties that project. Players see no change.

- **What went wrong on 29 November.** The backup has grown to about 38,600 documents, 31,000 of them WhatsApp status log entries. The import now takes about 10 minutes, but scheduled functions are cut off at 9 minutes. The clean-up at 05:00 was cut off too, partway through deleting. Because it was killed rather than failing, it never wrote its error. The admin dashboard still showed both steps as successful from the week before, and a copy of production data stayed in the recovery project. That copy includes login records and email verification tokens.
- **Nothing in the drill waits any more.** The 04:00 run starts the import and returns. A short check every 10 minutes does the rest; when no drill is running it reads one document and stops:
  - once the import has finished, it checks the data and records the result;
  - it then starts Firestore's own bulk delete, which runs inside Firestore and needs no function to stay alive;
  - once the delete has finished, it checks that the recovery project really is empty before it records the clean-up as successful.
- **Clean-up is only "successful" when the project is empty.** Firestore's bulk delete skips documents written after it starts. The delete is therefore never started while an import may still be writing:
  - after a cancelled import, it waits for the import to stop;
  - after an import request that errored, and so may still have gone through, it waits an hour first.

  Anything still left after a delete is deleted again.
- **Every drill starts on an empty project.** If the recovery project still holds data (for example, the copy left on 29 November), the drill deletes it and confirms the project is empty before importing. The check can then only pass on this week's backup.
- **Failures are loud.** These are recorded as FAILED on the dashboard and in the error log:
  - a failed import;
  - a failed check;
  - a step that runs too long (3 hours).

  A bulk delete that won't start, fails, or leaves data behind is retried twice more before it gives up with an error. A brief read error while checking the restored data is retried on the next run, not reported as a failed backup.
- **No second import over an unfinished clean-up.** If last week's clean-up never finished, the Sunday run refuses to import again and records why. Production data is never copied in on top of a copy that hasn't been deleted.
- **Run Now (admin) still works on any day.** It starts the drill and follows it to the end, up to 25 minutes. The dashboard's live status shows the result.
- **Smaller functions.** The drill functions drop from 2 GiB / 1 GiB to 512 MiB. The old in-function delete was the reason for the larger size.
- **Tests:** `functions/test` has unit tests for the drill's decision logic and flow tests that run the real functions against in-memory fakes (`npm test` in `functions/`).

Needs a functions deploy: `runRecoveryTest`, `cleanupRecoveryProject` and `manualSmokeTest` (the full `prix6-backup` codebase deploy for v3.26.5 covers them).

## v3.26.5 — 2026-12-03 (WhatsApp worker 2.2.9, Cloud Functions)

### WhatsApp worker wakes on demand instead of running through race weekends (COST-OPEX-MIN-001 step 3)

The WhatsApp worker used to run non-stop from three days before each race to two days after it, about £14 a month in a three-race month. The schedule wasn't needed to deliver messages: every queued message already wakes the worker, and all 68 messages in the 21 days to 3 December went out within a minute, including on 14 to 17 November, when no race window was open. Players should notice no difference.

- **No race windows.** The container sits at zero replicas until a request reaches it. Three things wake it: the wake call after each enqueue, the 07:00 hot-news warm-up, and the queue watchdog for anything waiting over 10 minutes. It scales back to zero about 5 minutes after its last request. The only scheduled run left is 10 minutes every Wednesday at 12:00 UTC, so WhatsApp doesn't drop the linked device over the winter or summer break. The schedule no longer reads the race calendar, so nothing needs regenerating when the 2027 calendar lands.
- **Smaller container:** 0.5 vCPU and 1 GiB, down from 1 vCPU and 2 GiB. The 2 GiB size dated from the old Puppeteer client; Baileys peaks around 120 MiB. Each wake bills half as much, and the expected total sits inside the Container Apps free monthly allowance.
- **Clean shutdown (worker 2.2.9).** The worker now stops after every wake, not once per race weekend, so it shuts down in order:
  - finishes the message it's sending;
  - closes the WhatsApp socket without logging out;
  - saves its login state to blob storage before the replica is killed.

  It records `shutdown` in `whatsapp_status/current` and writes a heartbeat there every 3 minutes while connected.
- **Admin health panel:** the WhatsApp card no longer contacts the worker at all. Any request restarts the worker's scale-down countdown, so the panel's 30-second check would wake an asleep worker and keep an awake one running for as long as the panel was open. The card now reads the worker's own status and the queue watchdog from Firestore (`lib/worker-window.ts`, rewritten). It shows one of four states:
  - **green:** connected;
  - **amber "starting":** a wake is in progress;
  - **grey "Asleep (wakes on demand)":** the last run stopped cleanly after connecting, and the queue is clean;
  - **amber "needs attention":** something is wrong, with the reason given:
    - the last run never connected;
    - a QR re-pair is needed;
    - restoring the login from blob storage failed;
    - WhatsApp logged the device out;
    - the final login save on shutdown failed or never finished;
    - the last run crashed or was killed without a clean stop;
    - messages are waiting over 10 minutes;
    - messages failed in the last 24 hours.

  A concern is written to `error_logs` once when it appears or changes, and once a day while it lasts. It is not written on every check, and the brief "starting" moment of each wake doesn't reset it, so a fault that repeats on every wake logs once. The de-dup record is `admin_configuration/whatsAppHealthConcern`.
- **Hostile-review fixes, six rounds before commit** (round six found nothing to fix):
  - **Login restore.** The worker now retries a failed restore three times. If it still fails, it doesn't connect, and Container Apps restarts it to try again. A half-restored login could otherwise have overwritten the paired session in blob storage (forcing a QR re-pair), or run on keys that could never be saved. The worker writes its login state back only when it is paired, restored cleanly and not logged out.
  - **Logout.** After WhatsApp logs the device out, nothing is uploaded again. Previously the next sync put the revoked session straight back, so every later wake would hit a 401 with no QR code.
  - **Final save.** It now waits for any save already running and for its queued follow-up, starts one second after the socket closes, and skips any JSON file caught half-written.
  - **Shutdown status.** `shutdown` is now recorded before the final save. A slow save can no longer leave the status looking like a crash. The status also records whether the run ever connected, so a drop during the last few seconds isn't reported as "never connected".
  - **Reconnects and retries.** Reconnects are blocked from the moment shutdown starts, and a send interrupted by shutdown goes back to the queue without using up a retry.
  - **Round three.**
    - The final save now reports success or failure. A failure shows on the panel, because the next wake would restore older keys.
    - A logout waits for any save in progress before clearing blob storage.
    - The blob container check retries along with the restore.
    - The heartbeat re-asserts the worker's status, so a late `shutdown` from an old replica during a deploy can't make a running worker look asleep.
  - **Round four.**
    - A skipped or partial final save is never reported as ok.
    - Once shutdown begins, only the `shutdown` status can be written.
    - A recovered keep-alive blip writes `ready` again.
    - Local-disk mode doesn't report a missing save.
  - **Round five.**
    - The watchdog also flags a last run that never connected or lost its final save, so a logged-out device stays flagged after the next wake.

### Queue watchdog alerts when the worker can't start (BUG-WA-WATCHDOG-BLIND-001)

If the worker couldn't start at all (failed login restore, broken image, crash loop, lost secret), queued messages stayed PENDING for ever, because only a running worker marks them expired. The watchdog kept reporting `ok` and woke the worker every 15 minutes, and nobody was told unless an admin opened the health panel. `whatsAppQueueWatchdog` now also raises **attention**, logged once to `error_logs` as before:

- when messages are still waiting on its second run in a row, meaning the previous wake didn't drain them;
- when the worker's own status shows `restore_failed` or a QR re-pair, or its last run was logged out, never connected, or lost its final login save. These match the health panel's checks.

After an hour of wakes that didn't help, it wakes the worker only hourly, because each wake of a worker that can't start crash-loops for about 5 billed minutes. The decision logic is in `functions/whatsapp-watchdog-verdict.js`, tested on its own and through the real handler. Needs a functions deploy (see the deploy order below).

### Dependency security patches (SEC-DEP-CROSSSPAWN-001, SAFE-ADV-113; SEC-DEP-WS-001)

`cross-spawn` goes from 7.0.6 to 7.1.2 in the app, worker and functions lockfiles. The advisory is critical: command injection on Windows when spawning batch files. All three were written with npm 10, which App Hosting, the worker image and the Cloud Functions build use, and 7.1.x was checked before install: same publisher, same dependencies, no install scripts. Production runs on Linux, so the live exposure was the dev laptop's tooling. In the app and worker lockfiles also:

- `ws` 8.22.0 (app) and 8.21.1 (worker) go to 8.23.1. The advisory is high: memory exhaustion from unbounded automatic pongs.
- `websocket-driver` 0.7.5 goes to 0.8.3, which brings `websocket-extensions` 0.3.0. The advisory is critical: DoS from a malformed handshake header.

The new versions were checked the same way, and their code was diffed. The ws client change is the cap on pending automatic pongs, and Baileys' WhatsApp socket uses ws the same way as before. Realtime Database is not used, so websocket-driver's code never runs. The functions lockfile still has `websocket-driver` 0.7.5 (critical). The functions don't use Realtime Database either, so its code never runs there; it stays open under SEC-DEP-WS-001. npm audit now shows no critical or high findings in the worker. The app has no criticals, and its 9 remaining highs are the known no-fix chain (genkit, grpc-js, zod, firebase).

Deploy order:

1. The worker (`whatsapp-worker/deploy-container-app.ps1`). Wait for its first `shutdown` status in `whatsapp_status/current`. Worker 2.2.8 writes no heartbeat, so the new panel would show it as "needs attention" between its status changes.
2. All Cloud Functions: `firebase deploy --only functions:prix6-backup`. The watchdog code changed, and the cross-spawn patch reaches a function only when that function is redeployed. Set `FUNCTIONS_DISCOVERY_TIMEOUT=60`, because the 10 s default timed out on the 26 October deploy. Nothing else is pending: every function was last deployed on 27 October, after the last functions commit.
3. Merge for the app build.

## v3.26.4 — 2026-11-28

### Repository clean-up (SEC-007). No feature or behaviour changes.

- Removed 16 dead tracked files (5.4 MiB): the five one-off `code.json` checkpoint files, high-level design versions 1 to 3 (V4 stays), seven stale reports and data files, and one test screenshot. The tracked tree drops from 15.7 MiB to 10.3 MiB. All of them remain in git history.
- `.gitignore` now keeps audio, video, `docs/` images and a short list of local-only notes and scripts out of this public repository.
- Saved the 3 October pit lane notice script and fixed a mistyped recipient in `scripts/send-prediction-reminder.ts`.

## v3.26.3 — 2026-10-29

### SAFE-ADV-076: the six high dependency advisories in the app, patched or ruled out

SAFE's dependency register flagged six high-severity advisories in `app/package-lock.json` on 28 October (BOW SEC-DEP-MSAL-001, -GRPC-001, -OTEL-JAEGER-001, -ADMZIP-001, -EXTRACTZIP-001, -ZOD-001). Aaron decided each one on 29 October after an interview on reach and cost. No feature or behaviour changes.

- **zod 3.25.76 → 4.6.7** (SEC-DEP-ZOD-001, the only finding on a reachable path: oversized input could exhaust memory during validation of API bodies). The three AI flow files now take `z` from `genkit`, which bundles its own zod 3, because genkit 1.43 does not accept zod 4 schemas; the other nine direct users compile unchanged except `z.string().ip()`, removed in zod 4 and replaced by `z.union([z.ipv4(), z.ipv6()])` in the admin-challenge schema. `@genkit-ai/next` is removed: nothing imported it, and its hard zod 3 peer dependency made `npm ci` refuse the lockfile (the v3.26.1 failure mode, caught locally this time with `npx npm@10 ci --dry-run`). genkit's private zod 3 copy remains and still audits as high; it only validates model output, not user input, and moves when genkit accepts zod 4.
- **@azure/msal-node 6.0.1 → 7.1.2** via an npm override (SEC-DEP-MSAL-001). The flaw is in the authorization-code flow, which Prix Six never uses (email and Key Vault use client-secret credentials), but every published `@azure/identity` still pins msal 6 so an override is the only way to move. Verified locally by minting a Graph token and a Key Vault token through identity 4.13.3 on msal 7.1.2; the same override is applied to the git-ignored `app/email` test harness so SAFE's disk scan sees one version.
- **@opentelemetry/propagator-jaeger 1.25.1 → 2.12.0** via an npm override (SEC-DEP-OTEL-JAEGER-001). This one was not dev-only after all: genkit core's telemetry (`@opentelemetry/sdk-node` 0.52) pins sdk-trace-node 1.25, which pins the 1.25.1 propagator. The Jaeger propagator is only consulted when `OTEL_PROPAGATORS` selects it, which Prix Six never does, so the malformed-header crash was unreachable; the 2.x class has the same interface and the build and flows are unchanged.
- **genkit-cli removed from devDependencies** with its two `genkit:*` scripts (SEC-DEP-ADMZIP-001, SEC-DEP-EXTRACTZIP-001). It was the local Genkit developer UI, unused since the app was scaffolded, and the only route for adm-zip 0.5 and extract-zip 2.0.1 (which has no fix anywhere). Removing it drops 171 packages. `npm i -D genkit-cli` brings it back if ever needed.
- **@grpc/grpc-js: watch, not forced** (SEC-DEP-GRPC-001). The server-side copy under firebase-admin and genkit is already 1.14.6 (clean). The flagged 1.9.16 belongs to the firebase client SDK, which pins `~1.9.0` and never uses grpc in the browser; forcing it would be an untested pairing under every Firestore listener, so it stays open as "watch" until Firebase bumps its pin.

Audit after this release: 0 critical, 9 high, 56 moderate, from 0 / 18 / 57. Every remaining high is one of two chains with no published fix: the firebase client SDK's grpc-js 1.9 (four entries) and genkit's private zod 3 (five entries). The moderates are genkit's OpenTelemetry 1.x chain and `uuid` under google-gax, both waiting on upstream.

## v3.26.2 — 2026-10-26

### v3.26.1 never went live: lockfile fixed so App Hosting can build it

The v3.26.1 build failed in under a minute. App Hosting installs with `npm ci` on npm 10, and the lockfile had been written by npm 11, which resolves a genkit peer dependency (`@google-cloud/firestore` 7.x for `@genkit-ai/firebase`) differently. npm 10 refused the lockfile as out of sync. The lockfile is now regenerated with npm 10 and checked with `npm ci` under both npm 10 and npm 11. No code changes. Everything listed under v3.26.1 ships with this release.

## v3.26.1 — 2026-10-26 (WhatsApp worker 2.2.8)

### SEC-DEPS-2026-10: security patch for every dependency in the stack

A full audit on 26 October found 158 published advisories across the app, Cloud Functions, WhatsApp worker and tooling, plus three in the Python pub chat updater. This release patches them. No feature or behaviour changes.

- **App:** Next.js 16.2.12 → 16.4.3. The remote-code-execution advisories needed the image optimiser, `next/og` or `use cache`, none of which Prix Six uses, but the release also fixes a Server Actions denial of service and cache poisoning that did apply. DOMPurify 3.4.12 → 3.4.17 closes XSS bypasses in the sanitiser that protects the admin email log and Pub Chat panel. Genkit family 1.40 → 1.43 in lockstep (handlebars 4.7.10), React 19.3, Firebase 12.19, firebase-admin 14.5 and every in-range update. Advisories went from 99 (4 critical) to 75 (0 critical); the rest need zod 4, which genkit does not support yet, or sit in dev-only tooling (BOW SEC-DEPS-RESIDUAL-001).
- **Cloud Functions:** 13 advisories → 0. firebase-admin 14.5, firebase-functions 7.4, `@google-cloud/storage` 8.4 (checked against the backup code: page listing and folder prefixes behave as before).
- **WhatsApp worker 2.2.8:** base image Node 20 (end of life since April 2026) → Node 22; Baileys 6.7.24, express 5.3; 16 advisories → 0.
- **Python pub chat updater:** bleach 6.3.0 → 6.4.0 (fixes three advisories in its URL sanitising) and every requirement pinned exactly.
- **code.json:** the third-party dependency inventory is rebuilt from what is actually installed, now covering all six packages (96 entries), and `APP_VERSION` there is corrected.

## v3.26.0 — 2026-10-26

### New admin Cheat Check panel

The admin Audit tab now has a "Cheat Check" card: it shows exactly which checks it will run (late submissions vs. the official deadline, cross-referenced against logged admin pit-lane-reopen windows so an authorised extension never gets flagged; and login IPs shared by two or more distinct non-admin accounts) before the admin clicks anything, then runs them server-side (`/api/admin/cheat-check`, Admin SDK, read-only against game data) and shows results grouped by check with a flag/info summary. Every result is presented as a lead for a human to look at, not an automatic verdict — the UI and the check descriptions say so explicitly. Born from a manual error-log/audit review on 2026-10-26 that found the league is clean (the only "late" submissions were either system carry-forwards or a single logged, admin-authorised pit-lane reopen during the Chinese GP weekend); this turns that one-off investigation into a repeatable tool.

## v3.25.6 — 2026-10-14

### COST-PROBE-001: the admin health panel no longer wakes the WhatsApp worker between races

Azure Container Apps ingress scales from zero on any HTTP request. The admin Interface Health panel probed the worker on load and every 30 seconds while open, so mid-week it cold-started a billed replica and kept it running — undoing part of the v3.25.5 saving. `/api/admin/whatsapp/health` now checks the race window first (new `lib/worker-window.ts`, derived from the calendar in `data.ts` with the same three-days-before / two-days-after rule as the container's KEDA cron schedule) and, outside a window, answers `state: 'scheduled_off'` without contacting the worker. The panel shows a grey "Scheduled off" badge for that state instead of amber or red. Inside a window nothing changes.

## v3.25.5 — 2026-10-12 (WhatsApp worker 2.2.7; no app code change, version bumped for GR#2)

### COST-BLOB-001 finally shipped, COST-CONTAINER-001: the bot now runs only around race weekends

The September Microsoft invoice (G189680716, GBP 108.44) was two thirds WhatsApp plumbing. The worker container was always on (GBP 27.81) and it rewrote all 659 session files to blob storage every five minutes (6.9 million writes, GBP 29.99). The write fix had been committed on 11 September as worker 2.2.5 but the container was never rebuilt, so production stayed on 2.2.4 and the write rate kept climbing to 295k a day.

**What changed.** Worker 2.2.7 is deployed and `/health` proves it. The container now carries one KEDA cron scale rule per remaining race, generated from the calendar in `app/src/lib/data.ts` by `whatsapp-worker/scale-schedule.js`: it runs from 00:00 UTC three days before race day to 00:00 UTC two days after, and sits at zero replicas otherwise. Because the bot is off between races, a queued message older than 24 hours when the worker gets to it is marked FAILED as expired instead of being sent late in a burst. The deploy script builds in the cloud, no longer touches environment variables (the old one would have rotated the HMAC secret on any machine without the local secret file), applies the schedule with its own revision suffix and fails loudly if the schedule did not stick. A GBP 20 monthly budget with alerts at 50/80/100 percent and a forecast alert now sits on the Azure subscription.

**Side effect, by design.** Between race windows the WhatsApp bot is unreachable: the admin health panel shows it down and hot-news posted mid-week waits (and expires) until the next window opens.

## v3.25.4 — 2026-10-03

### BUG-SCHED-SYNC-001: the pit lane closed an hour early for the Bahrain Grand Prix

On Saturday 3 October the pit lane closed at 07:00 UTC. Qualifying at Sepang started at 08:00 UTC. Players were locked out for 54 minutes until an admin forced the pit lane open by hand.

**The time was a guess that was never corrected.** When the race was added in August, FOM had not published session times, so qualifying went in as a provisional 07:00 UTC, on the understanding that the daily OpenF1 sync would replace it. That sync has never written a value since it shipped in March. It matched sessions to races on a `meeting_name` field that OpenF1's sessions endpoint does not return, skipped every session, and answered "success, 0 updated" each morning. On top of that, the 05:00 UTC run on 2 and 3 October was refused outright (401), because OpenF1 rejects anonymous requests while a session is live and both runs landed inside practice.

**What changed.** The sync now matches each OpenF1 race weekend to the schedule by date rather than by name — names were never going to work (OpenF1 says "Mexico City Grand Prix" and "São Paulo Grand Prix", and calls the Madrid race "Spanish Grand Prix"). It signs in to OpenF1 so a live session no longer blocks it, covers every remaining race rather than the next 30 days, and still corrects a weekend already under way so the scoring cutoff is right. Most importantly, an upcoming race it cannot place is now reported as a failure in the error log instead of a quiet zero.

**Times corrected.** Bahrain qualifying moved to 08:00 UTC, so predictions made during the hand-opened window before qualifying count for scoring. Singapore sprint qualifying was 30 minutes late (now 12:30 UTC Friday) and the sprint three hours late (now 09:00 UTC Saturday). The static schedule the pages read is also corrected for the United States (an hour early), Las Vegas (a day early) and Qatar (three hours early) Grands Prix.

## v3.25.3 — 2026-09-11

### BUG-WA-SCHED-001: two silent failures in the scheduled WhatsApp reminders

Nobody in the group got a deadline reminder for the Dutch or Italian Grands Prix — no 24-hour nudge, no "still to predict" list, no two-hour last call, no pit-lane-closed notice — and the race-start reminder has never been sent all season. Both failures were silent: the cron ticked every 30 minutes and returned 200 with nothing to do.

**Reminders keyed by round number.** The per-race "already sent" flags in `admin_configuration/whatsappScheduledState` were keyed by `round`. On 1 August the schedule was renumbered when the cancelled races were dropped (v3.24.0). The Dutch GP became round 12 and the Italian GP round 13 — the keys the Belgian and Hungarian GPs had already used in July — so every reminder for both weekends was skipped as a duplicate. State is now keyed by the `race_schedule` document id (`spanish-grand-prix-ii`), which survives renumbering. The old numeric keys are left in place; they can no longer collide with anything.

**Race-start reminder chose the wrong race.** The reminder reused the race selected for deadline work, which is dropped two hours after qualifying. Lights-out is about 23 hours after the deadline (46 on a sprint weekend), so by the time the one-hour window opened the code was looking at the *following* Grand Prix, weeks away. The reminder now selects its own race: the next `raceTime` still ahead.

Per Aaron: no catch-up messages for the missed weekends. The coming race (Spanish Grand Prix II, Madrid) already had its 24-hour nudge under the old key; that flag was carried to the new key by hand so it does not repeat. The two-hour, still-to-predict and pit-lane-closed notices fire Saturday, and the race-start reminder fires Sunday at 12:00 UTC — the first one this season.
## v3.25.2 — 2026-09-11

### SEC-WA-SECRET-ROT: WhatsApp HMAC secret rotation without an outage window

While checking a stale Vestige memory, the *current* WhatsApp proxy secret turned out to be stored in plaintext in three memory nodes (alongside other credentials from the February 2026 audit). Rotating it needs three consumers to move together: the worker (container env var), the app (App Hosting secret, picked up on the next rollout) and two Cloud Functions (secret bound at deploy). Previously that meant a 401 window between the first and last deploy.

Worker 2.2.6 adds `WHATSAPP_APP_SECRET_PREVIOUS`: a signature made with the previous secret is still accepted, and every such match is logged at WARN so lingering callers are visible. Rotation order is now worker first (new + previous), then app and functions at their own pace, then unset PREVIOUS. Also gitignored the deploy script's `.whatsapp-app-secret.txt` file, which the ignore rules had missed.

## v3.25.1 — 2026-09-11

### COST-BLOB-001: the WhatsApp worker was paying £24 a month to re-upload files that hadn't changed

A cost review of the Azure `garcia` resource group showed blob write operations on `garcialtdstorage` outspending everything else: 2.1 million PutBlob calls between September 1 and 11, climbing daily. The source was the WhatsApp worker's session persistence. Every 5 minutes, and again on every Baileys `creds.update` event, it re-uploaded the *entire* auth directory — 552 pre-key, session and sender-key files — regardless of whether anything had changed. Baileys also never prunes consumed pre-keys, so the file count (and the bill) grew every day.

Worker 2.2.5 makes the sync incremental. The store keeps a SHA-256 map of what blob storage already holds (seeded when the session is restored at startup); a file is uploaded only when its hash differs, and a blob whose local file Baileys has deleted is pruned so the set stops growing. `creds.update` bursts are coalesced through a debounced, single-flight `requestSync()` instead of firing a full sync per event. The 5-minute timer stays as a safety net but now costs zero operations when nothing changed. Expected write volume: single digits per sync instead of 552.

No app code changed; the version bump keeps the About page honest about which build is deployed alongside worker 2.2.5. Container image built via `az acr build` and rolled to `prixsix-whatsapp` the same evening.

## v3.25.0 — 2026-08-02

### FEAT-BACKUP-OFFSITE-001: the backup that survives losing Google

Until today every Prix Six backup lived inside the same Google account as production — the GCS exports, the `restore-feb23` copy, the recovery-test project. One compromised account and the data *and* all its backups vanish together. This release puts a copy outside the blast radius.

A new Cloud Function, `offsiteBackupMirror` (03:00 UTC daily, an hour after `dailyBackup`), zips the latest export, encrypts it with AES-256-GCM, and uploads it to Azure Blob Storage (`garcialtdstorage/prix6-offsite-backups`) — a different vendor, a different identity provider, a different credential set. The SAS token the function holds can **create and write but not delete or list**, and the container has blob versioning, soft delete, and an Azure-side lifecycle policy (60-day retention, enforced where a stolen Google credential can't reach). The encryption key is escrowed in Azure Key Vault (`prixsix-secrets-vault`) so the backups stay decryptable even after a total Google loss — it also lives in GCP Secret Manager for the function, and belongs in Aaron's password manager as the third copy.

Trust is earned, not declared: the restore drill (`app/scripts/restore-offsite-backup.js`, GR#12) rehearses the disaster for real — key from the Azure vault (not GCP), blob via an ad-hoc read SAS, GCM tag verification as the integrity proof, full expansion and file count. Run quarterly. The Backups admin tab gains an "Offsite Mirror (Azure)" card (Active / Failing / Stuck / Pending deploy), and `/health-check` CHECK 11 now watches `lastOffsiteMirrorTimestamp` (26h bound); failures land in `error_logs` as PX-7011 (GR#17).

Also in this release's housekeeping orbit, though not in the app: five abandoned "Firebase app" studio projects were shut down after a full audit (data exported first), closing off stale PII and a stray billing attachment.

## v3.24.0 — 2026-08-01

### FEAT-SCHED-001: the Bahrain Grand Prix returns — in Malaysia

F1 and the FIA confirmed (2026-07-28) that the Bahrain GP, postponed when the Middle East rounds were cancelled in April, will run at **Sepang, Malaysia on October 2–4** — keeping its official "Bahrain Grand Prix" title, slotting between Baku and Singapore, and taking the season from 22 to 23 rounds. First F1 race at Sepang since 2017.

The calendar lives in two places by design, and both changed together: the static `RaceSchedule` in `data.ts` (client UX) and the Firestore `race_schedule` collection (the server-side deadline gate). The Firestore side held a surprise: the collection still contained all 24 originally-seeded docs — the cancelled Sakhir Bahrain and the Saudi GP were never removed. So the stale `bahrain-grand-prix` doc was repointed in place (Sakhir/April → Sepang/October) via a targeted write, *not* a re-seed, keeping OpenF1-corrected times on every other doc intact; `round` was renumbered 1–23 chronologically (verified unread by any code first); the orphaned `saudi-arabian-grand-prix` doc is flagged for a deletion decision rather than silently removed. Session times are provisional (15:00 local, the historic Sepang slot) until FOM publishes; the daily `syncSessionTimes` cron will overwrite them from OpenF1 once inside its 30-day window — provided OpenF1 also titles the meeting "Bahrain Grand Prix", which we verify nearer the date.

Supporting cast: the consistency checker now expects 23 races; Sepang gets its own trophy silhouette and a new hand-drawn Malaysia flag (host-nation over race-title flag, Aaron's call) in the trophy art; predictions, scoring and standings need nothing — they derive from the schedule.

Watch item: Qatar (Nov 29) and Abu Dhabi (Dec 6) remain on the calendar but in doubt. No action until the FIA moves.

## v3.23.1 — 2026-07-29

### BUG-WELCOME-001: the "/welcome crash" was actually the Pit Wall's unmount race

The PX-9001 boundary caught "Cannot read properties of undefined (reading 'remove')" apparently on `/welcome` (ref `err_ms65icet_ea4b2d6f`). The welcome page is innocent — the route field simply names where the error boundary landed. The real fault: in Pixi v8, `app.ticker` and the renderer do not exist until `await app.init()` resolves, and `PixiTrackApp.destroy()` called `ticker.remove` unconditionally. Navigate away from the Pit Wall while the canvas was still initialising — exactly what the late-joiner redirect does when it bounces `/pit-wall` → `/welcome` — and the unmount crashed.

The fix is two-sided because the race was. `destroy()` during init now only sets the flag and leaves teardown to `init()`'s own post-await guard — which previously `return`ed silently, meaning every fast navigation away also **leaked a WebGL context**; it now destroys the freshly-initialised Application properly. Any account state or plain quick back-button could trigger this, not just late joiners.

Found while driving the Pit Wall replay headlessly as the Billceleration bot; captured by the v3.21.0 uncaught-error pipeline on its second day — the new plumbing paying for itself.

## v3.23.0 — 2026-07-29

### FEAT-PW-021: the TV-sync dial — own the offset instead of suffering it

The Pit Wall's data leads a TV stream by 30–60 seconds, and that cuts both ways. **LIVE** (the default) keeps the head start — the pit-wall-engineer view, events before the broadcast shows them. **SYNC** is for the fan watching the telly as primary: a toolbar dial (−15s to −90s) buffers the live feed in a ring and plays the *entire* Pit Wall back at that offset — track map, timing tower, weather, team radio, your live prediction score, and the Battle Engine's event ticker all together — so the page matches the picture and nothing on it can spoil an overtake half a minute early.

Detection latency rides the delay by design: in SYNC mode the "passed into T4" row appears when your TV shows the move, not before. The dial is deliberately session-only — a delay that survived a reload would read as "the Pit Wall is broken" days later, so a fresh page always comes back LIVE. At LIVE the hook is a pure pass-through with no timers; the buffer holds references to the per-poll arrays the app already had, so the memory cost is pointers, not copies.

## v3.22.0 — 2026-07-29

### FEAT-PW-020: the Battle Engine — the Pit Wall becomes an event radar

The premise: OpenF1 lands seconds behind the track while TV streams run 30–60 seconds behind, and the TV director shows one event at a time chosen for the average viewer. The data contains every event. This release makes the Pit Wall surface them.

**Race Story ticker.** The FIA race-control panel becomes a merged chronological feed: detected overtakes, battles forming, pit entries and exits, and fastest laps interleaved with the FIA messages. Every detected event is a button — clicking it flies the existing follow-mode camera to that car. "Battle brewing at T4" → tap → you're watching T4 before the TV cuts to it.

**Overtake detection with corner attribution.** Position swaps between consecutive polls become "VER passed LEC into T4" events. Corner numbers are *derived from the traced circuit outline by curvature analysis* — no per-circuit table (GR#15), scale-free because OpenF1's GPS units are unspecified. Verified against the stored Hungarian GP replay: the algorithm derives exactly 14 corners for the Hungaroring, which has exactly 14 official turns.

**Battle radar — the predictive half.** A car within 1.0s of the car ahead with the gap closing across four samples raises a "battle forming" event and an amber ⚔ pip on its timing-tower row. This watches all the gaps at once; the TV director doesn't.

**The arrows finally work.** The tower's ▲/▼ position-change arrows and green/red row flashes have existed since v2.x and could never fire — `positionChange` was hard-coded to 0 in every data path. It is now fed in all three modes (live, replay, showreel).

**Noise discipline, tuned against real data** (132 minutes of stored Hungarian GP replayed through the detector at 5s cadence): passes must persist to the next tick before an event fires (kills position flicker); cars seen in the pit lane are "pit-tainted" for 60s and their position changes are not overtakes; the opening laps raise no battle events (the grid is nose-to-tail by definition); battles have a 180s re-fire cooldown; battle-endings clear the pip but are not ticker rows. Net: a lively ~1.6 events/minute during a busy race, not spam.

Detection runs on whatever stream is being rendered — live, replay or showreel — and resets across mode seams so entering a replay is never misread as forty overtakes.

## v3.21.0 — 2026-07-29

### BUG-LIVE-RSC-001: /live crashed for every visitor during Sunday's live session

Error-log triage surfaced a burst of six PX-9001 `client_crash` docs on `/live` at 13:27 UTC on 27 July — multiple users, Server Components render error, message redacted by Next.js down to a digest (`3582422298`). The Cloud Run stderr logs held the truth: `Only plain objects … can be passed to Client Components`, with the offending payload showing `refreshClaimedAt: {_seconds: …}`.

Root cause: the v02 fix on `live/page.tsx` stripped the one Admin SDK Timestamp field known at the time (`fetchedAt`) before crossing the server→client boundary. During live sessions, `/api/live/refresh-timing` merges a *second* Timestamp — `refreshClaimedAt`, its refresh-claim mutex stamp — into the same document. The moment that field existed, the RSC render threw for every `/live` visitor, and it self-healed only when the claim field cleared. Classic Golden Rule #16 violation: the code trusted the TypeScript interface over what Firestore actually holds.

The fix strips **every** Timestamp-like value (duck-typed on `.toMillis`, so a bundler-duplicated Timestamp class can't dodge `instanceof`) rather than naming fields. None of them are needed client-side — the client re-reads Firestore on mount.

### FEAT-ERR-SERVER-001: uncaught server errors now land in error_logs with full detail (PX-9003)

The `/live` diagnosis above took a gcloud log trawl two days after the fact, because Next.js redacts RSC error messages in production and the real error existed only in Cloud Run stderr — exactly the "invisible" failure mode Golden Rule #17's amendment warns about. Now `app/src/instrumentation.ts` implements `onRequestError`, the only hook that receives *unredacted* server errors in production: every uncaught RSC render / server action / route handler / middleware error is written to `error_logs` as **PX-9003 SERVER_UNCAUGHT_ERROR** with full message, stack, route, and the same `digest` the client's redacted report carries — so one Firestore query on `digest` joins a user's crash report to the server truth. `logError` gained optional top-level `errorCode` and `digest` fields (omitted when absent; existing call sites unchanged). Node-runtime-gated, skips `NEXT_*` control-flow digests, and can never throw into the request path. Debug detail stays in `error_logs`, which is admin-only with deletes disabled.

## v3.20.2 — 2026-07-28

### BUG-PUBLIC-404: the site logo has been broken in production the entire time

Chasing the trophy 404s turned up something older. `components/Logo.tsx` rendered `src="/logo.svg"`, and Firebase App Hosting does not serve `app/public` over HTTP — so the Prix Six logo has been a broken image on the login page, the signup page, the About page and the sidebar for as long as that component has existed. Nobody reported it, which is its own lesson.

Root cause confirmed rather than assumed. The App Hosting origin was tested directly (`prixsix--…--europe-west4.hosted.app`, bypassing Cloudflare): `/api/version` answers `3.20.1` while `/logo.svg` returns 404 from the same host, so this is not a CDN or DNS artefact. The files *are* deployed — the results-email chart reads `public/fonts/Roboto-Regular.ttf` off disk via `process.cwd()` and works in production — so `public/` reaches the container but is never served over HTTP. `next start` locally serves `/logo.svg` at 200, which is exactly why this never surfaced in development.

The fix is to stop depending on that path: `logo.svg` moved to `src/assets/` and is now imported, so the bundler emits it under `/_next/static/media/`, which demonstrably *is* served — every script and stylesheet the app loads already comes from there. The static import also hands `next/image` the intrinsic dimensions for free.

`public/` now holds only `robots.txt` (served by Cloudflare), `fonts/` (read from disk server-side, never over HTTP), and `diagnostic.js`, which nothing references and which cannot be fetched — a candidate for deletion.

## v3.20.1 — 2026-07-28

### BUG-TROPHY-404: the trophy artwork 404'd in production — artwork now generated in code

v3.20.0 shipped 85 SVG files under `app/public` and every single one returned 404 in production, so the standings trophy strip rendered as a row of broken-image placeholders. Aaron's screenshot caught it within minutes of the deploy.

The cause was not the new files. **This deployment does not serve Next.js static assets at all** — `/logo.svg` and `/diagnostic.js` have been 404ing since long before this feature, and `/robots.txt` only answers because Cloudflare serves it rather than the origin. Nothing in `public/` reaches users.

Rather than fight the platform, the artwork moved into code: `lib/trophy-art.ts` draws each trophy and flag from a compact spec and returns an inline `data:` URI, memoised per circuit and place. That removes the static-file dependency entirely — nothing to deploy and nothing to 404 — and costs about 6&nbsp;KB of JavaScript instead of 305&nbsp;KB of files, since the drawings are generated rather than stored. `getTrophyImage` and `getFlagImage` are unchanged as the seam, so no renderer needed touching; if static serving is ever fixed they can go back to returning paths.

The 85 unservable files were deleted rather than left in the tree. `checkTrophyAssets` no longer HEAD-requests URLs — there are none — and instead renders every circuit's artwork and verifies each produces a complete SVG data URI with a real host-nation flag spec, which catches the same class of fault (a circuit with no artwork) without a network round trip.

## v3.20.0 — 2026-07-28

### FEAT-TROPHY-002: unique per-circuit trophies, team pages, and links that go both ways

**The artwork.** Real F1 trophies are unique to each host city and change most years, so these are too. Every circuit has its own cup silhouette and host-nation accent ring with the track name engraved on the plinth; the podium place drives the metal. 66 trophies (22 circuits × gold/silver/bronze) plus 19 host flags, all self-hosted under `public/`. They are SVG rather than PNG deliberately: one file serves both the 1em icon on Standings and the 64px tile on Teams, the whole set is 305&nbsp;KB, and it stays sharp at any size. Flags are simplified drawings rather than emoji — emoji flags do not render on Windows Chrome, where most of the league plays.

**Team names are now links.** On both Standings and Results, a team name opens that team on the Teams page with their accordion already expanded. Which race's picks you land on depends on where you came from: from a race result you see that race's picks, from Standings you always see the latest. Teams load 25 at a time alphabetically, so the deep link keeps paging until it finds the team rather than silently doing nothing when it is further down the list.

**The trophy cabinet.** Under a team's P1–P6 drivers sits every trophy they have won, in season order, each tile sized to match a driver portrait and carrying the circuit artwork, the host flag, the track name and the points scored. The points figure is a hot link back to that race's result — and the loop closes the other way too: the 1st/2nd/3rd badge on the Results page links into the winning team's cabinet and scrolls to that exact trophy, highlighted.

**New consistency check (category: trophies).** `checkTrophies` validates the awards and, more usefully, every link a trophy renders: that each `/results?race=` target resolves to a real scheduled session, that cabinet anchors are unique so a badge cannot scroll to the wrong trophy, that no zero-point session awarded anything, and that ties correctly skipped the following place. `checkTrophyAssets` then HEAD-requests all 85 asset files so a missing image is caught in the audit rather than appearing as a broken picture. **Joint places are reported as information, not faults** — Prix Six uses competition ranking, so a shared gold means no silver is awarded, and the check names the tied teams so an auditor can see it was deliberate. A tie that *failed* to skip is an error. Verified against live data: 50 trophies, zero errors, and all 11 joint places narrated correctly, including three-way ties for first at Barcelona, Silverstone and Spa.

**Refactor:** the trophy calculation moved out of the standings component into `lib/trophies.ts`, so the Standings strip, the Teams cabinet and the consistency checker all award trophies from one implementation instead of three. The Results page now also carries `teamId` on each row — `oduserId` is the *user* id and is shared by both of a player's teams, so it could not identify a team on its own.

## v3.19.0 — 2026-07-27

### FEAT-TROPHY-001: podium trophies on the standings table

Every podium finish a team has earned now shows as a row of trophy icons beside its name on Standings, between the team name and the Old Overall column. Gold, silver and bronze follow the existing podium palette; icons sit oldest-first, left to right. Each one is a hot link to the race it came from — hovering says "2nd for Spa" or "1st for Silverstone Sprint", clicking opens that race's result via the same `/results?race=<Title-Case>` deep link the GP and Sprint score buttons already use.

Icons are sized at `1em`, i.e. the height of a capital M, so a long strip stays inline and stays proportional if the table font ever changes; the team-name cell was already `flex-wrap`, so a wide strip wraps under the name rather than squeezing the score columns. Placing the strip in the team-name cell rather than a new column also keeps it visible on phones, where the neighbouring Old Overall column is hidden.

No backend change was needed. `/api/standings` already returns per-race, per-team points, so the whole feature is one client-side memo over data the page had already loaded.

Four rules govern which trophies appear, each of which is a way this could have gone quietly wrong: only sessions up to and including the **selected** weekend count (the table is a time machine — an earlier round must not show trophies won later); the synthetic `late-joiner-penalty` / `late-joiner-handicap` rows are excluded so an adjustment is never ranked as a race; a **zero-point session awards nothing**, and a team scoring zero never gets a trophy even if that placed it third; and URL ids are resolved through `completedRaceWeekends` rather than string-munged from the normalised lowercase score ids.

Sprints count as their own session, so a sprint weekend can yield two trophies — hence "Sprint" in the tooltip. Ties follow the same competition-ranking rule as every other table in the app: equal points share the place and the next place is skipped. Verified against live data: 15 scored sessions produce 50 trophies, correctly including a three-way tie for gold at Spa (no silver or bronze awarded) and Suzuka's two golds followed by two bronzes.

**GR#3 cleanup shipped alongside:** `RankBadge` in `standings/page.tsx` and `RaceRankBadge` in `results-utils.tsx` were already byte-identical copies of the same podium renderer. Rather than add a third, both now delegate to a new `lib/podium.tsx`, which also owns the tie-ranking helper so trophy places provably match the standings tables instead of re-deriving the rule.

## v3.18.3 — 2026-07-27

### BUG-BOT-EMAIL-001: the Billceleration bot was being sent player email

The Hungarian GP results email was delivered to `billceleration-bot@prix6.win` on 2026-07-26 — a synthetic identity address on a domain with no mailbox, so Graph accepted the send and the message bounced back to the sender. Root cause: `send-results-email` enumerates every user document and filters on `emailPreferences.resultsNotifications !== false`, which is opt-**out** by default, and the bot's doc had no preferences. No code anywhere read the `isBot` flag that the bot account has carried since it went live.

Fixed at two layers. The bulk recipient lists in `send-results-email` and `send-hot-news-email` now exclude `isBot === true` — the hot-news list was safe only incidentally, being opt-**in**. As a backstop, a new `isNonDeliverableAddress()` guard (LIB_EMAIL-014) suppresses the `prix6.win` domain inside `sendEmail`/`sendWelcomeEmail`, covering the two paths the route filters can't reach: the `email_queue` drain and the admin "resend welcome email" action. Suppressed sends return success so one bot recipient cannot mark an entire broadcast as failed. Verified safe to block domain-wide: across 1060 `email_logs` records the bot is the only `prix6.win` recipient ever.

Same root cause fixed in `cron/whatsapp-scheduled` — `getNonPredictors` would have named Billceleration in the group's "hasn't predicted yet" reminder had it ever missed a submission. The bot's user doc was also given explicit `emailPreferences: { resultsNotifications: false, newsFeed: false }` as immediate mitigation ahead of this deploy.

**Security (GR#11, caught in this commit's review):** making `isBot` load-bearing turned a previously inert field into an incentive — it now suppresses email *and* removes an account from the group reminder, so a player could have self-set `isBot: true` to dodge being named. `isBot` is therefore added to `protectedFields` and to `validUserCreate` in `firestore.rules`. Bot provisioning goes through the Admin SDK, which bypasses rules. **This release requires `firebase deploy --only firestore:rules`** in addition to the App Hosting build.

## v3.18.1 — 2026-07-27

### SEC-AUDIT3-01: notify-pin-changed recipient locked to the caller

The audit's one medium finding fixed: the "PIN changed" notification email accepted a body-supplied recipient — any authenticated member could aim the branded security warning at an arbitrary address. The recipient must now be one of the caller's own addresses (token email, primary, or verified secondary); mismatches 403 and log a registry error.

## v3.18.0 — 2026-07-27

### Backlog clearance wave: invite genealogy, Pit Wall features, security audit closed

**Invite genealogy (INVITE-TREE-001):** every invite consumption now stamps `invitedBy` (inviter uid/team, token, time) on the new user via both signup paths — lineage even records when the gate is open (never blocking); field is server-side-only (firestore.rules `protectedFields` — **this release requires `firebase deploy --only firestore:rules`**); new admin "Referral Tree" tab renders the full referral forest. Ready before next-season signups.

**Pit Wall:** replay year derived from the schedule (no 2025 hardcode, GR#15); replays auto-advance on completion; throttle/brake sparklines in the timing table (FEAT-PW-011); pulsing RADIO pills on cars during replays (FEAT-PW-012); WebAudio radio squelch on team-radio playback (FEAT-PW-013); render-containment documented (FEAT-PW-014). Circuit outline confirmed already shipped (BOW was stale). FEAT-PW-010/015/016/017 deferred with reasons.

**Security:** CHORE-SEC-003 steps 2–4 executed — all 77 API routes + functions + worker audited, ZERO high-severity findings (one medium logged: SEC-AUDIT3-01 notify-pin-changed arbitrary recipient; one low: record-logon/logout missing registry errors); top-10 security test cases recorded. Sentinel leak fixed: OAuth gate-refusals now release the claimed team name (BUG-SENTINEL-LEAK-001). live-data's 502 error-log write was fire-and-forget post-response and died on Cloud Run CPU throttle (today's err_ms39dvf0 investigation) — now awaited.

**Chores:** admin email stamped on results-submitted/deleted audit entries (CHORE-ADM-001); AI error-log pipeline verified end-to-end (BUG-AI-ERRORLOG-001 closed); rate-limiter coverage confirmed on all DOS routes (CHORE-ARCH-001 closed); dependency-alignment chore closed; fresh code.json audit counts recorded (43 undocumented GUIDs + one duplicate pair → follow-up batch).

## v3.17.0 — 2026-07-27

### firebase-admin 14 across all three packages (DEP-MAJ-001/002 — the final majors)

firebase-admin 13 → 14.2.0 in app, functions, and whatsapp-worker in one coherent change, plus @google-cloud/firestore 7 → 8.7.0 in functions (firebase-functions 7.3.0 already accepts admin 14). Breaking surface handled: admin 14 removes the legacy namespace (`admin.credential`, `admin.firestore()`, `admin.apps`…) and requires Node ≥22 — production code needed exactly one type fix (send-hot-news-email); the ~48 ops scripts keep working via a new `scripts/_admin-compat.ts` shim; worker `firebase-config.ts` rewritten modular. Verified: app build + tsc clean, functions `require()` loads all 18 exports, worker tsc clean, and a live read-only Firestore smoke on 14.2.0 (Timestamp semantics intact). Known follow-up: the repo-root helper `node_modules` (claude-sync tooling) still pins admin 13 — isolated, untouched by design.

## v3.16.0 — 2026-07-27

### Zero TypeScript errors + admin delete confirmation + lucide 1.x

**CHORE-TSC-001: `tsc --noEmit` now exits clean** — all 10 suppressed errors properly fixed, none suppressed. Highlights: react-resizable-panels v4 prop rename (`direction`→`orientation`); React 19 JSX-namespace import; @types/node-fetch added; and one **real runtime bug** — `generateRaceId` called without its type argument in the AI analysis route ID'd every race as a Sprint, so the "recent form" grounding block (actual top-6 finishers) has been silently empty since it shipped and form commentary ran ungrounded. Fixed with `'gp'`.

**FEAT-ADM-001:** the admin results trash icon no longer deletes on a single click — a destructive-styled AlertDialog names the race and spells out the cascade (result + all scores + all player predictions, irreversible) before `handleDelete` can run.

**DEP-MAJ-005:** lucide-react 0.577 → 1.27.0 — all 148 icons across 94 files verified against the new typings and runtime; 1.x keeps compat aliases, zero renames needed, zero audit delta.

## v3.15.1 — 2026-07-27

### Urgent triage fixes: OAuth/secondary late-joiner gap + signup throttling

**BUG-LATE-JOINER-HANDICAPS-001.** OAuth profile completion and add-secondary-team still used the dead pre-SSOT-001 handicap mechanism (writing `scores/late-joiner-handicap_*` docs that nothing reads) — a mid-season joiner via either path received NO effective handicap. Both now delegate to the SSOT active-floor lib; `applyLateJoinerHandicap` gains secondary-team support (clones into the owner's predictions subcollection under the `-secondary` teamId, no phantom user doc, no welcome-screen flags). Failures log to error_logs per the GR#17 amendment. This also removes the last writers of the dead mechanism (closes BUG-SSOT-001-DEADCODE-AUDIT).

**SEC-DOS-002.** `/api/auth/signup` was invite-enabled but completely unthrottled — now rate-limited per-IP (5/15min, the reset-pin pattern) with 429 + Retry-After.

## v3.15.0 — 2026-07-27

### Wave 3/4 completion (multi-agent, round 2)

**Newbie experience — all 21 remaining items (NEWBIE-02…25).** Plain-language pit-lane copy; sprint badges unified on submissions; F1 jargon glossed on first use; Help-page naming unified; Getting Started actually pinned to the nav while onboarding is incomplete (the earlier declaration was never rendered); ONE welcome card (dashboard's duplicate removed, suppressed right after /welcome acknowledgement); cloned late-joiner docs no longer auto-tick "Make a Prediction"; soft "being set up" state when handicap info is pending; friendly-first error surfaces on login/complete-profile/submissions/standings; client-side weak-PIN validation; complete-profile redirect fallback; submissions Auto/Manual legend; standings guide auto-opens on first visit + penalty tooltip; /about Teams copy corrected; between-sessions framing on Live Timing + Pit Wall; league non-owner invite hint; touch-visible grid controls (tap-first UX); mobile standings defaults to My Position; teams copy/empty-states; invited email locked read-only.

**GR#17 error-logs completion (HEALTH-ERRORS-001 closed).** Function-by-function sweep finished across all 18 exports — including two deep finds: `deleteAllCollections` was swallowing recovery-cleanup failures entirely (cleanup could fail with zero trace while reporting SUCCESS — now PX-7006), and the WhatsApp watchdog's "attention" state (stuck/failed deliveries) never reached error_logs (now PX-3407, edge-triggered). Sub-catch gaps wired (Auth PX-7003, Storage PX-7010), hardcoded PX literals replaced with registry references (GR#7). All four admin health probes now log server-side on unhealthy, awaited pre-response. New codes: PX-7003 mirror, PX-7010, PX-3407.

**Gitignore sweep (BUG-GITIGNORE-001 closed):** unanchored `logs`/`pids`/`coverage`/`send-bulk-temp.ts` were shadowing real source paths (proven: `src/app/api/admin/logs/**`) — all anchored with comments in both app and project gitignores.

**Dependencies:** worker express 4→5, pino 9→10, dotenv 16→17 (zero source changes needed — DEP-MAJ-006; ships as worker 2.2.3). zod 4 formally BLOCKED: genkit 1.40 pins zod ^3 (recorded in DEP-MAJ-003).

**Backlog triage (25 pre-audit items):** 12 closed with evidence (incl. 4 Pit Wall fixes shipped long ago, reset-pin rate limiting, version-guard, hooks). Live discoveries now precisely documented: OAuth-completion + add-secondary-team still use the dead pre-SSOT handicap path (late joiners via those routes get NO adjustment); signup is invite-enabled but completely unthrottled (promoted); tsc suppressed-error debt grew 3→9 incl. an arity bug in ai/analysis; admin results delete cascades without confirmation.

## v3.14.0 — 2026-07-26

### Wave 2/3/4 mega-integration (multi-agent)

**Pit Wall (PITWALL-03…08, 12):** RaceSelector picks now actually play (on-demand priority + auto-advance resume); circuit-name map fixed for Budapest/Barcelona/São Paulo/Monaco/Yas Marina (validated against live OpenF1 — Singapore never needed mapping); tyre age/compound/DRS/in-pit indicators computed properly through the detail tier and merged; next-race target re-derives every minute (no more frozen long-lived tabs); duplicate polling loop on visibility flapping fixed; total OpenF1 outage now returns a real 502 + correlationId instead of masquerading as a quiet day; replay ingest hardened — stale 'ingesting' claims (heartbeat >5min) can be taken over, completed sessions can never be clobbered to 'failed', and ingest short-circuits to complete when all chunks already exist.

**PubChat (PUBCHAT-04…14):** single bulletin ID everywhere; finished races no longer targeted after +4h grace; one FP1-offset source; read failures show "temporarily unavailable" with a traced error instead of the warming-up mask; anti-repetition dedup actually strips the envelope and includes hourly content; transactional messageId; empty pit-chatter → registry error + no persona repeats; refresh-timing gate is transactional (no double-fetch) with O(n) stint mapping (fixing a wrong-compound bug); missing timing doc renders the between-races panel. Functions side: hot-news heartbeat doc on every run + off-season/race-week gate on the hourly cron.

**Cross-cutting:** GR#17-amendment error_logs wiring swept across most Cloud Functions (writeErrorLog; remainder tracked in HEALTH-ERRORS-001); UX-LOGIN-FLASH-001 fixed (transient auth re-hydration no longer flashes the login page — 800ms persistence gate, no security change); prompt-injection hole in the team-name generator sanitized (OWASP LLM01, pre-audit critical); sidebar renames PubChat→Live Timing, Audit→My Activity (NEWBIE-01/-03).

**Dependency majors (Wave 4 partial):** TypeScript 5.9→6.0.3 (7.x blocked: Next.js doesn't support its compiler API yet) + @types/node 20→26; react-day-picker 9→10 with calendar migration. zod 4, lucide 1.x, worker express-5 set, and firebase-admin 14 remain queued.

## v3.13.1 — 2026-07-26

### Replay smoothing + Wave 1 backend closeout

**Replay interpolation (Aaron's report: very jerky at zoom 3).** Raw replay frames are only ~2–4Hz and the player snapped cars to each new frame — at high zoom those hops are many pixels. `useReplayPlayer` now lerps every car's x/y between the current and next frame on every 16ms tick (gaps >5s snap instead of gliding across red-flag holes); radio messages still trigger on frame advance only.

**Wave 1 backend (DEP-SEC-002/003 artefacts in this commit):** functions deps updated (firebase-functions 7.3.0, 0 critical/0 high) with the new `cleanupRecoveryProject` Sunday function (7.3.0 hard-caps scheduled timeouts at 540s; the combined smoke run measured 544s, so cleanup is split out — verification now fits with margin) + `BACKUP_CLEANUP_FAILED` added to the functions error-codes mirror; whatsapp-worker 2.2.2 (baileys 6.7.23 critical advisory + sharp/libvips CVEs cleared, 25→8 vulns, 0 critical/high).

Same-night ops (data-side, PITWALL-12 evidence): Hungarian GP replay first-ingest died on a Firestore deadline leaving the claim wedged on 'ingesting'; manual reset + re-ingest completed (158 chunks), then a stale `firestoreError` field blocked playback despite complete status — cleared manually. All three defects (staleness takeover, error-field lifecycle, connection-tied ingest) are specified in PITWALL-12.

## v3.13.0 — 2026-07-26

### DEP-SEC-001 (Wave 1): app dependency + vulnerability pass

Safe-range `npm update` across the app: next 16.2.12, react/react-dom 19.2.8, firebase 12.16, the full radix family, recharts 3.10.1, framer-motion, tailwind 4.3.3, postcss, date-fns 4.4 and friends — plus the genkit family moved TOGETHER (genkit + @genkit-ai/google-genai + @genkit-ai/next + genkit-cli → 1.40.1, per the PX-3101 coupling rule) and `npm audit fix`. Vulnerabilities 83 → 74 with **0 critical and 0 low remaining** (was 1 critical); the remaining moderates/highs are next's bundled sharp (next is at latest — upstream fix pending) and the genkit-cli dev-tooling chain that never ships to the prod runtime. AI regression on genkit 1.40 passed (`ai.generate` round-trip). Local build green.

## v3.12.4 — 2026-07-26

### Email chart: tied-rank labels no longer overprint

Aaron's screenshot from the Hungarian GP results email showed rail labels crashing into each other wherever two teams are TIED on rank/points (P29 ×2, P36 ×2) — tied ranks share a y-coordinate and the email renderer had no collision handling. Ported the web ChartLabelRail's two-pass dodging (sort by line y, push apart to a minimum gap, pull back inside the plot, leader line when displaced) into `lib/standings-chart-image.ts`; ties now stack cleanly. Verified with a regenerated LREG chart spanning both tie clusters.

## v3.12.3 — 2026-07-26

### GR#17 amendment: health failures always write to error_logs

Aaron's rule: `error_logs` is the single pane of glass — a failed health check that only writes its own status doc is invisible (exactly how BUG-SMOKE-001 hid for four months). New `writeErrorLog` helper in `functions/index.js` writes registry-shaped `error_logs` entries (`[PX-70xx]` + correlationId, same field shape as the app's `logError`), wired into the catch paths of `performBackup` (daily + manual), `runRecoveryTest`, and `manualSmokeTest`. Golden Rule #17 amended in CLAUDE.md + `docs/golden-rules-detail.md`; `/health-check` CHECK 11 now cross-checks every FAILED/stale status against `error_logs` and flags non-compliant functions (plus a weekly cadence note). HEALTH-ERRORS-001 (BOW, wave 2, high) tracks sweeping the remaining functions and probe endpoints.

## v3.12.2 — 2026-07-26

### BUG-SMOKE-001: backup restore smoke test silently OOM-killed + Graph probe false alarm

**Smoke test (Aaron's report: last night's restore test never completed — major concern).** The weekly restore test had been dying since March with zero trace. Root cause chain: (1) recovery-project cleanup paged deletes with `limit(500).get()`, which downloads FULL document contents — the imported `replay_chunks` docs (~1MB each) meant ~500MB per batch and a fatal heap OOM (2026-07-26 04:08 log: signal 6 at ~800MB inside the 1GiB limit); (2) the OOM killed the process before the status write, so `backup_status` froze at 2026-03-22 with no FAILED record — the silent-OOM signature; (3) `manualSmokeTest` never received the v3.1.5 memory bump and died even earlier at its 512MiB limit (04:47 log) — why Aaron's manual trigger vanished without trace. Fixes: cleanup now uses refs-only `recursiveDelete` (BulkWriter, no field data, also clears subcollections); SUCCESS status/history is written BEFORE cleanup so verification results survive any cleanup crash; both functions bumped to 2GiB / 900s; dead `deleteCollection` removed (GR#18). Both functions redeployed. Note: verification itself passed at 04:06 (heartbeat + users + Auth 57 users + Storage all verified) — backups themselves are restorable.

**Graph "Degraded" badge**: probe-only false alarm. The health probe used the untrimmed `GRAPH_SENDER_EMAIL` env value — trailing whitespace/newline in the stored secret becomes `%0A` in the `/users/{email}` URL and Graph answers HTTP 400. Actual sending trims (49/49 emails sent in the last 7 days). Probe now trims all four Graph env values.

## v3.12.1 — 2026-07-26

### Phase-aware Pit Lane Status card

The dashboard's amber locked card previously froze at the quali-lock message all weekend. It now tracks the phase: before the race it keeps the "Locked / closed at / locked for Quali · GP" copy; during the race (~3h window from lights out) it shows "Race under way — predictions stay locked until the results are in"; after the race it shows "Awaiting official results — the pit lane re-opens for the {next race} once the FIA results are published and scored, usually within 24 hours of the chequered flag". Copy only — lock enforcement unchanged.

## v3.12.0 — 2026-07-26

### BOW blitz round 1 — top 7 findings from the 2026-07-26 cold audits

- **PITWALL-01** — Showreel replay drew its GPS from OpenF1 `/position`, which carries race ORDER only (no x/y) — every car dropped by the track map's null filter, i.e. the "replay showed no cars" incident's failure mode, still live in the showreel path. GPS now comes from `/location` fetched in 15-minute windows with a streaming per-driver downsample; race order is merged from `/position` via a binary-search lookup.
- **PITWALL-02** — A session only counted as "not live" after 48h, so Saturday's finished qualifying suppressed the pre-race showreel on every race day and rendered dead standings as LIVE. Liveness is now `date_end + 30min` (plus a not-yet-started guard); the 48h check remains only as a fallback when `date_end` is missing.
- **PUBCHAT-01** — The admin Hot News OFF toggle did nothing: the dashboard never read `hotNewsFeedEnabled` and the hourly flow force-wrote it back to `true`. The flow now early-returns when disabled (no Gemini call, flag untouched) and the dashboard hides the card.
- **PUBCHAT-02** — `isWaitingForNewSession` compared the stored session against an FP1 *estimate* (quali−24h) that is later than real FP1, hiding the live leaderboard during Friday running. Stored data now counts as current within a 6h buffer before the estimate.
- **PUBCHAT-03** — Hot-news generation had no failure/empty guard; an empty Gemini response produced a header-only bulletin that the 7am publisher broadcast to WhatsApp. Failures and empty text now throw before any write, preserving the previous good bulletin.
- **NEWBIE-09** — A late joiner's first Predictions view showed cloned strangers' picks as a locked "your submission". The closed-pit-lane alert now detects `_clonedFromLateJoinerHandicap` and explains the clone + names their first real race.
- **NEWBIE-15** — The invite form's Google/Apple buttons silently did nothing for an email that already has a PIN account (`needsLinking` unhandled). Now shows clear guidance, plus a fail-visible fallback for any unrecognised result shape.

## v3.11.0 — 2026-07-26

### Per-team position chart in results emails + standings-table adjustment fix

**Position chart (Aaron-approved mockup).** Every post-race results email now embeds a personalised "Your position — last 3 rounds" chart: the recipient's team ±5 by rank as a dark F1-style bump chart (highlighted line, colour-chip label rail, same visual language and team colours as the /standings chart). New `lib/standings-chart-image.ts` builds league snapshots once per batch and renders one PNG per recipient (~60ms each) via new dependency `@resvg/resvg-js`; text uses bundled `public/fonts/Roboto-Regular.ttf` (OFL) because Cloud Run containers ship no fonts. Attached inline via Graph fileAttachment (cid) — `sendEmail` gains optional attachments. Chart failures degrade gracefully: the email ships without the image and the failure is logged once per batch.

**BUGFIX:** the results email's Season Standings table was computed WITHOUT `standings_adjustments`, so late-joiner baselines were missing — after the active-floor re-baseline it would have shown Fangio-F1 on 17 points instead of 168. Now includes adjustments, matching the /standings page.

## v3.10.1 — 2026-07-26

### Standings chart: circuit locations under x-axis ticks

Each race tick on the season-progression chart now shows the circuit location beneath the round label in a fainter version of the same style — "R9 Spr" over "Spa", "R8" over "Silverstone". Location comes from `RaceSchedule.location` ("Spa-Francorchamps" shortened to "Spa"); axis height raised to fit the second line.

## v3.10.0 — 2026-07-26

### Late-joiner active-floor rule (replaces "−5 below last place")

Aaron's rule change: late joiners were entering 5 points below dormant husk accounts (and, worse, the old flow computed "last place" without standings adjustments — Fangio-F1 anchored to Billceleration's raw 17 scored points instead of its adjusted 164). New rule in `lib/late-joiner.ts`: a newcomer clones the lowest-placed **active** team (manual submission in the last 3 completed race weekends; dormant teams ignored; fully-adjusted totals) and enters exactly **1 point behind them**. Rules page and welcome screen copy updated; `lateJoinerInfo` gains `startingTotal`/`adjustmentPoints`.

**Retro re-baseline applied (data, chronological, audited):** all five prior late joiners recalculated under the rule via `scripts/rebaseline-late-joiners.ts` — Geepers AI −5→+8 (their self-played Spanish GP points are preserved on top of the floor anchor), Hamilton's heros and Must Be The Water −5→−1, Billceleration 147→151, Fangio-F1 −5→151 (now 168, one behind Checo yourself, tied with the bot). Five `ADMIN_REBASELINE_LATE_JOINER` audit entries with originals for reversibility. Billceleration is henceforth a normal competitor — no more cellar pinning.

## v3.9.0 — 2026-07-25

### Standings chart readability overhaul (F1-TV style)

Aaron's report: Top-10 team names on the season-progression chart piled into an unreadable smudge. Root cause was threefold: a fixed 192px chart height; Top 10 mode silently injecting the viewer's own out-of-top-10 teams into the auto-fit Y domain (stretching P1..P11 out to P1..P27 and squashing the battle into a sliver); and per-line coloured endpoint labels with no collision handling. Redesign follows the F1 broadcast pattern:

- **Dynamic height** — 24px per rank row shown, clamped 320–640px, so the drawn battle always has label-height room.
- **Honest Top 10** — the domain fits the top 10 only; your own teams outside the window become a chip row under the chart ("Your teams outside the Top 10: … → view My Position") linking to My Position mode.
- **Label rail** — a right-hand rail with one collision-free slot per team (two-pass dodging, leader lines when displaced): colour chip + "P<rank> Name" in foreground ink, full names (20 chars, 13 on phones), user's teams bold. Works in All-teams mode too (labels were previously hidden entirely above 12 lines). Built on recharts v3 public hooks (useYAxisScale/usePlotArea); mounting verified with a jsdom render test.
- **Narrow viewports** get a slimmer rail (118px, 10px font).

## v3.8.3 — 2026-07-25

### Submissions page hid explicit submissions from late-created accounts

The submissions page skipped every team whose account was created after the selected race's qualifying time — including teams with a real, explicit prediction doc (surfaced by Fangio-F1's admin-entered proxy submission, whose account was created after the Hungarian GP cutoff). The skip now applies only to the carry-forward path, where it belongs (a team that didn't exist can't have a phantom carry-forward row); explicit submissions always display.

## v3.8.2 — 2026-07-25

### Splash replay fix + team selector persistence

**Splash fired mid-session after admin hot-link entry (Aaron's report).** The once-per-session flag was only written when the splash animation *finished* — but admin pages suppress the splash without finishing it, so a session that started on `/admin` (hot link) kept the splash armed and replayed it on the first click into a normal page. Two-part fix in `SplashScreen.tsx` + the app layout: the session token is now consumed the moment the splash is armed (mid-splash navigation can no longer re-arm it either), and the layout explicitly disarms an armed-but-suppressed splash on admin pages.

**Team selector snapped back to primary on reload (Aaron's report from LREG/Time Team).** The predictions-page team selector was in-memory React state only. It now persists to sessionStorage (`prixsix_selected_team`) and restores on reload, validated against the user's actual teams with fallback to primary (covers team renames and user switches in the same tab).

### Cheeky Bill device tracking

Sandbox testing of v3.8.0 showed the comedy-device roulette landing the same structure (picks-voice) twice in four roasts — the anti-repetition block covers wording, not delivery structure. Now each history entry also records which device the roulette assigned (`device` key, null for free choice), `generateCheekyComment` returns `{ comment, device }`, and the roulette excludes the last 3 recently used devices before rolling. All four call sites updated (`roast-submission` route + three sandbox scripts).

## v3.8.0 — 2026-07-24

### Cheeky Bill anti-sameness overhaul

Aaron's report: Bill's takes on the WhatsApp submission messages had become samey — same gags (dartboard, Mystic Meg), same one-sentence cadence, every time. Root cause was architectural, in `ai/flows/cheeky-bill.ts`: the same 12 static style examples were sent on every call (LLMs anchor on examples, so they became templates), Bill had no memory of what he'd already said, the one-sentence + sign-off structure never varied, and generation ran at default temperature (highest-probability = most-repeated phrasings). Four coordinated fixes:

- **Anti-repetition memory** (new `lib/cheeky-bill-history.ts`): a rolling window of Bill's last 20 posted roast lines in `admin_configuration/cheekyBillHistory` (transactional append; the `whatsapp_queue` copy is transport, not history — queue docs get purged). The roast route feeds the latest 10 into the prompt as a "stale material — do not reuse any opening, image, or punchline shape" block, and records each new line before responding (BUG-ROAST-001 rule: no post-response writes).
- **Example pools, sampled per call**: standard grows 12 → 22, Jack Dee 5 → 10, splitbrain 5 → 8, news 2 → 4; each call shows a random 3–4 (Fisher-Yates) so the anchor examples differ every time.
- **Comedy-device roulette**: ~70% of roasts are steered into one random delivery device — understatement, absurd comparison, mock TV-commentary, steward's verdict, collapsing compliment, mid-thought open, picks-turn-on-their-owner, deadpan fact read-out — so the *structure* varies, not just the vocabulary.
- **Rhythm + temperature**: 1-in-3 non-news roasts may use a two-part setup + deadpan tag instead of the hard one-sentence rule; both Bill generate calls (submission roast + Monday weekly snark) now run at temperature 1.0.

All safety guardrails unchanged: protected-traits ban, no profanity, facts-only quoting, sanitised interpolation, decorative degrade (history failures never block the WhatsApp message).

## v3.7.2 — 2026-07-20

### BUG-ROAST-001: lost submission notifications + BUG-EMAIL-002: dead email cron

**BUG-ROAST-001 (Aaron's report: LREG's submission produced no WhatsApp message).** Root cause: the roast/notification pipeline ran as a fire-and-forget block *after* the HTTP response, and Cloud Run throttles CPU to near-zero once a response completes — on a quiet instance the half-finished pipeline froze mid-await and was silently abandoned (no queue doc, no error; request logs proved both submissions returned 200 on the same instance and only the second, which had live CPU from its own request window, delivered). Fix: `/api/submit-prediction` now awaits one fast, durable `roast_tasks` doc write before responding; the new `roastTaskTrigger` Cloud Function fires on create and POSTs the new `/api/internal/roast-submission` route, which runs the entire pipeline (mode roll, splitbrain detection, banter context, Gemini, `whatsapp_queue`, worker wake) inside a real request with full CPU. Task docs carry `PENDING → PROCESSING → DONE/ERROR` status so failures are visible, and duplicate triggers no-op transactionally. The clone-rule engine (same latent orphan risk, but fast pure-Firestore work) is now simply awaited before the response. Bonus: the roast route's driver list derives from `F1Drivers` (replaces a hardcoded name map).

**BUG-EMAIL-002.** `processEmailQueue` had no `secrets: ["CRON_SECRET"]` binding (every other cron function has one; this function's own header comment documented the requirement) — so it fail-safed with `PROCESS_EMAIL_QUEUE_MISSING_SECRET` every 15 minutes and never drained the email queue. Binding added. Queue backlog at fix time: 2 stale docs from March.

## v3.7.1 — 2026-07-20

### Billceleration go-live fix + rollout artefacts

- **Fix:** `mintBotIdToken` now sends `Referer: https://prix6.win/` on the Identity Toolkit exchange — the web API key is HTTP-referrer-restricted, so server-side token minting got 403 without it (browser sign-ins never hit this). Found and fixed during the supervised first submission.
- Rollout artefacts committed: `check-bot-standings.ts`, `supervised-first-submission.ts`, `docs/COLLECTIONS.md` entry for `billceleration_log`.
- Go-live record: bot provisioned (P37, 12 pts, −5 penalty applied), disclosure announced to the group, first real submission (Hungarian GP) delivered with the splitbrain roast, schedule enabled.

## v3.7.0 — 2026-07-20

### Billceleration — the autonomous AI team

A new team joins the league: **Billceleration**, run entirely by AI with zero ongoing human input.

- **Full competitor, late-joiner rules**: provisioned via `applyLateJoinerHandicap` (last place's completed-race points, −5 penalty) — same treatment as any human late joiner.
- **Cadence**: one submission at **06:55 Europe/London on hot-news days** (Sun/Thu/Fri/Sat, in-season race weeks) plus a **fresh final decision in the last hour before qualifying closes**. New `billcelerationTick` Cloud Function (15-min grid, `:55` lands the daily slot exactly) → `/api/cron/billceleration`, which owns all slot/dedup logic with a transactional claim.
- **The picker**: Gemini (structured output, thinking disabled) as the ambitious team-principal half of Bill's brain. Inputs: **every rival's current submissions** (full access — disclosed to the group in the join announcement), real WDC form (Jolpica), latest headlines (Autosport), live trackside race-control facts (OpenF1), venue weather. Picks validated against the F1Drivers roster with a feedback retry and deterministic fallbacks (form-book top-6 → previous own picks → skip).
- **Split-brain self-roast**: the bot submits through the real `/api/submit-prediction` route with a minted ID token, so every deadline gate and the WhatsApp pipeline fire as normal — except Bill's take is forced to the new `splitbrain` mode, quoting the picker's own rationale back at itself ("what was I thinking, too much juice", "following the pack because we're all sheep").
- **Ops**: kill switch at `admin_configuration/billceleration.enabled`; GR#17 status heartbeat every tick (`billcelerationStatus`, health-check CHECK 11, 2h bound); full pick/rationale history in `billceleration_log` (client access denied in rules); provisioning + sandbox test scripts (`provision-billceleration.ts`, `test-billceleration.ts --dry|--roast|--token`).

## v3.6.0 — 2026-07-20

### Cheeky Bill three-mode roasts: Jack Dee mode + news-correlated mode

Every prediction submission now rolls one of three roast modes (~1/3 each):

- **Standard** — the existing pub-banter roast, unchanged.
- **Jack Dee mode** — deadpan, withering, and personal (Aaron-approved): Bill mocks the *submitter* — their effort, judgement, track record and team name — not just the picks. Protected-characteristics and no-profanity guardrails remain absolute in every mode.
- **News-correlated** — Bill checks the very latest trackside/news context and mocks the correlation with the submission (the panic pick straight after a quali crash, the doomed driver just promoted). Sources, chosen for latency: **OpenF1 `race_control`** messages from a live/just-ended session (minutes-fresh incident feed, reusing the shared Pit Wall token cache) + **Autosport RSS** headlines (reusing the hot-news fetcher, GR#3). A deterministic eligibility gate (fresh race-control messages OR a headline naming a picked driver) decides whether news mode runs; otherwise it silently degrades to standard. The roll happens before the context fetch, so 2/3 of submissions never touch the news endpoints.

New sandbox harness `app/scripts/send-test-cheeky-modes.ts` (`--mode jackdee|news|standard|all [--fake-news]`) sends labelled test roasts to the prix6-test group only. All external text (race-control messages, headlines) passes through `sanitizeForPrompt` (GR#11).

## v3.5.2 — 2026-07-13

### "Bill's take" joins the weekly standings post (+ standings SSOT fix)

The Monday 18:00 weekly standings WhatsApp message now carries **two lines of Cheeky Bill roast** under the table (`💬 Bill's take:`), driven by the same verified-facts contract as the submission roasts — the LLM may only quote deterministic server-computed facts, never invent stats:

- **`buildWeeklyStandingsFacts`** (`cheeky-bill-context.ts`): last completed round + its round winner, **biggest riser/faller vs the pre-round table** (re-aggregated with that round's scores excluded — no stored history needed), leader's gap to P2, **point ties inside the top 10** (described by table position), and who's propping up the table.
- **`generateWeeklyStandingsSnark`** (`cheeky-bill.ts`): exactly two short lines, priority tie → mover → leader gap → backmarker, second line signed `..bill`. Fire-safe: any failure and the plain standings post goes out unchanged (verified — the dry-run's first attempt degraded exactly this way).
- **SSOT fix (GR#3):** `buildStandingsText` in the cron route now includes `standings_adjustments` (late-joiner penalties) — previously omitted, so the WhatsApp table could disagree with the site standings.
- Dry-run script `app/scripts/dry-run-weekly-snark.ts` composes the exact message against live data (read-only). Sample output verified against the real 2026-W29 table, including the three-way 247 tie.

## v3.5.1 — 2026-07-13

### BUG-CSP-001: Apple/Google popup sign-in broken by v3.4.12 CSP + SEC-SIGNUP-003: team-name uniqueness overhaul

**BUG-CSP-001 (Aaron's report: "clicking the Apple button does not work").** Reproduced via headless Edge against prod `/login`: the click fires but `signInWithPopup` throws `auth/internal-error` (PX-1017) before any popup opens. Root cause: the v3.4.12 security-hardening CSP blocked `https://apis.google.com/js/api.js` (which Firebase Auth loads to run the OAuth popup) and — with `default-src 'self'` and no `frame-src` — the hidden result-relay iframe to the Firebase authDomain. Desktop *Google* popup sign-in was equally broken (mobile redirect flows unaffected, which is why Google logins kept appearing in the logs). Also collaterally blocked: Google Fonts CSS, gtag.js, Cloudflare Insights. Fix: explicit CSP allowlist entries (`script-src` + apis.google.com/googletagmanager/cloudflareinsights, `style-src` + fonts.googleapis.com, `font-src` + fonts.gstatic.com, new `frame-src` with the authDomain) in `next.config.ts`.

**SEC-SIGNUP-003 (follow-through on the Geepers AI incident).** Team-name uniqueness was enforced by four flows with four different, drifting mechanisms. New `lib/team-names.ts` is the SSOT (transactional `claimTeamName`/`releaseTeamName` + `isTeamNameTaken`), wired into:
- `complete-oauth-profile` — now claims a sentinel (was: queries only, no sentinel, TOCTOU window — the actual hole behind the duplicate-name incident); released on all failure paths, kept once the account is minted
- `add-secondary-team` — now claims a sentinel AND writes `secondaryTeamNameLower`, which **no code had ever written**, so the signup routes' secondary-name uniqueness queries have always silently matched nothing
- `admin/update-user` renames — now sync `teamNameLower` (was left stale, breaking the indexed uniqueness queries), claim the new name's sentinel, and release the old one after commit
- email `signup` — inline transaction replaced by the shared helper

**Data migration (`scripts/backfill-team-name-sentinels.js`, run 2026-07-13):** 34 missing sentinels created (all OAuth-era joiners + secondaries), 30 user docs had stale/missing `teamNameLower`/`secondaryTeamNameLower` repaired, 1 stale-owner collision repaired ("marv at maggots" — sentinel belonged to a deleted uid). `team_names` also carries ~111 orphan reservations from seed scripts and deleted users (they only block those names; left for a future cleanup decision).

**Probe-residue cleanup (Aaron's "Unknown Team" report):** the 2026-07-13 verification probe's late-joiner artefacts survived account deletion — 13 cloned prediction docs in the orphaned `users/{uid}/predictions` subcollection plus a `standings_adjustments` doc — putting a 151-point "Unknown Team" at rank 34. Purged; standings verified clean (34 entries).

## v3.5.0 — 2026-07-13

### SEC-SIGNUP-001: fail-closed signup gate + Invite a Friend

**Security fix.** `POST /api/auth/signup` and `/api/auth/complete-oauth-profile` read the signup toggle from `admin_configuration/site_settings` — a document that **never existed** — and proceeded on missing doc or read error (fail-open). Worse, the admin Site Functions panel writes the toggle to `admin_configuration/global` (doc-ID mismatch), so flipping the switch off never reached enforcement. While the /signup UI said "Registration Closed", a direct POST (or any Google/Apple sign-in) could still mint a full account. Verified live: prod returned 200-paths pre-fix, 403 PX-1007 post-fix. Both gates now read `admin_configuration/global` (SSOT with the admin panel) and **fail closed** — signup proceeds only when `newUserSignupEnabled === true` or a valid friend invite accompanies the request. Both `admin_configuration` docs were stamped `newUserSignupEnabled: false` at fix time, closing prod immediately without a deploy (`site_settings` becomes dead after this release — safe to delete once v3.5.0 is verified).

**Invite a Friend (new feature).** Registration stays closed to the public, but members can now invite friends:

- **`app/src/lib/invites.ts`** (new): invite SSOT — 256-bit hex token (doc ID in the server-only `invites` collection), read-only `validateInvite`, transactional single-use `consumeInvite` (mirrors the team_names sentinel pattern) + `revertInvite` rollback on failed account creation. 14-day expiry enforced at validation time.
- **`POST /api/invites/create`** (new): Bearer-authed + CSRF + rate-limited (5/day per member, 20/day per IP), refuses existing members (PX-2104), reuses a pending invite for the same inviter+friend (idempotent resend), sends a welcoming branded email (gradient header, CTA hot link, Google/Apple note, expiry) via the Graph `sendEmail` pipeline, audit-logs `INVITE_SENT`.
- **`/invite` page + sidebar item**: "Invite a Friend" (UserPlus) — email form, success panel with copyable link.
- **`/signup` rework**: tokenless visits get the same static Registration Closed card (BUG-ERR-003 no-Firebase path preserved); a server-validated `?invite=` token renders the new `InviteSignupForm` — join with email + team name + 6-digit PIN, or **Google/Apple one-tap** (token carried through the OAuth redirect via sessionStorage → `/complete-profile` → gate bypass). Invalid/expired tokens get a friendly explanation card.
- **New error codes** PX-2101…PX-2104 (`INVITE_SEND_FAILED`, `INVITE_INVALID`, `INVITE_EXPIRED`, `INVITE_ALREADY_MEMBER`).
- **`firestore.rules`**: `invites` collection is Admin-SDK-only (doc ID IS the secret — even admin client reads would leak live links). **Requires a separate rules deploy.**
- **Registry drift repair**: regenerating `error-registry.ts` from `code.json` would have silently dropped 27 error keys (RATE_LIMIT_EXCEEDED, AUDIT_LOG_FAILED, all PIT_WALL_*, …) that had been added to the generated file without ever being registered in `code.json`. All 27 are now backfilled into `code.json` — the generator is idempotent again.

## v3.4.14 — 2026-07-13

### Cheeky Bill gets situational awareness (submission history + real-world form)

Two new fact sources make the roast *specific to the situation* rather than generic:

- **Submission history** (`buildPreviousSubmissionFacts`): the new picks are diffed **deterministically in TypeScript** against the team's most recent submission for a different race (cloned docs skipped, in-memory filter — no composite index). Identical order → "copy, paste, submit"; same six with N shuffled → "minimal effort, you're not planning on winning are you"; 4+ new drivers → "wholesale panic". First-ever submission → no fact, standard roast.
- **Real-world form** (`buildFormFacts`): the full actual F1 drivers' championship is fetched from Jolpica (`api.jolpi.ca` — same free keyless feed the hot-news bulletin uses), cached 6h, matched to Prix Six driver IDs by diacritic-stripped surname (all 22 unique, verified live against the 2026 season). Produces: every pick's real WDC position, an **OUTSIDER ALERT** for any podium pick ranked P10+ in reality ("brave, going with the pundits for an outside chance"), and a **ZERO IMAGINATION** flag when the six copy the real WDC top six in exact order.
- **Prompt** (`cheeky-bill.ts`): two new optional fact fields, situational-priority instruction (roast the laziness/panic/blind-hope/form-book-copy over generic digs), and the two player-supplied style lines as few-shots. The "never invent stats" contract unchanged — the LLM only quotes flags computed server-side.
- **Route**: passes `userId` + normalised raceId + picks into the context builder; all still inside the non-fatal fire-and-forget block.

## v3.4.13 — 2026-07-13

### Cheeky Bill goes full roast mode (player-requested)

Player feedback on the WhatsApp submission comments: fun, but not *close* enough — they asked for properly derogatory, tongue-in-cheek insults about their guesswork. Bill has been retrained accordingly, and now gets **real ammunition**.

- **`app/src/ai/flows/cheeky-bill.ts`**: persona rewritten from "witty and slightly cheeky" to full pub-roast — praise banned, ten style examples baked in ("was the dartboard busy or did the dog pick this one..bill"). Mockery targets the picks and F1 judgement only (no profanity, nothing personal beyond their laughable predictions). Team name is now sanitised via `sanitizeForPrompt` before prompt interpolation (prompt-injection hardening). Fallback lines updated to match the new tone.
- **`app/src/lib/cheeky-bill-context.ts`** (new): builds VERIFIED banter facts — the last completed race's official top 6 (from `race_results` × `RaceSchedule`) and the submitting team's championship rank/points (via the `cumulative-standings` SSOT helpers, so digs always match the standings page). 10-minute in-memory cache keeps pre-qualifying submission bursts cheap. Never throws — degrades to a statless roast.
- **`app/src/app/api/submit-prediction/route.ts`**: fetches the banter context inside the existing fire-and-forget WhatsApp block and passes it (plus the race name) to `generateCheekyComment`. The prompt forbids inventing statistics — only supplied facts may be quoted, and drivers absent from the last-race top 6 may only be called "not in the top 6", never given a made-up position.

## v3.4.9 — 2026-07-06

### Richer WhatsApp results message (podium + round winner + standings)

The `resultsPublished` WhatsApp alert previously just said "Results are in — check the standings", with none of the actual result. It now posts a **concise, glanceable summary** (deliberately *not* the full email): the race **podium**, the **round-winning team** with a congrats, and the **Championship top 5** — computed from the same cumulative-standings SSOT as the site.

- **`app/src/lib/whatsapp-results-message.ts`** (new): pure, dependency-free builder for the message (reused by the scoring route and the one-off British GP backfill post).
- **`app/src/app/api/calculate-scores/route.ts`**: builds and sends the enriched message; degrades gracefully to podium+winner if the standings compute fails, and to the old bare line as an absolute fallback (never blocks scoring).

## v3.4.8 — 2026-07-06

### Results emails: raise daily cap + surface silent cap suppression

**Root cause (British GP, sprint weekend).** `DAILY_GLOBAL_LIMIT` in `/api/send-results-email` was **30** — exactly the league size — so a single race batch consumed the whole day's budget. On 2026-07-05 the Sprint results (12:45) sent 30 emails and hit the cap; when the main GP was posted at 21:09 **every** recipient was blocked and the entire GP results email batch was silently suppressed (0 sent). No player received the GP results email, and no error was logged.

- **`app/src/app/api/send-results-email/route.ts`**: `DAILY_GLOBAL_LIMIT` raised **30 → 100** (comfortably covers a sprint weekend's two same-day postings incl. verified secondary emails). `canSendEmailAdmin` now returns a `limitType` so a global-cap block is distinguishable from a benign per-address block. When the global cap suppresses any results email, a **registry error (`EMAIL_DAILY_LIMIT` / PX-3003)** is logged once per batch with a correlation ID, and the API returns `globalLimitReached` / `suppressedCount` / `correlationId`.
- **`app/src/app/(app)/admin/_components/ResultsManager.tsx`**: the admin now sees a prominent, selectable **alert toast** if any results emails were blocked by the cap (or if the email request failed), with the error code + correlation ID — no more silent non-delivery.
- **Backfill**: `app/scripts/backfill-british-gp-emails.ts` reconstructs the British GP results email (real scoring primitives + faithful `computeRaceScores` port; dry-run by default) and re-sends to opted-in players who missed it.

## v3.2.2 — 2026-06-15

### Daily hot-news banner + Teams + email join CTA

- **7am hot-news** (`publishHotNewsToWhatsApp`): now gated to **in-season only** (14 days before first qualifying → 1 day after the final race), and prepends a **next-session countdown banner** built from `race_schedule` (e.g. "🏁 Next: Spielberg Qualifying — 12 days, 1 hour, 53 minutes") computed as of the 07:00 push.
- **Microsoft Teams**: the same daily hot-news now also posts to Teams via `TEAMS_WEBHOOK_URL` (graceful no-op until the webhook is configured).
- **All emails**: footer now carries a join CTA — "Want to be part of the banter? Email Aaron and ask to join the WhatsApp Prix6.win group" — added to both `sendEmail` and `sendWelcomeEmail` footers (every outgoing email funnels through these).

## v3.2.1 — 2026-06-15

### Consistency Checker — Score Type Breakdown re-pointed to live SSOT

- The CC's **Score Type Breakdown** (A–F tiers + Total Driver Predictions) was parsing `breakdown` strings on the dead `scores` collection (post-SSOT-001 it holds only stale pre-refactor docs with no breakdown), so every count read **0**. `checkScores` now computes the breakdown by replaying each team's prediction against each scored race exactly as `cumulative-standings` does (race-specific → sprint fallback → date-gated carry-forward). **Type G** (late joiner) now comes from the `standings_adjustments` count.
- Verified against live data: A=278, B=458, C=317, D=431, E=736, F=30, G=1 — 2220 driver predictions across 370 team-race scores.
- **Admin:** deleted two abandoned pre-season teams (Experience Motorsport, Smooth Operator) — full removal (Auth + Firestore + league membership + logons), audited.

## v3.2.0 — 2026-06-14

### Late-joiner overhaul + standings carry-forward fix + 7am hot-news cold-start fix

**Standings bug (Geepers AI wrongly #1).** The cumulative-standings carry-forward rule was back-filling races a team never played: a late joiner with a single prediction had it retro-applied to every completed race and rocketed to the top (Geepers AI = 212 pts from 1 pick).
- `lib/cumulative-standings.ts`: carry-forward is now **gated by race date** — a carried-forward pick is never scored for a race that ran before the team's first submission. Race-specific and sprint-fallback matches are unaffected. Blast radius verified: only the affected team changes.
- New `standings_adjustments` collection + `readStandingsAdjustments()` — one-time point deltas (e.g. the late-joiner −5) folded into standings as synthetic rows. Read by `/api/standings`.
- Standings page shows a red **"−5 late-joining penalty"** under the team name.

**Late-joiner mechanic, done right.** Previously the signup handicap wrote to the dead `scores` collection (miscalculated, never read post-SSOT-001).
- New `lib/late-joiner.ts`: on mid-season signup, clones the **current last-place team's** prior-race predictions into the new team, applies a one-time **−5** penalty, and writes an audit entry for the team creation **and every cloned submission** (full transparency).
- New **/welcome** acknowledgement screen for late joiners (next race, cloned-from-last-place explanation, −5 penalty, signpost to Rules) with a required "I have read and understood" checkbox → audited via `/api/auth/acknowledge-late-joiner`.
- **Rules page** now lists the −5 Late Joiner Penalty (red badge); `SCORING_POINTS.lateJoinerPenalty = -5`.
- Data correction applied for **Geepers AI**: cloned Need for Speed Trap's 9 pre-Spanish races, kept his own Spanish GP pick, −5 penalty → 65 (was 48 / 5 behind last going into his first race).

**7am hot-news not delivered.** Log Analytics showed the scale-to-zero WhatsApp worker fired the queued message ~1s after Baileys "ready", before the socket stabilised (init-queries 408 ~60s later) — Baileys returned a local "sent" but WhatsApp never received it.
- `functions/index.js` `publishHotNewsToWhatsApp`: now warms the worker and polls `/health` until genuinely connected (plus a short stabilisation pause) **before** enqueuing; timeout 120→180s. Durable fix still belongs in the worker (gate queue processing on a stable connection).

## v3.1.27 — 2026-06-12

### WhatsApp alerts — wire the schedule-driven toggles

- New cron route **`/api/cron/whatsapp-scheduled`** (CRON_SECRET) driven by a new **`whatsAppScheduledTick`** Cloud Function (every 30 min). It reuses the TS libs (`race-schedule-server`, `cumulative-standings`) and de-duplicates via `admin_configuration/whatsappScheduledState`. Wires:
  - **qualifyingReminder** → prediction-deadline reminders at **24h** and **2h** before qualifying lock.
  - **latePredictionWarning** → ~3h before lock, posts the list of teams who still haven't predicted.
  - **raceReminder** → ~1h before lights-out.
  - **weeklyStandingsUpdate** → Mondays 18:00 Europe/London, posts the top-10 standings.
- **endOfSeasonSummary** → manual **"🏆 Post EOS Summary"** button in the WhatsApp admin panel → `/api/admin/whatsapp-eos` posts the champion + full final standings.
- All gated by `masterEnabled && the specific toggle && targetGroup`, respect `testMode`, and wake the worker. This completes wiring the previously-decorative alert toggles (`FEAT-WHATSAPP-ALERT-TOGGLES-001`).

## v3.1.26 — 2026-06-12

### WhatsApp alerts — wire the event-driven toggles

- New central helper `lib/whatsapp-alert.ts` `sendWhatsAppAlert(type, message)` — gates on `masterEnabled && alerts[type] && targetGroup`, respects `testMode`, enqueues to `whatsapp_queue`, and wakes the worker. One gateway for every categorised alert.
- Wired the two clean event triggers (previously decorative toggles):
  - **`resultsPublished`** → fires from `calculate-scores` when a race is scored ("📊 Results are in for {race}!").
  - **`newPlayerJoined`** → fires from both signup paths (`signup` + `complete-oauth-profile`) ("👋 {team} just joined!").
- Remaining decorative toggles are **schedule-driven** (qualifying/race reminders, late-prediction warning, weekly standings, end-of-season) and need scheduled Cloud Functions with the F1 calendar + dedup + chosen lead times — tracked separately.

## v3.1.25 — 2026-06-12

### Fix — WhatsApp messages stranded PENDING (scale-to-zero worker never woken)

- **Symptom:** a player's prediction-submit notification (e.g. "Kwik Fitties submitted picks") sometimes never arrived — the `whatsapp_queue` doc was created but stuck `PENDING`.
- **Root cause:** the worker is a scale-to-zero Azure Container App (`minReplicas:0`, 5-min cooldown). Its `/process-queue` endpoint exists to trigger scale-up on enqueue, but **nothing called it** — every enqueue path just wrote the doc. So when the worker was asleep, the message sat PENDING until it happened to wake for another reason (intermittent delivery).
- **Fix:** new `lib/whatsapp-wake.ts` `wakeWhatsAppWorker()` POSTs the HMAC-signed `/process-queue` after each enqueue (best-effort, non-blocking). Wired into **submit-prediction**, the **hot-news email** path, and the **7am `publishHotNewsToWhatsApp`** function (which now binds the `WHATSAPP_APP_SECRET` secret). The 2 stranded Kwik Fitties messages were flushed manually.

## v3.1.24 — 2026-06-12

### Docs — captured WhatsApp + genkit-skew lessons in code.json (lessons block + GUID notes).

## v3.1.23 — 2026-06-12

### Hot News → WhatsApp

- **Manual:** the Hot News email flow now has an **"Also send to WhatsApp group"** checkbox (enabled once "Send email" is ticked). When set, `/api/send-hot-news-email` also enqueues the hot-news content to the configured WhatsApp `targetGroup` (server-side Admin SDK, since `whatsapp_queue` is client-write-denied) — fires even if there are 0 email subscribers.
- **Automatic:** new scheduled Cloud Function **`publishHotNewsToWhatsApp`** runs **daily at 07:00 Europe/London** and forks the current hot news out to the WhatsApp group (gated by `masterEnabled`; respects `testMode`; writes `admin_configuration/hotNewsWhatsAppStatus` for freshness monitoring per GR#17). The website's hot-news content refresh is unchanged — this only publishes the current content to WhatsApp once a day.
- Context: the `hotNewsPublished` alert toggle existed but was never wired to a sender; this closes that gap for hot news specifically. (Other alert toggles remain decorative — tracked for a follow-up.)

## v3.1.22 — 2026-06-12

### WhatsApp — queue clear controls + QR delivery tuning

- **Clear the queue:** new admin-only `DELETE /api/admin/whatsapp-queue` (server-side Admin SDK, since `whatsapp_queue` is client-write-denied) supporting a single message by `id` or a bulk `scope` (`all` or a status like `FAILED`). The Message Queue card now has a **per-message trash button**, **Clear Failed**, and **Clear All** (with confirm) — so a stale/failed backlog can't blast out when the worker reconnects.
- **QR delivery:** the worker QR is valid for a few minutes and generation is rate-limited, so the panel now **auto-fetches the QR promptly** the moment `awaitingQR` flips true (no manual click) and **re-reads it every 60s** (was an aggressive cadence) with few-minute amber/stale thresholds.

## v3.1.21 — 2026-06-12

### Fix — PX-3101 regression (Genkit version skew from the v3.1.17 audit fix)

- AI analysis broke again with `AI content generation failed (PX-3101)`. Root cause: the v3.1.17 `npm audit fix` bumped `genkit`, `@genkit-ai/core`, `/ai`, `/next`, `/firebase` to **1.37.0** but left **`@genkit-ai/google-genai` at 1.33.0**. A 1.33 plugin against a 1.37 core throws `GenkitError: INVALID_ARGUMENT: Unknown action type returned from plugin vertexai`.
- **Fix:** aligned `@genkit-ai/google-genai` (and pinned `genkit`/`@genkit-ai/next`) to `^1.37.0`. Verified locally (full analysis returns) and live.
- **Lesson:** `npm audit fix`, even "non-breaking/lock-only," can partially bump a tightly-coupled plugin family and break it. Keep the whole `@genkit-ai/*` + `genkit` set on one version.

## v3.1.20 — 2026-06-12

### Fix — WhatsApp worker 401 "Invalid signature" (secret re-sync)

- The admin WhatsApp panel showed `Connection Failed — HTTP 401`. Diagnosis: the worker is **healthy** and its `WHATSAPP_APP_SECRET` is correct (a self-computed `HMAC(secret,"status")` returns 200 directly). The running app was signing `/status` with a **stale** secret binding, so the worker correctly rejected it. (`/health` "worked" only because the worker leaves it public/unsigned.)
- **Fix:** added a fresh `WHATSAPP_APP_SECRET` version (v2) in Secret Manager equal to the worker's known-good value and redeployed the app so fresh instances re-resolve it. Verified `/api/whatsapp-proxy?endpoint=status` returns 200 post-deploy.
- Also corrected the panel's restart command — it named a non-existent resource (`prixsix-whatsapp-worker`) and used the ACI verb; now shows the correct `az containerapp revision restart --name prixsix-whatsapp …`, with a note that a 401 is a secret issue, not a worker fault.
- Remaining: WhatsApp session still `awaitingQR` — scan the QR to make messaging live.

## v3.1.19 — 2026-06-12

### WhatsApp health — distinguish "asleep" from "down"

- A true cold start of the scale-to-zero worker exceeds even a 10s probe, so v3.1.18's bump alone still showed a red failure on the first hit after idle. The worker being asleep is **normal**, not an outage.
- `/api/admin/whatsapp/health` now returns a distinct **`healthy: null, state: "sleeping"`** on a probe timeout (vs `healthy: false` for a genuine unreachable/HTTP error). The admin Interface Health panel renders this **amber** ("Worker asleep (scale-to-zero) — wakes on first message") instead of red.
- The panel's own client-side fetch timeout was raised 10s→15s so it reliably receives the route's sleeping response (returned at ~10s) rather than aborting first.

## v3.1.18 — 2026-06-12

### Fix — WhatsApp health check false timeouts

- `/api/admin/whatsapp/health` used a 5s fetch timeout against the worker, but the worker is a scale-to-zero Azure Container App whose cold start (~3–5s) could exceed it, producing a false "operation aborted due to timeout" on the first hit after idle. Raised to **10s**.

## v3.1.17 — 2026-06-12

### WhatsApp — wire the app to the (already-running) worker

- The worker (Azure Container App `prixsix-whatsapp`) is up and healthy, but `/api/admin/whatsapp/health` reported `not configured` because it reads `WHATSAPP_WORKER_URL`, which `apphosting.yaml` never set. The functional `whatsapp-proxy` route *hardcoded* the URL, so messaging worked but the two paths disagreed.
- **Fix (SSOT):** added `WHATSAPP_WORKER_URL` to `apphosting.yaml` (plain value — the URL is already in source and access is HMAC-gated) and changed `whatsapp-proxy` to read it (`process.env.WHATSAPP_WORKER_URL || <fallback>`). Health probe and proxy now share one source; the health check reports accurately.

### Security — safe (non-breaking) dependency audit pass

- `npm audit fix` (no `--force`) in `app/` and `functions/` — **lock-file-only** changes, no direct-dependency version bumps.
- **app/:** 51 → 29 vulnerabilities (critical `protobufjs` cleared; now 0 critical, 9 high, 20 moderate).
- **functions/:** down to 9 moderate (critical/high cleared).
- The remainder require breaking major upgrades (the `genkit`/`@genkit-ai/*` and `@google-cloud` chains, `next`, `firebase-admin` 13→14) and are deferred to a careful per-major pass.

## v3.1.16 — 2026-06-12

### Chore — code.json fully synced with source

- Registered 258 GUIDs that were present in source comments but missing from `code.json` (0 stale pointers found). Registry is now fully in sync: 0 undocumented, 0 stale. Each entry carries its `[Intent]` description, file, version, and category (flagged `autoRegistered` for later enrichment).

## v3.1.15 — 2026-06-12

### Type safety — non-existent `ERRORS.*` keys now fail at compile time

- `ERRORS` and `CLIENT_ERRORS` were typed `Record<string, …>`, so a misspelled key compiled fine and resolved to `undefined` at runtime (the class of bug behind the five dead refs fixed in v3.1.12/v3.1.14). Both are now typed via **`satisfies`** instead of an annotation, so the inferred type keeps the exact key set — `ERRORS.NONEXISTENT` is a **TS2339 compile error**. Verified with a probe.
- The full registry mixes two entry shapes (full diagnostic vs. the lighter Pit Wall `{code, message, description, suggestedAction, modulePath}`), so `ERRORS` uses `satisfies Record<string, ErrorDefinition | LightErrorDefinition>` (new `LightErrorDefinition` type). `satisfies` doesn't widen, so every consumer keeps its precise per-entry type.
- The generator (`scripts/generate-error-registry.ts`) was updated to emit the `satisfies` form too.
- **Dead code removed:** the tightening surfaced an orphaned duplicate `app/api/` tree (2 stale route files — `verify-access`, `admin-challenge` — last touched v2.0.33, outside the Next app dir so never served) referencing error keys that no longer exist. Deleted (GR#3 SSOT / GR#18).
- **Note:** the production build skips type validation, so this guards `tsc`/IDE, not CI. Three unrelated pre-existing `tsc` errors remain (a `JSX` namespace ref + two in `PitWallClient`) and would need fixing before `tsc` could gate CI.

## v3.1.14 — 2026-06-11

### Chore — migrate Genkit off the deprecated `@genkit-ai/vertexai` plugin

- `app/src/ai/genkit.ts` now uses the unified **`@genkit-ai/google-genai`** plugin (its Vertex AI backend), and the deprecated `@genkit-ai/vertexai` package has been removed from `package.json`/lockfile. Auth (ADC via the App Hosting compute SA), region (`europe-west4`), the `vertexai/gemini-2.5-flash` model id, and `thinkingConfig` all carry over unchanged — no new secret or API key required. Verified end-to-end (full ~5k-char analysis returned) before deploy.
- This build also carries the **v3.1.13 PX-3101 fix** (whose App Hosting rollout stalled): retired `gemini-2.0-flash` → `gemini-2.5-flash` with `thinkingConfig: { thinkingBudget: 0 }` on the bounded analysis/pit-chatter calls.

### Bug fix — four dead `ERRORS.*` references (undefined at runtime)

- `ERRORS` is typed `Record<string, ErrorDefinition>`, so a misspelled key compiles fine but resolves to `undefined` at runtime, only misfiring when the catch block runs. An audit of every `ERRORS.<KEY>` against the registry found four:
  - `api/team-name-suggestions` — `DATABASE_READ_FAILED` → `FIRESTORE_READ_FAILED` (fixed in v3.1.12).
  - `api/email-health` (health-check catch) — `DATABASE_READ_FAILED` → `FIRESTORE_READ_FAILED`.
  - `api/email-health` (admin-check catch) — `AUTH_ADMIN_VERIFICATION_FAILED` → `FIRESTORE_READ_FAILED`.
  - `api/email-queue` — `DATABASE_READ_FAILED` → `FIRESTORE_READ_FAILED`.
  - `api/auth/signup` (user-doc create catch) — `DATABASE_ERROR` → `FIRESTORE_WRITE_FAILED`.
- **Note:** this build also carries the v3.1.13 PX-3101 AI-model fix, whose App Hosting rollout stalled (build succeeded, revision healthy, but no rollout promoted it). Re-shipping in-band promotes both.
- **Recommended follow-up:** tighten the `ERRORS` export type from `Record<string, ErrorDefinition>` to a keyed type so these resolve at compile time, not runtime.

## v3.1.13 — 2026-06-11

### Bug fix — AI features broken (PX-3101), reported by Al on race analysis

- **Root cause:** `app/src/ai/genkit.ts` used `vertexai/gemini-2.0-flash`, which Google has retired for this project — a direct Vertex `generateContent` call returns **HTTP 404 NOT_FOUND** in `europe-west4`. Because this Genkit instance is shared, *every* AI feature (race analysis, pit chatter, hot-news, AI team-name generator) failed with `AI_GENERATION_FAILED`. Switched to **`gemini-2.5-flash`** (verified 200 OK in `europe-west4`).
- **Second issue uncovered by the switch:** 2.5-flash is a *thinking* model. With thinking on, a test analysis spent ~1410 of 1500 output tokens on hidden reasoning and returned a truncated 2-sentence answer (`finishReason: MAX_TOKENS`). Set `thinkingConfig: { thinkingBudget: 0 }` on the bounded-token calls — race analysis (also raised to 2048 tokens) and pit chatter (300 tokens) — since punditry/banter needs no reasoning budget. Verified a full ~1100-word analysis is produced.
- **Observation (not yet fixed):** the AI failure was never persisted to `error_logs` (0 rows since 2026-06-08) despite the route calling `logTracedError` — server-side traced-error logging from the AI routes may not be persisting. Flagged for a silent-failure follow-up.

## v3.1.12 — 2026-06-11

### Security — close SEC-DOS-001 (denial-of-wallet on team-name suggestions)

- **`/api/team-name-suggestions`** — this public, unauthenticated endpoint previously ran a full `users` collection scan on **every** request with no rate limiting, so a flood scaled Firestore reads by both request rate and user count. Two mitigations:
  - **Per-IP rate limit** (30 req/min) via the new reusable `app/src/lib/rate-limit.ts` (in-memory fixed-window, deliberately not Firestore-backed so it can't amplify the very DoS it guards). Breach returns HTTP 429 with `Retry-After`.
  - **TTL cache** (60s) of the existing-name set — caps collection scans at one per window per instance instead of one per request. Uniqueness is still authoritatively re-checked on profile submit.
- **Bug fix (found in passing):** the endpoint's error path referenced `ERRORS.DATABASE_READ_FAILED`, which does not exist (`ERRORS` is `Record<string,…>`, so it resolved to `undefined` at runtime). Corrected to `ERRORS.FIRESTORE_READ_FAILED` (PX-4001). The same dead reference remains in `api/email-health` and `api/email-queue` — flagged, not yet fixed.

### New error registry entry

- `RATE_LIMIT_EXCEEDED` (PX-8005) — generic per-IP request throttle for public endpoints.

## v3.1.11 — 2026-06-11

### Bug fix — new Google/Apple users could not complete signup

- **Fixed:** the `/complete-profile` page submitted to `/api/auth/complete-oauth-profile` **without** an `Authorization` header, so every team-name submission (typed or suggested) returned 401 "Unauthorized". It was the only authenticated caller in the app missing the Firebase ID token. Now attaches `Bearer <idToken>` like every other call.

## v3.1.0 — 2026-05-06

### Architectural change — cumulative standings consolidated server-side (SSOT)

- **Single source of truth for cumulative standings.** Three implementations have been collapsed into one shared lib `app/src/lib/cumulative-standings.ts`. The standings page, the results email handler, and a new admin health probe all import from it. Algorithm parity with the pre-3.1.0 client-side compute was verified by `app/scripts/verify-standings-parity.ts` before deploy.
- **`/api/standings`** — new authenticated GET endpoint. Returns granular `ScoreData[]` and ranked `CumulativeStanding[]`. Optional `?leagueId=` for server-side filter (the standings page itself keeps client-side league filtering for chart UX).
- **`/api/admin/health/standings`** — new admin RAG probe. Runs the shared lib, applies invariants (the all-zeros pattern, empty-with-data, count mismatches), returns healthy / degraded / down with a top-5 sample. Wired into the admin Health tab as a 4th panel alongside PubChat / WhatsApp / Email, plus a diagnostic sub-panel showing warnings and the sample.
- **Standings page** now fetches from `/api/standings`. The existing `onSnapshot(race_results)` listener is retained as a refetch trigger so live updates after admin scoring still feel near-real-time.

### Bug fix — broken Season Standings table in results emails

- **Fixed:** the cumulative standings table in race results emails has been showing every team at 0 points (all tied at rank #1) since the function was added on 2026-03-14. The inline implementation was reading `pred.driver1..driver6` from prediction documents — fields that do not exist. Driver picks are stored in `pred.predictions` (an array). The new shared lib reads the correct field and produces the same numbers as the on-screen standings page. Reported by reviewing the Miami GP results email sent at 23:14 on 2026-05-03.
- **Graceful degradation:** if the cumulative compute fails (Firestore outage, malformed data), the email still ships with the per-race scores. The Season Standings table is replaced with a placeholder that links to `/standings` and includes the error code + correlation ID for support.
- **Secondary teams now appear** in the email standings (previously dropped because the inline `teamNameByUid` map only included primary teams).

### New error registry entries

- `STANDINGS_HEALTH_DEGRADED` (PX-5010) — admin-side warning when the standings probe trips an invariant.
- `STANDINGS_FETCH_FAILED` (PX-5011) — client-side error when `/api/standings` cannot be reached.

### Files

- New: `app/src/lib/cumulative-standings.ts`, `app/src/app/api/standings/route.ts`, `app/src/app/api/admin/health/standings/route.ts`, `app/scripts/verify-standings-parity.ts` (one-shot, delete after 3.1.0 ships).
- Modified: `app/src/app/api/send-results-email/route.ts`, `app/src/app/(app)/standings/page.tsx`, `app/src/app/(app)/admin/_components/InterfaceHealthMonitor.tsx`, `app/src/lib/error-registry.ts`, `app/src/lib/error-registry-client.ts`.

---

## v2.2.0 — 2026-03-18

### Features
- **Prediction clone rule engine** — fire-and-forget server-side engine in `submit-prediction/route.ts`. When a primary team submits picks, all active `prediction_clone_rules` for that user fire automatically. Clone predictions are inverted (reverse order) and written to destination teams with `isCloned: true`.
- **`prediction_clone_rules` collection** — new permanent Firestore collection seeded with 3 whole-season invert rules: Kwik Fitties → Shoe Piastry, gronyteen → nosey parker, Montfleur Motor Racing → Magnussen Force.
- **Retroactive backfill** — inverted predictions written for Australian GP, Chinese GP (and Japanese GP for gronyteen) for all 3 clone pairs.
- **Test User deleted** — removed `tF07x5SOPXTsMxzuihbEgGvtnxr1` from Firestore, global league, and Firebase Auth.
- **Magnussen Force email corrected** — `aaon.garcia.uk+mf@gmail.com` → `Aaron.Garcia.uk+MF@gmail.com`.

---

## v2.1.9 — 2026-03-18

### Features
- GPS Replay player on Pit Wall — Chinese GP full race download from Firebase Storage with media controls (⏮⏪⏸/▶⏩⏭), speed selector (0.5× – 8×), scrub bar.

### Fixes
- My Results chart labels season leader as "Leader (Name)" not bare team name.

---

## v2.1.8 — 2026-03-18

### Fixes
- Pit Wall track map — use `/location` endpoint for GPS x/y/z instead of `/position`.
- Pit Wall incremental: circuit outline, session-adaptive polling, `positionDataAvailable` flag.
- Secondary team creation: pit lane lockout (BUG-ST-002) — returns 403 with locked race name and next open date after qualifying starts.
- Secondary team creation: `secondaryTeamCreatedAt` timestamp now written to user doc (BUG-ST-001).

---

## v2.1.7 — 2026-03-16

### Fixes
- Results email Season Standings now shows cumulative totals across all races (not just current race points).

---

## v2.1.6 — 2026-03-15

### Features
- FIA classification PDF URL field in admin results entry with direct link on public results page.

---

## v2.1.5 — 2026-03-15

### Features
- Admin must type exact race name to confirm result submission — prevents wrong-race entry (BUG-ADM-002).

---

## v2.1.4 — 2026-03-13

### Features
- Pit Wall loading screen with animated progress.
- Server-side shared live data cache (2s TTL thundering-herd guard).
- Standings fix for sprint-only weekends.

---

## v2.1.3 — 2026-03-12

### Fixes
- GlobalErrorLogger IDB filter for Safari iOS.
- Pit Wall multi-threaded rewrite.

---

## v2.1.2 — 2026-03-12

### Fixes
- `findNextRace()` uses `raceTime` not `qualifyingTime` — PubChat was showing Japan instead of China.

---

## v2.1.1 — 2026-03-11

### Features
- Pit Wall refresh interval auto-resets to 60s after 20 minutes.

---

## v2.1.0 — 2026-03-10

### Features
- Pre-Race Showreel — 2025 historical telemetry replay on Pit Wall before live sessions.

---

## v2.0.49 — 2026-03-09

### Fixes
- Pit Wall auth — `verifyAuthToken` returns null not `{valid}`.
