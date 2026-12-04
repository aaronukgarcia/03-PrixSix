/**
 * Prix Six Cloud Functions — Backup & Recovery
 * GUID: BACKUP_FUNCTIONS-000-v03
 *
 * [Intent] Provides automated daily backups of Firestore data and Firebase Auth
 *          user records to Google Cloud Storage, plus a weekly Sunday smoke test
 *          that restores the latest backup into a disposable recovery project and
 *          validates that critical documents survived the round-trip.
 *
 * [Inbound Trigger] Cloud Scheduler cron expressions (managed by Firebase).
 * [Downstream Impact] Writes to gs://prix6-backups, backup_status/latest Firestore
 *                     doc, and Cloud Logging (BACKUP_HEARTBEAT structured log used
 *                     by the Dead Man's Switch MQL alert).
 *
 * dailyBackup            — 02:00 UTC daily: Firestore export + Auth JSON to GCS
 * runRecoveryTest        — 04:00 UTC Sundays: starts the restore drill (import into the recovery project)
 * cleanupRecoveryProject — every 10 min, 04:00-09:50 UTC Sundays: drives the drill (verify the import,
 *                          then a server-side bulk delete of the recovery project); BUG-RECOVERY-DRILL-001
 */

const { onSchedule } = require("firebase-functions/v2/scheduler");
const { onCall, HttpsError } = require("firebase-functions/v2/https");
const { onDocumentCreated } = require("firebase-functions/v2/firestore");
const { initializeApp } = require("firebase-admin/app");
const { getFirestore, Timestamp } = require("firebase-admin/firestore");
const { getAuth } = require("firebase-admin/auth");
const { Firestore: FirestoreDataClient } = require("@google-cloud/firestore");
const { FirestoreAdminClient } = require("@google-cloud/firestore").v1;
const { Storage } = require("@google-cloud/storage");
const crypto = require("crypto");
const ERROR_CODES = require("./error-codes.json");
const { computeWatchdogVerdict } = require("./whatsapp-watchdog-verdict"); // BUG-WA-WATCHDOG-BLIND-001
const {
  PHASES: DRILL_PHASES,
  phaseOf: drillPhaseOf,
  sameDrillState,
  decideDrillStep,
  operationStatus,
  toMs: drillToMs,
  LIMITS: DRILL_LIMITS,
  cleanupExhausted,
} = require("./recovery-drill-state"); // BUG-RECOVERY-DRILL-001

// GUID: BACKUP_FUNCTIONS-001-v03
// [Intent] Initialise the Firebase Admin SDK once at cold-start so all
//          downstream function handlers can call getFirestore() / getAuth().
// [Inbound Trigger] Cloud Functions cold-start (module load).
// [Downstream Impact] Registers the default Firebase app; required before
//                     any Admin SDK call.
initializeApp();

// ── Configuration ──────────────────────────────────────────────
// GUID: BACKUP_FUNCTIONS-002-v05
// [Intent] Centralise all environment-specific constants so they can be
//          changed in one place if the project is forked or renamed.
// [Inbound Trigger] Module load.
// [Downstream Impact] Referenced by every function and helper in this file.
// @SECURITY_FIX (Wave 10): Added project isolation guard — throws at cold-start if
//   RECOVERY_PROJECT equals MAIN_PROJECT, preventing accidental import into production.
const MAIN_PROJECT = "studio-6033436327-281b1";
const RECOVERY_PROJECT = "prix6-recovery-test";

// Project isolation guard — must remain at module level so it fires at cold-start
if (RECOVERY_PROJECT === MAIN_PROJECT) {
  throw new Error(
    `SECURITY: RECOVERY_PROJECT must not equal MAIN_PROJECT (${MAIN_PROJECT}). ` +
    "Refusing to start — import operations would target the production database."
  );
}
const BUCKET = "prix6-backups";
const REGION = "europe-west2";
const STATUS_COLLECTION = "backup_status";
const STATUS_DOC = "latest";
const HISTORY_COLLECTION = "backup_history";

// WhatsApp delivery groups (SSOT — mirrored in app/src/lib/whatsapp-alert.ts).
// Production messages go to the league group; TEST messages (testMode) go to the sandbox group so
// real players never receive test traffic. admin_configuration/whatsapp_alerts may override these
// coded defaults via `targetGroup` (prod) and `testGroup` (test).
const WHATSAPP_PROD_GROUP = "Prix6.Win";
const WHATSAPP_TEST_GROUP = "prix6-test";

// ── Shared helpers ─────────────────────────────────────────────

// GUID: BACKUP_FUNCTIONS-003-v04
// @SECURITY_FIX: Replaced Math.random() with crypto.randomBytes() to prevent predictable token generation (LIB-002).
/**
 * generateCorrelationId
 *
 * [Intent] Produce a short, unique, cryptographically secure human-readable ID that ties together
 *          the Cloud Function invocation, its Firestore status write, and
 *          any GCS object metadata — enabling end-to-end tracing.
 * [Inbound Trigger] Called at the start of dailyBackup and runRecoveryTest.
 * [Downstream Impact] Written to backup_status/latest and embedded in the
 *                     BACKUP_HEARTBEAT structured log. Surfaced in the
 *                     admin dashboard CopyButton for ops debugging.
 *
 * @param {string} prefix - Short label (e.g. "bkp", "smoke") to distinguish
 *                          backup vs smoke-test correlation IDs at a glance.
 * @returns {string} e.g. "bkp_m3k9x1_a7b2c4de"
 */
function generateCorrelationId(prefix) {
  const ts = Date.now().toString(36);
  const rand = crypto.randomBytes(4).toString('hex');
  return `${prefix}_${ts}_${rand}`;
}

// GUID: BACKUP_FUNCTIONS-004-v03
/**
 * todayFolder
 *
 * [Intent] Generate a deterministic, date-based GCS folder name so each
 *          day's backup lands in its own prefix. Sunday backups get a
 *          "-SUNDAY" suffix purely for human identification — retention
 *          is identical for all days (7-day Object Retention Lock).
 * [Inbound Trigger] Called by dailyBackup to build the GCS path.
 * [Downstream Impact] Determines the outputUriPrefix for Firestore export
 *                     and the path for the Auth JSON file.
 *
 * @returns {string} e.g. "2025-06-15" or "2025-06-15-SUNDAY"
 */
function todayFolder() {
  const d = new Date();
  const yyyy = d.getUTCFullYear();
  const mm = String(d.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(d.getUTCDate()).padStart(2, "0");
  const HH = String(d.getUTCHours()).padStart(2, "0");
  const MM = String(d.getUTCMinutes()).padStart(2, "0");
  const ss = String(d.getUTCSeconds()).padStart(2, "0");
  // Sunday = day 0 in JS; suffix is cosmetic, retention is the same
  const suffix = d.getUTCDay() === 0 ? "-SUNDAY" : "";
  return `${yyyy}-${mm}-${dd}T${HH}${MM}${ss}${suffix}`;
}

// GUID: BACKUP_FUNCTIONS-005-v03
/**
 * writeStatus
 *
 * [Intent] Merge partial status fields into the single backup_status/latest
 *          Firestore document. Using merge:true means dailyBackup and
 *          runRecoveryTest can each write their own fields without clobbering
 *          the other's data.
 * [Inbound Trigger] Called by dailyBackup (backup fields) and runRecoveryTest
 *                   (smoke test fields) on both success and failure paths.
 * [Downstream Impact] The admin BackupHealthDashboard component subscribes
 *                     to this document in real-time via useDoc. Any write
 *                     here is immediately reflected in the UI.
 *
 * @param {FirebaseFirestore.Firestore} db - Admin Firestore instance.
 * @param {Object} fields - Partial status fields to merge.
 */
async function writeStatus(db, fields) {
  await db
    .collection(STATUS_COLLECTION)
    .doc(STATUS_DOC)
    .set({ ...fields, updatedAt: Timestamp.now() }, { merge: true });
}

// GUID: BACKUP_FUNCTIONS-032-v02
/**
 * writeErrorLog — Aaron's rule (2026-07-26): every health/monitoring FAILURE must land in the
 * error_logs collection, because that is the single place the admin looks for errors. Dashboard
 * status docs alone are not enough — the 4-month silent smoke-test outage (BUG-SMOKE-001) was
 * invisible precisely because failures only wrote their own status doc.
 *
 * [Intent] Write a registry-shaped error_logs entry (same field shape as the app's logError in
 *          lib/firebase-admin.ts: correlationId, error, stack, context, timestamp, createdAt)
 *          with the PX code embedded in the error text (Golden Rule #7; the functions codebase
 *          cannot import the TS registry, so codes live in the local mirror ./error-codes.json
 *          — keep that file in sync with app/src/lib/error-codes.ts conventions).
 * [Inbound Trigger] Catch/failure paths of EVERY exported function in this file
 *          (@BUGFIX HEALTH-ERRORS-001: sweep extended beyond the backup family to all
 *          scheduled/callable/triggered functions — GR#17 amendment).
 * [Downstream Impact] Failures surface on the admin errors panel and in /triage-errors.
 *                     Never throws — a logging failure must not mask the original error.
 *                     Failure paths only — success paths must NOT write error_logs.
 */
async function writeErrorLog(db, { code, message, correlationId, context }) {
  try {
    await db.collection("error_logs").add({
      correlationId,
      error: `[${code}] ${message}`,
      stack: null,
      context: context || {},
      timestamp: Timestamp.now(),
      createdAt: new Date().toISOString(),
    });
  } catch (e) {
    console.error("writeErrorLog failed (non-fatal):", e.message);
  }
}

// GUID: BACKUP_FUNCTIONS-083-v01
/**
 * buildSeasonAndBanner — shared season/race-week gate + next-session banner.
 *
 * @BUGFIX PUBCHAT-06: hoisted from a closure inside publishHotNewsToWhatsApp to module level
 * (Golden Rule #3 SSOT) so refreshHotNews can reuse the SAME inSeason/isRaceWeek logic to skip
 * hourly AI generation outside race weeks/season, instead of duplicating the schedule maths.
 *
 * [Intent] Compute season status + the "next session" banner from the race_schedule collection
 *          (written by syncSessionTimes). inSeason = 14 days before first qualifying through
 *          1 day after the final race. isRaceWeek = next session within 7 days.
 * [Inbound Trigger] Called by publishHotNewsToWhatsApp (daily 07:00 publish gate) and
 *                   refreshHotNews (hourly generation gate).
 * [Downstream Impact] Reads race_schedule (R only). Gates WhatsApp publishing and hot-news AI
 *                     generation — a bug here silences hot news in season or burns AI quota
 *                     off-season.
 *
 * @param {FirebaseFirestore.Firestore} db - Admin Firestore instance.
 * @returns {Promise<{ inSeason: boolean, isRaceWeek: boolean, banner: string|null }>}
 */
async function buildSeasonAndBanner(db) {
  const now = Date.now();
  const snap = await db.collection("race_schedule").get();
  const events = []; // { t, location, label }
  let seasonStart = Infinity, seasonEnd = -Infinity;
  snap.forEach((d) => {
    const x = d.data();
    const loc = x.location || x.name || "the next round";
    const q = x.qualifyingTime ? new Date(x.qualifyingTime).getTime() : null;
    const sp = x.sprintTime ? new Date(x.sprintTime).getTime() : null;
    const r = x.raceTime ? new Date(x.raceTime).getTime() : null;
    if (q) { events.push({ t: q, location: loc, label: "Qualifying" }); seasonStart = Math.min(seasonStart, q); }
    if (sp) events.push({ t: sp, location: loc, label: "Sprint" });
    if (r) { events.push({ t: r, location: loc, label: "Race" }); seasonEnd = Math.max(seasonEnd, r); }
  });
  // In season from 14 days before the first qualifying through 1 day after the final race.
  const inSeason = Number.isFinite(seasonStart) && Number.isFinite(seasonEnd) &&
    now >= seasonStart - 14 * 864e5 && now <= seasonEnd + 864e5;
  const upcoming = events.filter((e) => e.t > now).sort((a, b) => a.t - b.t)[0];

  // Smart filter: only act on active race weeks. A race week is active if the next session
  // is scheduled within the next 7 days (7 * 86,400,000 ms).
  const isRaceWeek = Boolean(upcoming && (upcoming.t - now) < 7 * 864e5);

  let banner = null;
  if (upcoming) {
    let mins = Math.max(0, Math.round((upcoming.t - now) / 60000));
    const days = Math.floor(mins / 1440); mins -= days * 1440;
    const hours = Math.floor(mins / 60); mins -= hours * 60;
    const parts = [];
    if (days) parts.push(`${days} day${days === 1 ? "" : "s"}`);
    parts.push(`${hours} hour${hours === 1 ? "" : "s"}`);
    parts.push(`${mins} min${mins === 1 ? "" : "s"}`);
    banner = `🏁 *Next:* ${upcoming.location} ${upcoming.label}\n⏱️ ${parts.join(", ")}`;
  }
  return { inSeason, isRaceWeek, banner };
}

// ── performBackup (shared logic) ───────────────────────────────
// GUID: BACKUP_FUNCTIONS-009-v04
/**
 * performBackup — Core backup logic shared by dailyBackup and manualBackup.
 *
 * [Intent] Encapsulate the full backup workflow (Firestore export + Auth JSON
 *          to GCS + status write) so it can be invoked by both the scheduled
 *          handler and the on-demand callable without duplication.
 *
 * @param {FirebaseFirestore.Firestore} db - Admin Firestore instance.
 * @param {{ trigger?: string }} [options] - Optional parameters.
 * @param {string} [options.trigger='scheduled'] - What triggered the backup ('scheduled' or 'manual').
 * @returns {{ correlationId: string, gcsPrefix: string, usersExported: number }}
 */
async function performBackup(db, { trigger = "scheduled" } = {}) {
  const correlationId = generateCorrelationId("bkp");
  const startedAt = Timestamp.now();
  const folder = todayFolder();
  const gcsPrefix = `gs://${BUCKET}/${folder}`;

  try {
    // GUID: BACKUP_FUNCTIONS-011-v04
    // [Intent] Use the Firestore Admin V1 client (FirestoreAdminClient) to call the
    //          managed export API — NOT the data client (Firestore). The data client
    //          does not have exportDocuments() or databasePath() methods.
    // [Inbound Trigger] performBackup call.
    // [Downstream Impact] Creates export files under gs://prix6-backups/{date}/firestore/.
    //                     The LRO (Long Running Operation) blocks until export completes.
    const firestoreAdmin = new FirestoreAdminClient({ projectId: MAIN_PROJECT });
    const [exportOp] = await firestoreAdmin.exportDocuments({
      name: firestoreAdmin.databasePath(MAIN_PROJECT, "(default)"),
      outputUriPrefix: `${gcsPrefix}/firestore`,
      collectionIds: [], // empty = all collections
    });

    // Block until export LRO completes
    await exportOp.promise();

    // GUID: BACKUP_FUNCTIONS-012-v03
    // [Intent] Export Firebase Auth user records as a JSON file to GCS.
    //          Firestore managed export does NOT include Auth data, so we
    //          must separately iterate all users via the Admin SDK.
    //          NOTE: Password hashes are NOT included — Firebase Auth does
    //          not expose them via listUsers(). This is metadata-only.
    // [Inbound Trigger] Firestore export completed successfully (above).
    // [Downstream Impact] Creates {date}/auth/users.json in the backup bucket.
    //                     Paginated at 1000 users per batch (API maximum).
    const storage = new Storage();
    const bucket = storage.bucket(BUCKET);
    const authFile = bucket.file(`${folder}/auth/users.json`);

    const allUsers = [];
    let nextPageToken;
    do {
      const result = await getAuth().listUsers(1000, nextPageToken);
      for (const user of result.users) {
        allUsers.push({
          uid: user.uid,
          email: user.email || null,
          displayName: user.displayName || null,
          disabled: user.disabled,
          emailVerified: user.emailVerified,
          metadata: {
            creationTime: user.metadata.creationTime,
            lastSignInTime: user.metadata.lastSignInTime,
          },
          providerData: user.providerData.map((p) => ({
            providerId: p.providerId,
            uid: p.uid,
            email: p.email || null,
            displayName: p.displayName || null,
          })),
          customClaims: user.customClaims || null,
        });
      }
      nextPageToken = result.pageToken;
    } while (nextPageToken);

    await authFile.save(JSON.stringify(allUsers, null, 2), {
      contentType: "application/json",
      metadata: { correlationId },
    });

    // GUID: BACKUP_FUNCTIONS-019-v02
    // @BUGFIX HEALTH-ERRORS-001 (v02): storage-failure catch now also writes a registry-shaped
    //   error_logs entry (PX-7010) — previously only a backup_history WARNING doc.
    // [Intent] Back up Firebase Storage files (profile photos and other user-uploaded content).
    //          This backs up user-generated content that cannot be regenerated, unlike
    //          application code which is already versioned in Git.
    // [Inbound Trigger] Auth JSON written successfully (above).
    // [Downstream Impact] Copies all files from Storage bucket to backup bucket under
    //                     {date}/storage/ prefix. If Storage bucket doesn't exist or is
    //                     empty, this is a no-op (graceful skip).
    let storageFilesBackedUp = 0;
    let storageBackupSizeBytes = 0;
    try {
      // @FIX (v3.1.5): Was hardcoded to `${MAIN_PROJECT}.appspot.com` (legacy Firebase
      //   bucket naming). The actual default bucket for this project is
      //   `studio-6033436327-281b1.firebasestorage.app` (newer naming). Result: every
      //   backup ever recorded has storageFiles=0 / storageSizeBytes=0 because
      //   bucketExists returned false and the code logged "bucket does not exist —
      //   skipping". 2.7 MB of Storage content (profile photos etc.) was NOT being
      //   backed up. Try the newer name first, fall back to the legacy name for
      //   future-project compatibility.
      const candidateNames = [
        `${MAIN_PROJECT}.firebasestorage.app`,
        `${MAIN_PROJECT}.appspot.com`,
      ];
      let sourceBucket = null;
      let bucketExists = false;
      for (const name of candidateNames) {
        const candidate = storage.bucket(name);
        const [exists] = await candidate.exists();
        if (exists) {
          sourceBucket = candidate;
          bucketExists = true;
          console.log(`Storage source bucket: ${name}`);
          break;
        }
      }
      if (!sourceBucket) {
        sourceBucket = storage.bucket(candidateNames[0]); // fallback for the else-branch below
      }

      if (bucketExists) {
        // Get all files from Storage (currently just profile-photos/)
        const [storageFiles] = await sourceBucket.getFiles();

        if (storageFiles.length > 0) {
          // Copy each file to backup bucket
          for (const file of storageFiles) {
            const destFile = bucket.file(`${folder}/storage/${file.name}`);
            await file.copy(destFile);
            storageFilesBackedUp++;
            storageBackupSizeBytes += Number(file.metadata.size) || 0;
          }

          console.log(`Backed up ${storageFilesBackedUp} Storage files (${(storageBackupSizeBytes / 1024 / 1024).toFixed(2)} MB)`);
        } else {
          console.log('Firebase Storage is empty - no files to backup');
        }
      } else {
        console.log('Firebase Storage bucket does not exist yet - skipping Storage backup');
      }
    } catch (storageError) {
      // Log but don't fail the entire backup if Storage backup fails
      console.warn('Firebase Storage backup failed (non-critical):', storageError.message);
      // Write error to Firestore for admin visibility
      await db.collection(HISTORY_COLLECTION).doc(`${correlationId}_storage_warning`).set({
        timestamp: Timestamp.now(),
        type: "storage_backup_warning",
        status: "WARNING",
        error: storageError.message,
        correlationId,
        trigger,
      });
      // @BUGFIX HEALTH-ERRORS-001: a Storage backup failure means user-generated content
      // (profile photos) was NOT backed up this run — a genuine failure signal even though
      // the Firestore/Auth backup continues. Land it in error_logs (Aaron's rule / GR#17
      // amendment), not only in the backup_history warning doc.
      await writeErrorLog(db, {
        code: ERROR_CODES.BACKUP_STORAGE_BACKUP_FAILED.code,
        message: `Firebase Storage backup FAILED (non-fatal, ${trigger}): ${storageError.message || String(storageError)}`,
        correlationId,
        context: { source: "functions/performBackup", trigger, phase: "storage-backup" },
      });
    }

    // GUID: BACKUP_FUNCTIONS-018-v03
    // [Intent] Calculate total backup size by listing all GCS objects under the
    //          backup folder prefix and summing their sizes. This lets the admin
    //          dashboard display a human-readable backup size for verification.
    // [Inbound Trigger] Auth JSON and Storage files written successfully (above).
    // [Downstream Impact] lastBackupSizeBytes is included in the status write below.
    const [files] = await bucket.getFiles({ prefix: folder });
    let totalBytes = 0;
    for (const file of files) {
      totalBytes += Number(file.metadata.size) || 0;
    }

    // GUID: BACKUP_FUNCTIONS-013-v04
    // [Intent] Persist success status so the admin dashboard can display
    //          the most recent backup result in real-time.
    // [Inbound Trigger] Firestore, Auth, and Storage exports completed successfully.
    // [Downstream Impact] BackupHealthDashboard reads this via useDoc hook.
    //                     lastBackupError is explicitly nulled to clear any
    //                     previous failure state. Storage stats included for visibility.
    await writeStatus(db, {
      lastBackupTimestamp: Timestamp.now(),
      lastBackupStatus: "SUCCESS",
      lastBackupPath: gcsPrefix,
      lastBackupError: null,
      lastBackupSizeBytes: totalBytes,
      lastBackupStorageFiles: storageFilesBackedUp,
      lastBackupStorageSizeBytes: storageBackupSizeBytes,
      backupCorrelationId: correlationId,
    });

    // GUID: BACKUP_FUNCTIONS-050-v04
    // [Intent] Write a history entry to the backup_history collection so admins
    //          can view all past backups in the admin dashboard, not just the latest.
    // [Inbound Trigger] Backup completed successfully (status written above).
    // [Downstream Impact] BackupHealthDashboard subscribes to backup_history collection
    //                     to display a full backup history table with Storage stats.
    await db.collection(HISTORY_COLLECTION).doc(correlationId).set({
      timestamp: Timestamp.now(),
      type: "backup",
      status: "SUCCESS",
      path: gcsPrefix,
      sizeBytes: totalBytes,
      storageFiles: storageFilesBackedUp,
      storageSizeBytes: storageBackupSizeBytes,
      usersExported: allUsers.length,
      correlationId,
      trigger,
      startedAt,
      completedAt: Timestamp.now(),
    });

    return {
      correlationId,
      gcsPrefix,
      usersExported: allUsers.length,
      storageFilesBackedUp,
      storageBackupSizeBytes,
    };
  } catch (err) {
    // GUID: BACKUP_FUNCTIONS-015-v04
    // [Intent] On failure, record the error in backup_status/latest so the
    //          admin dashboard shows a red "Failed" badge with the error message.
    // [Inbound Trigger] Any exception in the Firestore export or Auth export.
    // [Downstream Impact] Dashboard shows failure.
    // @SECURITY_FIX (Wave 10): Log err.message only (not the full error object) to
    //   prevent leaking stack traces and internal GCS/Firestore paths to Cloud Logging.
    //   The correlationId is included so logs can be correlated with the Firestore status doc.
    console.error(JSON.stringify({
      severity: "ERROR",
      message: "BACKUP_FAILED",
      correlationId,
      error: err.message || String(err),
      timestamp: new Date().toISOString(),
    }));

    await writeStatus(db, {
      lastBackupTimestamp: Timestamp.now(),
      lastBackupStatus: "FAILED",
      lastBackupPath: null,
      lastBackupError: `${ERROR_CODES.BACKUP_EXPORT_FAILED.code} | ${err.message || String(err)} | ID: ${correlationId}`,
      backupCorrelationId: correlationId,
    });

    // Aaron's rule (2026-07-26): health failures ALWAYS land in error_logs — the admin's
    // single pane of glass — never only in the feature's own status doc.
    await writeErrorLog(db, {
      code: ERROR_CODES.BACKUP_EXPORT_FAILED.code,
      message: `Backup FAILED (${trigger}): ${err.message || String(err)}`,
      correlationId,
      context: { source: "functions/performBackup", trigger },
    });

    // GUID: BACKUP_FUNCTIONS-051-v03
    // [Intent] Write a failure history entry so the backup history table shows
    //          failed attempts alongside successful ones for complete audit trail.
    // [Inbound Trigger] Backup failed (error caught above).
    // [Downstream Impact] Visible in admin dashboard backup history table as red badge.
    await db.collection(HISTORY_COLLECTION).doc(correlationId).set({
      timestamp: Timestamp.now(),
      type: "backup",
      status: "FAILED",
      path: null,
      sizeBytes: 0,
      correlationId,
      trigger,
      startedAt,
      completedAt: Timestamp.now(),
      error: err.message || String(err),
    });

    // Attach correlationId to the error so callers (manualBackup) can
    // include it in their response without needing a separate variable.
    err.correlationId = correlationId;
    throw err;
  }
}

// ── dailyBackup ────────────────────────────────────────────────
// GUID: BACKUP_FUNCTIONS-010-v04
/**
 * dailyBackup — Scheduled Cloud Function (2nd-gen, Cloud Run)
 *
 * [Intent] Create a complete, immutable backup of all Firestore collections
 *          and all Firebase Auth user records every day at 02:00 UTC.
 *          The backup is stored in gs://prix6-backups/{date}/ and cannot be
 *          deleted for 7 days due to the bucket's Object Retention Lock.
 *
 * [Inbound Trigger] Cloud Scheduler cron: "0 2 * * *" (02:00 UTC daily).
 *
 * [Downstream Impact]
 *   - GCS: Creates firestore export under {date}/firestore/ and auth JSON
 *          at {date}/auth/users.json.
 *   - Firestore: Writes success/failure status to backup_status/latest
 *     (consumed by admin dashboard).
 *   - Cloud Logging: Emits BACKUP_HEARTBEAT structured log (consumed by
 *     Dead Man's Switch MQL alert — fires if absent >25 hours).
 *   - NOTE: Heartbeat is emitted on BOTH success and failure. The DMS alert
 *     only fires if the function itself is not executing at all.
 */
exports.dailyBackup = onSchedule(
  {
    schedule: "0 2 * * *",
    timeZone: "UTC",
    region: REGION,
    timeoutSeconds: 540, // 9 minutes — max before requiring extended timeout
    memory: "512MiB",
    retryCount: 0, // No retry — backup is idempotent but double-run wastes quota
  },
  async () => {
    const db = getFirestore();

    try {
      const { correlationId, gcsPrefix, usersExported } = await performBackup(db);

      // GUID: BACKUP_FUNCTIONS-014-v03
      // [Intent] Emit a structured JSON log that the Dead Man's Switch MQL
      //          alert policy monitors. The alert fires if no BACKUP_HEARTBEAT
      //          log appears within a 25-hour window.
      // [Inbound Trigger] Backup completed (success path).
      // [Downstream Impact] Feeds the log-based metric `backup_heartbeat_count`
      //                     configured in docs/backup-monitoring.md.
      console.log(
        JSON.stringify({
          severity: "INFO",
          message: "BACKUP_HEARTBEAT",
          correlationId,
          backupPath: gcsPrefix,
          usersExported,
          timestamp: new Date().toISOString(),
        })
      );
    } catch (err) {
      // HEALTH-ERRORS-001 note: the error_logs entry for this failure is written inside
      // performBackup's catch (PX-7002) before it re-throws — do NOT add a second
      // writeErrorLog here or every backup failure would be double-logged.
      // Heartbeat on failure path — prevents Dead Man's Switch double-alert
      console.log(
        JSON.stringify({
          severity: "ERROR",
          message: "BACKUP_HEARTBEAT",
          correlationId: generateCorrelationId("bkp"),
          status: "FAILED",
          error: err.message || String(err),
          timestamp: new Date().toISOString(),
        })
      );

      throw err; // re-throw so Cloud Functions marks invocation as failed
    }
  }
);

// ── manualBackup ───────────────────────────────────────────────
// GUID: BACKUP_FUNCTIONS-016-v04
/**
 * manualBackup — Callable Cloud Function (2nd-gen, Cloud Run)
 *
 * [Intent] Allow admins to trigger an on-demand backup via the admin dashboard
 *          "Backup Now" button. Uses the same performBackup() logic as the
 *          scheduled dailyBackup to ensure consistency.
 *
 * [Inbound Trigger] Client-side httpsCallable('manualBackup') from the
 *                   BackupHealthDashboard component.
 *
 * [Downstream Impact]
 *   - Auth check: Verifies caller is admin via Firestore users/{uid}.isAdmin.
 *   - Calls performBackup() — same GCS writes and status updates as dailyBackup.
 *   - Returns { success, correlationId, backupPath } to the client.
 */
exports.manualBackup = onCall(
  {
    region: REGION,
    timeoutSeconds: 540,
    memory: "512MiB",
  },
  async (request) => {
    // Auth check: caller must be authenticated
    if (!request.auth) {
      throw new HttpsError("unauthenticated", "You must be logged in.");
    }

    // Admin check: verify caller is admin via Firestore lookup
    const db = getFirestore();
    const callerDoc = await db.collection("users").doc(request.auth.uid).get();

    if (!callerDoc.exists || callerDoc.data().isAdmin !== true) {
      throw new HttpsError("permission-denied", "Only admins can trigger manual backups.");
    }

    // GUID: BACKUP_FUNCTIONS-017-v04
    // [Intent] Call performBackup and return structured success/failure response.
    //          On failure, include correlationId and errorCode (ERROR_CODES.BACKUP_EXPORT_FAILED)
    //          so the frontend can display a Golden Rule #1 compliant error with copyable
    //          details. The correlationId is extracted from the error object where
    //          performBackup attaches it before re-throwing.
    // [Inbound Trigger] Admin passes auth + admin check above.
    // [Downstream Impact] Response is consumed by BackupHealthDashboard handleBackupNow.
    try {
      const { correlationId, gcsPrefix } = await performBackup(db, { trigger: "manual" });
      return { success: true, correlationId, backupPath: gcsPrefix };
    } catch (err) {
      // HEALTH-ERRORS-001 note: the error_logs entry for this failure is written inside
      // performBackup's catch (PX-7002) before it re-throws — no second writeErrorLog here.
      // @SECURITY_FIX (Wave 10): Log err.message only (not full error object).
      console.error(JSON.stringify({
        severity: "ERROR",
        message: "MANUAL_BACKUP_FAILED",
        correlationId: err.correlationId || "unknown",
        error: err.message || String(err),
        timestamp: new Date().toISOString(),
      }));
      return {
        success: false,
        error: err.message || String(err),
        correlationId: err.correlationId || generateCorrelationId("bkp"),
        errorCode: ERROR_CODES.BACKUP_EXPORT_FAILED.code,
      };
    }
  }
);

// ── listBackupHistory (backfill from GCS) ──────────────────────
// GUID: BACKUP_FUNCTIONS-055-v07
// @BUGFIX HEALTH-ERRORS-001: catch path now also writes a registry-shaped error_logs entry
//   (PX-7008) alongside the backup_history failure record.
/**
 * listBackupHistory — Callable Cloud Function (2nd-gen, Cloud Run)
 *
 * [Intent] Backfill the backup_history Firestore collection from existing
 *          GCS backup folders. Lists all top-level prefixes in the backup
 *          bucket, sums file sizes per prefix, and writes each to
 *          backup_history if not already present. Returns the full list.
 *          On failure, returns ERROR_CODES.BACKUP_BACKFILL_FAILED error code
 *          with correlation ID and writes a failure record to backup_history.
 *
 * [Inbound Trigger] Admin clicks "Backfill History" button in the admin
 *                   dashboard, or called via script after initial deployment.
 *
 * [Downstream Impact]
 *   - Auth check: Verifies caller is admin via Firestore users/{uid}.isAdmin.
 *   - Reads all objects in gs://prix6-backups/ to discover prefixes.
 *   - Writes to backup_history collection (skip if doc already exists).
 *   - Returns { success, count, entries } or { success: false, error, errorCode, correlationId }.
 */
exports.listBackupHistory = onCall(
  {
    region: REGION,
    timeoutSeconds: 540,
    memory: "512MiB",
  },
  async (request) => {
    if (!request.auth) {
      throw new HttpsError("unauthenticated", "You must be logged in.");
    }

    const db = getFirestore();
    const callerDoc = await db.collection("users").doc(request.auth.uid).get();

    if (!callerDoc.exists || callerDoc.data().isAdmin !== true) {
      throw new HttpsError("permission-denied", "Only admins can list backup history.");
    }

    const correlationId = generateCorrelationId("bfill");

    try {
      const storage = new Storage();
      const bucket = storage.bucket(BUCKET);

      // GUID: BACKUP_FUNCTIONS-056-v03
      // [Intent] List all top-level "folder" prefixes in the backup bucket.
      //          Each prefix represents one backup run (e.g. "2025-06-15T020000/").
      //          Using delimiter '/' and prefix '' to get only top-level folders.
      // [Inbound Trigger] Admin auth check passed above.
      // [Downstream Impact] Each prefix is checked against backup_history and
      //                     written if missing.
      const [, , apiResponse] = await bucket.getFiles({
        prefix: "",
        delimiter: "/",
        autoPaginate: false,
      });

      const prefixes = (apiResponse.prefixes || []).map((p) =>
        p.endsWith("/") ? p.slice(0, -1) : p
      );

      const entries = [];

      // Filter to date-like prefixes only
      const datePrefixes = prefixes.filter((p) => /^\d{4}-\d{2}-\d{2}/.test(p));

      // GUID: BACKUP_FUNCTIONS-057-v01
      // [Intent] Process a single GCS prefix: check if already backfilled,
      //          sum file sizes with paginated listing, parse timestamp, and
      //          write the history entry. Returns the entry object.
      // [Inbound Trigger] Called per-prefix from the batched loop below.
      // [Downstream Impact] Reads from GCS and writes to backup_history.
      async function processPrefix(prefix) {
        // Check if history entry already exists
        const existingDoc = await db
          .collection(HISTORY_COLLECTION)
          .where("path", "==", `gs://${BUCKET}/${prefix}`)
          .limit(1)
          .get();

        if (!existingDoc.empty) {
          return existingDoc.docs[0].data();
        }

        // Sum file sizes with paginated listing to avoid loading
        // all File objects into memory at once (OOM on large exports)
        let totalBytes = 0;
        let nextQuery = { prefix: `${prefix}/`, autoPaginate: false, maxResults: 500 };
        do {
          const [files, query] = await bucket.getFiles(nextQuery);
          for (const file of files) {
            totalBytes += Number(file.metadata.size) || 0;
          }
          nextQuery = query;
        } while (nextQuery);

        // Parse timestamp from folder name (e.g. "2025-06-15T020000")
        const dateStr = prefix.replace("-SUNDAY", "");
        const parsed = dateStr.match(
          /^(\d{4})-(\d{2})-(\d{2})T(\d{2})(\d{2})(\d{2})$/
        );
        let folderDate;
        if (parsed) {
          folderDate = new Date(
            Date.UTC(
              parseInt(parsed[1]),
              parseInt(parsed[2]) - 1,
              parseInt(parsed[3]),
              parseInt(parsed[4]),
              parseInt(parsed[5]),
              parseInt(parsed[6])
            )
          );
        } else {
          folderDate = new Date(dateStr);
        }

        const docId = `backfill_${prefix.replace(/[^a-zA-Z0-9-]/g, "_")}`;
        const entryTimestamp = Timestamp.fromDate(
          isNaN(folderDate.getTime()) ? new Date() : folderDate
        );
        const entry = {
          timestamp: entryTimestamp,
          type: "backup",
          status: "SUCCESS",
          path: `gs://${BUCKET}/${prefix}`,
          sizeBytes: totalBytes,
          correlationId: docId,
          trigger: "backfill",
          startedAt: entryTimestamp,
          completedAt: entryTimestamp,
        };

        await db.collection(HISTORY_COLLECTION).doc(docId).set(entry);
        return entry;
      }

      // GUID: BACKUP_FUNCTIONS-058-v01
      // [Intent] Process prefixes in parallel batches of 10 to stay well
      //          within the 540s Cloud Functions timeout. A deadline guard
      //          ensures we return a partial result instead of being killed
      //          by Cloud Run mid-flight.
      // [Inbound Trigger] Prefix list from GCS listing above.
      // [Downstream Impact] Writes backfill entries; may return partial
      //                     results if deadline approached. Caller can
      //                     re-invoke to pick up remaining prefixes.
      const BATCH_SIZE = 10;
      const DEADLINE_MS = 480_000; // 480s — stop 60s before the 540s timeout
      const startTime = Date.now();

      for (let i = 0; i < datePrefixes.length; i += BATCH_SIZE) {
        if (Date.now() - startTime > DEADLINE_MS) {
          console.warn(
            `listBackupHistory: deadline approaching, returning partial result ` +
            `(${entries.length}/${datePrefixes.length} prefixes processed)`
          );
          return {
            success: true,
            partial: true,
            count: entries.length,
            total: datePrefixes.length,
            entries,
          };
        }

        const batch = datePrefixes.slice(i, i + BATCH_SIZE);
        const results = await Promise.all(batch.map(processPrefix));
        entries.push(...results);
      }

      return { success: true, count: entries.length, entries };
    } catch (err) {
      // @SECURITY_FIX (Wave 10): Log err.message only (not full error object).
      console.error(JSON.stringify({
        severity: "ERROR",
        message: "LIST_BACKUP_HISTORY_FAILED",
        correlationId,
        error: err.message || String(err),
        timestamp: new Date().toISOString(),
      }));

      // Write failure record to backup_history for audit trail
      await db.collection(HISTORY_COLLECTION).doc(correlationId).set({
        timestamp: Timestamp.now(),
        type: "backfill",
        status: "FAILED",
        path: null,
        sizeBytes: 0,
        correlationId,
        trigger: "backfill",
        startedAt: Timestamp.now(),
        completedAt: Timestamp.now(),
        error: err.message || String(err),
      });

      // @BUGFIX HEALTH-ERRORS-001: failure lands in error_logs — Aaron's rule / GR#17 amendment.
      await writeErrorLog(db, {
        code: ERROR_CODES.BACKUP_BACKFILL_FAILED.code,
        message: `listBackupHistory FAILED: ${err.message || String(err)}`,
        correlationId,
        context: { source: "functions/listBackupHistory" },
      });

      return {
        success: false,
        error: err.message || String(err),
        errorCode: ERROR_CODES.BACKUP_BACKFILL_FAILED.code,
        correlationId,
      };
    }
  }
);

// ── Restore drill (BUG-RECOVERY-DRILL-001) ─────────────────────
// The drill imports the latest backup into prix6-recovery-test, verifies it, then empties the project.
// Until v3.26.6 runRecoveryTest waited on the import and cleanupRecoveryProject ran a client-side
// recursiveDelete, each inside a 540 s scheduled function (the firebase-functions cap). On 2026-11-29
// both were killed at the cap: the cleanup died before its catch ran, 38,635 production docs (login
// and verification-token PII) stayed in the recovery project and backup_status still said SUCCESS.
// Now every step is short. The state lives in backup_status/latest.recoveryDrill (logic and tests in
// recovery-drill-state.js); each invocation checks the server-side operation and takes one step:
//   runRecoveryTest (Sun 04:00)        checks the recovery project is empty (if not, empties it first),
//                                      starts the import and returns
//   cleanupRecoveryProject (every 10 min, every day; idle runs read one document)
//                                      import done -> verify, record the result, start a Firestore bulk
//                                      delete; bulk delete done -> check the project really is empty,
//                                      record the cleanup result, or retry (3 attempts)
//   manualSmokeTest                    starts the drill and drives it inline for up to 25 minutes
// Each transition is a compare-and-set in a transaction, so overlapping invocations never both act.
// A bulk delete leaves documents written after it starts, so it is never started while an import
// may still be writing: a cancelled import is awaited, an import we lost track of gets an hour to
// settle, and every cleanup ends with an emptiness check.

const DRILL_FIELD = "recoveryDrill";
const MANUAL_DRIVE_MS = 25 * 60 * 1000; // manualSmokeTest timeoutSeconds is 1800
const MANUAL_POLL_MS = 20 * 1000;
const MANUAL_MAX_STEP_ERRORS = 5;

const errText = (err) => (err && err.message) || String(err);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// GUID: BACKUP_FUNCTIONS-034-v01
/**
 * recoveryAdminClient — FirestoreAdminClient bound to the recovery project (import, bulk delete and
 * their long-running-operation status). closeAdminClient releases its gRPC channels: the client's own
 * close() only closes the operations client when the main stub was started, and the status and cancel
 * calls never start it.
 * [Downstream Impact] Never points at MAIN_PROJECT (module-level isolation guard above).
 */
function recoveryAdminClient() {
  return new FirestoreAdminClient({ projectId: RECOVERY_PROJECT });
}
async function closeAdminClient(admin) {
  try {
    if (admin.firestoreAdminStub) await admin.close();
    else admin.operationsClient.close();
  } catch (err) {
    console.warn(`Recovery admin client close failed: ${errText(err)}`);
  }
}

// GUID: BACKUP_FUNCTIONS-035-v01
/**
 * readDrillState — the status doc and its recoveryDrill map (null when the drill never ran).
 */
async function readDrillState(db) {
  const snap = await db.collection(STATUS_COLLECTION).doc(STATUS_DOC).get();
  const data = snap.exists ? snap.data() : {};
  return { data, drill: data[DRILL_FIELD] || null };
}

// GUID: BACKUP_FUNCTIONS-036-v01
/**
 * casDrillState — compare-and-set on backup_status/latest.recoveryDrill.
 * [Intent] Writes `next` only if the stored state still matches `expected` (phase, operation, since),
 *          inside a transaction. mergeFields replaces the whole map, so stale keys never linger,
 *          and leaves every other status field alone.
 * [Downstream Impact] Returns true when this caller won the transition; false means another
 *          invocation already moved the drill on and this caller must not act.
 */
async function casDrillState(db, expected, next) {
  const ref = db.collection(STATUS_COLLECTION).doc(STATUS_DOC);
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const current = snap.exists ? snap.data()[DRILL_FIELD] || null : null;
    if (!sameDrillState(current, expected)) return false;
    tx.set(ref, { [DRILL_FIELD]: next, updatedAt: Timestamp.now() }, { mergeFields: [DRILL_FIELD, "updatedAt"] });
    return true;
  });
}

// GUID: BACKUP_FUNCTIONS-037-v01
/**
 * idleDrill / importClaim / cleanupClaim — the next states.
 * cleanupClaim opts: verifyOutcome (the smoke result this cleanup follows), delayMs (when the driver
 * may start the bulk delete if the claimer does not; default START_GRACE, so the claimer starts it
 * itself), awaitOperation (an import that must stop first), thenImport (pre-clean before an import).
 */
function idleDrill(drill, outcome) {
  return {
    phase: DRILL_PHASES.IDLE,
    operation: null,
    since: Timestamp.now(),
    correlationId: drill.correlationId || null,
    trigger: drill.trigger || null,
    drillStartedAt: drill.drillStartedAt || null,
    lastOutcome: outcome,
  };
}
function importClaim(drill) {
  return {
    phase: DRILL_PHASES.IMPORT,
    operation: null,
    since: Timestamp.now(),
    drillStartedAt: drill.drillStartedAt || Timestamp.now(),
    correlationId: drill.correlationId,
    trigger: drill.trigger,
    backupPath: drill.backupPath,
  };
}
function cleanupClaim(drill, opts = {}) {
  const hasOutcome = Object.prototype.hasOwnProperty.call(opts, "verifyOutcome");
  return {
    ...drill,
    phase: DRILL_PHASES.CLEANUP,
    operation: null,
    since: Timestamp.now(),
    startAfter: Timestamp.fromMillis(Date.now() + (opts.delayMs != null ? opts.delayMs : DRILL_LIMITS.START_GRACE_MS)),
    awaitOperation: opts.awaitOperation || null,
    verifyOutcome: hasOutcome ? opts.verifyOutcome : drill.verifyOutcome || null,
    smokeRecorded: hasOutcome ? false : drill.smokeRecorded === true,
    cleanupAttempts: Number(drill.cleanupAttempts) || 0,
    thenImport: opts.thenImport != null ? opts.thenImport : drill.thenImport === true,
  };
}

// GUID: BACKUP_FUNCTIONS-025-v06
// @FIX (v3.26.6, BUG-RECOVERY-DRILL-001): one writer for the smoke result, used by every path
//   (verified, import failed or timed out, start refused). Was duplicated in runRecoveryTest and
//   manualSmokeTest.
/**
 * recordSmokeResult — write the drill's verification result.
 * [Intent] SUCCESS: backup_status/latest smoke fields (dashboard green) + a backup_history entry.
 *          FAILED: the same, plus error_logs (Aaron's rule 2026-07-26, BUG-SMOKE-001).
 * [Downstream Impact] BackupHealthDashboard reads the status fields via useDoc; /health-check
 *          CHECK 11 ages lastSmokeTestTimestamp (8-day bound). History doc id = the drill's
 *          correlationId, so a repeated write for the same drill overwrites rather than duplicates.
 */
async function recordSmokeResult(db, drill, outcome) {
  const correlationId = drill.correlationId || generateCorrelationId("smoke");
  const trigger = drill.trigger || "scheduled";
  const now = Timestamp.now();
  if (outcome.ok) {
    await writeStatus(db, {
      lastSmokeTestTimestamp: now,
      lastSmokeTestStatus: "SUCCESS",
      lastSmokeTestError: null,
      smokeTestCorrelationId: correlationId,
      lastSmokeTestVerification: outcome.verification || null,
    });
    console.log(JSON.stringify({
      severity: "INFO",
      message: "SMOKE_TEST_COMPLETE",
      correlationId,
      trigger,
      backupPath: drill.backupPath || null,
      verification: outcome.verification || null,
      timestamp: new Date().toISOString(),
    }));
  } else {
    // @SECURITY_FIX (Wave 10): log the message only, never the full error object.
    console.error(JSON.stringify({
      severity: "ERROR",
      message: "RECOVERY_TEST_FAILED",
      correlationId,
      trigger,
      error: outcome.error,
      timestamp: new Date().toISOString(),
    }));
    await writeStatus(db, {
      lastSmokeTestTimestamp: now,
      lastSmokeTestStatus: "FAILED",
      lastSmokeTestError: outcome.error,
      smokeTestCorrelationId: correlationId,
    });
    await writeErrorLog(db, {
      code: ERROR_CODES.BACKUP_SMOKE_TEST_FAILED.code,
      message: `Backup smoke test FAILED (${trigger}): ${outcome.error}`,
      correlationId,
      context: { source: "functions/recoveryDrill", trigger, phase: "verify" },
    });
  }
  await db.collection(HISTORY_COLLECTION).doc(correlationId).set({
    timestamp: now,
    type: "smoke_test",
    status: outcome.ok ? "SUCCESS" : "FAILED",
    path: outcome.ok ? drill.backupPath || null : null,
    sizeBytes: 0,
    correlationId,
    trigger,
    startedAt: drill.drillStartedAt || now,
    completedAt: now,
    ...(outcome.ok ? {} : { error: outcome.error }),
  });
}

// GUID: BACKUP_FUNCTIONS-046-v01
/**
 * recordSmokeSafely — recordSmokeResult that never stops the cleanup behind it.
 * [Intent] Emptying the recovery project matters more than the status write: if recording throws,
 *          the error is logged and smokeRecorded stays false, so the result is written again when
 *          the cleanup finishes. With track=true a successful write is noted in the claimed state.
 * @returns {Promise<object>} the state to carry forward (the claim, with smokeRecorded set if noted)
 */
async function recordSmokeSafely(db, claim, outcome, track = true) {
  try {
    await recordSmokeResult(db, claim, outcome);
  } catch (err) {
    console.error(JSON.stringify({ severity: "ERROR", message: "RECOVERY_SMOKE_RECORD_FAILED", correlationId: claim.correlationId || null, error: errText(err) }));
    return claim;
  }
  if (!track) return claim;
  const recorded = { ...claim, smokeRecorded: true };
  return (await casDrillState(db, claim, recorded)) ? recorded : claim;
}

// GUID: BACKUP_FUNCTIONS-045-v01
// @FIX (v3.26.6, BUG-RECOVERY-DRILL-001): the cleanup result now has its own writer, and a FAILED
//   result always reaches error_logs (the 2026-11-29 cleanup was killed before its catch could run).
/**
 * recordCleanupResult — lastRecoveryCleanup* status fields (GR#17, CHECK 11 ages the timestamp)
 * and, on failure, an error_logs entry.
 */
async function recordCleanupResult(db, drill, { ok, error }) {
  const correlationId = drill.correlationId || generateCorrelationId("rcln");
  if (ok) {
    await writeStatus(db, {
      lastRecoveryCleanupTimestamp: Timestamp.now(),
      lastRecoveryCleanupStatus: "SUCCESS",
      lastRecoveryCleanupError: null,
      recoveryCleanupCorrelationId: correlationId,
    });
    console.log(JSON.stringify({ severity: "INFO", message: "RECOVERY_CLEANUP_COMPLETE", correlationId }));
    return;
  }
  console.error(JSON.stringify({ severity: "ERROR", message: "RECOVERY_CLEANUP_FAILED", correlationId, error }));
  await writeStatus(db, {
    lastRecoveryCleanupTimestamp: Timestamp.now(),
    lastRecoveryCleanupStatus: "FAILED",
    lastRecoveryCleanupError: error,
    recoveryCleanupCorrelationId: correlationId,
  });
  await writeErrorLog(db, {
    code: ERROR_CODES.BACKUP_CLEANUP_FAILED.code,
    message: `Recovery-project cleanup FAILED: ${error}`,
    correlationId,
    context: { source: "functions/recoveryDrill", phase: "cleanup" },
  });
}

// GUID: BACKUP_FUNCTIONS-047-v01
/**
 * recoveryProjectCollections — top-level collection ids that still hold documents in the recovery
 * project (Firestore lists only collections with documents beneath them). Empty array = empty project.
 * [Intent] Proves a cleanup really emptied the project, and that an import starts on an empty project
 *          (so verification cannot pass on data left by an earlier drill).
 */
async function recoveryProjectCollections() {
  const recoveryDb = new FirestoreDataClient({ projectId: RECOVERY_PROJECT });
  try {
    const cols = await recoveryDb.listCollections();
    return cols.map((c) => c.id);
  } finally {
    await recoveryDb.terminate().catch(() => {});
  }
}

// GUID: BACKUP_FUNCTIONS-023-v05
// @FIX (v3.26.6, BUG-RECOVERY-DRILL-001): moved out of runRecoveryTest/manualSmokeTest into one
//   function the drill driver calls once the import operation has finished. Same checks as before.
/**
 * verifyRecoveryImport — check the restored data.
 * [Intent] 1. system_status/heartbeat exists, 2. users has at least one doc (both missing = the
 *          backup is empty or corrupt: FAILED). Then, non-fatal, the Auth export (auth/users.json)
 *          and the Storage export prefix: an errored check writes error_logs (PX-7003 / PX-7010) but
 *          does not fail the drill (older backups predate them). The import always starts on a
 *          project proved empty (startRecoveryDrill), so what is found came from this backup.
 * [Inbound Trigger] advanceRecoveryDrill, action 'verify'.
 * [Downstream Impact] Returns { ok, error, verification }; read-only on the recovery project and GCS.
 */
async function verifyRecoveryImport(db, drill) {
  const correlationId = drill.correlationId || generateCorrelationId("smoke");
  const backupPath = drill.backupPath;
  // @SECURITY_FIX (Wave 10): the path is re-checked here because it now comes back from the status doc.
  const EXPECTED_PATH_PREFIX = `gs://${BUCKET}/`;
  if (typeof backupPath !== "string" || !backupPath.startsWith(EXPECTED_PATH_PREFIX)) {
    return { ok: false, error: `Invalid backup path in the drill state: '${String(backupPath).substring(0, 60)}'` };
  }

  const recoveryDb = new FirestoreDataClient({ projectId: RECOVERY_PROJECT });
  let heartbeatExists;
  let usersHaveData;
  try {
    const heartbeatDoc = await recoveryDb.collection("system_status").doc("heartbeat").get();
    const usersSnapshot = await recoveryDb.collection("users").limit(1).get();
    heartbeatExists = heartbeatDoc.exists;
    usersHaveData = !usersSnapshot.empty;
  } finally {
    await recoveryDb.terminate().catch(() => {});
  }
  if (!heartbeatExists && !usersHaveData) {
    return { ok: false, error: "Smoke test failed: neither system_status/heartbeat nor users data found" };
  }

  // GUID: BACKUP_FUNCTIONS-023A-v03
  // [Intent] Auth backup file exists and holds user records (non-fatal; old backups lack it).
  let authFileExists = false;
  let authUserCount = 0;
  const storage = new Storage();
  const bucket = storage.bucket(BUCKET);
  const relPath = backupPath.replace(`gs://${BUCKET}/`, "");
  try {
    const authFile = bucket.file(`${relPath}/auth/users.json`);
    const [exists] = await authFile.exists();
    if (exists) {
      authFileExists = true;
      const [contents] = await authFile.download();
      const authData = JSON.parse(contents.toString());
      authUserCount = Array.isArray(authData) ? authData.length : 0;
    } else {
      console.warn("Auth backup file not found (may be old backup format)");
    }
  } catch (authError) {
    console.warn("Auth verification failed (non-critical):", errText(authError));
    await writeErrorLog(db, {
      code: ERROR_CODES.BACKUP_AUTH_EXPORT_FAILED.code,
      message: `Smoke test Auth backup verification errored (non-fatal): ${errText(authError)}`,
      correlationId,
      context: { source: "functions/recoveryDrill", phase: "auth-verification" },
    });
  }

  // GUID: BACKUP_FUNCTIONS-023B-v03
  // [Intent] Storage backup prefix holds files (non-fatal; an empty prefix is benign).
  let storageFileCount = 0;
  let storageTotalBytes = 0;
  try {
    const [storageFiles] = await bucket.getFiles({ prefix: `${relPath}/storage/` });
    storageFileCount = storageFiles.length;
    for (const file of storageFiles) storageTotalBytes += Number(file.metadata.size) || 0;
  } catch (storageError) {
    console.warn("Storage verification failed (non-critical):", errText(storageError));
    await writeErrorLog(db, {
      code: ERROR_CODES.BACKUP_STORAGE_BACKUP_FAILED.code,
      message: `Smoke test Storage backup verification errored (non-fatal): ${errText(storageError)}`,
      correlationId,
      context: { source: "functions/recoveryDrill", phase: "storage-verification" },
    });
  }

  return {
    ok: true,
    error: null,
    verification: { heartbeatExists, usersHaveData, authFileExists, authUserCount, storageFileCount, storageTotalBytes },
  };
}

// GUID: BACKUP_FUNCTIONS-024-v06
// @FIX (v3.26.6, BUG-RECOVERY-DRILL-001): cleanup is a server-side Firestore bulk delete
//   (bulkDeleteDocuments long-running operation). It no longer depends on any function staying
//   alive: the 2026-11-29 client-side recursiveDelete was killed at 540 s with 38,635 docs left.
/**
 * startRecoveryCleanup — start the bulk delete of every document in the recovery project and record
 * its operation (and the attempt) in the claimed 'cleanup' state.
 * [Inbound Trigger] advanceRecoveryDrill and startRecoveryDrill, holding a won cleanup claim.
 * [Downstream Impact] A failed start records FAILED (PX-7006) and sets the claim's startAfter to the
 *          retry delay; the driver retries until MAX_CLEANUP_ATTEMPTS. An operation started after the
 *          state moved on is untracked: that is logged to error_logs, never only to the console.
 */
async function startRecoveryCleanup(db, claim) {
  const attempt = (Number(claim.cleanupAttempts) || 0) + 1;
  const admin = recoveryAdminClient();
  let op;
  try {
    [op] = await admin.bulkDeleteDocuments({
      name: admin.databasePath(RECOVERY_PROJECT, "(default)"),
      collectionIds: [], // all collection groups, all namespaces
    });
  } catch (err) {
    await closeAdminClient(admin);
    const retry = { ...claim, cleanupAttempts: attempt, startAfter: Timestamp.fromMillis(Date.now() + DRILL_LIMITS.CLEANUP_RETRY_DELAY_MS) };
    await casDrillState(db, claim, retry);
    await recordCleanupResult(db, claim, {
      ok: false,
      error: `could not start the bulk delete (attempt ${attempt} of ${DRILL_LIMITS.MAX_CLEANUP_ATTEMPTS}): ${errText(err)}`,
    });
    return { started: false, error: errText(err) };
  }
  await closeAdminClient(admin);
  // The delete is running from here on. Failing to record it is not a failed start: it is an
  // untracked operation (the claim's startAfter lets the driver start another, which is harmless).
  await recordDrillOperation(db, claim, {
    ...claim,
    operation: op.name,
    since: Timestamp.now(),
    awaitOperation: null,
    cleanupAttempts: attempt,
  }, "cleanup", { message: "RECOVERY_CLEANUP_STARTED", attempt });
  return { started: true, operation: op.name };
}

// GUID: BACKUP_FUNCTIONS-053-v01
/**
 * recordDrillOperation — record a just-started import or bulk delete in the drill state (CAS from the
 * claim). If the state has moved on, or the write itself fails, the operation is untracked: that goes
 * to error_logs (PX-7004 for an import, PX-7006 for a delete), never only to the console.
 */
async function recordDrillOperation(db, claim, next, phase, logFields) {
  let recorded = false;
  let why = "the drill state had moved on";
  try {
    recorded = await casDrillState(db, claim, next);
  } catch (err) {
    why = `recording it failed: ${errText(err)}`;
  }
  if (recorded) {
    console.log(JSON.stringify({ severity: "INFO", correlationId: claim.correlationId || null, trigger: claim.trigger || null, operation: next.operation, ...logFields }));
    return true;
  }
  const isImport = phase === "import";
  await writeErrorLog(db, {
    code: isImport ? ERROR_CODES.BACKUP_SMOKE_TEST_FAILED.code : ERROR_CODES.BACKUP_CLEANUP_FAILED.code,
    message: `Recovery ${isImport ? "import" : "bulk delete"} ${next.operation} started but is not tracked (${why})`,
    correlationId: claim.correlationId || generateCorrelationId(isImport ? "smoke" : "rcln"),
    context: { source: "functions/recoveryDrill", phase },
  });
  return false;
}

// GUID: BACKUP_FUNCTIONS-052-v01
// @FIX (v3.26.6, BUG-RECOVERY-DRILL-001): starts the import and returns; never waits on it.
/**
 * startRecoveryImport — start the import of the claimed drill's backup into the recovery project.
 * [Intent] Called with a won 'import' claim, after the project was proved empty.
 * [Downstream Impact] Records the import operation. If the request fails, the import may still have
 *          been accepted (a deadline after the server took it): the drill records FAILED and claims a
 *          cleanup that waits IMPORT_SETTLE before deleting, then checks the project is empty.
 */
async function startRecoveryImport(db, claim) {
  const EXPECTED_PATH_PREFIX = `gs://${BUCKET}/`;
  if (typeof claim.backupPath !== "string" || !claim.backupPath.startsWith(EXPECTED_PATH_PREFIX)) {
    const error = `Invalid backup path: expected prefix '${EXPECTED_PATH_PREFIX}', got '${String(claim.backupPath).substring(0, 60)}'`;
    if (await casDrillState(db, claim, idleDrill(claim, "invalid-backup-path"))) {
      await recordSmokeSafely(db, claim, { ok: false, error }, false);
    }
    return { started: false, error };
  }
  const admin = recoveryAdminClient();
  let op;
  try {
    [op] = await admin.importDocuments({
      name: admin.databasePath(RECOVERY_PROJECT, "(default)"),
      inputUriPrefix: `${claim.backupPath}/firestore`,
      collectionIds: [], // all collections
    });
  } catch (err) {
    await closeAdminClient(admin);
    const outcome = { ok: false, error: `could not start the import: ${errText(err)}` };
    const cleanup = cleanupClaim(claim, { verifyOutcome: outcome, delayMs: DRILL_LIMITS.IMPORT_SETTLE_MS, thenImport: false });
    if (await casDrillState(db, claim, cleanup)) await recordSmokeSafely(db, cleanup, outcome);
    return { started: false, error: outcome.error };
  }
  await closeAdminClient(admin);
  // Unrecorded, the claim goes stale after START_GRACE and is cleaned up after IMPORT_SETTLE.
  await recordDrillOperation(db, claim, { ...claim, operation: op.name }, "import", { message: "RECOVERY_IMPORT_STARTED" });
  return { started: true, operation: op.name };
}

// GUID: BACKUP_FUNCTIONS-038-v01
/**
 * checkDrillOperation — status of the import or bulk delete LRO as { done, error } or { checkError }.
 * cancelDrillOperation — best-effort cancel of a timed-out operation (cancel is asynchronous: the
 * operation reports done later, which is why the cleanup after an import timeout awaits it).
 */
async function checkDrillOperation(kind, name) {
  const admin = recoveryAdminClient();
  try {
    const op = kind === DRILL_PHASES.IMPORT
      ? await admin.checkImportDocumentsProgress(name)
      : await admin.checkBulkDeleteDocumentsProgress(name);
    return operationStatus(op);
  } catch (err) {
    return { checkError: errText(err) };
  } finally {
    await closeAdminClient(admin);
  }
}
async function cancelDrillOperation(name) {
  const admin = recoveryAdminClient();
  try {
    await admin.operationsClient.cancelOperation({ name });
  } catch (err) {
    console.warn(`Could not cancel ${name}: ${errText(err)}`);
  } finally {
    await closeAdminClient(admin);
  }
}

// GUID: BACKUP_FUNCTIONS-048-v01
/**
 * retryOrGiveUpCleanup — after a bulk delete failed, timed out, or left data behind: claim a retry
 * after CLEANUP_RETRY_DELAY, or, when the attempts are spent, go idle with FAILED (the next drill
 * start finds the data and empties the project before importing). Every attempt writes PX-7006.
 */
async function retryOrGiveUpCleanup(db, drill, reason, step) {
  const lost = { action: "lost-race", reason: `another invocation moved the drill on (${step.action})` };
  if (cleanupExhausted(drill)) {
    if (!(await casDrillState(db, drill, idleDrill(drill, "cleanup-failed")))) return lost;
    await recordUnfinishedDrill(db, drill); // never throws: owed results first
    await recordCleanupResult(db, drill, {
      ok: false,
      error: `${reason}; gave up after ${Number(drill.cleanupAttempts) || 0} bulk delete attempts, prix6-recovery-test may still hold imported data (the next drill empties it before importing)`,
    });
    return { action: "cleanup-gave-up", reason };
  }
  const claim = cleanupClaim(drill, { delayMs: DRILL_LIMITS.CLEANUP_RETRY_DELAY_MS });
  if (!(await casDrillState(db, drill, claim))) return lost;
  await recordCleanupResult(db, drill, {
    ok: false,
    error: `${reason}; retrying in ${Math.round(DRILL_LIMITS.CLEANUP_RETRY_DELAY_MS / 60000)} min (attempt ${(Number(drill.cleanupAttempts) || 0) + 1} of ${DRILL_LIMITS.MAX_CLEANUP_ATTEMPTS})`,
  });
  return step;
}

// GUID: BACKUP_FUNCTIONS-049-v01
/**
 * recordUnfinishedDrill — when a cleanup gives up: write the smoke result that is still owed (a
 * verified result never recorded, or FAILED for a pre-clean whose drill could not import).
 */
async function recordUnfinishedDrill(db, drill) {
  if (drill.verifyOutcome && drill.smokeRecorded !== true) {
    await recordSmokeSafely(db, drill, drill.verifyOutcome, false);
  } else if (drill.thenImport) {
    await recordSmokeSafely(db, drill, { ok: false, error: "the drill could not run: the recovery project could not be emptied before the import" }, false);
  }
}

// GUID: BACKUP_FUNCTIONS-039-v01
/**
 * advanceRecoveryDrill — take at most one step of the drill (see recovery-drill-state.js).
 * [Intent] Claim the transition first (compare-and-set), act second: only the invocation that wins
 *          the claim records results or starts the next operation.
 * [Inbound Trigger] cleanupRecoveryProject (every 10 min), manualSmokeTest (inline), and
 *          startRecoveryDrill before a new import.
 * [Downstream Impact] Writes backup_status/latest (drill state, smoke and cleanup results),
 *          backup_history, error_logs on failure; starts imports and bulk deletes in the recovery
 *          project only.
 * @returns {Promise<{action: string, reason: string}>}
 */
async function advanceRecoveryDrill(db) {
  const { drill } = await readDrillState(db);
  const phase = drillPhaseOf(drill);
  if (phase === DRILL_PHASES.IDLE) return { action: "none", reason: "idle" };

  let opStatus = null;
  if (drill.operation) opStatus = await checkDrillOperation(phase, drill.operation);
  else if (phase === DRILL_PHASES.CLEANUP && drill.awaitOperation) opStatus = await checkDrillOperation(DRILL_PHASES.IMPORT, drill.awaitOperation);
  const step = decideDrillStep(drill, opStatus, Date.now());
  const lost = { action: "lost-race", reason: `another invocation moved the drill on (${step.action})` };

  switch (step.action) {
    case "wait":
      if (opStatus && opStatus.checkError) console.warn(`Recovery drill status check failed: ${opStatus.checkError}`);
      return step;

    case "verify":
    case "import-failed": {
      // The import operation has finished (well or badly), so nothing is writing: delete straight away.
      let outcome;
      if (step.action === "verify") {
        try {
          outcome = await verifyRecoveryImport(db, drill);
        } catch (err) {
          // A read that errored (e.g. UNAVAILABLE) is not a failed backup: retry on the next run while
          // the import window lasts, then fail loudly. Nothing else is writing, so waiting is safe.
          const startedMs = drillToMs(drill.since);
          if (startedMs != null && Date.now() - startedMs <= DRILL_LIMITS.IMPORT_MAX_MS) {
            console.warn(JSON.stringify({ severity: "WARNING", message: "RECOVERY_VERIFY_RETRY", correlationId: drill.correlationId || null, error: errText(err) }));
            return { action: "wait", reason: `verification read failed, retrying: ${errText(err)}` };
          }
          outcome = { ok: false, error: `verification errored: ${errText(err)}` };
        }
      } else {
        outcome = { ok: false, error: step.reason };
      }
      const claim = cleanupClaim(drill, { verifyOutcome: outcome });
      if (!(await casDrillState(db, drill, claim))) return lost;
      const recorded = await recordSmokeSafely(db, claim, outcome);
      await startRecoveryCleanup(db, recorded);
      return step;
    }

    case "import-timeout": {
      // Cancel, then let the driver start the delete only once the import reports done.
      const outcome = { ok: false, error: step.reason };
      const claim = cleanupClaim(drill, { verifyOutcome: outcome, delayMs: 0, awaitOperation: drill.operation });
      if (!(await casDrillState(db, drill, claim))) return lost;
      await cancelDrillOperation(drill.operation);
      await recordSmokeSafely(db, claim, outcome);
      return step;
    }

    case "start-stale": {
      // An import may have been accepted without its operation being recorded: let it settle first.
      const outcome = { ok: false, error: step.reason };
      const claim = cleanupClaim(drill, { verifyOutcome: outcome, delayMs: DRILL_LIMITS.IMPORT_SETTLE_MS });
      if (!(await casDrillState(db, drill, claim))) return lost;
      await recordSmokeSafely(db, claim, outcome);
      return step;
    }

    case "cleanup-start-due": {
      // Moving startAfter makes a racing invocation that reads this claim wait instead of starting a
      // second delete; awaitOperation is done with (the import stopped, or the wait ran out).
      const claim = {
        ...drill,
        since: Timestamp.now(),
        startAfter: Timestamp.fromMillis(Date.now() + DRILL_LIMITS.START_GRACE_MS),
        awaitOperation: null,
      };
      if (!(await casDrillState(db, drill, claim))) return lost;
      let current = claim;
      if (drill.verifyOutcome && drill.smokeRecorded !== true) current = await recordSmokeSafely(db, claim, drill.verifyOutcome);
      await startRecoveryCleanup(db, current);
      return step;
    }

    case "cleanup-give-up": {
      if (!(await casDrillState(db, drill, idleDrill(drill, "cleanup-gave-up")))) return lost;
      await recordUnfinishedDrill(db, drill); // never throws: owed results first
      await recordCleanupResult(db, drill, {
        ok: false,
        error: `gave up after ${Number(drill.cleanupAttempts) || 0} bulk delete attempts; prix6-recovery-test may still hold imported data (the next drill empties it before importing)`,
      });
      return step;
    }

    case "cleanup-done": {
      // A finished bulk delete is not proof: documents written after it started survive it.
      let leftover = null;
      let checkError = null;
      try {
        leftover = await recoveryProjectCollections();
      } catch (err) {
        checkError = errText(err);
      }
      if (leftover && leftover.length === 0) {
        if (drill.thenImport) {
          const next = importClaim(drill);
          if (!(await casDrillState(db, drill, next))) return lost;
          await startRecoveryImport(db, next); // first: a failed status write must not stop the drill
          await recordCleanupResult(db, drill, { ok: true });
          return { action: "preclean-done", reason: "recovery project emptied; import started" };
        }
        if (!(await casDrillState(db, drill, idleDrill(drill, "complete")))) return lost;
        if (drill.verifyOutcome && drill.smokeRecorded !== true) await recordSmokeSafely(db, drill, drill.verifyOutcome, false);
        await recordCleanupResult(db, drill, { ok: true });
        return step;
      }
      const reason = leftover
        ? `bulk delete finished but ${leftover.length} collection(s) still hold data (${leftover.slice(0, 5).join(", ")})`
        : `could not check that the recovery project is empty: ${checkError}`;
      return retryOrGiveUpCleanup(db, drill, reason, step);
    }

    case "cleanup-failed":
    case "cleanup-timeout":
      if (step.action === "cleanup-timeout") await cancelDrillOperation(drill.operation);
      return retryOrGiveUpCleanup(db, drill, step.reason, step);

    case "reset-unknown":
    default: {
      if (!(await casDrillState(db, drill, idleDrill(drill, "reset")))) return lost;
      await writeErrorLog(db, {
        code: ERROR_CODES.BACKUP_SMOKE_TEST_FAILED.code,
        message: `Recovery drill state reset: ${step.reason}`,
        correlationId: drill.correlationId || generateCorrelationId("smoke"),
        context: { source: "functions/recoveryDrill", phase: String(phase).slice(0, 40) },
      });
      return step;
    }
  }
}

// GUID: BACKUP_FUNCTIONS-021-v04
// @FIX (v3.26.6, BUG-RECOVERY-DRILL-001): starts the import and returns; no longer waits on it.
/**
 * startRecoveryDrill — begin a drill: finish or fail the previous one first, make sure the recovery
 * project is empty, then import the latest backup into it.
 * [Intent] Refuses when the previous drill is still unfinished after one step: importing again while
 *          a cleanup is pending would copy production PII in again. A project that still holds data
 *          (an earlier cleanup gave up) is emptied first (pre-clean, thenImport) and the import starts
 *          when it is proved empty, so verification only ever sees this backup's data.
 * [Inbound Trigger] runRecoveryTest (scheduled), manualSmokeTest (admin).
 * [Downstream Impact] Refusals and failures are written by recordSmokeResult (status, history,
 *          error_logs), except a lost race and a manual run refused because a drill is in progress
 *          (that drill records its own result; the admin just gets the message). A scheduled run that
 *          finds last week's drill still unfinished IS recorded as FAILED: that drill is stuck.
 * @returns {Promise<{started: boolean, preclean?: boolean, operation?: string, error?: string}>}
 */
async function startRecoveryDrill(db, { trigger, correlationId }) {
  const refused = async (error, record = true) => {
    if (record) {
      await recordSmokeResult(db, { correlationId, trigger, drillStartedAt: Timestamp.now(), backupPath: null }, { ok: false, error });
    }
    return { started: false, error };
  };

  let { data, drill } = await readDrillState(db);
  if (drillPhaseOf(drill) !== DRILL_PHASES.IDLE) {
    await advanceRecoveryDrill(db);
    ({ data, drill } = await readDrillState(db));
    if (drillPhaseOf(drill) !== DRILL_PHASES.IDLE) {
      const sinceMs = drillToMs(drill.since);
      return refused(
        `previous restore drill still in phase '${String(drill.phase).slice(0, 40)}' since ` +
        `${sinceMs != null ? new Date(sinceMs).toISOString() : "an unknown time"}; not importing again until it finishes`,
        trigger !== "manual"
      );
    }
  }

  const backupPath = data.lastBackupPath;
  if (!backupPath) return refused("No backup path found in backup_status/latest");
  // @SECURITY_FIX (Wave 10): validate the path before it becomes a GCS import URI (SSRF-style guard).
  const EXPECTED_PATH_PREFIX = `gs://${BUCKET}/`;
  if (typeof backupPath !== "string" || !backupPath.startsWith(EXPECTED_PATH_PREFIX)) {
    return refused(`Invalid backup path: expected prefix '${EXPECTED_PATH_PREFIX}', got '${String(backupPath).substring(0, 60)}'`);
  }

  let leftover;
  try {
    leftover = await recoveryProjectCollections();
  } catch (err) {
    return refused(`could not check that the recovery project is empty before importing: ${errText(err)}`);
  }

  const meta = { drillStartedAt: Timestamp.now(), correlationId, trigger, backupPath };
  if (leftover.length > 0) {
    const claim = cleanupClaim(meta, { thenImport: true });
    if (!(await casDrillState(db, drill, claim))) {
      return { started: false, error: "another restore drill started at the same moment" };
    }
    await writeErrorLog(db, {
      code: ERROR_CODES.BACKUP_CLEANUP_FAILED.code,
      message: `prix6-recovery-test held data before the drill (${leftover.length} collection(s): ${leftover.slice(0, 5).join(", ")}); emptying it before the import`,
      correlationId,
      context: { source: "functions/recoveryDrill", phase: "pre-clean", trigger },
    });
    await startRecoveryCleanup(db, claim);
    return { started: true, preclean: true };
  }

  const claim = importClaim(meta);
  if (!(await casDrillState(db, drill, claim))) {
    console.warn(JSON.stringify({ severity: "WARNING", message: "RECOVERY_DRILL_START_LOST_RACE", correlationId, trigger }));
    return { started: false, error: "another restore drill started at the same moment" };
  }
  return startRecoveryImport(db, claim);
}

// ── runRecoveryTest ────────────────────────────────────────────
// GUID: BACKUP_FUNCTIONS-020-v04
/**
 * runRecoveryTest — Scheduled Cloud Function (2nd-gen, Cloud Run)
 *
 * [Intent] Every Sunday at 04:00 UTC (2 hours after the daily backup) start the restore drill:
 *          import the latest backup into the disposable recovery project (prix6-recovery-test).
 *          cleanupRecoveryProject verifies it and empties the project. Proves the backup is not
 *          just present but restorable.
 * [Inbound Trigger] Cloud Scheduler cron: "0 4 * * 0" (04:00 UTC Sundays).
 * [Downstream Impact] Starts an import (or a pre-clean) LRO in the recovery project; writes
 *          recoveryDrill state, or a FAILED smoke result (status, history, error_logs) when the drill
 *          cannot start. Returns in seconds (BUG-RECOVERY-DRILL-001: it used to wait on the import
 *          and hit 540 s).
 */
exports.runRecoveryTest = onSchedule(
  {
    schedule: "0 4 * * 0",
    timeZone: "UTC",
    region: REGION,
    timeoutSeconds: 540,
    // v3.26.6: no import wait and no delete in this function any more (2GiB was for the old
    // client-side delete, BUG-SMOKE-001).
    memory: "512MiB",
    retryCount: 0,
  },
  async () => {
    const db = getFirestore();
    const correlationId = generateCorrelationId("smoke");
    try {
      const res = await startRecoveryDrill(db, { trigger: "scheduled", correlationId });
      console.log(JSON.stringify({
        severity: res.started ? "INFO" : "WARNING",
        message: res.started ? (res.preclean ? "RECOVERY_DRILL_PRECLEAN_STARTED" : "RECOVERY_DRILL_STARTED") : "RECOVERY_DRILL_NOT_STARTED",
        correlationId,
        ...(res.started ? { operation: res.operation || null } : { error: res.error }),
      }));
    } catch (err) {
      // GUID: BACKUP_FUNCTIONS-026-v04
      // [Intent] An unexpected crash (Firestore unavailable, a bug) still lands as a FAILED smoke
      //          result in status, history and error_logs before the invocation is marked failed.
      try {
        await recordSmokeResult(
          db,
          { correlationId, trigger: "scheduled", drillStartedAt: Timestamp.now(), backupPath: null },
          { ok: false, error: `restore drill start crashed: ${errText(err)}` }
        );
      } catch (recordErr) {
        console.error(JSON.stringify({ severity: "ERROR", message: "RECOVERY_TEST_RECORD_FAILED", correlationId, error: errText(recordErr) }));
      }
      throw err;
    }
  }
);

// GUID: BACKUP_FUNCTIONS-033-v02
// @FIX (v3.26.6, BUG-RECOVERY-DRILL-001): now the drill driver, every 10 minutes, every day.
/**
 * cleanupRecoveryProject — every 10 minutes (idle runs read one document and return).
 *
 * [Intent] Move the restore drill on one step per run: verify a finished import and record the smoke
 *          result, start the server-side bulk delete, check the project is empty when it finishes and
 *          record the cleanup result, retry a failed cleanup, and fail any phase that outlives its
 *          limit (recovery-drill-state.js LIMITS). Runs every day so a manual drill, or a retry due
 *          after Sunday morning, is finished within minutes instead of waiting a week.
 * [Inbound Trigger] Cloud Scheduler cron "*\/10 * * * *". The export name is kept (renaming would
 *          delete and recreate the function and its scheduler job).
 * [Downstream Impact] See advanceRecoveryDrill. A crash writes error_logs (PX-7006) and rethrows; the
 *          state is untouched, so the next run retries the same step.
 */
exports.cleanupRecoveryProject = onSchedule(
  {
    schedule: "*/10 * * * *",
    timeZone: "UTC",
    region: REGION,
    timeoutSeconds: 540,
    memory: "512MiB",
    retryCount: 0,
  },
  async () => {
    const db = getFirestore();
    const correlationId = generateCorrelationId("rdrv");
    try {
      const step = await advanceRecoveryDrill(db);
      if (step.action !== "none") {
        console.log(JSON.stringify({ severity: "INFO", message: "RECOVERY_DRILL_STEP", correlationId, action: step.action, reason: step.reason }));
      }
    } catch (err) {
      console.error(JSON.stringify({ severity: "ERROR", message: "RECOVERY_DRILL_STEP_FAILED", correlationId, error: errText(err) }));
      await writeErrorLog(db, {
        code: ERROR_CODES.BACKUP_CLEANUP_FAILED.code,
        message: `Recovery drill step crashed: ${errText(err)}`,
        correlationId,
        context: { source: "functions/cleanupRecoveryProject", trigger: "scheduled" },
      });
      throw err;
    }
  }
);

// ── manualSmokeTest ──────────────────────────────────────────
// GUID: BACKUP_FUNCTIONS-040-v04
/**
 * manualSmokeTest — Callable Cloud Function (2nd-gen, Cloud Run)
 *
 * [Intent] On-demand restore drill, triggered by the admin dashboard "Run Now" button on the Smoke
 *          Test card. Starts the drill like runRecoveryTest, then drives it inline until it is idle
 *          again or MANUAL_DRIVE_MS has passed; the every-10-minute driver finishes anything left.
 *          A failing step inside the loop is retried, not reported as a failed drill.
 * [Inbound Trigger] Admin clicks "Run Now" on the Smoke Test card.
 * [Downstream Impact] Same writes as the scheduled drill. Returns the smoke result when it is known.
 *          The dashboard's callable timeout is 540 s, shorter than an import, so the card's live
 *          status (useDoc) is where the admin sees the result (UX-SMOKE-MANUAL-001).
 */
exports.manualSmokeTest = onCall(
  {
    region: REGION,
    timeoutSeconds: 1800,
    // v3.26.6: 2GiB was for the old client-side delete (BUG-SMOKE-001); the drill now only polls.
    memory: "512MiB",
  },
  async (request) => {
    if (!request.auth) {
      throw new HttpsError("unauthenticated", "You must be logged in.");
    }

    const db = getFirestore();
    const callerDoc = await db.collection("users").doc(request.auth.uid).get();

    if (!callerDoc.exists || callerDoc.data().isAdmin !== true) {
      throw new HttpsError("permission-denied", "Only admins can trigger smoke tests.");
    }

    const correlationId = generateCorrelationId("smoke");
    const errorCode = ERROR_CODES.BACKUP_SMOKE_TEST_FAILED.code;

    let res;
    try {
      res = await startRecoveryDrill(db, { trigger: "manual", correlationId });
    } catch (err) {
      try {
        await recordSmokeResult(
          db,
          { correlationId, trigger: "manual", drillStartedAt: Timestamp.now(), backupPath: null },
          { ok: false, error: `restore drill start crashed: ${errText(err)}` }
        );
      } catch (recordErr) {
        console.error(JSON.stringify({ severity: "ERROR", message: "MANUAL_SMOKE_TEST_RECORD_FAILED", correlationId, error: errText(recordErr) }));
      }
      return { success: false, error: errText(err), correlationId, errorCode };
    }
    if (!res.started) return { success: false, error: res.error, correlationId, errorCode };

    // Drive the drill inline. A failing step is logged and retried on the next pass (the state is
    // untouched by a crashed step), never turned into a FAILED result for a drill that may be fine.
    const deadline = Date.now() + MANUAL_DRIVE_MS;
    let result = null;
    let stepErrors = 0;
    while (Date.now() < deadline) {
      await sleep(MANUAL_POLL_MS);
      try {
        await advanceRecoveryDrill(db);
        const { data, drill } = await readDrillState(db);
        if (result === null && data.smokeTestCorrelationId === correlationId &&
            (data.lastSmokeTestStatus === "SUCCESS" || data.lastSmokeTestStatus === "FAILED")) {
          result = { ok: data.lastSmokeTestStatus === "SUCCESS", error: data.lastSmokeTestError || null };
        }
        if (drillPhaseOf(drill) === DRILL_PHASES.IDLE || !drill || drill.correlationId !== correlationId) break;
        stepErrors = 0;
      } catch (err) {
        stepErrors++;
        console.warn(JSON.stringify({ severity: "WARNING", message: "MANUAL_SMOKE_TEST_STEP_FAILED", correlationId, error: errText(err), stepErrors }));
        if (stepErrors >= MANUAL_MAX_STEP_ERRORS) break;
      }
    }

    if (result === null) {
      return {
        success: false,
        error: "The restore drill is still running; the scheduled driver finishes it within minutes and the result will appear on the Smoke Test card.",
        correlationId,
        errorCode,
      };
    }
    return result.ok ? { success: true, correlationId } : { success: false, error: result.error, correlationId, errorCode };
  }
);

// ── applyBackupRetention ──────────────────────────────────────
// GUID: BACKUP_FUNCTIONS-080-v02
// @BUGFIX HEALTH-ERRORS-001: failure paths now write registry-shaped error_logs entries
//   (PX-7009 BACKUP_RETENTION_FAILED) — both the fatal catch AND the partial case where
//   individual purges failed (status PARTIAL previously only reached the status doc + logs).
/**
 * applyBackupRetention — Scheduled Cloud Function (2nd-gen, Cloud Run)
 *
 * [Intent] Enforce the project's backup retention policy:
 *          - Last 7 days: keep every daily backup
 *          - Beyond 7 days: keep only Friday backups (UTC day-of-week 5)
 *            AND 1st-of-month backups (UTC day-of-month 1)
 *          - Everything else: purge (GCS folder + backup_history doc)
 *
 *          Compatible with the bucket's 7-day Object Retention Lock —
 *          the lock prevents deletion BEFORE 7 days, this job only
 *          targets objects already past that age.
 *
 * [Inbound Trigger] Cloud Scheduler cron: 03:30 UTC daily (90 minutes
 *          after dailyBackup at 02:00 UTC, leaving slack for slow runs).
 *
 * [Downstream Impact]
 *   - Reads backup_history Firestore collection (entries older than 7d).
 *   - Deletes GCS folders under gs://prix6-backups/{prefix}/ for purged backups.
 *   - Deletes the corresponding backup_history Firestore docs.
 *   - Emits BACKUP_RETENTION_HEARTBEAT structured log with kept/purged/error counts.
 *   - Idempotent: re-running finds no purgeable docs (already deleted).
 *   - Smoke-test history docs (type='smoke_test') do NOT have a GCS folder —
 *     the policy applies to them too but only the Firestore doc is deleted.
 *
 * @returns {Promise<void>}
 */
exports.applyBackupRetention = onSchedule(
  {
    schedule: "30 3 * * *",
    timeZone: "UTC",
    region: REGION,
    timeoutSeconds: 540,
    memory: "256MiB",
    retryCount: 0,
  },
  async () => {
    const db = getFirestore();
    const correlationId = generateCorrelationId("rtn");
    const now = new Date();
    const sevenDaysAgo = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);

    let kept = 0;
    let purged = 0;
    let errors = 0;
    let bytesPurged = 0;

    try {
      // GUID: BACKUP_FUNCTIONS-081-v01
      // [Intent] Pull every backup_history entry older than the 7-day floor.
      //          The floor is exclusive — entries at exactly 7d are still kept
      //          to give the 7-day Object Retention Lock comfortable headroom.
      // [Inbound Trigger] applyBackupRetention scheduled run.
      // [Downstream Impact] Iterating snap.docs and deciding keep/purge per entry.
      const snap = await db
        .collection(HISTORY_COLLECTION)
        .where("timestamp", "<", Timestamp.fromDate(sevenDaysAgo))
        .get();

      const storage = new Storage();
      const bucket = storage.bucket(BUCKET);

      for (const doc of snap.docs) {
        const data = doc.data();
        const ts = data.timestamp?._seconds ?? data.timestamp?.seconds;
        if (typeof ts !== "number") {
          errors++;
          console.error(
            `[retention ${correlationId}] skipping ${doc.id} — no usable timestamp`
          );
          continue;
        }
        const date = new Date(ts * 1000);
        const dayOfWeek = date.getUTCDay(); // 0=Sun … 5=Fri … 6=Sat
        const dayOfMonth = date.getUTCDate();
        const keep = dayOfWeek === 5 || dayOfMonth === 1;

        if (keep) {
          kept++;
          continue;
        }

        // GUID: BACKUP_FUNCTIONS-082-v01
        // [Intent] Purge a single old backup. Order: delete GCS folder first,
        //          then Firestore doc. If GCS deletion fails (e.g. retention
        //          lock not yet expired for some object), the Firestore doc is
        //          left alone and the next run will retry. If Firestore delete
        //          fails after GCS succeeds, we have an orphaned record — the
        //          next run will see no GCS folder and still attempt the Firestore
        //          delete (deleteFiles is a no-op on empty prefix).
        // [Inbound Trigger] Per-doc decision in the retention loop.
        // [Downstream Impact] Removes backup data permanently. Bucket size shrinks.
        //                     backup_history entry disappears from admin dashboard.
        try {
          const path = data.path || "";
          if (path.startsWith(`gs://${BUCKET}/`)) {
            const folder = path.replace(`gs://${BUCKET}/`, "");
            await bucket.deleteFiles({ prefix: `${folder}/` });
          }
          await doc.ref.delete();
          purged++;
          bytesPurged += data.sizeBytes || 0;
          console.log(
            `[retention ${correlationId}] purged ${doc.id} (${date.toISOString().slice(0, 10)}, ${data.sizeBytes || 0} bytes)`
          );
        } catch (err) {
          errors++;
          console.error(
            `[retention ${correlationId}] failed to purge ${doc.id}:`,
            err.message || String(err)
          );
        }
      }

      // Heartbeat log — same pattern as dailyBackup so the structured-log
      // metric pipeline can monitor that retention is running daily.
      console.log(
        JSON.stringify({
          severity: "INFO",
          message: "BACKUP_RETENTION_HEARTBEAT",
          correlationId,
          kept,
          purged,
          errors,
          bytesPurged,
          inspectedOlderThan: sevenDaysAgo.toISOString(),
          timestamp: now.toISOString(),
        })
      );

      // @ADDED (v3.1.5): Persist last-run summary to backup_status/latest so the
      //   admin dashboard can show retention status (3-state indicator: active /
      //   pending-deploy / stuck) and the next purge-due time without needing to
      //   query Cloud Logging from the client.
      await writeStatus(db, {
        lastRetentionRunTimestamp: Timestamp.now(),
        lastRetentionRunStatus: errors > 0 ? "PARTIAL" : "SUCCESS",
        lastRetentionRunKept: kept,
        lastRetentionRunPurged: purged,
        lastRetentionRunErrors: errors,
        lastRetentionRunBytesPurged: bytesPurged,
        retentionCorrelationId: correlationId,
      });

      // @BUGFIX HEALTH-ERRORS-001: a PARTIAL run (some purges failed) is a failure signal —
      // surface it in error_logs once per run, not only in the status doc. Clean runs
      // (errors === 0) must NOT write error_logs.
      if (errors > 0) {
        await writeErrorLog(db, {
          code: ERROR_CODES.BACKUP_RETENTION_FAILED.code,
          message: `applyBackupRetention PARTIAL: ${errors} purge failure(s) (kept=${kept}, purged=${purged})`,
          correlationId,
          context: { source: "functions/applyBackupRetention", kept, purged, errors, bytesPurged },
        });
      }
    } catch (err) {
      console.log(
        JSON.stringify({
          severity: "ERROR",
          message: "BACKUP_RETENTION_HEARTBEAT",
          correlationId,
          status: "FAILED",
          error: err.message || String(err),
          kept,
          purged,
          errors: errors + 1,
          timestamp: now.toISOString(),
        })
      );
      // @BUGFIX HEALTH-ERRORS-001: failure lands in error_logs — Aaron's rule / GR#17 amendment.
      await writeErrorLog(db, {
        code: ERROR_CODES.BACKUP_RETENTION_FAILED.code,
        message: `applyBackupRetention FAILED: ${err.message || String(err)}`,
        correlationId,
        context: { source: "functions/applyBackupRetention", kept, purged, errors },
      });
      throw err; // re-throw so Cloud Functions marks the invocation failed
    }
  }
);

// ── Session expiry ────────────────────────────────────────────
// GUID: SESSION_FUNCTIONS-000-v04
// @BUGFIX HEALTH-ERRORS-001: catch path now writes a registry-shaped error_logs entry
//   (PX-6006 LOGON_EXPIRY_FAILED) — previously the failure only reached Cloud Logging.
/**
 * expireStaleLogons — Scheduled Cloud Function (2nd-gen, Cloud Run)
 *
 * [Intent] Mark stale Active sessions as 'Session Expired' after 24 hours.
 *          Scans all user_logons documents with sessionStatus == 'Active' and
 *          logonTimestamp older than 24 hours, then batch-updates them.
 *
 * [Inbound Trigger] Cloud Scheduler cron: every 15 minutes.
 *
 * [Downstream Impact]
 *   - Updates user_logons documents from 'Active' to 'Session Expired'.
 *   - Profile page logon history will reflect expired status.
 *   - Handles sessions where the user closed the browser without logging out.
 */
exports.expireStaleLogons = onSchedule(
  {
    schedule: "*/15 * * * *",
    timeZone: "UTC",
    region: REGION,
    timeoutSeconds: 60,
    memory: "256MiB",
    retryCount: 0,
  },
  async () => {
    const db = getFirestore();
    const correlationId = generateCorrelationId("exp");

    try {
      const cutoff = Timestamp.fromDate(
        new Date(Date.now() - 24 * 60 * 60 * 1000)
      );

      const staleQuery = db
        .collection("user_logons")
        .where("sessionStatus", "==", "Active")
        .where("logonTimestamp", "<", cutoff);

      const snapshot = await staleQuery.get();

      if (snapshot.empty) {
        return;
      }

      // Batch update in groups of 500 (Firestore batch limit)
      const batchSize = 500;
      let processed = 0;

      for (let i = 0; i < snapshot.docs.length; i += batchSize) {
        const batch = db.batch();
        const chunk = snapshot.docs.slice(i, i + batchSize);

        for (const doc of chunk) {
          batch.update(doc.ref, {
            sessionStatus: "Session Expired",
            logoutTimestamp: Timestamp.now(),
          });
        }

        await batch.commit();
        processed += chunk.length;
      }

      console.log(
        JSON.stringify({
          severity: "INFO",
          message: "SESSION_EXPIRY_COMPLETE",
          correlationId,
          expiredCount: processed,
          timestamp: new Date().toISOString(),
        })
      );
    } catch (err) {
      console.error(
        JSON.stringify({
          severity: "ERROR",
          message: "SESSION_EXPIRY_FAILED",
          correlationId,
          error: err.message || String(err),
          timestamp: new Date().toISOString(),
        })
      );
      // @BUGFIX HEALTH-ERRORS-001: failure lands in error_logs — Aaron's rule / GR#17 amendment.
      await writeErrorLog(db, {
        code: ERROR_CODES.LOGON_EXPIRY_FAILED.code,
        message: `expireStaleLogons FAILED: ${err.message || String(err)}`,
        correlationId,
        context: { source: "functions/expireStaleLogons" },
      });
    }
  }
);

// ── Cleanup helpers ────────────────────────────────────────────

// GUID: BACKUP_FUNCTIONS-030-v05
// @REMOVED (v3.26.6, BUG-RECOVERY-DRILL-001): deleteAllCollections deleted. Its client-side
//   recursiveDelete ran inside the 540 s scheduled function and was killed at the cap on 2026-11-29
//   with 38,635 docs left in prix6-recovery-test (the catch never ran, so nothing was logged). The
//   recovery project is now emptied by a server-side bulk delete (startRecoveryCleanup).
//   Dead-code audit per GR#18: its only callers were cleanupRecoveryProject and manualSmokeTest.

// GUID: BACKUP_FUNCTIONS-031-v04
// @REMOVED (v3.12.2, BUG-SMOKE-001): deleteCollection deleted. Its limit(500).get() paging
//   downloaded FULL document contents per batch (~500MB on imported replay_chunks) and caused
//   the 2026-07-26 heap OOM that silently killed the smoke test. Sole caller
//   deleteAllCollections then used firestoreClient.recursiveDelete (itself removed in v3.26.6, see 030).
//   Dead-code audit per Golden Rule #18 — no other callers existed.

// ── Admin Hot Link Token Cleanup ───────────────────────────────

// GUID: ADMIN_HOTLINK_CLEANUP-001-v04
// @BUGFIX HEALTH-ERRORS-001: catch path now writes a registry-shaped error_logs entry
//   (PX-6007 ADMIN_TOKEN_CLEANUP_FAILED) before re-throwing.
/**
 * cleanupExpiredAdminTokens
 *
 * [Intent] Hourly cron job to delete expired admin challenge tokens from the
 *          admin_challenges collection. Provides defensive redundancy alongside
 *          Firestore TTL policy (Option C approach). Prevents token accumulation
 *          and ensures tokens older than 10 minutes are purged.
 * [Inbound Trigger] Cloud Scheduler cron: "0 * * * *" (every hour at minute 0).
 * [Downstream Impact] Deletes docs in admin_challenges where expiresAt < now.
 *                     Logs cleanup stats to structured logs for monitoring.
 *                     No user-facing impact — expired tokens are already invalid.
 *
 * Security: Runs server-side via Admin SDK (bypasses Firestore rules).
 * Rate: Hourly to balance cleanup frequency vs Cloud Function invocation costs.
 */
exports.cleanupExpiredAdminTokens = onSchedule(
  {
    schedule: "0 * * * *", // Every hour at minute 0
    timeZone: "UTC",
    region: REGION,
    memory: "256MiB",
    timeoutSeconds: 60,
  },
  async (event) => {
    const db = getFirestore();
    const correlationId = generateCorrelationId("cleanup");
    const now = Date.now();

    try {
      console.log(`[${correlationId}] Starting admin token cleanup...`);

      // Query for expired tokens
      const expiredTokensRef = db.collection("admin_challenges")
        .where("expiresAt", "<", now);

      const snapshot = await expiredTokensRef.get();

      if (snapshot.empty) {
        console.log(`[${correlationId}] No expired tokens found.`);
        return { deleted: 0, correlationId };
      }

      // Batch delete (max 500 per batch)
      const batch = db.batch();
      let count = 0;

      snapshot.docs.forEach((doc) => {
        batch.delete(doc.ref);
        count++;
      });

      await batch.commit();

      console.log({
        message: "ADMIN_TOKEN_CLEANUP",
        correlationId,
        deletedCount: count,
        timestamp: new Date().toISOString(),
        severity: "INFO",
      });

      return { deleted: count, correlationId };

    } catch (error) {
      console.error({
        message: "ADMIN_TOKEN_CLEANUP_FAILED",
        correlationId,
        error: error.message,
        timestamp: new Date().toISOString(),
        severity: "ERROR",
      });

      // @BUGFIX HEALTH-ERRORS-001: failure lands in error_logs — Aaron's rule / GR#17 amendment.
      await writeErrorLog(db, {
        code: ERROR_CODES.ADMIN_TOKEN_CLEANUP_FAILED.code,
        message: `cleanupExpiredAdminTokens FAILED: ${error.message || String(error)}`,
        correlationId,
        context: { source: "functions/cleanupExpiredAdminTokens" },
      });

      throw error;
    }
  }
);

// ── refreshHotNews ────────────────────────────────────────────
// GUID: BACKUP_FUNCTIONS-071-v02
// @BUGFIX HEALTH-ERRORS-001: failure paths (missing secret, HTTP error, network error) now
//   write registry-shaped error_logs entries — BUG-EMAIL-002 (dead email cron) was invisible
//   for weeks precisely because failures only reached Cloud Logging.
/**
 * processEmailQueue — Scheduled Cloud Function (2nd-gen, Cloud Run)
 *
 * [Intent] Every 15 minutes, POST to the Next.js cron route
 *          /api/cron/process-email-queue which drains the email_queue
 *          collection by sending pending emails via Microsoft Graph.
 *          All email logic lives in the app — this function is a thin HTTP trigger.
 *
 * [Inbound Trigger] Cloud Scheduler cron: every 15 minutes (0,15,30,45 * * * *) UTC.
 *
 * [Downstream Impact]
 *   - Calls /api/cron/process-email-queue which sends pending emails and
 *     updates email_queue docs (sent/failed) and email_daily_stats.
 *   - Failure is logged but does NOT throw (no retry — prevents email spam).
 *
 * Env vars required in Cloud Function config:
 *   CRON_SECRET — shared secret matching CRON_SECRET in App Hosting secrets
 *   APP_URL     — production URL, defaults to https://prix6.win
 */
exports.processEmailQueue = onSchedule(
  {
    schedule: "*/15 * * * *",
    timeZone: "UTC",
    region: REGION,
    timeoutSeconds: 120,
    memory: "256MiB",
    retryCount: 0,
    // @FIX (v3.7.2, BUG-EMAIL-002): the secrets binding was missing (unlike every other cron
    // function), so process.env.CRON_SECRET was always undefined and the function fail-safed
    // with PROCESS_EMAIL_QUEUE_MISSING_SECRET every 15 minutes — the email queue was never
    // drained by this function. The header comment always documented the requirement; the
    // config never fulfilled it.
    secrets: ["CRON_SECRET"],
  },
  async () => {
    const db = getFirestore();
    const correlationId = generateCorrelationId("eq");
    // Strip BOM (U+FEFF) — Secret Manager may prepend it on Windows-created secrets
    const secret = (process.env.CRON_SECRET || '').replace(/^\uFEFF/, '');
    const appUrl = process.env.APP_URL || "https://prix6.win";

    if (!secret) {
      console.error(JSON.stringify({
        severity: "ERROR",
        message: "PROCESS_EMAIL_QUEUE_MISSING_SECRET",
        correlationId,
        timestamp: new Date().toISOString(),
      }));
      // @BUGFIX HEALTH-ERRORS-001: config failure must land in error_logs (BUG-EMAIL-002 class).
      await writeErrorLog(db, {
        code: ERROR_CODES.CRON_SECRET_MISSING.code,
        message: "processEmailQueue: CRON_SECRET missing from function configuration",
        correlationId,
        context: { source: "functions/processEmailQueue" },
      });
      return;
    }

    try {
      const resp = await fetch(`${appUrl}/api/cron/process-email-queue`, {
        method: "POST",
        headers: {
          "Authorization": `Bearer ${secret}`,
          "Content-Type": "application/json",
        },
      });

      const body = await resp.json().catch(() => ({}));

      if (!resp.ok) {
        console.error(JSON.stringify({
          severity: "ERROR",
          message: "PROCESS_EMAIL_QUEUE_HTTP_ERROR",
          correlationId,
          status: resp.status,
          body,
          timestamp: new Date().toISOString(),
        }));
        // @BUGFIX HEALTH-ERRORS-001: HTTP failure lands in error_logs.
        await writeErrorLog(db, {
          code: ERROR_CODES.EMAIL_QUEUE_CRON_FAILED.code,
          message: `processEmailQueue: HTTP ${resp.status} from /api/cron/process-email-queue`,
          correlationId,
          context: { source: "functions/processEmailQueue", httpStatus: resp.status },
        });
        return;
      }

      console.log(JSON.stringify({
        severity: "INFO",
        message: "PROCESS_EMAIL_QUEUE_OK",
        correlationId,
        processed: body.processed ?? 0,
        summary: body.summary ?? {},
        hasMore: body.hasMore ?? false,
        timestamp: new Date().toISOString(),
      }));
    } catch (err) {
      console.error(JSON.stringify({
        severity: "ERROR",
        message: "PROCESS_EMAIL_QUEUE_FAILED",
        correlationId,
        error: err.message || String(err),
        timestamp: new Date().toISOString(),
      }));
      // @BUGFIX HEALTH-ERRORS-001: failure lands in error_logs — Aaron's rule / GR#17 amendment.
      await writeErrorLog(db, {
        code: ERROR_CODES.EMAIL_QUEUE_CRON_FAILED.code,
        message: `processEmailQueue FAILED: ${err.message || String(err)}`,
        correlationId,
        context: { source: "functions/processEmailQueue" },
      });
    }
  }
);

// GUID: BACKUP_FUNCTIONS-072-v02
// @BUGFIX HEALTH-ERRORS-001: failure paths (missing secret, HTTP error, network error) now
//   write registry-shaped error_logs entries (Aaron's rule / GR#17 amendment).
/**
 * syncSessionTimes — Scheduled Cloud Function (2nd-gen, Cloud Run)
 *
 * [Intent] Every day at 05:00 UTC, POST to the Next.js cron route
 *          /api/cron/sync-session-times which queries OpenF1 for upcoming
 *          session start/end times and writes accurate qualifying/sprint/race
 *          times to the race_schedule Firestore collection.
 *          Prevents the pit lane closing at the wrong time due to stale estimates
 *          in the static data.ts schedule (root cause of Chinese GP incident 2026-03-13).
 *
 * [Inbound Trigger] Cloud Scheduler cron: "0 5 * * *" (05:00 UTC daily).
 *
 * [Downstream Impact]
 *   - Updates race_schedule docs (qualifyingTime, sprintTime, raceTime, raceEndTime).
 *   - deadline enforcement in /api/submit-prediction reads from race_schedule via cache.
 *   - scoring cutoff in /api/calculate-scores reads qualifyingTime for the race.
 *   - Failure is logged but does NOT throw (no retry — prevents OpenF1 hammering).
 *
 * Env vars required in Cloud Function config:
 *   CRON_SECRET — shared secret matching CRON_SECRET in App Hosting secrets
 *   APP_URL     — production URL, defaults to https://prix6.win
 */
exports.syncSessionTimes = onSchedule(
  {
    schedule: "0 5 * * *",
    timeZone: "UTC",
    region: REGION,
    timeoutSeconds: 60,
    memory: "256MiB",
    retryCount: 0,
    secrets: ["CRON_SECRET"],
  },
  async () => {
    const db = getFirestore();
    const correlationId = generateCorrelationId("sst");
    // Strip BOM (U+FEFF) — Secret Manager may prepend it on Windows-created secrets
    const secret = (process.env.CRON_SECRET || '').replace(/^\uFEFF/, '');
    const appUrl = process.env.APP_URL || "https://prix6.win";

    if (!secret) {
      console.error(JSON.stringify({
        severity: "ERROR",
        message: "SYNC_SESSION_TIMES_MISSING_SECRET",
        correlationId,
        timestamp: new Date().toISOString(),
      }));
      // @BUGFIX HEALTH-ERRORS-001: config failure must land in error_logs.
      await writeErrorLog(db, {
        code: ERROR_CODES.CRON_SECRET_MISSING.code,
        message: "syncSessionTimes: CRON_SECRET missing from function configuration",
        correlationId,
        context: { source: "functions/syncSessionTimes" },
      });
      return;
    }

    try {
      const resp = await fetch(`${appUrl}/api/cron/sync-session-times`, {
        method: "POST",
        headers: {
          "Authorization": `Bearer ${secret}`,
          "Content-Type": "application/json",
        },
      });

      const body = await resp.json().catch(() => ({}));

      if (!resp.ok) {
        console.error(JSON.stringify({
          severity: "ERROR",
          message: "SYNC_SESSION_TIMES_HTTP_ERROR",
          correlationId,
          status: resp.status,
          body,
          timestamp: new Date().toISOString(),
        }));
        // @BUGFIX HEALTH-ERRORS-001: HTTP failure lands in error_logs — a stale race_schedule
        // silently reopens the Chinese-GP-class wrong-deadline hole.
        await writeErrorLog(db, {
          code: ERROR_CODES.SESSION_TIMES_SYNC_FAILED.code,
          message: `syncSessionTimes: HTTP ${resp.status} from /api/cron/sync-session-times`,
          correlationId,
          context: { source: "functions/syncSessionTimes", httpStatus: resp.status },
        });
        return;
      }

      console.log(JSON.stringify({
        severity: "INFO",
        message: "SYNC_SESSION_TIMES_OK",
        correlationId,
        updated: body.updated ?? 0,
        races: body.races ?? {},
        timestamp: new Date().toISOString(),
      }));
    } catch (err) {
      // Log but don't rethrow — prevents Cloud Functions retries from hammering OpenF1
      console.error(JSON.stringify({
        severity: "ERROR",
        message: "SYNC_SESSION_TIMES_FAILED",
        correlationId,
        error: err.message || String(err),
        timestamp: new Date().toISOString(),
      }));
      // @BUGFIX HEALTH-ERRORS-001: failure lands in error_logs — Aaron's rule / GR#17 amendment.
      await writeErrorLog(db, {
        code: ERROR_CODES.SESSION_TIMES_SYNC_FAILED.code,
        message: `syncSessionTimes FAILED: ${err.message || String(err)}`,
        correlationId,
        context: { source: "functions/syncSessionTimes" },
      });
    }
  }
);

// GUID: BACKUP_FUNCTIONS-070-v03
/**
 * refreshHotNews — Scheduled Cloud Function (2nd-gen, Cloud Run)
 *
 * [Intent] Every hour at the top of the hour, POST to the Next.js cron route
 *          /api/cron/refresh-hot-news which triggers AI generation of the hot
 *          news bulletin using live weather data (Open-Meteo + OpenF1).
 *          All AI logic lives in the app — this function is a thin HTTP trigger.
 *
 * @BUGFIX PUBCHAT-04: the hourly chain used to fail silently (Cloud Logging only). It now
 *   writes a heartbeat/status doc app-settings/hotNewsRefreshStatus on EVERY run — success,
 *   skip, and failure (with correlationId + error text) — the GR#17 freshness pattern, plus
 *   an error_logs entry on failure (HEALTH-ERRORS-001).
 * @BUGFIX PUBCHAT-06: previously ran hourly year-round. Now gated by the same
 *   inSeason/isRaceWeek logic publishHotNewsToWhatsApp uses (shared buildSeasonAndBanner
 *   helper, BACKUP_FUNCTIONS-083). Off-season / non-race-week runs skip AI generation but
 *   STILL write the heartbeat with state 'skipped-offseason' so freshness monitoring stays
 *   truthful.
 *
 * [Inbound Trigger] Cloud Scheduler cron: "0 * * * *" (top of every hour, UTC).
 *
 * [Downstream Impact]
 *   - Calls /api/cron/refresh-hot-news which writes to app-settings/hot-news.
 *   - Writes app-settings/hotNewsRefreshStatus every run (states: ok | skipped-offseason | error).
 *   - Dashboard HotNewsFeed component reads app-settings/hot-news on next page load.
 *   - Failure is logged + error_logs entry but does NOT throw (no retry — prevents billing spikes).
 *
 * Env vars required in Cloud Function config:
 *   CRON_SECRET — shared secret matching CRON_SECRET in App Hosting secrets
 *   APP_URL     — production URL, defaults to https://prix6.win
 */
exports.refreshHotNews = onSchedule(
  {
    schedule: "0 * * * *",
    timeZone: "UTC",
    region: REGION,
    timeoutSeconds: 60,
    memory: "256MiB",
    retryCount: 0,
    secrets: ["CRON_SECRET"],
  },
  async () => {
    const db = getFirestore();
    const correlationId = generateCorrelationId("news");
    // Strip BOM (U+FEFF) — Secret Manager may prepend it on Windows-created secrets
    const secret = (process.env.CRON_SECRET || '').replace(/^\uFEFF/, '');
    const appUrl = process.env.APP_URL || "https://prix6.win";

    // Heartbeat writer (@BUGFIX PUBCHAT-04) — best-effort merge on EVERY exit path so
    // freshness monitoring can detect a dead chain instead of a silent one.
    const writeRefreshStatus = async (state, detail, extra = {}) => {
      await db.collection("app-settings").doc("hotNewsRefreshStatus").set(
        { lastRunAt: Timestamp.now(), state, detail: detail || null, correlationId, ...extra },
        { merge: true }
      ).catch((e) => console.error("hotNewsRefreshStatus write failed (non-fatal):", e.message));
    };

    if (!secret) {
      console.error(JSON.stringify({
        severity: "ERROR",
        message: "REFRESH_HOT_NEWS_MISSING_SECRET",
        correlationId,
        timestamp: new Date().toISOString(),
      }));
      await writeRefreshStatus("error", "CRON_SECRET missing from function configuration");
      // @BUGFIX HEALTH-ERRORS-001: config failure is a failure — surface it in error_logs.
      await writeErrorLog(db, {
        code: ERROR_CODES.CRON_SECRET_MISSING.code,
        message: "refreshHotNews: CRON_SECRET missing from function configuration",
        correlationId,
        context: { source: "functions/refreshHotNews" },
      });
      return;
    }

    try {
      // @BUGFIX PUBCHAT-06: skip AI generation outside the season / off race weeks — but still
      // heartbeat so the status doc never goes stale-silent.
      const { inSeason, isRaceWeek } = await buildSeasonAndBanner(db);
      if (!inSeason || !isRaceWeek) {
        const reason = !inSeason ? "Out of season" : "Not a race week";
        await writeRefreshStatus("skipped-offseason", `${reason} — hot news generation skipped`);
        console.log(JSON.stringify({
          severity: "INFO",
          message: "REFRESH_HOT_NEWS_SKIPPED_OFFSEASON",
          correlationId,
          reason,
          timestamp: new Date().toISOString(),
        }));
        return;
      }

      const resp = await fetch(`${appUrl}/api/cron/refresh-hot-news`, {
        method: "POST",
        headers: {
          "Authorization": `Bearer ${secret}`,
          "Content-Type": "application/json",
        },
      });

      const body = await resp.json().catch(() => ({}));

      if (!resp.ok) {
        console.error(JSON.stringify({
          severity: "ERROR",
          message: "REFRESH_HOT_NEWS_HTTP_ERROR",
          correlationId,
          status: resp.status,
          body,
          timestamp: new Date().toISOString(),
        }));
        await writeRefreshStatus("error", `HTTP ${resp.status} from /api/cron/refresh-hot-news`, { httpStatus: resp.status });
        // @BUGFIX HEALTH-ERRORS-001 (PUBCHAT-04): HTTP failure lands in error_logs too.
        await writeErrorLog(db, {
          code: ERROR_CODES.HOT_NEWS_REFRESH_FAILED.code,
          message: `refreshHotNews: HTTP ${resp.status} from /api/cron/refresh-hot-news`,
          correlationId,
          context: { source: "functions/refreshHotNews", httpStatus: resp.status },
        });
        return;
      }

      await writeRefreshStatus("ok", null, { refreshCount: body.refreshCount ?? null });
      console.log(JSON.stringify({
        severity: "INFO",
        message: "REFRESH_HOT_NEWS_OK",
        correlationId,
        refreshCount: body.refreshCount ?? null,
        timestamp: new Date().toISOString(),
      }));
    } catch (err) {
      // Log but don't rethrow — prevents Cloud Functions retries from hammering the AI endpoint
      console.error(JSON.stringify({
        severity: "ERROR",
        message: "REFRESH_HOT_NEWS_FAILED",
        correlationId,
        error: err.message || String(err),
        timestamp: new Date().toISOString(),
      }));
      await writeRefreshStatus("error", err.message || String(err));
      // @BUGFIX HEALTH-ERRORS-001 (PUBCHAT-04): failure lands in error_logs — Aaron's rule.
      await writeErrorLog(db, {
        code: ERROR_CODES.HOT_NEWS_REFRESH_FAILED.code,
        message: `refreshHotNews FAILED: ${err.message || String(err)}`,
        correlationId,
        context: { source: "functions/refreshHotNews" },
      });
    }
  }
);

// ── ingestReplaySession ────────────────────────────────────────
// GUID: CLOUD_FUNCTIONS-INGEST-001-v02
// @BUGFIX HEALTH-ERRORS-001: catch path now writes a registry-shaped error_logs entry
//   (PX-3313 PIT_WALL_REPLAY_INGEST_FAILED) alongside the replay_sessions failure status.
/**
 * ingestReplaySession — Callable Cloud Function (2nd-gen, Cloud Run)
 *
 * [Intent] Ingest a full F1 race replay from OpenF1 into Firestore chunks,
 *          replacing the local script `scripts/_ingest-replay-local.js`.
 *          Fetches all 9 OpenF1 endpoints, builds time-aligned frames, and
 *          writes them as chunked Firestore documents for client-side replay.
 *
 * [Inbound Trigger] Client-side callable invocation (any authenticated user).
 *
 * [Downstream Impact]
 *   - Firestore: replay_sessions/{sessionKey} — status tracking
 *   - Firestore: replay_chunks/{sessionKey}_{NNNN} — frame data
 *   - Firestore: replay_meta/{sessionKey} — session metadata + drivers
 */

// ── Helpers (module-level) for ingestReplaySession ─────────────

const OPENF1_BASE = 'https://api.openf1.org/v1';
const INGEST_CHUNK_MINUTES = 10;
const FRAMES_PER_CHUNK = 100;
const FRAME_GROUPING_MS = 250;
const REPLAY_CACHE_VERSION = 2;

const INGEST_ENDPOINT_LABELS = {
  location: 'GPS locations',
  position: 'Race positions',
  car_data: 'Throttle/brake/speed',
  intervals: 'Gap/interval data',
  laps: 'Lap times & sectors',
  stints: 'Tyre stints',
  pit: 'Pit stop data',
  team_radio: 'Team radio messages',
  race_control: 'FIA race control',
  building: 'Building frames',
  writing: 'Writing to Firestore',
};

async function fetchOpenF1(endpoint, sessionKey, extra = '', attempt = 1) {
  const url = `${OPENF1_BASE}/${endpoint}?session_key=${sessionKey}${extra}`;
  const data = await fetch(url, { headers: { Accept: 'application/json' } }).then(r => r.json());
  if (!Array.isArray(data)) {
    if (data?.detail?.includes?.('No results')) return [];
    if ((data?.detail?.includes?.('Rate limit') || data?.error?.includes?.('Too Many')) && attempt <= 5) {
      await new Promise(r => setTimeout(r, attempt * 5000));
      return fetchOpenF1(endpoint, sessionKey, extra, attempt + 1);
    }
    throw new Error(`Bad response from /${endpoint}: ${JSON.stringify(data).slice(0, 200)}`);
  }
  return data;
}

function buildTimeLookup(records, driverField, dateField, valueFn) {
  const byDriver = new Map();
  for (const r of records) {
    const dn = r[driverField]; if (dn == null) continue;
    const ts = new Date(r[dateField]).getTime(); if (isNaN(ts)) continue;
    const list = byDriver.get(dn) ?? [];
    list.push({ ts, val: valueFn(r) });
    byDriver.set(dn, list);
  }
  for (const [, list] of byDriver) list.sort((a, b) => a.ts - b.ts);
  return function(dn, ms) {
    const list = byDriver.get(dn);
    if (!list || !list.length) return null;
    let lo = 0, hi = list.length - 1, result = list[0].val;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (list[mid].ts <= ms) { result = list[mid].val; lo = mid + 1; } else hi = mid - 1;
    }
    return result;
  };
}

function buildPitCountLookup(pits) {
  const byDriver = new Map();
  for (const r of pits) {
    if (!r.driver_number || !r.date) continue;
    const list = byDriver.get(r.driver_number) ?? [];
    list.push(new Date(r.date).getTime());
    byDriver.set(r.driver_number, list);
  }
  for (const [, l] of byDriver) l.sort((a, b) => a - b);
  return (dn, ms) => {
    const l = byDriver.get(dn);
    if (!l) return 0;
    let c = 0;
    for (const t of l) { if (t <= ms) c++; else break; }
    return c;
  };
}

function buildStintLookup(stints) {
  const byDriver = new Map();
  for (const r of stints) {
    if (!r.driver_number) continue;
    const list = byDriver.get(r.driver_number) ?? [];
    list.push({
      lapStart: r.lap_start ?? 1,
      lapEnd: r.lap_end ?? 999,
      compound: r.compound ?? 'UNKNOWN',
      tyreAgeAtStart: r.tyre_age_at_start ?? 0,
    });
    byDriver.set(r.driver_number, list);
  }
  for (const [, l] of byDriver) l.sort((a, b) => a.lapStart - b.lapStart);
  return (dn, lap) => {
    const l = byDriver.get(dn);
    if (!l) return { compound: 'UNKNOWN', tyreLapAge: 0 };
    for (const s of l) {
      if (lap >= s.lapStart && lap <= s.lapEnd) {
        return { compound: s.compound, tyreLapAge: s.tyreAgeAtStart + (lap - s.lapStart) };
      }
    }
    const last = l[l.length - 1];
    return { compound: last.compound, tyreLapAge: last.tyreAgeAtStart };
  };
}

// ── The callable function ──────────────────────────────────────

exports.ingestReplaySession = onCall(
  {
    region: REGION,
    timeoutSeconds: 540,
    memory: "1GiB",
    retryCount: 0,
  },
  async (request) => {
    // @SECURITY_FIX (cyber.md M-5): previously any AUTHENTICATED user could invoke this. Each call
    // fetches 9 OpenF1 endpoints and writes chunked docs (1GiB/540s function), so a user iterating
    // distinct sessionKeys could drive Firestore write-cost + compute spend (denial-of-wallet). Gate
    // to admins only — this is an admin/pre-race tool, mirroring manualBackup / manualSmokeTest.
    if (!request.auth) {
      throw new HttpsError("unauthenticated", "Authentication required to ingest replay sessions.");
    }

    const sessionKey = Number(request.data?.sessionKey);
    if (!sessionKey || sessionKey <= 0 || !Number.isFinite(sessionKey)) {
      throw new HttpsError("invalid-argument", "sessionKey must be a positive number.");
    }

    const db = getFirestore();

    const callerDoc = await db.collection("users").doc(request.auth.uid).get();
    if (!callerDoc.exists || callerDoc.data().isAdmin !== true) {
      throw new HttpsError("permission-denied", "Only admins can ingest replay sessions.");
    }
    const sessionDocRef = db.collection('replay_sessions').doc(String(sessionKey));

    // ── Claim ingest lock via transaction ──
    const lockResult = await db.runTransaction(async (tx) => {
      const snap = await tx.get(sessionDocRef);
      if (snap.exists) {
        const status = snap.data()?.firestoreStatus;
        if (status === 'ingesting') return { locked: true, reason: 'Ingest already in progress.' };
        if (status === 'complete') return { locked: true, reason: 'Session already ingested.' };
      }
      tx.set(sessionDocRef, {
        sessionKey,
        firestoreStatus: 'ingesting',
        firestoreError: null,
        firestoreIngestStartedAt: Timestamp.now(),
      }, { merge: true });
      return { locked: false };
    });

    if (lockResult.locked) {
      return { success: false, message: lockResult.reason };
    }

    // ── Progress ping helper ──
    async function ping(endpoint, count) {
      await sessionDocRef.set({
        firestoreIngestCurrentEndpoint: endpoint,
        firestoreIngestCurrentLabel: INGEST_ENDPOINT_LABELS[endpoint] || endpoint,
        firestoreIngestRecordCount: count ?? null,
        firestoreIngestUpdatedAt: Timestamp.now(),
      }, { merge: true }).catch(() => {});
    }

    // ── Chunked fetch for large endpoints ──
    async function fetchChunked(endpoint, sessionKeyVal, dateStart, dateEnd) {
      const start = new Date(dateStart);
      const end = new Date(dateEnd);
      const all = [];
      let cursor = new Date(start);
      while (cursor < end) {
        const next = new Date(cursor.getTime() + INGEST_CHUNK_MINUTES * 60000);
        const from = cursor.toISOString().replace('.000Z', '').replace('Z', '');
        const to = next.toISOString().replace('.000Z', '').replace('Z', '');
        const chunk = await fetchOpenF1(endpoint, sessionKeyVal,
          `&date%3E=${encodeURIComponent(from)}&date%3C=${encodeURIComponent(to)}`);
        all.push(...chunk);
        await ping(endpoint, all.length);
        cursor = next;
        await new Promise(r => setTimeout(r, 2000));
      }
      return all;
    }

    try {
      // 1. Fetch session meta
      await ping('location', 0);
      const sessions = await fetchOpenF1('sessions', sessionKey);
      const meta = sessions[0];
      if (!meta) throw new Error(`No session found for session_key ${sessionKey}`);
      const dateStart = meta.date_start;
      const dateEnd = meta.date_end;
      const sessionStartMs = new Date(dateStart).getTime();

      // 2. Fetch drivers
      const rawDrivers = await fetchOpenF1('drivers', sessionKey);
      const drivers = rawDrivers.map(d => ({
        driverNumber: d.driver_number,
        driverCode: d.name_acronym ?? '',
        fullName: d.full_name ?? '',
        teamName: d.team_name ?? '',
        teamColour: d.team_colour ? `#${d.team_colour}` : '#888',
      }));

      // 3. Fetch all endpoints with progress pings
      await ping('location', 0);
      const rawLocation = await fetchChunked('location', sessionKey, dateStart, dateEnd);

      await ping('position', 0);
      const rawPosition = await fetchOpenF1('position', sessionKey);
      await new Promise(r => setTimeout(r, 1000));

      await ping('car_data', 0);
      const rawCarData = await fetchChunked('car_data', sessionKey, dateStart, dateEnd);

      await ping('intervals', 0);
      const rawIntervals = await fetchOpenF1('intervals', sessionKey);
      await new Promise(r => setTimeout(r, 1000));

      await ping('laps', 0);
      const rawLaps = await fetchOpenF1('laps', sessionKey);
      await new Promise(r => setTimeout(r, 1000));

      await ping('stints', 0);
      const rawStints = await fetchOpenF1('stints', sessionKey);

      await ping('pit', 0);
      const rawPits = await fetchOpenF1('pit', sessionKey);

      await ping('team_radio', 0);
      const rawRadio = await fetchOpenF1('team_radio', sessionKey);

      await ping('race_control', 0);
      const rawRC = await fetchOpenF1('race_control', sessionKey);

      // 4. Build lookups
      await ping('building', 0);

      const getCarData = buildTimeLookup(rawCarData, 'driver_number', 'date', r => ({
        speed: r.speed ?? null, throttle: r.throttle ?? null,
        brake: r.brake ?? null, gear: r.n_gear ?? null, drs: r.drs ?? null,
      }));
      const getInterval = buildTimeLookup(rawIntervals, 'driver_number', 'date', r => ({
        gapToLeader: r.gap_to_leader != null ? String(r.gap_to_leader) : null,
        intervalToAhead: r.interval != null ? String(r.interval) : null,
      }));
      const getLap = buildTimeLookup(rawLaps, 'driver_number', 'date_start', r => ({
        lastLapTime: r.lap_duration ?? null, currentLap: r.lap_number ?? null,
        s1: r.duration_sector_1 ?? null, s2: r.duration_sector_2 ?? null,
        s3: r.duration_sector_3 ?? null,
      }));
      const getPosition = buildTimeLookup(rawPosition, 'driver_number', 'date', r => r.position);
      const getPitCount = buildPitCountLookup(rawPits);
      const getStint = buildStintLookup(rawStints);

      // 5. Build frames
      const valid = rawLocation
        .filter(r => r.x != null && r.y != null && r.date)
        .sort((a, b) => a.date.localeCompare(b.date));

      const frames = [];
      let i = 0;
      let radioIdx = 0;
      let rcIdx = 0;

      const radioSorted = rawRadio
        .filter(r => r.driver_number && r.date)
        .map(r => ({
          ts: new Date(r.date).getTime(),
          driverNumber: r.driver_number,
          message: r.recording_url ?? '(radio)',
          utcTimestamp: r.date,
        }))
        .sort((a, b) => a.ts - b.ts);

      const rcSorted = rawRC
        .filter(r => r.date && r.message)
        .map(r => ({
          ts: new Date(r.date).getTime(),
          date: r.date,
          lapNumber: r.lap_number ?? null,
          category: r.category ?? 'Other',
          flag: r.flag ?? null,
          message: r.message,
          scope: r.scope ?? null,
          sector: r.sector ?? null,
        }))
        .sort((a, b) => a.ts - b.ts);

      while (i < valid.length) {
        const anchor = valid[i];
        const anchorMs = new Date(anchor.date).getTime();
        const positions = [];
        const seen = new Set();

        while (i < valid.length) {
          const posMs = new Date(valid[i].date).getTime();
          if (posMs - anchorMs > FRAME_GROUPING_MS) break;
          const dn = valid[i].driver_number;
          if (seen.has(dn)) { i++; continue; }
          seen.add(dn);
          const frameMs = posMs;
          const car = getCarData(dn, frameMs);
          const intv = getInterval(dn, frameMs);
          const lap = getLap(dn, frameMs);
          const racePos = getPosition(dn, frameMs) ?? 99;
          const pitCount = getPitCount(dn, frameMs);
          const lapNum = lap?.currentLap ?? 0;
          const stint = getStint(dn, lapNum);

          positions.push({
            driverNumber: dn,
            x: valid[i].x,
            y: valid[i].y,
            position: racePos,
            speed: car?.speed ?? null,
            throttle: car?.throttle ?? null,
            brake: car?.brake ?? null,
            gear: car?.gear ?? null,
            drs: car?.drs ?? null,
            gapToLeader: intv?.gapToLeader ?? null,
            intervalToAhead: intv?.intervalToAhead ?? null,
            lastLapTime: lap?.lastLapTime ?? null,
            bestLapTime: null,
            currentLap: lap?.currentLap ?? null,
            s1: lap?.s1 ?? null,
            s2: lap?.s2 ?? null,
            s3: lap?.s3 ?? null,
            tyreCompound: stint.compound,
            tyreLapAge: stint.tyreLapAge,
            pitStopCount: pitCount,
            inPit: car?.speed != null && car.speed < 5 && pitCount > 0 && lapNum > 0,
          });
          i++;
        }

        if (!positions.length) continue;

        const frame = {
          virtualTimeMs: anchorMs - sessionStartMs,
          wallTimeMs: anchorMs,
          positions,
        };

        // Radio messages for this frame window
        const fRadio = [];
        while (radioIdx < radioSorted.length && radioSorted[radioIdx].ts <= anchorMs + 125) {
          const r = radioSorted[radioIdx];
          if (r.ts >= anchorMs - 125) {
            fRadio.push({ driverNumber: r.driverNumber, message: r.message, utcTimestamp: r.utcTimestamp });
          }
          radioIdx++;
        }
        if (fRadio.length) frame.radioMessages = fRadio;

        // Race control messages for this frame window
        const fRC = [];
        while (rcIdx < rcSorted.length && rcSorted[rcIdx].ts <= anchorMs + 125) {
          const r = rcSorted[rcIdx];
          if (r.ts >= anchorMs - 125) {
            fRC.push({
              date: r.date, lapNumber: r.lapNumber, category: r.category,
              flag: r.flag, message: r.message, scope: r.scope, sector: r.sector,
            });
          }
          rcIdx++;
        }
        if (fRC.length) frame.raceControlMessages = fRC;

        frames.push(frame);
      }

      // Best lap post-pass
      const bestLaps = new Map();
      for (const f of frames) {
        for (const p of f.positions) {
          if (p.lastLapTime > 0) {
            const c = bestLaps.get(p.driverNumber) ?? Infinity;
            if (p.lastLapTime < c) bestLaps.set(p.driverNumber, p.lastLapTime);
          }
        }
      }
      for (const f of frames) {
        for (const p of f.positions) {
          p.bestLapTime = bestLaps.get(p.driverNumber) ?? null;
        }
      }

      const durationMs = frames.length > 0 ? frames[frames.length - 1].virtualTimeMs : 0;

      // 6. Write chunks to Firestore
      await ping('writing', frames.length);
      let chunkIndex = 0;
      let chunkFrames = [];

      for (const frame of frames) {
        chunkFrames.push(frame);
        if (chunkFrames.length >= FRAMES_PER_CHUNK) {
          const docId = `${sessionKey}_${String(chunkIndex).padStart(4, '0')}`;
          await db.collection('replay_chunks').doc(docId).set({
            sessionKey,
            chunkIndex,
            startTimeMs: chunkFrames[0].virtualTimeMs,
            endTimeMs: chunkFrames[chunkFrames.length - 1].virtualTimeMs,
            frameCount: chunkFrames.length,
            frames: chunkFrames,
          });
          chunkIndex++;
          chunkFrames = [];
        }
      }
      if (chunkFrames.length > 0) {
        const docId = `${sessionKey}_${String(chunkIndex).padStart(4, '0')}`;
        await db.collection('replay_chunks').doc(docId).set({
          sessionKey,
          chunkIndex,
          startTimeMs: chunkFrames[0].virtualTimeMs,
          endTimeMs: chunkFrames[chunkFrames.length - 1].virtualTimeMs,
          frameCount: chunkFrames.length,
          frames: chunkFrames,
        });
        chunkIndex++;
      }

      // 7. Write replay_meta document
      await db.collection('replay_meta').doc(String(sessionKey)).set({
        sessionKey,
        sessionName: meta.session_name ?? '',
        meetingName: meta.meeting_name ?? '',
        durationMs,
        totalLaps: meta.total_laps ?? null,
        totalFrames: frames.length,
        totalChunks: chunkIndex,
        drivers,
        radioMessages: radioSorted.map(r => ({
          driverNumber: r.driverNumber,
          message: r.message,
          utcTimestamp: r.utcTimestamp,
        })),
        ingestedAt: Timestamp.now(),
      });

      // 8. Update session doc — mark complete + set circuit/meeting metadata
      await sessionDocRef.set({
        firestoreStatus: 'complete',
        status: 'available',
        firestoreChunkCount: chunkIndex,
        firestoreTotalFrames: frames.length,
        firestoreIngestedAt: Timestamp.now(),
        firestoreError: null,
        cacheVersion: REPLAY_CACHE_VERSION,
        // @BUGFIX (cyber.md M-5): these referenced an undefined `sessionMeta` (the session metadata
        // object is `meta`, defined above), which threw a ReferenceError at the end of every
        // successful ingest — corrupting the final status write. Corrected to `meta`.
        circuitKey: meta.circuit_key ?? null,
        meetingName: meta.meeting_name ?? null,
        sessionName: meta.session_name ?? null,
        dateStart: meta.date_start ?? null,
        dateEnd: meta.date_end ?? null,
      }, { merge: true });

      console.log(JSON.stringify({
        severity: "INFO",
        message: "REPLAY_INGEST_COMPLETE",
        sessionKey,
        totalFrames: frames.length,
        totalChunks: chunkIndex,
        durationMs,
        timestamp: new Date().toISOString(),
      }));

      return { success: true, totalFrames: frames.length, totalChunks: chunkIndex };

    } catch (err) {
      // Mark session as failed
      await sessionDocRef.set({
        firestoreStatus: 'failed',
        firestoreError: err.message || String(err),
      }, { merge: true }).catch(() => {});

      console.error(JSON.stringify({
        severity: "ERROR",
        message: "REPLAY_INGEST_FAILED",
        sessionKey,
        error: err.message || String(err),
        timestamp: new Date().toISOString(),
      }));

      // @BUGFIX HEALTH-ERRORS-001: failure lands in error_logs — Aaron's rule / GR#17
      // amendment. Uses the existing app-registry code PX-3313 (PIT_WALL_REPLAY_INGEST_FAILED).
      await writeErrorLog(db, {
        code: ERROR_CODES.PIT_WALL_REPLAY_INGEST_FAILED.code,
        message: `ingestReplaySession FAILED (session ${sessionKey}): ${err.message || String(err)}`,
        correlationId: generateCorrelationId("ingest"),
        context: { source: "functions/ingestReplaySession", sessionKey },
      });

      throw new HttpsError("internal", `Ingest failed: ${err.message}`);
    }
  }
);

// GUID: BACKUP_FUNCTIONS-040-v03
/**
 * publishHotNewsToWhatsApp
 *
 * [Intent] Daily at 07:00 Europe/London, fork the current hot news out to the configured WhatsApp
 *          group by enqueuing a whatsapp_queue message (the worker delivers it). The website's hot
 *          news content is kept fresh by its own refresh; this job only PUBLISHES the current content
 *          to WhatsApp once per day.
 * [Inbound Trigger] Cloud Scheduler cron: "0 7 * * *" (07:00 Europe/London, every day).
 * [Downstream Impact] Reads app-settings/hot-news (content) and admin_configuration/whatsapp_alerts
 *          (masterEnabled, targetGroup, testMode, testGroup). Routes to the TEST group
 *          (WHATSAPP_TEST_GROUP / wa.testGroup) when testMode is on, else the PRODUCTION group
 *          (wa.targetGroup / WHATSAPP_PROD_GROUP) — test traffic never reaches real players. Adds a
 *          PENDING whatsapp_queue doc. Writes admin_configuration/hotNewsWhatsAppStatus for freshness
 *          monitoring (Golden Rule #17). Skips silently (with a status) when disabled.
 */
exports.publishHotNewsToWhatsApp = onSchedule(
  {
    schedule: "0 7 * * 0,4,5,6",
    timeZone: "Europe/London",
    region: REGION,
    timeoutSeconds: 180,
    memory: "256MiB",
    retryCount: 0,
    secrets: ["WHATSAPP_APP_SECRET"],
  },
  async () => {
    const db = getFirestore();
    const correlationId = generateCorrelationId("hnw");
    const WORKER_URL = "https://prixsix-whatsapp.delightfulmushroom-6fa10cd0.uksouth.azurecontainerapps.io";

    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

    // Wake the scale-to-zero WhatsApp worker and WAIT until its WhatsApp socket is genuinely
    // stable BEFORE we enqueue. This job runs at 07:00 when the worker is certainly asleep.
    //
    // @BUG_FIX (cold-start race, diagnosed 2026-06-14 from Log Analytics): The worker used to be
    // woken AFTER enqueue, so it cold-started and fired the queued message ~1s after the Baileys
    // socket reported "ready" — before the connection had actually stabilised (the socket's
    // "init queries" timed out ~60s later, and the account identity was sometimes still "unknown").
    // Baileys returned a local "sent successfully" but WhatsApp never received the message. By
    // warming the worker and polling /health until it reports connected (then adding a short
    // stabilisation pause) BEFORE enqueuing, the message is only added once the socket is healthy,
    // so the worker's queue listener delivers it on a stable connection.
    //
    // NOTE: the durable fix belongs in the worker (it should not begin processing the queue until
    // the connection is fully established). This function-side gate is the mitigation we can ship
    // from this repo. Returns true if the worker reported ready.
    const warmAndWaitReady = async () => {
      const deadline = Date.now() + 75000; // up to 75s (function timeout is 180s)
      let ready = false;
      // First touch triggers the cold start.
      while (Date.now() < deadline) {
        try {
          const resp = await fetch(`${WORKER_URL}/health`, { signal: AbortSignal.timeout(10000) });
          if (resp.ok) {
            const h = await resp.json();
            if (h && h.whatsapp && h.whatsapp.connected === true && h.whatsapp.awaitingQR === false) {
              ready = true;
              break;
            }
          }
        } catch (e) { /* worker still cold / waking — keep polling */ }
        await sleep(3000);
      }
      // Even once "connected", give the freshly-restored socket time to clear its init-queries
      // window so the first send lands on a fully-synced connection.
      if (ready) await sleep(15000);
      return ready;
    };

    // Season status + "next session" banner now come from the module-level buildSeasonAndBanner(db)
    // helper (BACKUP_FUNCTIONS-083) — hoisted for reuse by refreshHotNews (@BUGFIX PUBCHAT-06, GR#3
    // SSOT). The banner mirrors the dashboard countdown ("Next: Spielberg Qualifying — 12 days,
    // 1 hour, 53 minutes") computed as-of NOW (the 07:00 push time). inSeason gates the daily send
    // so it only fires during the racing season.

    // Post the message to Microsoft Teams via an Incoming Webhook / Power Automate URL, if configured.
    // TEAMS_WEBHOOK_URL is read from the environment; until it is set this is a graceful no-op so the
    // WhatsApp path is unaffected. Returns 'sent' | 'skipped' | 'error'.
    const sendTeams = async (text) => {
      const url = process.env.TEAMS_WEBHOOK_URL;
      if (!url) return "skipped";
      try {
        const resp = await fetch(url, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ text }),
          signal: AbortSignal.timeout(15000),
        });
        return resp.ok ? "sent" : "error";
      } catch (e) { return "error"; }
    };

    const statusRef = db.collection("admin_configuration").doc("hotNewsWhatsAppStatus");

    const writeStatus = async (state, detail) => {
      await statusRef.set(
        { lastRunAt: Timestamp.now(), state, detail: detail || null, correlationId },
        { merge: true }
      );
    };

    try {
      const [hotNewsSnap, waSnap] = await Promise.all([
        db.collection("app-settings").doc("hot-news").get(),
        db.collection("admin_configuration").doc("whatsapp_alerts").get(),
      ]);

      const content = hotNewsSnap.exists ? (hotNewsSnap.data().content || "").trim() : "";
      const wa = waSnap.exists ? waSnap.data() : {};

      // Route by testMode: test traffic to the sandbox group, production to the league group.
      const isTest = wa.testMode === true;
      const targetGroup = isTest
        ? (wa.testGroup || WHATSAPP_TEST_GROUP)
        : (wa.targetGroup || WHATSAPP_PROD_GROUP);

      if (!wa.masterEnabled) { await writeStatus("skipped", "WhatsApp master switch off"); return; }
      if (!content) { await writeStatus("skipped", "No hot news content"); return; }
      if (!targetGroup) { await writeStatus("skipped", "No target group configured"); return; }

      // Only push during the racing season and on race weeks (see buildSeasonAndBanner). Outside it, skip quietly.
      const { inSeason, isRaceWeek, banner } = await buildSeasonAndBanner(db);
      if (!inSeason) { await writeStatus("skipped", "Out of season — no daily hot news"); return; }
      if (!isRaceWeek) { await writeStatus("skipped", "Not a race week — no daily hot news"); return; }

      // Prepend the next-session countdown banner to the hot-news body (WhatsApp + Teams).
      const message = `🏎️ *Prix Six Hot News*\n${banner ? `\n${banner}\n` : "\n"}\n${content}`;

      // Warm the worker and wait for a stable WhatsApp connection BEFORE enqueuing (see
      // warmAndWaitReady). If it never reports ready we still enqueue — the worker's listener will
      // pick it up whenever it next stabilises — but we record that delivery may be delayed.
      const workerReady = await warmAndWaitReady();

      await db.collection("whatsapp_queue").add({
        groupName: targetGroup,
        message,
        status: "PENDING",
        createdAt: Timestamp.now(),
        retryCount: 0,
        source: "hot-news-daily-7am",
        testMode: isTest,
      });

      // Also push to Microsoft Teams (no-op until TEAMS_WEBHOOK_URL is configured).
      const teamsResult = await sendTeams(message);

      await db.collection("audit_logs").add({
        userId: "system",
        action: "HOT_NEWS_WHATSAPP_DAILY",
        details: { targetGroup, contentLength: content.length, testMode: isTest, workerReady, teamsResult, banner: banner || null },
        correlationId,
        timestamp: Timestamp.now(),
      });

      await writeStatus("sent", `Queued to ${targetGroup}${workerReady ? "" : " (worker not confirmed ready — delivery may be delayed)"} | Teams: ${teamsResult}`);
      console.log(JSON.stringify({ severity: "INFO", message: "HOT_NEWS_WHATSAPP_SENT", correlationId, targetGroup, teamsResult }));
    } catch (err) {
      await writeStatus("error", err.message || String(err)).catch(() => {});
      console.error(JSON.stringify({ severity: "ERROR", message: "HOT_NEWS_WHATSAPP_FAILED", correlationId, error: err.message || String(err) }));
      // @BUGFIX HEALTH-ERRORS-001: failure must also land in error_logs (Aaron's rule / GR#17
      // amendment) — the status doc alone is not the admin's single pane of glass.
      await writeErrorLog(db, {
        code: ERROR_CODES.WHATSAPP_PUBLISH_FAILED.code,
        message: `publishHotNewsToWhatsApp FAILED: ${err.message || String(err)}`,
        correlationId,
        context: { source: "functions/publishHotNewsToWhatsApp" },
      });
    }
  }
);

// GUID: BACKUP_FUNCTIONS-041-v02
/**
 * whatsAppScheduledTick
 *
 * [Intent] Every 30 minutes, trigger the App Hosting cron route /api/cron/whatsapp-scheduled which
 *          handles all time-driven WhatsApp alerts (prediction-deadline reminders at 24h + 2h, the
 *          late-prediction warning, the race-start reminder, and the weekly standings post). The
 *          route owns the schedule/deadline/standings logic (TS libs) + per-event dedup; this function
 *          is just the scheduler trigger, same pattern as refreshHotNews/syncSessionTimes.
 * [Inbound Trigger] Cloud Scheduler cron: every 30 min.
 * [Downstream Impact] Calls the route with the CRON_SECRET bearer token. The route enqueues
 *          whatsapp_queue messages (gated by the per-type whatsapp_alerts toggles).
 */
exports.whatsAppScheduledTick = onSchedule(
  {
    schedule: "*/30 * * * *",
    timeZone: "UTC",
    region: REGION,
    timeoutSeconds: 120,
    memory: "256MiB",
    retryCount: 0,
    secrets: ["CRON_SECRET"],
  },
  async () => {
    const db = getFirestore();
    const correlationId = generateCorrelationId("wast");
    const secret = (process.env.CRON_SECRET || "").replace(/^﻿/, "");
    const appUrl = process.env.APP_URL || "https://prix6.win";
    if (!secret) {
      console.error(JSON.stringify({ severity: "ERROR", message: "WA_SCHEDULED_MISSING_SECRET", correlationId }));
      // @BUGFIX HEALTH-ERRORS-001: config failure must land in error_logs.
      await writeErrorLog(db, {
        code: ERROR_CODES.CRON_SECRET_MISSING.code,
        message: "whatsAppScheduledTick: CRON_SECRET missing from function configuration",
        correlationId,
        context: { source: "functions/whatsAppScheduledTick" },
      });
      return;
    }
    try {
      const resp = await fetch(`${appUrl}/api/cron/whatsapp-scheduled`, {
        method: "POST",
        headers: { "Authorization": `Bearer ${secret}`, "Content-Type": "application/json" },
      });
      const body = await resp.json().catch(() => ({}));
      console.log(JSON.stringify({ severity: resp.ok ? "INFO" : "ERROR", message: resp.ok ? "WA_SCHEDULED_OK" : "WA_SCHEDULED_HTTP_ERROR", correlationId, status: resp.status, actions: body.actions ?? null }));
      if (!resp.ok) {
        // @BUGFIX HEALTH-ERRORS-001: HTTP failure lands in error_logs — Aaron's rule / GR#17 amendment.
        await writeErrorLog(db, {
          code: ERROR_CODES.WHATSAPP_SCHEDULED_TICK_FAILED.code,
          message: `whatsAppScheduledTick: HTTP ${resp.status} from /api/cron/whatsapp-scheduled`,
          correlationId,
          context: { source: "functions/whatsAppScheduledTick", httpStatus: resp.status },
        });
      }
    } catch (err) {
      console.error(JSON.stringify({ severity: "ERROR", message: "WA_SCHEDULED_FAILED", correlationId, error: err.message || String(err) }));
      // @BUGFIX HEALTH-ERRORS-001: failure lands in error_logs — Aaron's rule / GR#17 amendment.
      await writeErrorLog(db, {
        code: ERROR_CODES.WHATSAPP_SCHEDULED_TICK_FAILED.code,
        message: `whatsAppScheduledTick FAILED: ${err.message || String(err)}`,
        correlationId,
        context: { source: "functions/whatsAppScheduledTick" },
      });
    }
  }
);

// GUID: BACKUP_FUNCTIONS-044-v02
// @BUGFIX HEALTH-ERRORS-001: failure paths (missing secret, HTTP error, network error) now
//   write registry-shaped error_logs entries — a lost roast is exactly the silent-failure
//   class BUG-ROAST-001 was about.
/**
 * roastTaskTrigger
 *
 * [Intent] BUG-ROAST-001 fix (v3.7.2): fires on every roast_tasks document create (written by
 *          /api/submit-prediction just before its response) and POSTs the taskId to
 *          /api/internal/roast-submission, where the Cheeky Bill roast pipeline runs inside a
 *          real request with full CPU. Replaces the post-response fire-and-forget that Cloud
 *          Run CPU throttling could freeze and silently abandon (LREG's lost notification).
 * [Inbound Trigger] Firestore onDocumentCreated roast_tasks/{taskId}. Create-only — merge
 *          re-submissions each add a NEW task doc, so every submission still roasts exactly
 *          once; the route's PENDING→PROCESSING transaction makes duplicate triggers no-ops.
 * [Downstream Impact] The route writes whatsapp_queue + wakes the worker and marks the task
 *          DONE/ERROR. retry:false — a failed task stays visible as status ERROR rather than
 *          retry-spamming the group.
 */
exports.roastTaskTrigger = onDocumentCreated(
  {
    document: "roast_tasks/{taskId}",
    region: REGION,
    timeoutSeconds: 120,
    memory: "256MiB",
    retry: false,
    secrets: ["CRON_SECRET"],
  },
  async (event) => {
    const db = getFirestore();
    const correlationId = generateCorrelationId("roast");
    const taskId = event.params.taskId;
    const secret = (process.env.CRON_SECRET || "").replace(/^﻿/, "");
    const appUrl = process.env.APP_URL || "https://prix6.win";
    if (!secret) {
      console.error(JSON.stringify({ severity: "ERROR", message: "ROAST_TRIGGER_MISSING_SECRET", correlationId, taskId }));
      // @BUGFIX HEALTH-ERRORS-001: config failure must land in error_logs.
      await writeErrorLog(db, {
        code: ERROR_CODES.CRON_SECRET_MISSING.code,
        message: "roastTaskTrigger: CRON_SECRET missing from function configuration",
        correlationId,
        context: { source: "functions/roastTaskTrigger", taskId },
      });
      return;
    }
    try {
      const resp = await fetch(`${appUrl}/api/internal/roast-submission`, {
        method: "POST",
        headers: { "Authorization": `Bearer ${secret}`, "Content-Type": "application/json" },
        body: JSON.stringify({ taskId }),
      });
      const body = await resp.json().catch(() => ({}));
      console.log(JSON.stringify({ severity: resp.ok ? "INFO" : "ERROR", message: resp.ok ? "ROAST_TRIGGER_OK" : "ROAST_TRIGGER_HTTP_ERROR", correlationId, taskId, status: resp.status, queueDocId: body.queueDocId ?? null }));
      if (!resp.ok) {
        // @BUGFIX HEALTH-ERRORS-001: HTTP failure lands in error_logs — Aaron's rule / GR#17 amendment.
        await writeErrorLog(db, {
          code: ERROR_CODES.ROAST_TRIGGER_FAILED.code,
          message: `roastTaskTrigger: HTTP ${resp.status} from /api/internal/roast-submission (task ${taskId})`,
          correlationId,
          context: { source: "functions/roastTaskTrigger", taskId, httpStatus: resp.status },
        });
      }
    } catch (err) {
      console.error(JSON.stringify({ severity: "ERROR", message: "ROAST_TRIGGER_FAILED", correlationId, taskId, error: err.message || String(err) }));
      // @BUGFIX HEALTH-ERRORS-001: failure lands in error_logs — Aaron's rule / GR#17 amendment.
      await writeErrorLog(db, {
        code: ERROR_CODES.ROAST_TRIGGER_FAILED.code,
        message: `roastTaskTrigger FAILED (task ${taskId}): ${err.message || String(err)}`,
        correlationId,
        context: { source: "functions/roastTaskTrigger", taskId },
      });
    }
  }
);

// GUID: BACKUP_FUNCTIONS-043-v02
// @BUGFIX HEALTH-ERRORS-001: failure paths (missing secret, HTTP error, network error) now
//   write registry-shaped error_logs entries (Aaron's rule / GR#17 amendment).
/**
 * billcelerationTick
 *
 * [Intent] Scheduler trigger for the Billceleration autonomous AI team (v3.7.0). Fires at
 *          :10 :25 :40 :55 every hour Europe/London — the :55 tick lands exactly on the
 *          06:55 daily submission slot (5 min before the 07:00 hot-news post), and the 15-min
 *          grid gives the final-call slot a 0-15 min margin before qualifying closes. ALL
 *          decision logic (hot-news day mask, season gate, slot windows, dedup, AI picking,
 *          submission) lives in /api/cron/billceleration inside App Hosting where Vertex ADC
 *          works — this function is just the trigger, same pattern as whatsAppScheduledTick.
 * [Inbound Trigger] Cloud Scheduler cron: 10,25,40,55 * * * * Europe/London.
 * [Downstream Impact] Calls the route with the CRON_SECRET bearer token. The route writes
 *          admin_configuration/billcelerationStatus every run (GR#17, /health-check CHECK 11,
 *          maxAgeH 2) and, on submission slots, predictions for team Billceleration via the
 *          real /api/submit-prediction route. Kill switch: admin_configuration/billceleration
 *          .enabled — no redeploy needed to stop the bot.
 */
exports.billcelerationTick = onSchedule(
  {
    schedule: "10,25,40,55 * * * *",
    timeZone: "Europe/London",
    region: REGION,
    timeoutSeconds: 120,
    memory: "256MiB",
    retryCount: 0,
    secrets: ["CRON_SECRET"],
  },
  async () => {
    const db = getFirestore();
    const correlationId = generateCorrelationId("bill");
    const secret = (process.env.CRON_SECRET || "").replace(/^﻿/, "");
    const appUrl = process.env.APP_URL || "https://prix6.win";
    if (!secret) {
      console.error(JSON.stringify({ severity: "ERROR", message: "BILLCELERATION_MISSING_SECRET", correlationId }));
      // @BUGFIX HEALTH-ERRORS-001: config failure must land in error_logs.
      await writeErrorLog(db, {
        code: ERROR_CODES.CRON_SECRET_MISSING.code,
        message: "billcelerationTick: CRON_SECRET missing from function configuration",
        correlationId,
        context: { source: "functions/billcelerationTick" },
      });
      return;
    }
    try {
      const resp = await fetch(`${appUrl}/api/cron/billceleration`, {
        method: "POST",
        headers: { "Authorization": `Bearer ${secret}`, "Content-Type": "application/json" },
      });
      const body = await resp.json().catch(() => ({}));
      console.log(JSON.stringify({ severity: resp.ok ? "INFO" : "ERROR", message: resp.ok ? "BILLCELERATION_OK" : "BILLCELERATION_HTTP_ERROR", correlationId, status: resp.status, state: body.state ?? null }));
      if (!resp.ok) {
        // @BUGFIX HEALTH-ERRORS-001: HTTP failure lands in error_logs — Aaron's rule / GR#17 amendment.
        await writeErrorLog(db, {
          code: ERROR_CODES.BILLCELERATION_TICK_FAILED.code,
          message: `billcelerationTick: HTTP ${resp.status} from /api/cron/billceleration`,
          correlationId,
          context: { source: "functions/billcelerationTick", httpStatus: resp.status },
        });
      }
    } catch (err) {
      console.error(JSON.stringify({ severity: "ERROR", message: "BILLCELERATION_FAILED", correlationId, error: err.message || String(err) }));
      // @BUGFIX HEALTH-ERRORS-001: failure lands in error_logs — Aaron's rule / GR#17 amendment.
      await writeErrorLog(db, {
        code: ERROR_CODES.BILLCELERATION_TICK_FAILED.code,
        message: `billcelerationTick FAILED: ${err.message || String(err)}`,
        correlationId,
        context: { source: "functions/billcelerationTick" },
      });
    }
  }
);

// GUID: BACKUP_FUNCTIONS-042-v04
// @BUGFIX HEALTH-ERRORS-001: catch path now writes a registry-shaped error_logs entry
//   (PX-3403) — the watchdog watching for silent failures must not itself fail silently.
// @BUGFIX HEALTH-ERRORS-001 (v03): DETECTED unhealthy delivery (state "attention") now also
//   lands in error_logs (PX-3407), logged once per ok→attention transition to avoid the
//   96-entries/day spam a lingering failed24h count would otherwise cause.
/**
 * whatsAppQueueWatchdog
 *
 * [Intent] Defence-in-depth for WhatsApp delivery (GR#17 — silent-failure detection). Every 15 min,
 *          inspect the whatsapp_queue for two stuck states the happy path cannot self-heal, and surface
 *          delivery health to a status doc that /health-check can monitor for freshness:
 *            1. STUCK PROCESSING — a doc left in PROCESSING with no further update (worker crashed
 *               mid-send, before queue-processor could write SENT/PENDING/FAILED). The message almost
 *               certainly never delivered, so revert it to PENDING; the worker's live listener re-sends
 *               it (and, post-v05, only marks SENT on a real WhatsApp ack).
 *            2. STALE PENDING — a doc sitting PENDING well past enqueue (worker asleep / listener
 *               wedged). Wake the worker by POSTing the HMAC-signed /process-queue endpoint.
 *          Also count FAILED docs in the last 24h so a delivery regression is visible, not silent.
 *          v04 BUG-WA-WATCHDOG-BLIND-001 (Aaron 2026-12-03): a worker that cannot start left PENDING
 *          docs stale for ever with state "ok" (only a running worker marks them EXPIRED). The verdict
 *          (functions/whatsapp-watchdog-verdict.js) now also raises attention when stale PENDING
 *          survives two consecutive runs, or when whatsapp_status/current shows restore_failed, a QR
 *          re-pair status, or a shutdown that was logged out, never connected or lost its final auth
 *          save; and after an hour of wakes that did not drain
 *          the queue it wakes only hourly (each wake of a worker that cannot start crash-loops for
 *          about 5 billed minutes). New status fields: stalePendingRuns, workerConcern, wakeSkipped.
 * [Inbound Trigger] Cloud Scheduler cron: every 15 min.
 * [Downstream Impact] Mutates whatsapp_queue (PROCESSING->PENDING requeues only), reads
 *          whatsapp_status/current, may POST to the worker /process-queue, writes admin_configuration/whatsAppQueueWatchdogStatus and an
 *          audit_log entry when it takes action. Reads WHATSAPP_APP_SECRET to sign the wake request.
 */
exports.whatsAppQueueWatchdog = onSchedule(
  {
    schedule: "*/15 * * * *",
    timeZone: "UTC",
    region: REGION,
    timeoutSeconds: 120,
    memory: "256MiB",
    retryCount: 0,
    secrets: ["WHATSAPP_APP_SECRET"],
  },
  async () => {
    const db = getFirestore();
    const correlationId = generateCorrelationId("wadog");
    const WORKER_URL = "https://prixsix-whatsapp.delightfulmushroom-6fa10cd0.uksouth.azurecontainerapps.io";
    const now = Date.now();
    const PROCESSING_STUCK_MS = 5 * 60 * 1000;  // PROCESSING older than this = worker died mid-send
    const PENDING_STALE_MS = 10 * 60 * 1000;    // PENDING older than this = not being drained

    const statusRef = db.collection("admin_configuration").doc("whatsAppQueueWatchdogStatus");
    const writeStatus = async (state, detail, extra = {}) => {
      await statusRef.set(
        { lastRunAt: Timestamp.now(), state, detail: detail || null, correlationId, ...extra },
        { merge: true }
      ).catch(() => {});
    };

    try {
      // @BUGFIX HEALTH-ERRORS-001: read the PREVIOUS watchdog state before overwriting it.
      // The error_logs entry below fires only on the TRANSITION into "attention" — a lingering
      // failed24h count would otherwise re-log every 15-minute run (up to 96 entries/day per
      // failed message) and drown /triage-errors. Status doc + audit_logs still record every run.
      // BUG-WA-WATCHDOG-BLIND-001: the same read carries stalePendingRuns (consecutive stale runs).
      let prevState = null;
      let prevStalePendingRuns = 0;
      try {
        const prevSnap = await statusRef.get();
        const prev = prevSnap.exists ? prevSnap.data() : {};
        prevState = prev.state || null;
        prevStalePendingRuns = Number.isInteger(prev.stalePendingRuns) ? prev.stalePendingRuns : 0;
      } catch (e) { /* best-effort — treat unknown as non-attention so a real fault still logs */ }

      // 1. STUCK PROCESSING — revert to PENDING so the worker re-sends.
      const processingSnap = await db.collection("whatsapp_queue").where("status", "==", "PROCESSING").get();
      let requeuedStuck = 0;
      for (const doc of processingSnap.docs) {
        const x = doc.data();
        const procAt = x.processedAt && x.processedAt.toMillis ? x.processedAt.toMillis() : 0;
        if (now - procAt > PROCESSING_STUCK_MS) {
          await doc.ref.update({
            status: "PENDING",
            watchdogRequeuedAt: Timestamp.now(),
            error: "Reverted by watchdog — stuck in PROCESSING (worker likely crashed mid-send)",
          });
          requeuedStuck++;
        }
      }

      // 2. STALE PENDING — counted here; the wake decision comes from the verdict below.
      const pendingSnap = await db.collection("whatsapp_queue").where("status", "==", "PENDING").get();
      let stalePending = 0;
      pendingSnap.forEach((doc) => {
        const x = doc.data();
        const createdAt = x.createdAt && x.createdAt.toMillis ? x.createdAt.toMillis() : now;
        if (now - createdAt > PENDING_STALE_MS) stalePending++;
      });

      // 3. FAILED in last 24h — surface a delivery regression instead of letting it stay silent.
      // Single-field query (no composite index) + in-memory date filter; FAILED docs are rare.
      const sinceMs = now - 24 * 60 * 60 * 1000;
      const failedSnap = await db.collection("whatsapp_queue").where("status", "==", "FAILED").get();
      let failed24h = 0;
      failedSnap.forEach((doc) => {
        const x = doc.data();
        const createdAt = x.createdAt && x.createdAt.toMillis ? x.createdAt.toMillis() : 0;
        if (createdAt >= sinceMs) failed24h++;
      });

      // 4. BUG-WA-WATCHDOG-BLIND-001: the worker's own status (restore_failed, QR re-pair, logged out).
      let workerStatusDoc = null;
      try {
        const workerSnap = await db.collection("whatsapp_status").doc("current").get();
        workerStatusDoc = workerSnap.exists ? workerSnap.data() : null;
      } catch (e) {
        console.error(JSON.stringify({ severity: "WARNING", message: "WA_QUEUE_WATCHDOG_STATUS_READ_FAILED", correlationId, error: e.message || String(e) }));
      }

      // 5. Verdict (functions/whatsapp-watchdog-verdict.js): attention on stuck sends, FAILED in 24 h,
      //    stale PENDING on 2 consecutive runs, or a worker that cannot deliver; wake back-off after
      //    an hour of wakes that did not drain the queue.
      const verdict = computeWatchdogVerdict({ requeuedStuck, stalePending, failed24h, prevStalePendingRuns, workerStatusDoc, nowMs: now });
      const state = verdict.state;

      let woke = false;
      if (verdict.shouldWake) {
        const secret = process.env.WHATSAPP_APP_SECRET;
        if (secret) {
          try {
            const signature = `sha256=${crypto.createHmac("sha256", secret).update("process-queue").digest("hex")}`;
            await fetch(`${WORKER_URL}/process-queue`, {
              method: "POST",
              headers: { "Content-Type": "application/json", "X-Hub-Signature-256": signature },
              signal: AbortSignal.timeout(10000),
            });
            woke = true;
          } catch (e) { /* best-effort: warm worker drains on its own when it next stabilises */ }
        }
      }

      const runFields = {
        requeuedStuck, stalePending, failed24h, workerWoke: woke,
        stalePendingRuns: verdict.stalePendingRuns, workerConcern: verdict.workerConcern, wakeSkipped: verdict.wakeSkipped,
      };

      // @BUGFIX HEALTH-ERRORS-001: the watchdog DETECTING unhealthy delivery is itself a health
      // failure signal — Aaron's rule says it must land in error_logs, not only in the status
      // doc/audit trail. Logged once per ok→attention transition (see prevState comment above).
      if (state === "attention" && prevState !== "attention") {
        await writeErrorLog(db, {
          code: ERROR_CODES.WHATSAPP_DELIVERY_UNHEALTHY.code,
          message: `whatsAppQueueWatchdog detected unhealthy WhatsApp delivery: ${verdict.reasons.join(", ")}`,
          correlationId,
          context: { source: "functions/whatsAppQueueWatchdog", ...runFields },
        });
      }

      if (requeuedStuck > 0 || stalePending > 0 || failed24h > 0 || verdict.workerConcern) {
        await db.collection("audit_logs").add({
          userId: "system",
          action: "WHATSAPP_QUEUE_WATCHDOG",
          details: runFields,
          correlationId,
          timestamp: Timestamp.now(),
        }).catch(() => {});
      }

      const detail = `requeuedStuck=${requeuedStuck} stalePending=${stalePending} (runs=${verdict.stalePendingRuns}) failed24h=${failed24h} ` +
        `woke=${woke}${verdict.wakeSkipped ? " (wake held back)" : ""}${verdict.workerConcern ? ` worker=${verdict.workerConcern}` : ""}`;
      await writeStatus(state, detail, runFields);
      console.log(JSON.stringify({ severity: "INFO", message: "WA_QUEUE_WATCHDOG_OK", correlationId, state, ...runFields }));
    } catch (err) {
      await writeStatus("error", err.message || String(err));
      console.error(JSON.stringify({ severity: "ERROR", message: "WA_QUEUE_WATCHDOG_FAILED", correlationId, error: err.message || String(err) }));
      // @BUGFIX HEALTH-ERRORS-001: failure lands in error_logs — Aaron's rule / GR#17 amendment.
      await writeErrorLog(db, {
        code: ERROR_CODES.WHATSAPP_QUEUE_WATCHDOG_FAILED.code,
        message: `whatsAppQueueWatchdog FAILED: ${err.message || String(err)}`,
        correlationId,
        context: { source: "functions/whatsAppQueueWatchdog" },
      });
    }
  }
);

// GUID: BACKUP_FUNCTIONS-090-v01
/**
 * offsiteBackupMirror — FEAT-BACKUP-OFFSITE-001
 *
 * [Intent] Daily 03:00 UTC: mirror the latest GCS backup (written by dailyBackup at 02:00)
 *          to Azure Blob Storage as ONE AES-256-GCM-encrypted zip, placing a copy of the
 *          league's data outside the Google trust domain entirely. A Google-account
 *          compromise that purges Firestore AND gs://prix6-backups cannot touch these
 *          blobs: the SAS in AZURE_BACKUP_SAS_URL is create+write only (no delete, no
 *          list), and the container has blob versioning + soft delete, so even overwrites
 *          preserve history. Retention is enforced AZURE-side by the storage account
 *          lifecycle policy (prix6-offsite-retention: base blobs 60d, versions 30d) —
 *          deliberately NOT by this function, which must never hold delete rights.
 * [Inbound Trigger] Cloud Scheduler 03:00 UTC daily — after dailyBackup (02:00), before
 *          applyBackupRetention (03:30) purges old GCS folders.
 * [Downstream Impact] Writes prix6-{folder}.zip.enc to Azure container prix6-offsite-backups
 *          (garcialtdstorage); merges lastOffsiteMirror* fields into backup_status/latest
 *          (BackupHealthDashboard offsite row + /health-check CHECK 11 freshness, maxAge
 *          26h); failures write PX-7011 to error_logs (GR#17 amendment 2026-07-26).
 * [Security] Encryption key (BACKUP_ENCRYPTION_KEY, base64-encoded 32 bytes) is read from
 *          GCP Secret Manager here and escrowed in Azure Key Vault
 *          prixsix-secrets-vault/prix6-backup-encryption-key so backups stay decryptable
 *          after a total Google loss. Blob layout: 12-byte IV || ciphertext || 16-byte GCM
 *          tag. Restore drill: scripts/restore-offsite-backup.js (GR#12).
 *          lastBackupPath is validated against gs://prix6-backups/ before use — same
 *          SSRF-style path-injection guard as runRecoveryTest (Wave 10).
 */
exports.offsiteBackupMirror = onSchedule(
  {
    schedule: "0 3 * * *",
    timeZone: "UTC",
    region: REGION,
    timeoutSeconds: 540,
    memory: "512MiB",
    retryCount: 0,
    secrets: ["AZURE_BACKUP_SAS_URL", "BACKUP_ENCRYPTION_KEY"],
  },
  async () => {
    const db = getFirestore();
    const correlationId = generateCorrelationId("offsite");

    // Lazy requires — only this function pays the archiver/@azure/storage-blob cold-start
    // cost; every other function in this codebase deploys as its own Cloud Run service.
    const archiver = require("archiver");
    const { BlockBlobClient } = require("@azure/storage-blob");
    const { PassThrough } = require("stream");

    const fail = async (message, context) => {
      console.error(JSON.stringify({ severity: "ERROR", message: "OFFSITE_MIRROR_FAILED", correlationId, error: message }));
      await writeStatus(db, {
        lastOffsiteMirrorTimestamp: Timestamp.now(),
        lastOffsiteMirrorStatus: "FAILED",
        lastOffsiteMirrorError: `${ERROR_CODES.BACKUP_OFFSITE_MIRROR_FAILED.code} | ${message} | ID: ${correlationId}`,
        offsiteMirrorCorrelationId: correlationId,
      });
      // Aaron's rule (2026-07-26): health failures ALWAYS land in error_logs.
      await writeErrorLog(db, {
        code: ERROR_CODES.BACKUP_OFFSITE_MIRROR_FAILED.code,
        message: `offsiteBackupMirror FAILED: ${message}`,
        correlationId,
        context: { source: "functions/offsiteBackupMirror", ...(context || {}) },
      });
    };

    try {
      // Strip BOM (U+FEFF) — Secret Manager may prepend it on Windows-created secrets.
      const sasUrl = (process.env.AZURE_BACKUP_SAS_URL || "").replace(/^﻿/, "").trim();
      const keyB64 = (process.env.BACKUP_ENCRYPTION_KEY || "").replace(/^﻿/, "").trim();
      if (!sasUrl || !keyB64) {
        await fail("AZURE_BACKUP_SAS_URL or BACKUP_ENCRYPTION_KEY missing from function configuration", {});
        return;
      }
      const key = Buffer.from(keyB64, "base64");
      if (key.length !== 32) {
        await fail(`BACKUP_ENCRYPTION_KEY must decode to 32 bytes, got ${key.length}`, {});
        return;
      }

      // Locate the backup to mirror. Path comes from Firestore — validate the bucket prefix
      // before using it as a GCS read location (Wave 10 SSRF guard, mirrors runRecoveryTest).
      const statusSnap = await db.collection(STATUS_COLLECTION).doc(STATUS_DOC).get();
      const status = statusSnap.exists ? statusSnap.data() : {};
      const backupPath = status.lastBackupPath;
      if (!backupPath || !backupPath.startsWith(`gs://${BUCKET}/`)) {
        await fail(`invalid or missing lastBackupPath: ${String(backupPath)}`, {});
        return;
      }
      if (status.lastBackupStatus !== "SUCCESS") {
        await fail(`lastBackupStatus is ${status.lastBackupStatus} — refusing to mirror a failed backup`, { backupPath });
        return;
      }
      const folder = backupPath.slice(`gs://${BUCKET}/`.length).replace(/\/+$/, "");

      const storage = new Storage();
      const [files] = await storage.bucket(BUCKET).getFiles({ prefix: `${folder}/` });
      if (!files.length) {
        await fail(`no files under gs://${BUCKET}/${folder}/`, { folder });
        return;
      }

      // zip → AES-256-GCM → Azure, fully streamed (backpressure via pipe; the only manual
      // writes are the 12-byte IV up front and the 16-byte auth tag at the end).
      const iv = crypto.randomBytes(12);
      const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
      const out = new PassThrough();
      out.write(iv);
      let cipherBytes = 0;
      cipher.on("data", (d) => { cipherBytes += d.length; });
      cipher.pipe(out, { end: false });
      cipher.on("end", () => out.end(cipher.getAuthTag()));

      const archive = archiver("zip", { zlib: { level: 6 } });
      archive.on("error", (e) => out.destroy(e));
      archive.on("warning", (w) => console.warn(`archiver warning: ${w.message}`));
      archive.pipe(cipher);
      for (const file of files) {
        archive.append(file.createReadStream(), { name: file.name });
      }
      archive.finalize(); // not awaited — must produce concurrently with the upload below

      const blobName = `prix6-${folder}.zip.enc`;
      const [containerUrl, sasQuery] = sasUrl.split("?");
      const blobClient = new BlockBlobClient(`${containerUrl}/${encodeURIComponent(blobName)}?${sasQuery}`);
      await blobClient.uploadStream(out, 4 * 1024 * 1024, 4, {
        blobHTTPHeaders: { blobContentType: "application/octet-stream" },
        metadata: { correlationid: correlationId, sourcepath: backupPath },
      });
      const totalBytes = 12 + cipherBytes + 16;

      await writeStatus(db, {
        lastOffsiteMirrorTimestamp: Timestamp.now(),
        lastOffsiteMirrorStatus: "SUCCESS",
        lastOffsiteMirrorError: null,
        lastOffsiteBlobName: blobName,
        lastOffsiteBytes: totalBytes,
        lastOffsiteSourcePath: backupPath,
        offsiteMirrorCorrelationId: correlationId,
      });
      console.log(JSON.stringify({ severity: "INFO", message: "OFFSITE_MIRROR_HEARTBEAT", correlationId, blobName, bytes: totalBytes, files: files.length }));
    } catch (err) {
      await fail(err.message || String(err), {});
    }
  }
);
