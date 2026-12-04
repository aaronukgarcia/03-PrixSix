// GUID: RECOVERY_DRILL_STATE-000-v01
/**
 * recovery-drill-state.js — pure decision logic for the weekly restore drill (BUG-RECOVERY-DRILL-001).
 *
 * [Intent] The drill (import the latest backup into prix6-recovery-test, verify it, empty the project)
 *          used to run inside two 540 s scheduled functions that waited on the import and on a
 *          client-side recursiveDelete. On 2026-11-29 both hit the cap: the cleanup was killed before its
 *          catch ran, 38,635 production docs (login and verification-token PII) stayed in the recovery
 *          project, and backup_status still said SUCCESS. The drill is now a small state machine kept in
 *          backup_status/latest.recoveryDrill: each invocation looks at the state and the server-side
 *          long-running operation (import, then Firestore bulk delete), takes at most one step and
 *          returns in seconds, so no step waits on anything that can outgrow a function timeout.
 * [Inbound Trigger] Required by functions/index.js (startRecoveryDrill, advanceRecoveryDrill).
 * [Downstream Impact] Pure: no I/O, no clock reads. The caller passes nowMs and the operation status.
 *
 * State (backup_status/latest.recoveryDrill):
 *   { phase: 'idle' | 'import' | 'cleanup', operation: <LRO name> | null, since: <Timestamp>,
 *     drillStartedAt, correlationId, trigger, backupPath,
 *     cleanup only: startAfter, awaitOperation, cleanupAttempts, verifyOutcome, smokeRecorded, thenImport }
 *   phase 'import'  + operation null  = start claimed, import not yet recorded (owner may have died)
 *   phase 'cleanup' + operation null  = cleanup claimed, bulk delete not started yet. The driver starts it
 *                                       once startAfter has passed and any awaitOperation (a cancelled
 *                                       import) has stopped. A bulk delete does not remove documents
 *                                       written after it starts, so it must never run beside an import.
 *   thenImport = this cleanup empties a project that held data BEFORE an import (pre-clean); when it is
 *                verified empty the drill's own import starts.
 */
'use strict';

const PHASES = Object.freeze({ IDLE: 'idle', IMPORT: 'import', CLEANUP: 'cleanup' });

// GUID: RECOVERY_DRILL_STATE-001-v01
// [Intent] Time limits. START_GRACE covers a claimed phase whose owner never recorded its operation
//          (the owning invocation died between the claim and the API call). IMPORT_MAX / CLEANUP_MAX
//          bound a server-side operation; the 2026-11-29 import took about 10 minutes for 38,635 docs.
//          IMPORT_SETTLE: when an import may have been accepted without us knowing its operation (the
//          request errored, or its owner died), wait this long before emptying the project.
//          AWAIT_IMPORT_MAX: how long to wait for a cancelled import to report done.
//          CLEANUP_RETRY_DELAY / MAX_CLEANUP_ATTEMPTS: a failed or incomplete bulk delete is retried.
// [Downstream Impact] A phase older than its limit is failed loudly (status FAILED + error_logs).
const LIMITS = Object.freeze({
  START_GRACE_MS: 15 * 60 * 1000,
  IMPORT_MAX_MS: 3 * 60 * 60 * 1000,
  CLEANUP_MAX_MS: 3 * 60 * 60 * 1000,
  IMPORT_SETTLE_MS: 60 * 60 * 1000,
  AWAIT_IMPORT_MAX_MS: 60 * 60 * 1000,
  CLEANUP_RETRY_DELAY_MS: 15 * 60 * 1000,
  MAX_CLEANUP_ATTEMPTS: 3,
});

// GUID: RECOVERY_DRILL_STATE-002-v01
/**
 * toMs — coerce a Firestore Timestamp, {seconds,nanoseconds}, Date or number to epoch ms (GR#16:
 * never new Date(rawField)). Returns null for anything else, including NaN.
 */
function toMs(ts) {
  if (ts == null) return null;
  if (typeof ts === 'number') return Number.isFinite(ts) ? ts : null;
  if (ts instanceof Date) { const t = ts.getTime(); return Number.isFinite(t) ? t : null; }
  if (typeof ts.toMillis === 'function') { const t = ts.toMillis(); return Number.isFinite(t) ? t : null; }
  if (typeof ts.seconds === 'number' && Number.isFinite(ts.seconds)) {
    const nanos = typeof ts.nanoseconds === 'number' && Number.isFinite(ts.nanoseconds) ? ts.nanoseconds : 0;
    return ts.seconds * 1000 + Math.floor(nanos / 1e6);
  }
  return null;
}

// GUID: RECOVERY_DRILL_STATE-003-v01
/** phaseOf — the drill phase, 'idle' for a missing state or a missing phase. */
function phaseOf(state) {
  if (!state || typeof state !== 'object' || state.phase == null) return PHASES.IDLE;
  return state.phase;
}

// GUID: RECOVERY_DRILL_STATE-004-v01
/**
 * sameDrillState — compare-and-set key. Two states match when phase, operation, `since` and the
 * fields some writes change without moving `since` (startAfter, awaitOperation, cleanupAttempts,
 * smokeRecorded) all agree.
 * [Intent] Every transition in index.js runs in a Firestore transaction that re-reads the state and
 *          only writes when it still matches what the caller decided on, so two invocations that
 *          overlap (the Sunday poller and a manual run, or a start and a poll) can never both act,
 *          and a caller holding an older copy can never write back an older attempt count or flag.
 */
function sameDrillState(a, b) {
  const key = (s) => [
    phaseOf(s),
    (s && s.operation) || null,
    toMs(s && s.since),
    toMs(s && s.startAfter),
    (s && s.awaitOperation) || null,
    Number(s && s.cleanupAttempts) || 0,
    !!(s && s.smokeRecorded === true),
  ];
  const ka = key(a);
  const kb = key(b);
  return ka.every((v, i) => v === kb[i]);
}

// GUID: RECOVERY_DRILL_STATE-005-v01
/**
 * decideDrillStep — the single step to take now.
 *
 * @param {object|null} state     backup_status/latest.recoveryDrill as read
 * @param {object|null} opStatus  { done: boolean, error: string|null } from the LRO, or
 *                                { checkError: string } when the status call itself failed, or
 *                                null when there is no operation to check. For a cleanup with no
 *                                operation yet but an awaitOperation, this is that import's status.
 * @param {number} nowMs
 * @param {object} [limits=LIMITS]
 * @returns {{action: string, reason: string}} action is one of:
 *   none, wait, verify, import-failed, import-timeout, start-stale,
 *   cleanup-done (bulk delete finished: the caller must check the project is empty),
 *   cleanup-failed, cleanup-timeout, cleanup-start-due, cleanup-give-up, reset-unknown
 */
function decideDrillStep(state, opStatus, nowMs, limits = LIMITS) {
  const phase = phaseOf(state);
  if (phase === PHASES.IDLE) return { action: 'none', reason: 'idle' };

  const sinceMs = toMs(state.since);
  // A state with no readable `since` cannot be aged; treat it as infinitely old so it is failed and
  // cleared rather than left to hang (fail loud, never wait for ever).
  const ageMs = sinceMs == null ? Number.POSITIVE_INFINITY : Math.max(0, nowMs - sinceMs);
  const ageMin = Number.isFinite(ageMs) ? Math.round(ageMs / 60000) : 'unknown';
  const operation = state.operation || null;

  if (phase === PHASES.IMPORT) {
    if (!operation) {
      return ageMs > limits.START_GRACE_MS
        ? { action: 'start-stale', reason: `import was claimed ${ageMin} min ago but never recorded an operation` }
        : { action: 'wait', reason: 'import claimed, operation not yet recorded' };
    }
    if (opStatus && opStatus.done === true) {
      return opStatus.error
        ? { action: 'import-failed', reason: `import operation failed: ${opStatus.error}` }
        : { action: 'verify', reason: 'import finished' };
    }
    if (ageMs > limits.IMPORT_MAX_MS) {
      const last = opStatus && opStatus.checkError ? ` (last status check error: ${opStatus.checkError})` : '';
      return { action: 'import-timeout', reason: `import still not finished after ${ageMin} min${last}` };
    }
    return { action: 'wait', reason: opStatus && opStatus.checkError ? `status check failed: ${opStatus.checkError}` : 'import running' };
  }

  if (phase === PHASES.CLEANUP) {
    if (!operation) {
      if (state.awaitOperation && !(opStatus && opStatus.done === true) && ageMs <= limits.AWAIT_IMPORT_MAX_MS) {
        const why = opStatus && opStatus.checkError ? ` (status check error: ${opStatus.checkError})` : '';
        return { action: 'wait', reason: `waiting for the cancelled import to stop before emptying the project${why}` };
      }
      const startAfterMs = toMs(state.startAfter);
      const dueMs = startAfterMs != null ? startAfterMs : (sinceMs == null ? null : sinceMs + limits.START_GRACE_MS);
      if (dueMs != null && nowMs < dueMs) {
        return { action: 'wait', reason: `bulk delete due at ${new Date(dueMs).toISOString()}` };
      }
      const attempts = Number(state.cleanupAttempts) || 0;
      if (attempts >= limits.MAX_CLEANUP_ATTEMPTS) {
        return { action: 'cleanup-give-up', reason: `${attempts} bulk delete attempts made` };
      }
      return { action: 'cleanup-start-due', reason: attempts ? `retrying the bulk delete (attempt ${attempts + 1})` : 'bulk delete due' };
    }
    if (opStatus && opStatus.done === true) {
      return opStatus.error
        ? { action: 'cleanup-failed', reason: `bulk delete operation failed: ${opStatus.error}` }
        : { action: 'cleanup-done', reason: 'bulk delete finished' };
    }
    if (ageMs > limits.CLEANUP_MAX_MS) {
      const last = opStatus && opStatus.checkError ? ` (last status check error: ${opStatus.checkError})` : '';
      return { action: 'cleanup-timeout', reason: `bulk delete still not finished after ${ageMin} min${last}` };
    }
    return { action: 'wait', reason: opStatus && opStatus.checkError ? `status check failed: ${opStatus.checkError}` : 'bulk delete running' };
  }

  return { action: 'reset-unknown', reason: `unknown drill phase '${String(phase).slice(0, 40)}'` };
}

// GUID: RECOVERY_DRILL_STATE-006-v01
/**
 * operationStatus — reduce a google-gax Operation (from check*Progress) to { done, error }.
 * error is the google.rpc.Status message (or its code) when the operation finished with an error.
 */
function operationStatus(op) {
  if (!op || typeof op !== 'object') return { checkError: 'no operation returned' };
  const done = op.done === true;
  let error = null;
  if (op.error) {
    const msg = op.error.message || '';
    const code = op.error.code != null ? `code ${op.error.code}` : '';
    error = [code, msg].filter(Boolean).join(': ') || 'unknown error';
  }
  return { done, error };
}

// GUID: RECOVERY_DRILL_STATE-007-v01
/** cleanupExhausted — true when no further bulk delete attempt is allowed. */
function cleanupExhausted(state, limits = LIMITS) {
  return (Number(state && state.cleanupAttempts) || 0) >= limits.MAX_CLEANUP_ATTEMPTS;
}

module.exports = { PHASES, LIMITS, toMs, phaseOf, sameDrillState, decideDrillStep, operationStatus, cleanupExhausted };
