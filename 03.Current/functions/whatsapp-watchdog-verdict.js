// GUID: WA_WATCHDOG_VERDICT-000-v02
// [Intent] Pure decision logic for whatsAppQueueWatchdog (functions/index.js), split out so it can be
//          tested without Firebase. BUG-WA-WATCHDOG-BLIND-001 (Aaron 2026-12-03, "do the watchdog fix
//          too"): the watchdog only alerted on requeued PROCESSING docs or FAILED docs in the last 24 h.
//          A worker that cannot start at all (worker 2.2.9 exits on a failed auth restore; also a
//          broken image, a crash loop or a lost secret) leaves messages PENDING for ever, because only
//          a running worker marks them EXPIRED, so state stayed 'ok' and nobody was told unless an
//          admin opened the health panel. Two new attention triggers and a wake back-off:
//            1. stale PENDING on STALE_RUNS_FOR_ATTENTION consecutive runs (the previous run's wake
//               did not drain it, so messages have waited over ~25 min);
//            2. the worker's own status doc (whatsapp_status/current) says it cannot deliver:
//               'restore_failed', a QR re-pair status ('qr_received', 'auth_failure'), or a
//               'shutdown' after a run that was logged out, never connected (fifth review: the wake
//               after a logout restores an empty session and stops with everReady:false, which
//               would otherwise read as healthy), or whose final auth save failed or never reported
//               back. These mirror getWorkerPresence's shutdown branch in
//               app/src/lib/worker-window.ts (the app cannot be imported here);
//               a stale non-shutdown status (the app's unclean-stop) is deliberately not one here:
//               a worker that died mid-run leaves its messages PENDING, which trigger 1 covers;
//            3. after BACKOFF_AFTER_RUNS consecutive stale runs (about an hour of wakes that did not
//               help) wake only every BACKOFF_EVERY-th run (hourly), because each wake of a worker
//               that cannot start crash-loops for about 5 billed minutes. A requeued PROCESSING doc
//               always wakes (that worker was running a moment ago).
// [Inbound Trigger] whatsAppQueueWatchdog, every 15 min.
// [Downstream Impact] Pure. The caller wakes the worker only on shouldWake, writes state and the
//                     new fields to admin_configuration/whatsAppQueueWatchdogStatus, and logs to
//                     error_logs on the transition into 'attention' (unchanged pattern).
"use strict";

const STALE_RUNS_FOR_ATTENTION = 2;
const BACKOFF_AFTER_RUNS = 4;
const BACKOFF_EVERY = 4;
const FINAL_SYNC_GRACE_MS = 2 * 60 * 1000; // same as app/src/lib/worker-window.ts

const toMillis = (v) => (v && typeof v.toMillis === "function" ? v.toMillis() : v instanceof Date ? v.getTime() : null);

// GUID: WA_WATCHDOG_VERDICT-001-v02
// [Intent] Map whatsapp_status/current to a delivery-blocking worker concern, or null.
// [Inbound Trigger] computeWatchdogVerdict.
// [Downstream Impact] Pure; a missing or malformed doc is null (not a concern by itself: the
//                     stale-PENDING trigger covers a worker that never writes a status).
//                     Shutdown precedence matches the app: logged out, never connected, final
//                     save failed, final save pending past FINAL_SYNC_GRACE_MS.
function workerConcernFromStatus(statusDoc, nowMs = Date.now()) {
  if (!statusDoc || typeof statusDoc !== "object") return null;
  const status = typeof statusDoc.status === "string" ? statusDoc.status : null;
  const details = statusDoc.details && typeof statusDoc.details === "object" ? statusDoc.details : {};
  if (status === "restore_failed") return "restore_failed";
  if (status === "qr_received" || status === "auth_failure") return "needs_qr_repair";
  if (status === "shutdown") {
    if (details.loggedOut === true) return "logged_out";
    if (details.everReady === false || (details.everReady === undefined && details.wasReady === false)) return "never_connected";
    if (details.finalSync === "failed") return "sync_failed";
    if (details.finalSync === "pending") {
      const seen = Math.max(toMillis(statusDoc.updatedAt) || 0, toMillis(statusDoc.heartbeatAt) || 0);
      if (!seen || nowMs - seen > FINAL_SYNC_GRACE_MS) return "sync_failed";
    }
  }
  return null;
}

// GUID: WA_WATCHDOG_VERDICT-002-v02
// [Intent] One watchdog run's verdict from its counts, the previous run's stalePendingRuns and the
//          worker status doc: state ('attention' | 'ok'), the new stalePendingRuns, the worker
//          concern, whether to wake the worker, whether a wake was held back, and the reasons.
// [Inbound Trigger] whatsAppQueueWatchdog.
// [Downstream Impact] Pure.
function computeWatchdogVerdict({ requeuedStuck = 0, stalePending = 0, failed24h = 0, prevStalePendingRuns = 0, workerStatusDoc = null, nowMs = Date.now() } = {}) {
  const prevRuns = Number.isInteger(prevStalePendingRuns) && prevStalePendingRuns > 0 ? prevStalePendingRuns : 0;
  const stalePendingRuns = stalePending > 0 ? prevRuns + 1 : 0;
  const workerConcern = workerConcernFromStatus(workerStatusDoc, nowMs);
  const staleAttention = stalePendingRuns >= STALE_RUNS_FOR_ATTENTION;

  const backoff = requeuedStuck === 0 && stalePendingRuns > BACKOFF_AFTER_RUNS && stalePendingRuns % BACKOFF_EVERY !== 0;
  const shouldWake = requeuedStuck > 0 || (stalePending > 0 && !backoff);

  const reasons = [];
  if (requeuedStuck > 0) reasons.push(`requeuedStuck=${requeuedStuck}`);
  if (failed24h > 0) reasons.push(`failed24h=${failed24h}`);
  if (staleAttention) reasons.push(`stalePending=${stalePending} for ${stalePendingRuns} runs`);
  if (workerConcern) reasons.push(`worker ${workerConcern}`);

  return {
    state: reasons.length > 0 ? "attention" : "ok",
    stalePendingRuns,
    workerConcern,
    shouldWake,
    wakeSkipped: stalePending > 0 && !shouldWake,
    reasons,
  };
}

module.exports = {
  computeWatchdogVerdict,
  workerConcernFromStatus,
  STALE_RUNS_FOR_ATTENTION,
  BACKOFF_AFTER_RUNS,
  BACKOFF_EVERY,
  FINAL_SYNC_GRACE_MS,
};
