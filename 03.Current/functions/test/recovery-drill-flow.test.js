// Flow tests for the restore drill wiring in functions/index.js (BUG-RECOVERY-DRILL-001).
// Loads the real index.js with in-memory fakes for Firestore, the Firestore admin client (import and
// bulk delete long-running operations), the recovery-project data client and Storage, and a
// controllable clock. Run: node --test functions/test
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('module');
const path = require('path');

// ── clock ──────────────────────────────────────────────────────────────────
const T0 = Date.UTC(2026, 11, 6, 4, 0, 0);
const clock = { now: T0 };
const realDateNow = Date.now;
Date.now = () => clock.now;
const MIN = 60 * 1000;

// ── fake Firestore (main project) ─────────────────────────────────────────
class FakeTimestamp {
  constructor(ms) { this._ms = ms; }
  static now() { return new FakeTimestamp(clock.now); }
  static fromMillis(ms) { return new FakeTimestamp(ms); }
  toMillis() { return this._ms; }
}
const isPlain = (v) => v && typeof v === 'object' && !Array.isArray(v) && !(v instanceof FakeTimestamp) && !Buffer.isBuffer(v);
const clone = (v) => (isPlain(v) ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, clone(x)])) : Array.isArray(v) ? v.map(clone) : v);
function deepMerge(t, s) {
  for (const [k, v] of Object.entries(s)) t[k] = isPlain(v) && isPlain(t[k]) ? deepMerge(clone(t[k]), v) : clone(v);
  return t;
}
const store = new Map();
let autoId = 0;
// The real client rejects undefined values (index.js does not set ignoreUndefinedProperties).
function assertNoUndefined(v, at) {
  if (v === undefined) throw new Error(`Cannot use "undefined" as a Firestore value (found in field "${at}")`);
  if (isPlain(v)) for (const [k, x] of Object.entries(v)) assertNoUndefined(x, at ? `${at}.${k}` : k);
  else if (Array.isArray(v)) v.forEach((x, i) => assertNoUndefined(x, `${at}[${i}]`));
}
function applySet(p, data, opts) {
  assertNoUndefined(data, '');
  if (p.startsWith('backup_history/') && cfg.historySetThrows > 0) { cfg.historySetThrows--; throw new Error('14 UNAVAILABLE'); }
  const cur = store.get(p);
  if (opts && opts.mergeFields) {
    const next = clone(cur || {});
    for (const f of opts.mergeFields) next[f] = clone(data[f]);
    store.set(p, next);
  } else if (opts && opts.merge) store.set(p, deepMerge(clone(cur || {}), data));
  else store.set(p, clone(data));
}
class DocRef {
  constructor(p) { this.path = p; }
  async get() {
    if (this.path === 'backup_status/latest' && cfg.statusGetThrows > 0) { cfg.statusGetThrows--; throw new Error('14 UNAVAILABLE'); }
    const d = store.get(this.path);
    return { exists: !!d, data: () => (d ? clone(d) : undefined) };
  }
  async set(data, opts) { applySet(this.path, data, opts); }
}
let txChain = Promise.resolve();
const fakeDb = {
  collection(name) {
    return {
      doc: (id) => new DocRef(`${name}/${id}`),
      add: async (data) => { const id = `auto${++autoId}`; applySet(`${name}/${id}`, data); return new DocRef(`${name}/${id}`); },
    };
  },
  // Transactions are serialised: each one is atomic with respect to the others, which is the
  // property casDrillState relies on.
  runTransaction(fn) {
    const run = txChain.then(async () => {
      const writes = [];
      const tx = { get: (ref) => ref.get(), set: (ref, data, opts) => writes.push([ref.path, data, opts]) };
      const r = await fn(tx);
      if (cfg.failRecordDelete && writes.some(([, d]) => d && d.recoveryDrill && String(d.recoveryDrill.operation || '').startsWith('ops/delete'))) {
        cfg.failRecordDelete = false;
        throw new Error('10 ABORTED: transaction aborted');
      }
      for (const [p, d, o] of writes) applySet(p, d, o);
      return r;
    });
    txChain = run.catch(() => {});
    return run;
  },
};

// ── fake recovery project: admin client (LROs), data client, Storage ───────
// Faithful to the behaviour the drill depends on (google-gax 5 / Firestore admin v1, read from source):
//  - a bulk delete removes only documents that existed when it started; later writes survive it
//    (firestore_admin.proto, BulkDeleteDocuments);
//  - a cancelled import keeps running until the server stops it and may leave partial data;
//  - listCollections lists only collections that hold documents;
//  - FirestoreAdminClient.close() releases the operations channel only if the main stub was started
//    (importDocuments / bulkDeleteDocuments start it; the progress checks and cancel do not).
const cfg = {};
const ops = new Map();
const calls = {};
const rp = new Map(); // recovery project: doc path -> write sequence number
const channels = { open: 0 };
let rpSeq = 0;
let opSeq = 0;
function reset() {
  store.clear();
  ops.clear();
  rp.clear();
  rpSeq = 0;
  autoId = 0;
  opSeq = 0;
  channels.open = 0;
  clock.now = T0;
  Object.assign(cfg, { importThrows: false, importAcceptThenThrow: false, deleteThrows: 0, heartbeat: true, users: true, checkThrows: false, listThrows: false, statusGetThrows: 0, historySetThrows: 0, failRecordDelete: false, deleteGate: null, verifyThrows: 0 });
  Object.assign(calls, { import: 0, del: 0, cancel: [], lastDeleteReq: null, lastImportReq: null });
  store.set('backup_status/latest', { lastBackupPath: 'gs://prix6-backups/2026-12-06T020000-SUNDAY', lastBackupStatus: 'SUCCESS' });
  store.set('users/admin1', { isAdmin: true });
}
const rpWrite = (docPath) => rp.set(docPath, ++rpSeq);
const rpCollections = () => [...new Set([...rp.keys()].map((k) => k.split('/')[0]))].sort();
const backupDocs = () => [
  ...(cfg.heartbeat ? ['system_status/heartbeat'] : []),
  ...(cfg.users ? ['users/u1', 'users/u2'] : []),
  'leagues/l1',
];
// finish an operation: an import writes its documents (all of them, or a partial set when it ends in
// error); a bulk delete removes what existed when it started (nothing when it ends in error).
function finish(name, error, writes) {
  const op = ops.get(name);
  assert.ok(op, `no such operation ${name}`);
  if (op.kind === 'import') (writes || (error ? ['leagues/l1'] : backupDocs())).forEach(rpWrite);
  if (op.kind === 'delete' && !error) for (const [k, seq] of [...rp]) if (seq <= op.cutoff) rp.delete(k);
  Object.assign(op, { done: true, error: error || undefined });
}
class FakeOperationsClient {
  constructor() { this.closed = false; channels.open++; }
  async cancelOperation({ name }) { calls.cancel.push(name); if (ops.get(name)) ops.get(name).cancelRequested = true; }
  close() { if (!this.closed) { this.closed = true; channels.open--; } }
}
class FakeAdmin {
  constructor(o) {
    assert.equal(o.projectId, 'prix6-recovery-test', 'admin client must target the recovery project');
    this.operationsClient = new FakeOperationsClient();
    this._terminated = false;
  }
  _initialize() { if (!this.firestoreAdminStub) { channels.open++; this.firestoreAdminStub = Promise.resolve({ close: () => { channels.open--; } }); } }
  databasePath(p, d) { return `projects/${p}/databases/${d}`; }
  async importDocuments(req) {
    this._initialize();
    if (cfg.importThrows) throw new Error('import refused');
    const name = `ops/import-${++opSeq}`;
    ops.set(name, { kind: 'import', done: false });
    calls.import++;
    calls.lastImportReq = req;
    if (cfg.importAcceptThenThrow) throw new Error('4 DEADLINE_EXCEEDED: deadline exceeded'); // accepted server-side
    return [{ name }];
  }
  async bulkDeleteDocuments(req) {
    this._initialize();
    if (cfg.deleteGate) { const g = cfg.deleteGate; cfg.deleteGate = null; g.reached(); await g.wait; }
    if (cfg.deleteThrows > 0) { cfg.deleteThrows--; throw new Error('delete refused'); }
    const name = `ops/delete-${++opSeq}`;
    ops.set(name, { kind: 'delete', done: false, cutoff: rpSeq });
    calls.del++;
    calls.lastDeleteReq = req;
    return [{ name }];
  }
  async checkImportDocumentsProgress(n) { if (cfg.checkThrows) throw new Error('PERMISSION_DENIED'); const o = ops.get(n); return { name: n, done: o.done, error: o.error }; }
  async checkBulkDeleteDocumentsProgress(n) { if (cfg.checkThrows) throw new Error('PERMISSION_DENIED'); const o = ops.get(n); return { name: n, done: o.done, error: o.error }; }
  close() {
    if (this.firestoreAdminStub && !this._terminated) {
      return this.firestoreAdminStub.then((stub) => { this._terminated = true; stub.close(); this.operationsClient.close(); });
    }
    return Promise.resolve();
  }
}
class FakeDataClient {
  constructor(o) { assert.equal(o.projectId, 'prix6-recovery-test', 'data client must target the recovery project'); }
  collection(name) {
    return {
      doc: (id) => ({ get: async () => {
        if (cfg.verifyThrows > 0) { cfg.verifyThrows--; throw new Error('14 UNAVAILABLE'); }
        return { exists: rp.has(`${name}/${id}`) };
      } }),
      limit: () => ({ get: async () => ({ empty: ![...rp.keys()].some((k) => k.startsWith(`${name}/`)) }) }),
    };
  }
  async listCollections() {
    if (cfg.listThrows) throw new Error('UNAVAILABLE');
    return rpCollections().map((id) => ({ id }));
  }
  async terminate() {}
}
class FakeStorage {
  bucket() {
    return {
      file: () => ({ exists: async () => [true], download: async () => [Buffer.from(JSON.stringify([{ uid: 'a' }, { uid: 'b' }]))] }),
      getFiles: async () => [[{ metadata: { size: '100' } }]],
    };
  }
}
class HttpsError extends Error { constructor(code, msg) { super(msg); this.code = code; } }
const stubs = {
  'firebase-functions/v2/scheduler': { onSchedule: (opts, h) => Object.assign(h, { __opts: opts }) },
  'firebase-functions/v2/https': { onCall: (opts, h) => Object.assign(h, { __opts: opts }), onRequest: (opts, h) => h, HttpsError },
  'firebase-functions/v2/firestore': { onDocumentCreated: (opts, h) => h },
  'firebase-admin/app': { initializeApp: () => ({}) },
  'firebase-admin/firestore': { getFirestore: () => fakeDb, Timestamp: FakeTimestamp },
  'firebase-admin/auth': { getAuth: () => ({}) },
  '@google-cloud/firestore': { Firestore: FakeDataClient, v1: { FirestoreAdminClient: FakeAdmin } },
  '@google-cloud/storage': { Storage: FakeStorage },
};
const realLoad = Module._load;
Module._load = function (request, ...rest) { return Object.prototype.hasOwnProperty.call(stubs, request) ? stubs[request] : realLoad.call(this, request, ...rest); };
const fns = require(path.join(__dirname, '..', 'index.js'));
Module._load = realLoad;

// ── helpers ────────────────────────────────────────────────────────────────
const status = () => store.get('backup_status/latest');
const drill = () => status().recoveryDrill;
const errorLogs = () => [...store.entries()].filter(([k]) => k.startsWith('error_logs/')).map(([, v]) => v.error);
const history = () => [...store.entries()].filter(([k]) => k.startsWith('backup_history/')).map(([, v]) => v);
const tick = () => fns.cleanupRecoveryProject();

const SETTLE = 60 * MIN;
const noLeaks = () => assert.equal(channels.open, 0, 'every admin client channel is closed');

test('schedules and resources', () => {
  assert.equal(fns.runRecoveryTest.__opts.schedule, '0 4 * * 0');
  assert.equal(fns.cleanupRecoveryProject.__opts.schedule, '*/10 * * * *', 'driver runs every day, not only Sunday morning');
  assert.ok(fns.manualSmokeTest.__opts.timeoutSeconds >= 1500, 'manual drive needs its 25 min');
});

test('happy path: start returns at once, poller verifies, bulk delete empties the project', async () => {
  reset();
  await fns.runRecoveryTest();
  assert.equal(calls.import, 1);
  assert.equal(calls.lastImportReq.inputUriPrefix, 'gs://prix6-backups/2026-12-06T020000-SUNDAY/firestore');
  assert.equal(drill().phase, 'import');
  assert.equal(drill().operation, 'ops/import-1');
  assert.equal(status().lastSmokeTestStatus, undefined, 'no result before the import finishes');

  clock.now += 10 * MIN;
  await tick(); // import still running
  assert.equal(drill().phase, 'import');

  finish('ops/import-1');
  clock.now += 10 * MIN;
  await tick(); // verify + record + start the bulk delete
  assert.equal(status().lastSmokeTestStatus, 'SUCCESS');
  assert.equal(status().lastSmokeTestVerification.authUserCount, 2);
  assert.equal(drill().phase, 'cleanup');
  assert.equal(drill().operation, 'ops/delete-2');
  assert.equal(drill().smokeRecorded, true);
  assert.deepEqual(calls.lastDeleteReq.collectionIds, []);
  assert.equal(calls.lastDeleteReq.name, 'projects/prix6-recovery-test/databases/(default)');

  clock.now += 10 * MIN;
  await tick(); // delete still running
  assert.equal(drill().phase, 'cleanup');
  finish('ops/delete-2');
  clock.now += 10 * MIN;
  await tick();
  assert.equal(drill().phase, 'idle');
  assert.equal(drill().lastOutcome, 'complete');
  assert.equal(status().lastRecoveryCleanupStatus, 'SUCCESS');
  assert.deepEqual(rpCollections(), [], 'recovery project empty');
  assert.deepEqual(errorLogs(), []);
  const h = history();
  assert.equal(h.length, 1);
  assert.equal(h[0].status, 'SUCCESS');
  assert.equal(h[0].trigger, 'scheduled');

  clock.now += 10 * MIN;
  await tick(); // idle: nothing happens
  assert.equal(calls.del, 1);
  noLeaks();
});

test('import operation fails: FAILED + error_logs, partial data still deleted', async () => {
  reset();
  await fns.runRecoveryTest();
  finish('ops/import-1', { code: 9, message: 'export missing' });
  assert.deepEqual(rpCollections(), ['leagues'], 'a failed import can leave partial data');
  await tick();
  assert.equal(status().lastSmokeTestStatus, 'FAILED');
  assert.match(status().lastSmokeTestError, /export missing/);
  assert.equal(errorLogs().length, 1);
  assert.match(errorLogs()[0], /PX-7004/);
  assert.equal(drill().phase, 'cleanup');
  finish(drill().operation);
  await tick();
  assert.equal(drill().phase, 'idle');
  assert.equal(status().lastRecoveryCleanupStatus, 'SUCCESS');
  assert.deepEqual(rpCollections(), []);
});

test('verification finds nothing: FAILED, cleanup runs', async () => {
  reset();
  cfg.heartbeat = false;
  cfg.users = false;
  await fns.runRecoveryTest();
  finish('ops/import-1');
  await tick();
  assert.equal(status().lastSmokeTestStatus, 'FAILED');
  assert.match(status().lastSmokeTestError, /neither system_status\/heartbeat nor users/);
  assert.equal(drill().phase, 'cleanup');
  assert.ok(drill().operation);
});

test('import never finishes: cancelled, and the delete waits until the import has stopped', async () => {
  reset();
  await fns.runRecoveryTest();
  clock.now += 3 * 60 * MIN + 1;
  await tick();
  assert.deepEqual(calls.cancel, ['ops/import-1']);
  assert.equal(status().lastSmokeTestStatus, 'FAILED');
  assert.match(status().lastSmokeTestError, /not finished after 180 min/);
  assert.equal(drill().phase, 'cleanup');
  assert.equal(drill().awaitOperation, 'ops/import-1');
  assert.equal(calls.del, 0, 'no delete while the import may still be writing');

  clock.now += 10 * MIN;
  await tick(); // cancel not taken effect yet
  assert.equal(calls.del, 0);

  finish('ops/import-1', { code: 1, message: 'CANCELLED' }, ['users/u1', 'leagues/l1']);
  clock.now += 10 * MIN;
  await tick(); // the import has stopped: delete now
  assert.equal(calls.del, 1);
  assert.equal(drill().awaitOperation, null);
  finish(drill().operation);
  await tick();
  assert.equal(drill().phase, 'idle');
  assert.equal(status().lastRecoveryCleanupStatus, 'SUCCESS');
  assert.equal(status().lastSmokeTestStatus, 'FAILED', 'the drill result stays FAILED');
  assert.deepEqual(rpCollections(), []);
  assert.equal(errorLogs().length, 1);
  noLeaks();
});

test('status checks keep failing: waits, then times out naming the check error', async () => {
  reset();
  await fns.runRecoveryTest();
  cfg.checkThrows = true;
  clock.now += 20 * MIN;
  await tick();
  assert.equal(drill().phase, 'import');
  assert.deepEqual(errorLogs(), []);
  clock.now += 3 * 60 * MIN;
  await tick();
  assert.match(status().lastSmokeTestError, /PERMISSION_DENIED/);
});

test('import request refused: FAILED once, delete waits the settle time', async () => {
  reset();
  cfg.importThrows = true;
  await fns.runRecoveryTest();
  assert.equal(status().lastSmokeTestStatus, 'FAILED');
  assert.match(status().lastSmokeTestError, /could not start the import: import refused/);
  assert.equal(errorLogs().length, 1);
  assert.equal(drill().phase, 'cleanup');
  assert.equal(calls.del, 0, 'the import may have been accepted: no delete yet');
  clock.now += 10 * MIN;
  await tick();
  assert.equal(calls.del, 0, 'still settling');
  clock.now += SETTLE;
  await tick();
  assert.equal(calls.del, 1);
  finish(drill().operation);
  await tick();
  assert.equal(drill().phase, 'idle');
  assert.equal(status().lastRecoveryCleanupStatus, 'SUCCESS');
});

test('import accepted although the request errored, data lands after the delete: caught and deleted again', async () => {
  reset();
  cfg.importAcceptThenThrow = true;
  await fns.runRecoveryTest();
  assert.equal(status().lastSmokeTestStatus, 'FAILED');
  assert.equal(calls.del, 0);
  clock.now += SETTLE + 1;
  await tick(); // delete starts on a still-empty project
  assert.equal(calls.del, 1);
  const del1 = drill().operation;
  finish('ops/import-1'); // the hidden import writes after the delete started
  finish(del1); // so the delete leaves those documents behind
  assert.ok(rpCollections().length > 0);
  await tick(); // bulk delete "done", but the emptiness check finds data
  assert.equal(drill().phase, 'cleanup');
  assert.equal(status().lastRecoveryCleanupStatus, 'FAILED', 'never SUCCESS while data remains');
  assert.match(status().lastRecoveryCleanupError, /still hold data \(leagues, system_status, users\)/);
  clock.now += 16 * MIN;
  await tick(); // retry
  assert.equal(calls.del, 2);
  finish(drill().operation);
  await tick();
  assert.equal(drill().phase, 'idle');
  assert.equal(status().lastRecoveryCleanupStatus, 'SUCCESS');
  assert.deepEqual(rpCollections(), []);
  assert.deepEqual(errorLogs().map((e) => e.match(/PX-\d{4}/)[0]), ['PX-7004', 'PX-7006']);
});

test('bulk delete will not start: retried, then given up loudly', async () => {
  reset();
  cfg.deleteThrows = 99;
  await fns.runRecoveryTest();
  finish('ops/import-1');
  await tick(); // verify ok, delete start fails (attempt 1)
  assert.equal(status().lastSmokeTestStatus, 'SUCCESS');
  assert.equal(status().lastRecoveryCleanupStatus, 'FAILED');
  assert.equal(drill().phase, 'cleanup');
  assert.equal(drill().operation, null);
  assert.equal(drill().cleanupAttempts, 1);
  clock.now += 10 * MIN;
  await tick(); // inside the retry delay: wait
  assert.equal(drill().cleanupAttempts, 1);
  clock.now += 10 * MIN;
  await tick(); // attempt 2
  assert.equal(drill().cleanupAttempts, 2);
  clock.now += 16 * MIN;
  await tick(); // attempt 3
  assert.equal(drill().cleanupAttempts, 3);
  clock.now += 16 * MIN;
  await tick(); // give up
  assert.equal(drill().phase, 'idle');
  assert.equal(drill().lastOutcome, 'cleanup-gave-up');
  assert.match(status().lastRecoveryCleanupError, /gave up after 3 bulk delete attempts/);
  assert.equal(status().lastSmokeTestStatus, 'SUCCESS', 'the verified result is not rewritten');
  assert.ok(errorLogs().every((e) => /PX-7006/.test(e)));
  assert.equal(errorLogs().length, 4);
  noLeaks();
});

test('bulk delete fails once: retried, then completes', async () => {
  reset();
  await fns.runRecoveryTest();
  finish('ops/import-1');
  await tick();
  finish(drill().operation, { code: 13, message: 'internal' });
  await tick(); // failed -> retry claimed
  assert.equal(drill().phase, 'cleanup');
  assert.equal(status().lastRecoveryCleanupStatus, 'FAILED');
  assert.match(status().lastRecoveryCleanupError, /attempt 2 of 3/);
  clock.now += 16 * MIN;
  await tick();
  assert.equal(calls.del, 2);
  finish(drill().operation);
  await tick();
  assert.equal(drill().phase, 'idle');
  assert.equal(status().lastRecoveryCleanupStatus, 'SUCCESS');
  assert.deepEqual(rpCollections(), []);
});

test('data left by an earlier drill is deleted before the import, so verification sees only this backup', async () => {
  reset();
  ['users/old1', 'login_attempts/x', 'email_verification_tokens/t'].forEach(rpWrite); // 29 Nov leftovers
  await fns.runRecoveryTest();
  assert.equal(calls.import, 0, 'no import onto a project that holds data');
  assert.equal(calls.del, 1);
  assert.equal(drill().thenImport, true);
  assert.match(errorLogs()[0], /PX-7006.*held data before the drill \(3 collection/);
  finish(drill().operation);
  clock.now += 10 * MIN;
  await tick(); // proved empty -> import starts
  assert.equal(calls.import, 1);
  assert.equal(drill().phase, 'import');
  assert.equal(status().lastRecoveryCleanupStatus, 'SUCCESS');
  cfg.users = false; // this backup has no users: the old users/old1 must not rescue the check
  cfg.heartbeat = false;
  finish(drill().operation);
  await tick();
  assert.equal(status().lastSmokeTestStatus, 'FAILED');
  finish(drill().operation);
  await tick();
  assert.equal(drill().phase, 'idle');
  assert.deepEqual(rpCollections(), []);
});

test('leftover data that cannot be deleted: the drill does not import and records FAILED', async () => {
  reset();
  rpWrite('users/old1');
  cfg.deleteThrows = 99;
  await fns.runRecoveryTest();
  for (let i = 0; i < 4; i++) { clock.now += 16 * MIN; await tick(); }
  assert.equal(drill().phase, 'idle');
  assert.equal(calls.import, 0);
  assert.equal(status().lastSmokeTestStatus, 'FAILED');
  assert.match(status().lastSmokeTestError, /could not be emptied before the import/);
  assert.match(status().lastRecoveryCleanupError, /gave up/);
});

test('recovery project cannot be listed: start refused loudly, no import', async () => {
  reset();
  cfg.listThrows = true;
  await fns.runRecoveryTest();
  assert.equal(calls.import, 0);
  assert.equal(status().lastSmokeTestStatus, 'FAILED');
  assert.match(status().lastSmokeTestError, /could not check that the recovery project is empty/);
});

test('a scheduled start refuses while the last drill is unfinished, and records it', async () => {
  reset();
  await fns.runRecoveryTest();
  finish('ops/import-1');
  await tick(); // now in cleanup, delete running
  const before = drill();
  clock.now += 20 * MIN;
  await fns.runRecoveryTest();
  assert.equal(calls.import, 1, 'no second import while the cleanup is pending');
  assert.equal(drill().operation, before.operation);
  assert.equal(status().lastSmokeTestStatus, 'FAILED');
  assert.match(status().lastSmokeTestError, /previous restore drill still in phase 'cleanup'/);
});

test('a start first finishes a drill that is already done, then imports', async () => {
  reset();
  await fns.runRecoveryTest();
  finish('ops/import-1');
  await tick();
  finish(drill().operation); // delete finished, but no tick confirmed it
  clock.now += 7 * 24 * 60 * MIN;
  await fns.runRecoveryTest();
  assert.equal(calls.import, 2);
  assert.equal(drill().phase, 'import');
  assert.equal(status().lastRecoveryCleanupStatus, 'SUCCESS');
});

test('two drivers racing on the same step act once', async () => {
  reset();
  await fns.runRecoveryTest();
  finish('ops/import-1');
  await Promise.all([tick(), tick(), tick()]);
  assert.equal(calls.del, 1, 'one bulk delete');
  assert.equal(history().length, 1, 'one history entry');
  assert.equal(drill().phase, 'cleanup');
  assert.deepEqual(errorLogs(), []);
  noLeaks();
});

test('a second invocation during a bulk delete start waits instead of starting another delete', async () => {
  reset();
  cfg.importThrows = true;
  await fns.runRecoveryTest();
  clock.now += SETTLE + 1;
  let release;
  let reached;
  const reachedP = new Promise((r) => { reached = r; });
  cfg.deleteGate = { wait: new Promise((r) => { release = r; }), reached };
  const a = tick(); // claims the start, then blocks inside bulkDeleteDocuments
  await reachedP;
  const b = await fns.cleanupRecoveryProject(); // reads A's claim
  release();
  await a;
  assert.equal(b, undefined);
  assert.equal(calls.del, 1, 'one bulk delete');
  assert.ok(drill().operation);
  assert.ok(!errorLogs().some((e) => /not tracked/.test(e)), 'no untracked operation');
});

test('a cancelled import that never stops: delete goes ahead after AWAIT_IMPORT_MAX, late writes are caught', async () => {
  reset();
  await fns.runRecoveryTest();
  clock.now += 3 * 60 * MIN + 1;
  await tick(); // timeout -> cancel, await the import
  clock.now += 61 * MIN;
  await tick(); // the import still has not reported done: delete anyway
  assert.equal(calls.del, 1);
  assert.equal(drill().awaitOperation, null);
  const del1 = drill().operation;
  finish('ops/import-1', { code: 1, message: 'CANCELLED' }, ['users/u1', 'leagues/l1']); // writes after the delete started
  finish(del1);
  await tick();
  assert.equal(status().lastRecoveryCleanupStatus, 'FAILED');
  assert.match(status().lastRecoveryCleanupError, /still hold data/);
  clock.now += 16 * MIN;
  await tick();
  finish(drill().operation);
  await tick();
  assert.equal(drill().phase, 'idle');
  assert.equal(status().lastRecoveryCleanupStatus, 'SUCCESS');
  assert.deepEqual(rpCollections(), []);
});

test('the delete starts but recording it fails: untracked operation logged, not reported as a failed start', async () => {
  reset();
  await fns.runRecoveryTest();
  finish('ops/import-1');
  cfg.failRecordDelete = true;
  await tick();
  assert.equal(calls.del, 1);
  assert.equal(drill().operation, null);
  assert.equal(status().lastRecoveryCleanupStatus, undefined, 'not a FAILED start');
  assert.equal(errorLogs().length, 1);
  assert.match(errorLogs()[0], /PX-7006.*ops\/delete-2 started but is not tracked \(recording it failed: 10 ABORTED/);
  finish('ops/delete-2'); // the untracked delete still empties the project
  clock.now += 16 * MIN;
  await tick(); // the driver starts a tracked one (harmless)
  assert.equal(calls.del, 2);
  finish(drill().operation);
  await tick();
  assert.equal(drill().phase, 'idle');
  assert.equal(status().lastRecoveryCleanupStatus, 'SUCCESS');
  assert.equal(status().lastSmokeTestStatus, 'SUCCESS');
});

test('recording the smoke result fails: cleanup still runs and the result is written at the end', async () => {
  reset();
  await fns.runRecoveryTest();
  finish('ops/import-1');
  cfg.historySetThrows = 1;
  await tick();
  assert.equal(calls.del, 1, 'cleanup not blocked');
  assert.equal(drill().smokeRecorded, false);
  assert.equal(history().length, 0);
  finish(drill().operation);
  await tick();
  assert.equal(drill().phase, 'idle');
  assert.equal(history().length, 1);
  assert.equal(history()[0].status, 'SUCCESS');
  assert.equal(status().lastRecoveryCleanupStatus, 'SUCCESS');
});

test('a verification read that errors is retried, not reported as a failed backup', async () => {
  reset();
  await fns.runRecoveryTest();
  finish('ops/import-1');
  cfg.verifyThrows = 1;
  await tick();
  assert.equal(drill().phase, 'import', 'retry next run');
  assert.equal(calls.del, 0);
  assert.equal(status().lastSmokeTestStatus, undefined);
  clock.now += 10 * MIN;
  await tick();
  assert.equal(status().lastSmokeTestStatus, 'SUCCESS');
  assert.deepEqual(errorLogs(), []);
});

test('a verification read that keeps erroring fails loudly once the import window is over', async () => {
  reset();
  await fns.runRecoveryTest();
  finish('ops/import-1');
  cfg.verifyThrows = 99;
  clock.now += 3 * 60 * MIN + 1;
  await tick();
  assert.equal(status().lastSmokeTestStatus, 'FAILED');
  assert.match(status().lastSmokeTestError, /verification errored: 14 UNAVAILABLE/);
  assert.equal(calls.del, 1, 'then the data is deleted');
});

test('manual run drives the drill inline to the end, riding out a transient error', { timeout: 10000 }, async () => {
  reset();
  const realSetTimeout = global.setTimeout;
  let polls = 0;
  global.setTimeout = (fn) => {
    polls++;
    clock.now += 20 * 1000;
    if (polls === 2) cfg.statusGetThrows = 1; // one Firestore hiccup mid-drive
    if (polls === 3) finish('ops/import-1');
    if (polls === 5) finish(drill().operation);
    return realSetTimeout(fn, 0);
  };
  try {
    const res = await fns.manualSmokeTest({ auth: { uid: 'admin1' } });
    assert.equal(res.success, true);
    assert.equal(drill().phase, 'idle');
    assert.equal(status().lastRecoveryCleanupStatus, 'SUCCESS');
    assert.equal(history().length, 1);
    assert.equal(history()[0].trigger, 'manual');
    assert.deepEqual(errorLogs(), [], 'a transient error is not a failed drill');
    noLeaks();
  } finally {
    global.setTimeout = realSetTimeout;
  }
});

test('manual run while a drill is in progress: refused without recording a failure', { timeout: 10000 }, async () => {
  reset();
  await fns.runRecoveryTest();
  const realSetTimeout = global.setTimeout;
  global.setTimeout = (fn) => { clock.now += 20 * 1000; return realSetTimeout(fn, 0); };
  try {
    const res = await fns.manualSmokeTest({ auth: { uid: 'admin1' } });
    assert.equal(res.success, false);
    assert.match(res.error, /previous restore drill still in phase 'import'/);
    assert.equal(calls.import, 1, 'no second import');
    assert.equal(status().lastSmokeTestStatus, undefined);
    assert.deepEqual(errorLogs(), []);
  } finally {
    global.setTimeout = realSetTimeout;
  }
});

test('manual run needs an admin', async () => {
  reset();
  await assert.rejects(fns.manualSmokeTest({}), /logged in/);
  store.set('users/u2', { isAdmin: false });
  await assert.rejects(fns.manualSmokeTest({ auth: { uid: 'u2' } }), /Only admins/);
});

test('a tampered backup path is refused before any import', async () => {
  reset();
  store.set('backup_status/latest', { lastBackupPath: 'gs://evil-bucket/x' });
  await fns.runRecoveryTest();
  assert.equal(calls.import, 0);
  assert.equal(status().lastSmokeTestStatus, 'FAILED');
  assert.match(status().lastSmokeTestError, /Invalid backup path/);
});

test.after(() => { Date.now = realDateNow; });
