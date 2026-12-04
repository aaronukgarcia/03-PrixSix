// Unit tests for functions/recovery-drill-state.js (BUG-RECOVERY-DRILL-001). Run: node --test functions/test
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { PHASES, LIMITS, toMs, phaseOf, sameDrillState, decideDrillStep, operationStatus, cleanupExhausted } = require('../recovery-drill-state');

const T0 = Date.UTC(2026, 11, 6, 4, 0, 0);
const MIN = 60 * 1000;
const ts = (ms) => ({ toMillis: () => ms }); // Firestore Timestamp shape
const st = (phase, operation, sinceMs) => ({ phase, operation, since: ts(sinceMs) });

test('toMs handles Timestamp, seconds/nanos, Date, number and rejects junk', () => {
  assert.equal(toMs(ts(T0)), T0);
  assert.equal(toMs({ seconds: 10, nanoseconds: 5e6 }), 10005);
  assert.equal(toMs(new Date(T0)), T0);
  assert.equal(toMs(T0), T0);
  assert.equal(toMs(null), null);
  assert.equal(toMs(undefined), null);
  assert.equal(toMs('2026-12-06'), null);
  assert.equal(toMs(NaN), null);
  assert.equal(toMs(new Date('nope')), null);
  assert.equal(toMs({ seconds: 'x' }), null);
});

test('phaseOf defaults to idle', () => {
  assert.equal(phaseOf(null), PHASES.IDLE);
  assert.equal(phaseOf({}), PHASES.IDLE);
  assert.equal(phaseOf({ phase: 'import' }), 'import');
});

test('sameDrillState compares phase, operation and since', () => {
  assert.ok(sameDrillState(null, null));
  assert.ok(sameDrillState(null, { phase: 'idle' }));
  assert.ok(sameDrillState(st('import', 'op/1', T0), st('import', 'op/1', T0)));
  assert.ok(!sameDrillState(st('import', 'op/1', T0), st('import', 'op/2', T0)));
  assert.ok(!sameDrillState(st('import', 'op/1', T0), st('cleanup', 'op/1', T0)));
  assert.ok(!sameDrillState(st('import', null, T0), st('import', null, T0 + 1)));
  assert.ok(!sameDrillState(null, st('import', null, T0)));
  // fields some writes change without moving since
  const c = { ...st('cleanup', null, T0), startAfter: ts(T0), cleanupAttempts: 1 };
  assert.ok(sameDrillState(c, { ...c }));
  assert.ok(!sameDrillState(c, { ...c, cleanupAttempts: 2 }));
  assert.ok(!sameDrillState(c, { ...c, startAfter: ts(T0 + 1) }));
  assert.ok(!sameDrillState(c, { ...c, smokeRecorded: true }));
  assert.ok(!sameDrillState(c, { ...c, awaitOperation: 'op/imp' }));
  assert.ok(sameDrillState({ ...c, cleanupAttempts: 0 }, { ...c, cleanupAttempts: undefined }));
  assert.ok(sameDrillState({ ...c, smokeRecorded: false }, { ...c, smokeRecorded: undefined }));
});

test('idle state takes no action', () => {
  assert.equal(decideDrillStep(null, null, T0).action, 'none');
  assert.equal(decideDrillStep({ phase: 'idle', operation: null, since: ts(T0) }, null, T0).action, 'none');
});

test('import: claimed without operation waits, then goes stale', () => {
  const s = st('import', null, T0);
  assert.equal(decideDrillStep(s, null, T0 + 5 * MIN).action, 'wait');
  assert.equal(decideDrillStep(s, null, T0 + LIMITS.START_GRACE_MS).action, 'wait');
  assert.equal(decideDrillStep(s, null, T0 + LIMITS.START_GRACE_MS + 1).action, 'start-stale');
});

test('import: running waits, done verifies, error fails, too long times out', () => {
  const s = st('import', 'projects/p/databases/(default)/operations/imp', T0);
  assert.equal(decideDrillStep(s, { done: false, error: null }, T0 + 10 * MIN).action, 'wait');
  assert.equal(decideDrillStep(s, { done: true, error: null }, T0 + 10 * MIN).action, 'verify');
  const f = decideDrillStep(s, { done: true, error: 'code 9: bad export' }, T0 + 10 * MIN);
  assert.equal(f.action, 'import-failed');
  assert.match(f.reason, /bad export/);
  assert.equal(decideDrillStep(s, { done: false, error: null }, T0 + LIMITS.IMPORT_MAX_MS + 1).action, 'import-timeout');
  // a finished import is verified even when the poll comes late
  assert.equal(decideDrillStep(s, { done: true, error: null }, T0 + LIMITS.IMPORT_MAX_MS + 1).action, 'verify');
});

test('import: a failing status check waits until the limit, then times out naming the check error', () => {
  const s = st('import', 'op/imp', T0);
  const w = decideDrillStep(s, { checkError: 'PERMISSION_DENIED' }, T0 + 20 * MIN);
  assert.equal(w.action, 'wait');
  assert.match(w.reason, /PERMISSION_DENIED/);
  const t = decideDrillStep(s, { checkError: 'PERMISSION_DENIED' }, T0 + LIMITS.IMPORT_MAX_MS + 1);
  assert.equal(t.action, 'import-timeout');
  assert.match(t.reason, /PERMISSION_DENIED/);
});

test('cleanup: claimed waits then is due; running waits; done/failed; too long times out', () => {
  const c0 = st('cleanup', null, T0);
  assert.equal(decideDrillStep(c0, null, T0 + MIN).action, 'wait');
  assert.equal(decideDrillStep(c0, null, T0 + LIMITS.START_GRACE_MS).action, 'cleanup-start-due');
  const c = st('cleanup', 'op/del', T0);
  assert.equal(decideDrillStep(c, { done: false, error: null }, T0 + 5 * MIN).action, 'wait');
  // a finished bulk delete is only 'done': the caller still has to prove the project is empty
  assert.equal(decideDrillStep(c, { done: true, error: null }, T0 + 5 * MIN).action, 'cleanup-done');
  assert.equal(decideDrillStep(c, { done: true, error: 'code 7: denied' }, T0 + 5 * MIN).action, 'cleanup-failed');
  assert.equal(decideDrillStep(c, { done: false, error: null }, T0 + LIMITS.CLEANUP_MAX_MS + 1).action, 'cleanup-timeout');
});

test('cleanup: startAfter sets when the bulk delete is due (settle delay after an untracked import)', () => {
  const c = { ...st('cleanup', null, T0), startAfter: ts(T0 + LIMITS.IMPORT_SETTLE_MS) };
  const w = decideDrillStep(c, null, T0 + LIMITS.IMPORT_SETTLE_MS - 1);
  assert.equal(w.action, 'wait');
  assert.match(w.reason, /due at/);
  assert.equal(decideDrillStep(c, null, T0 + LIMITS.IMPORT_SETTLE_MS).action, 'cleanup-start-due');
});

test('cleanup: a cancelled import is awaited before the delete, up to AWAIT_IMPORT_MAX', () => {
  const c = { ...st('cleanup', null, T0), startAfter: ts(T0), awaitOperation: 'op/imp' };
  assert.equal(decideDrillStep(c, { done: false, error: null }, T0 + 5 * MIN).action, 'wait');
  const e = decideDrillStep(c, { checkError: 'UNAVAILABLE' }, T0 + 5 * MIN);
  assert.equal(e.action, 'wait');
  assert.match(e.reason, /UNAVAILABLE/);
  // cancelled imports finish with an error; either way, done means nothing is writing any more
  assert.equal(decideDrillStep(c, { done: true, error: 'code 1: cancelled' }, T0 + 5 * MIN).action, 'cleanup-start-due');
  // never waits for ever: after the limit the delete goes ahead (the emptiness check catches stragglers)
  assert.equal(decideDrillStep(c, { done: false, error: null }, T0 + LIMITS.AWAIT_IMPORT_MAX_MS + 1).action, 'cleanup-start-due');
});

test('cleanup: retries are counted and end in give-up', () => {
  const base = { ...st('cleanup', null, T0), startAfter: ts(T0) };
  const r = decideDrillStep({ ...base, cleanupAttempts: 1 }, null, T0 + MIN);
  assert.equal(r.action, 'cleanup-start-due');
  assert.match(r.reason, /attempt 2/);
  assert.equal(decideDrillStep({ ...base, cleanupAttempts: LIMITS.MAX_CLEANUP_ATTEMPTS }, null, T0 + MIN).action, 'cleanup-give-up');
  assert.equal(cleanupExhausted({ cleanupAttempts: LIMITS.MAX_CLEANUP_ATTEMPTS }), true);
  assert.equal(cleanupExhausted({ cleanupAttempts: LIMITS.MAX_CLEANUP_ATTEMPTS - 1 }), false);
  assert.equal(cleanupExhausted(null), false);
});

test('a state with no readable since is treated as stale, never waited on for ever', () => {
  assert.equal(decideDrillStep({ phase: 'import', operation: null }, null, T0).action, 'start-stale');
  assert.equal(decideDrillStep({ phase: 'import', operation: 'op' }, { done: false, error: null }, T0).action, 'import-timeout');
  assert.equal(decideDrillStep({ phase: 'cleanup', operation: 'op', since: 'garbage' }, { done: false, error: null }, T0).action, 'cleanup-timeout');
  assert.equal(decideDrillStep({ phase: 'cleanup', operation: null }, null, T0).action, 'cleanup-start-due');
});

test('an unknown phase is reset', () => {
  assert.equal(decideDrillStep({ phase: 'verifying', since: ts(T0) }, null, T0).action, 'reset-unknown');
});

test('operationStatus reduces a gax Operation', () => {
  assert.deepEqual(operationStatus({ done: false }), { done: false, error: null });
  assert.deepEqual(operationStatus({ done: true }), { done: true, error: null });
  assert.deepEqual(operationStatus({ done: true, error: { code: 9, message: 'FAILED_PRECONDITION x' } }), { done: true, error: 'code 9: FAILED_PRECONDITION x' });
  assert.deepEqual(operationStatus({ done: true, error: {} }), { done: true, error: 'unknown error' });
  assert.deepEqual(operationStatus(null), { checkError: 'no operation returned' });
});
