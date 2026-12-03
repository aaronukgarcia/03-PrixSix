// GUID: LIB_WORKER_WINDOW-000-v02
// [Intent] How is the scale-to-zero WhatsApp worker (Azure Container App) doing, without asking it?
//          v02 (COST-OPEX-MIN-001 step 3, Aaron 2026-12-03, "wake on demand"): the race windows are
//          gone (whatsapp-worker/scale-schedule.js v02). The worker starts when a request reaches it
//          and scales to zero a few minutes later. Container Apps restarts the cooldown on ANY
//          request, so probing the worker would wake an asleep one and keep an awake one from ever
//          scaling in (COST-PROBE-001, hostile review D2). The answer therefore comes only from
//          Firestore: the worker's own status doc, whatsapp_status/current (status on every change,
//          heartbeatAt every 3 min while connected, 'shutdown' when it scales in — worker 2.2.9), and
//          the queue watchdog's admin_configuration/whatsAppQueueWatchdogStatus.
//          v01 (COST-PROBE-001, 2026-10-14) computed race windows from RaceSchedule in lock-step with
//          the KEDA cron rules; there is no lock-step any more.
// [Inbound Trigger] /api/admin/whatsapp/health.
// [Downstream Impact] Pure functions. The route never contacts the worker; it renders
//                     classifyWorkerHealth() and logs via concernLogDecision().

// Heartbeat every 3 min while connected; allow two missed ticks plus slack before calling it asleep.
export const AWAKE_FRESH_MS = 7 * 60 * 1000;
// A concern that has not changed is logged again at most this often.
export const CONCERN_RELOG_MS = 24 * 60 * 60 * 1000;
// A final sync still 'pending' this long after the 'shutdown' write never reported back (force exit).
export const FINAL_SYNC_GRACE_MS = 2 * 60 * 1000;

// Statuses after which the worker is certainly not running (scaled in).
const ASLEEP_STATUSES = new Set(['shutdown']);
// Statuses of a worker connected to WhatsApp.
const HEALTHY_STATUSES = new Set(['ready', 'authenticated', 'keep_alive_ping']);
// Statuses every wake or routine reconnect passes through in its first seconds.
const STARTING_STATUSES = new Set(['initializing', 'reconnecting', 'disconnected']);
// Statuses that mean WhatsApp itself needs a person (QR re-pair).
const NEEDS_REPAIR_STATUSES = new Set(['qr_received', 'auth_failure']);

export type ConcernCode =
    | 'no-status'
    | 'never-connected'
    | 'needs-repair'
    | 'restore-failed'
    | 'unclean-stop'
    | 'unhealthy-status'
    | 'sync-failed'
    | 'queue-attention'
    | 'queue-stale';

// De-dup groups: codes one fault cycles through on every wake share a group, so the log key stays put.
// An unpaired session shows qr_received (needs-repair) and then stops with everReady:false
// (never-connected) on each wake; both are 'cannot connect'.
const CONCERN_GROUP: Record<ConcernCode, string> = {
    'no-status': 'no-status',
    'never-connected': 'cannot-connect',
    'needs-repair': 'cannot-connect',
    'restore-failed': 'restore-failed',
    'unclean-stop': 'unclean-stop',
    'unhealthy-status': 'unhealthy-status',
    'sync-failed': 'sync-failed',
    'queue-attention': 'queue-attention',
    'queue-stale': 'queue-stale',
};

export interface Concern {
    code: ConcernCode; // stable: the log de-dup key is built from codes, never from the text
    text: string;
}

export interface WorkerPresence {
    awake: boolean;
    starting: boolean; // awake and in a transient start-up/reconnect status
    lastStatus: string | null;
    lastSeen: Date | null; // latest of updatedAt / heartbeatAt
    reason: 'fresh' | 'shutdown' | 'stale' | 'no-status';
    // Hostile-review fix (2026-12-03): why the worker needs attention, or null. Without this a
    // logged-out, crash-looping or never-connecting worker rendered as a harmless grey "Asleep".
    concern: Concern | null;
}

// GUID: LIB_WORKER_WINDOW-001-v02
// [Intent] GR#16 / GGR29 safe coercion of a Firestore date field: Timestamp ({seconds}/{_seconds} or
//          toDate()), Date, ISO string or epoch number. Anything else → null, never an Invalid Date.
// [Inbound Trigger] getWorkerPresence, concernLogDecision.
// [Downstream Impact] Pure; a malformed field reads as "never seen", which makes the worker count
//                     as asleep rather than crashing the health route.
export function safeStatusDate(input: unknown): Date | null {
    if (input == null) return null;
    if (input instanceof Date) return Number.isNaN(input.getTime()) ? null : input;
    if (typeof input === 'object') {
        const o = input as { seconds?: unknown; _seconds?: unknown; toDate?: unknown };
        const secs = typeof o.seconds === 'number' ? o.seconds : typeof o._seconds === 'number' ? o._seconds : null;
        if (secs !== null) {
            const d = new Date(secs * 1000);
            return Number.isNaN(d.getTime()) ? null : d;
        }
        if (typeof o.toDate === 'function') {
            try {
                const d = (o.toDate as () => unknown)();
                return d instanceof Date && !Number.isNaN(d.getTime()) ? d : null;
            } catch {
                return null;
            }
        }
        return null;
    }
    if (typeof input === 'string' || typeof input === 'number') {
        const d = new Date(input);
        return Number.isNaN(d.getTime()) ? null : d;
    }
    return null;
}

// GUID: LIB_WORKER_WINDOW-002-v02
// [Intent] Classify whatsapp_status/current. Awake only if the last status is not 'shutdown' AND the
//          worker was seen (updatedAt or heartbeatAt) within AWAKE_FRESH_MS; a worker killed without a
//          graceful stop leaves a non-shutdown status that goes stale after 7 min and reads as asleep.
//          Concerns: no status doc; 'shutdown' after a WhatsApp logout (details.loggedOut), after a
//          final auth save that failed or never reported back (details.finalSync 'failed', or
//          'pending' over FINAL_SYNC_GRACE_MS), or after a run that never connected (details.everReady
//          === false, or wasReady === false on docs without everReady); 'restore_failed' (worker
//          2.2.9 refuses to connect on a partial auth restore); a re-pair status; a stale non-shutdown
//          status (crash, kill, or failing to start); an awake worker in any status that is neither
//          healthy nor a transient start-up status.
// [Inbound Trigger] /api/admin/whatsapp/health.
// [Downstream Impact] Pure. Feeds classifyWorkerHealth().
export function getWorkerPresence(
    statusDoc: Record<string, unknown> | null | undefined,
    now: Date = new Date(),
): WorkerPresence {
    if (!statusDoc) {
        return {
            awake: false, starting: false, lastStatus: null, lastSeen: null, reason: 'no-status',
            concern: { code: 'no-status', text: 'no worker status recorded (whatsapp_status/current missing)' },
        };
    }
    const lastStatus = typeof statusDoc.status === 'string' ? statusDoc.status : null;
    const updatedAt = safeStatusDate(statusDoc.updatedAt);
    const heartbeatAt = safeStatusDate(statusDoc.heartbeatAt);
    const lastSeen =
        updatedAt && heartbeatAt ? (updatedAt > heartbeatAt ? updatedAt : heartbeatAt) : (updatedAt ?? heartbeatAt);
    const details = statusDoc.details && typeof statusDoc.details === 'object' ? (statusDoc.details as Record<string, unknown>) : null;

    if (lastStatus && ASLEEP_STATUSES.has(lastStatus)) {
        const neverConnected = details?.everReady === false || (details?.everReady === undefined && details?.wasReady === false);
        const syncAge = lastSeen ? now.getTime() - lastSeen.getTime() : Infinity;
        let concern: Concern | null = null;
        if (details?.loggedOut === true) {
            // Third review #2: a mid-session logout ends in 'shutdown', which hid the auth_failure.
            concern = { code: 'needs-repair', text: 'WhatsApp logged the device out during the last run; a QR re-pair is needed' };
        } else if (neverConnected) {
            concern = { code: 'never-connected', text: 'last run stopped without ever connecting to WhatsApp (QR re-pair needed, or the connection kept failing)' };
        } else if (details?.finalSync === 'failed') {
            // Third review #3: the session's last save to blob failed; the next wake restores older keys.
            concern = { code: 'sync-failed', text: 'the final auth save to Azure failed on the last shutdown; the next wake may hit decryption errors' };
        } else if (details?.finalSync === 'pending' && syncAge > FINAL_SYNC_GRACE_MS) {
            concern = { code: 'sync-failed', text: 'the final auth save on the last shutdown never reported back (the process was killed mid-save)' };
        }
        return { awake: false, starting: false, lastStatus, lastSeen, reason: 'shutdown', concern };
    }

    const fresh = !!lastSeen && now.getTime() - lastSeen.getTime() <= AWAKE_FRESH_MS;
    const statusConcern = (): Concern | null => {
        if (lastStatus === 'restore_failed') {
            return { code: 'restore-failed', text: 'auth session restore from Azure failed; the worker refuses to connect and Container Apps restarts it' };
        }
        if (lastStatus && NEEDS_REPAIR_STATUSES.has(lastStatus)) {
            return { code: 'needs-repair', text: `WhatsApp needs a QR re-pair (status ${lastStatus})` };
        }
        return null;
    };

    if (!fresh) {
        const concern = statusConcern() ?? {
            code: 'unclean-stop' as const,
            text: `last run ended without a clean stop (last status ${lastStatus ?? 'unknown'}): crashed, killed, or failing to start`,
        };
        return { awake: false, starting: false, lastStatus, lastSeen, reason: lastSeen ? 'stale' : 'no-status', concern };
    }

    if (lastStatus && HEALTHY_STATUSES.has(lastStatus)) {
        return { awake: true, starting: false, lastStatus, lastSeen, reason: 'fresh', concern: null };
    }
    if (lastStatus && STARTING_STATUSES.has(lastStatus)) {
        return { awake: true, starting: true, lastStatus, lastSeen, reason: 'fresh', concern: null };
    }
    const concern = statusConcern() ?? {
        code: 'unhealthy-status' as const,
        text: `worker is up but WhatsApp status is ${lastStatus ?? 'unknown'}`,
    };
    return { awake: true, starting: false, lastStatus, lastSeen, reason: 'fresh', concern };
}

// GUID: LIB_WORKER_WINDOW-003-v01
// [Intent] Hostile-review fix (2026-12-03): read admin_configuration/whatsAppQueueWatchdogStatus
//          (written every 15 min by functions/whatsAppQueueWatchdog) and say whether the queue needs
//          attention: state 'attention'/'error', or messages waiting over 10 min. The worker is only
//          "fine" if the queue it serves is clean.
// [Inbound Trigger] /api/admin/whatsapp/health.
// [Downstream Impact] Pure. A missing or malformed doc returns null (freshness of the watchdog
//                     itself is /health-check CHECK 11's job, not this panel's).
export function getQueueConcern(watchdogDoc: Record<string, unknown> | null | undefined): Concern | null {
    if (!watchdogDoc) return null;
    const state = typeof watchdogDoc.state === 'string' ? watchdogDoc.state : null;
    const stalePending = typeof watchdogDoc.stalePending === 'number' ? watchdogDoc.stalePending : 0;
    const detail = typeof watchdogDoc.detail === 'string' ? watchdogDoc.detail : '';
    if (state === 'attention' || state === 'error') {
        return { code: 'queue-attention', text: `queue watchdog reports ${state}${detail ? ` (${detail})` : ''}` };
    }
    if (stalePending > 0) return { code: 'queue-stale', text: `${stalePending} message(s) waiting over 10 min in whatsapp_queue` };
    return null;
}

export interface WorkerHealth {
    healthy: boolean | null; // null = asleep by design (grey)
    state: 'awake' | 'starting' | 'asleep' | 'attention';
    concerns: Concern[];
    concernKey: string | null; // sorted concern groups (CONCERN_GROUP), the log de-dup key; null when none
    // Third review #1: a wake in progress. Its momentary 'no concern' must not clear the de-dup record,
    // or a crash loop or an unpaired session would log once per restart.
    transient: boolean;
}

// GUID: LIB_WORKER_WINDOW-004-v01
// [Intent] Hostile-review fix D2 (2026-12-03): the panel's answer, from Firestore alone. Any concern
//          → attention (amber, logged on change); awake in a start-up status → starting (amber, not
//          logged: every wake passes through it); awake and connected → awake (green); otherwise
//          asleep (grey).
// [Inbound Trigger] /api/admin/whatsapp/health.
//          transient (a wake in progress) and concernKey (sorted CONCERN_GROUP values, so a fault that
//          cycles through several statuses per wake keeps one key) feed concernLogDecision.
// [Downstream Impact] Pure. healthy:true only for a fresh, connected status.
export function classifyWorkerHealth(presence: WorkerPresence, queueConcern: Concern | null): WorkerHealth {
    const concerns = [presence.concern, queueConcern].filter((c): c is Concern => !!c);
    const transient = presence.awake && presence.starting;
    if (concerns.length > 0) {
        const concernKey = Array.from(new Set(concerns.map((c) => CONCERN_GROUP[c.code]))).sort().join('+');
        return { healthy: false, state: 'attention', concerns, concernKey, transient };
    }
    if (transient) return { healthy: false, state: 'starting', concerns, concernKey: null, transient };
    if (presence.awake) return { healthy: true, state: 'awake', concerns, concernKey: null, transient };
    return { healthy: null, state: 'asleep', concerns, concernKey: null, transient };
}

// GUID: LIB_WORKER_WINDOW-005-v01
// [Intent] Hostile-review fix D3 (2026-12-03): the panel polls every 30 s per open tab, so logging a
//          concern on every poll would write thousands of error_logs a day. Log only when the concern
//          key changes, or again after CONCERN_RELOG_MS if it persists (the watchdog's own pattern,
//          functions/index.js HEALTH-ERRORS-001). Stored in admin_configuration/whatsAppHealthConcern
//          as { key, loggedAt }.
// [Inbound Trigger] /api/admin/whatsapp/health inside a transaction on that doc.
//          transient=true (a wake in progress) never clears or changes a recorded concern (third
//          review #1); it logs only a concern seen with nothing recorded yet (fourth review #3).
// [Downstream Impact] Pure. 'log' → write { key, loggedAt } and logError; 'clear' → write
//                     { key: null } (the next concern logs at once); 'none' → no write.
export function concernLogDecision(
    stored: Record<string, unknown> | null | undefined,
    concernKey: string | null,
    now: Date = new Date(),
    transient: boolean = false,
): 'log' | 'clear' | 'none' {
    const storedKey = typeof stored?.key === 'string' ? stored.key : null;
    // Third review #1: during a wake the classification is momentary, so it never clears or changes a
    // recorded concern (a crash loop or an unpaired session would otherwise log once per restart).
    // Fourth review #3: but a concern seen mid-wake with nothing recorded yet (e.g. messages waiting
    // while the worker cycles reconnects) is still logged.
    if (transient && (concernKey === null || storedKey !== null)) return 'none';
    if (concernKey === null) return storedKey !== null ? 'clear' : 'none';
    if (storedKey !== concernKey) return 'log';
    const loggedAt = safeStatusDate(stored?.loggedAt);
    if (!loggedAt || now.getTime() - loggedAt.getTime() >= CONCERN_RELOG_MS) return 'log';
    return 'none';
}
