// GUID: API_ADMIN_WHATSAPP_HEALTH-000-v05
// @COST COST-OPEX-MIN-001 step 3 (v05, Aaron 2026-12-03, "wake on demand"): there are no race windows
//   any more; the worker starts on a request and scales to zero minutes later. The route NEVER
//   contacts the worker: any request restarts its scale-in cooldown, so the panel's 30-second probe
//   would wake an asleep worker and keep an awake one up while the panel is open (hostile review D2).
//   Health comes from Firestore alone, via lib/worker-window.ts: the worker's status doc
//   (whatsapp_status/current) and the queue watchdog (admin_configuration/whatsAppQueueWatchdogStatus).
//   States: 'awake' (healthy:true, connected), 'starting' (healthy:false, amber, a wake in progress,
//   not logged), 'asleep' (healthy:null, grey, last run stopped cleanly and the queue is clean, not
//   logged), 'attention' (healthy:false, amber: never connected, QR re-pair, restore failed, crash
//   without a clean stop, unhealthy status, or a queue concern). An attention concern writes error_logs
//   only when it appears or changes, and daily while it lasts (de-dup record
//   admin_configuration/whatsAppHealthConcern, review D3), not on every poll.
// @COST COST-PROBE-001 (v04, Aaron 2026-10-14): outside a race window (see lib/worker-window.ts,
//   lock-step with whatsapp-worker/scale-schedule.js) the route returns state:'scheduled_off'
//   WITHOUT contacting the worker. Container Apps ingress scales from zero on any request, so the
//   panel's 30-second probe was cold-starting a billed replica mid-week (Azure Replicas metric,
//   2026-10-14). Scheduled-off is by design and does NOT log.
// @BUGFIX HEALTH-ERRORS-001 (v03): every UNHEALTHY probe result (healthy:false — URL not
//   configured, worker HTTP error, worker unreachable) now writes a registry-shaped error_logs
//   entry via logError, awaited before the response. The amber "sleeping" cold-start state
//   (healthy:null) is degraded-by-design and does NOT log; caller 401/403 do NOT log.
//   (v05: the worker HTTP and network paths are gone with the probe; 'not configured' still logs.)
//   NOTE: the app registry has no WhatsApp-specific key (PX-34xx live only in the functions
//   mirror), so NETWORK_ERROR (PX-9002, "Server unreachable") is the closest GR#7 key here.
// @SECURITY_FIX: Added isAdmin Firestore check to prevent non-admin users from probing internal WhatsApp worker URL and diagnostics (GEMINI-AUDIT-124).
// [Intent] Health check endpoint for WhatsApp Worker interface. Returns the worker's state as
//          recorded in Firestore, without contacting the worker or WhatsApp. Admin-only.
// [Inbound Trigger] GET request from InterfaceHealthMonitor component (auto-refresh every 30s).
// [Downstream Impact] Reads two status docs; writes only the de-dup record
//                     admin_configuration/whatsAppHealthConcern and, on a new concern, error_logs.

import { NextRequest, NextResponse } from 'next/server';
import { verifyAuthToken, generateCorrelationId, getFirebaseAdmin, logError } from '@/lib/firebase-admin';
import { ERRORS } from '@/lib/error-registry';
import { getWorkerPresence, getQueueConcern, classifyWorkerHealth, concernLogDecision } from '@/lib/worker-window';

export const dynamic = 'force-dynamic';

// GUID: API_ADMIN_WHATSAPP_HEALTH-001-v06
// @COST COST-OPEX-MIN-001 (v06): no worker fetch at all; classifyWorkerHealth() over the worker status
//   doc and the queue watchdog, concern logging de-duplicated by concernLogDecision() — see file header.
// @COST COST-PROBE-001 (v05): race-window gate before the worker fetch (superseded by v06).
// @SECURITY_FIX: Added isAdmin Firestore check after token verification (GEMINI-AUDIT-124).
//   Previously any authenticated user could probe the internal WhatsApp worker URL.
// [Intent] GET handler that reports WhatsApp worker health from Firestore (states awake, starting,
//          asleep, attention) without contacting the worker.
// [Inbound Trigger] GET /api/admin/whatsapp/health with Authorization header from admin user.
// [Downstream Impact] Returns JSON { healthy, state, error, details }. Admin-only.
export async function GET(request: NextRequest) {
    const correlationId = generateCorrelationId();

    try {
        // Verify authentication
        const authHeader = request.headers.get('Authorization');
        const verifiedUser = await verifyAuthToken(authHeader);

        if (!verifiedUser) {
            return NextResponse.json(
                { healthy: false, error: 'Unauthorized', correlationId },
                { status: 401 }
            );
        }

        // SECURITY: Verify caller is an admin — any authenticated user can reach this route
        // without this check, exposing the internal WhatsApp worker URL to non-admins.
        const { db } = await getFirebaseAdmin();
        const adminDoc = await db.collection('users').doc(verifiedUser.uid).get();
        if (!adminDoc.exists || !adminDoc.data()?.isAdmin) {
            return NextResponse.json(
                { healthy: false, error: 'Admin access required', correlationId },
                { status: 403 }
            );
        }

        // Check if WhatsApp worker URL is configured
        const workerUrl = process.env.WHATSAPP_WORKER_URL;
        if (!workerUrl) {
            // HEALTH-ERRORS-001: unhealthy (config) — a lost env binding is exactly the
            // BUG-EMAIL-002 silent-failure class. Registry error to error_logs, once per probe.
            await logError({
                correlationId,
                error: new Error(`[${ERRORS.NETWORK_ERROR.code}] WhatsApp health probe: WHATSAPP_WORKER_URL not configured — worker unreachable by definition`),
                context: {
                    route: '/api/admin/whatsapp/health',
                    action: 'health_probe',
                    additionalInfo: { errorKey: ERRORS.NETWORK_ERROR.key, phase: 'config' },
                },
            });
            return NextResponse.json({
                healthy: false,
                error: 'WhatsApp worker URL not configured',
                details: {
                    configured: false,
                    workerUrl: null,
                },
                correlationId,
            });
        }

        // COST-OPEX-MIN-001 / COST-PROBE-001 (hostile review D2): the worker is NEVER contacted from
        // here. Any request restarts its scale-in cooldown, so a 30-second probe would wake an asleep
        // worker and keep an awake one running for as long as the panel is open. Health comes from the
        // worker's own status doc and the queue watchdog (lib/worker-window.ts).
        const [statusSnap, watchdogSnap] = await Promise.all([
            db.collection('whatsapp_status').doc('current').get(),
            db.collection('admin_configuration').doc('whatsAppQueueWatchdogStatus').get(),
        ]);
        const presence = getWorkerPresence(statusSnap.exists ? statusSnap.data() : null);
        const health = classifyWorkerHealth(presence, getQueueConcern(watchdogSnap.exists ? watchdogSnap.data() : null));
        const seen = presence.lastSeen ? presence.lastSeen.toISOString().slice(0, 16).replace('T', ' ') + 'Z' : 'never';
        const concernTexts = health.concerns.map((c) => c.text);

        // HEALTH-ERRORS-001 / review D3: log a concern when it appears or changes (and daily while it
        // lasts), not on every 30-second poll. The transaction stops two open tabs double-logging.
        let decision: 'log' | 'clear' | 'none';
        try {
            const concernRef = db.collection('admin_configuration').doc('whatsAppHealthConcern');
            decision = await db.runTransaction(async (tx) => {
                const snap = await tx.get(concernRef);
                // health.transient: a wake in progress never changes the record (third review #1).
                const d = concernLogDecision(snap.exists ? snap.data() : null, health.concernKey, new Date(), health.transient);
                if (d === 'log') tx.set(concernRef, { key: health.concernKey, loggedAt: new Date(), correlationId });
                if (d === 'clear') tx.set(concernRef, { key: null, clearedAt: new Date() }, { merge: true });
                return d;
            });
        } catch (dedupeError: any) {
            // GR#17: never silent. If the de-dup record cannot be read or written, log the concern anyway.
            console.error(`[whatsapp/health ${correlationId}] concern de-dup failed:`, dedupeError?.message || dedupeError);
            decision = health.concernKey ? 'log' : 'none';
        }
        if (decision === 'log') {
            await logError({
                correlationId,
                error: new Error(`[${ERRORS.NETWORK_ERROR.code}] WhatsApp health: worker needs attention: ${concernTexts.join('; ')}`),
                context: {
                    route: '/api/admin/whatsapp/health',
                    action: 'health_probe',
                    additionalInfo: {
                        errorKey: ERRORS.NETWORK_ERROR.key,
                        phase: 'presence',
                        concernKey: health.concernKey,
                        lastStatus: presence.lastStatus,
                        reason: presence.reason,
                    },
                },
            });
        }

        const statusText = presence.lastStatus ?? 'unknown';
        const error =
            health.state === 'attention'
                ? `Worker needs attention: ${concernTexts.join('; ')} (last seen ${seen}) — not probed`
                : health.state === 'starting'
                    ? `Worker starting (status ${statusText}, last seen ${seen}) — not probed`
                    : health.state === 'asleep'
                        ? `Worker asleep — wakes on demand when a message is queued (last seen ${seen}, last status ${statusText}) — not probed`
                        : null;
        return NextResponse.json({
            healthy: health.healthy,
            state: health.state,
            error,
            details: {
                configured: true,
                workerUrl,
                probed: false,
                lastStatus: presence.lastStatus,
                lastSeen: presence.lastSeen ? presence.lastSeen.toISOString() : null,
                reason: presence.reason,
                concerns: concernTexts,
            },
            ...(health.state === 'attention' ? { correlationId } : {}),
        });

    } catch (error: any) {
        // HEALTH-ERRORS-001: the probe itself crashed — monitoring is blind; registry error.
        await logError({
            correlationId,
            error: new Error(`[${ERRORS.UNKNOWN_ERROR.code}] WhatsApp health probe crashed: ${error.message || String(error)}`),
            context: {
                route: '/api/admin/whatsapp/health',
                action: 'health_probe',
                additionalInfo: { errorKey: ERRORS.UNKNOWN_ERROR.key },
            },
        });
        return NextResponse.json(
            {
                healthy: false,
                error: error.message || 'Internal server error',
                correlationId,
            },
            { status: 500 }
        );
    }
}
