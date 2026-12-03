// GUID: WHATSAPP_WORKER_INDEX-000-v06
// v04 (2.2.7, 2026-10-12, COST-CONTAINER-001): worker runs only inside race windows — see ../scale-schedule.js.
// v05 (2.2.8, 2026-10-26, SEC-DEPS-2026-10): Node 22 base image (Node 20 EOL) + dependency security patch; no logic change.
// v06 (2.2.9, 2026-12-03, COST-OPEX-MIN-001 step 3): wake on demand — no race windows; the replica
//     starts on a request and scales to zero after the cooldown, so SIGTERM now arrives after every
//     wake. The signal handlers run an ordered graceful stop (see gracefulShutdown) instead of exiting
//     at once, so the in-flight send finishes and the auth state is synced before the socket closes.
import 'dotenv/config';
import crypto from 'crypto';
import express, { Request, Response } from 'express';
import { initializeFirebase } from './firebase-config';
import { WhatsAppClient } from './whatsapp-client';
import { QueueProcessor } from './queue-processor';

const app = express();
const PORT = process.env.PORT || 3000;

// Worker version — bump on every worker change; surfaced on /health for post-deploy verification
// (the container has no About page). Keep in sync with whatsapp-worker/package.json.
const WORKER_VERSION = '2.2.9';

// Add JSON body parser for webhook
app.use(express.json());

let whatsappClient: WhatsAppClient;
let queueProcessor: QueueProcessor;

// GUID: WHATSAPP_WORKER-000-v02
// [Intent] HMAC SHA-256 authentication middleware — verifies that incoming requests originate
//          from the trusted Next.js proxy by checking the X-Hub-Signature-256 header.
//          v02 (2026-09-11, SEC-WA-SECRET-ROT): zero-downtime secret rotation. If
//          WHATSAPP_APP_SECRET_PREVIOUS is set, a signature made with it is ALSO accepted, so the
//          worker can take the new secret first and the app / Cloud Functions can follow at their
//          own rollout pace. Unset PREVIOUS once every caller is on the new secret (it is logged
//          at WARN on every match so lingering callers are visible).
//          The proxy signs the endpoint name (path without leading slash) with WHATSAPP_APP_SECRET.
//          Uses timing-safe comparison (GR#11) to prevent oracle attacks.
// [Inbound Trigger] Applied to all sensitive endpoints (/status, /qr, /ping, /process-queue, /trigger-test).
//                   /health is intentionally left public for Docker HEALTHCHECK and the admin health monitor.
// [Downstream Impact] Rejects any request that lacks or presents an invalid HMAC signature with 401.
//                     Requests from outside the proxy will always fail this check.
function verifyHmacSignature(req: Request, res: Response, next: Function) {
  const secret = process.env.WHATSAPP_APP_SECRET;
  if (!secret) {
    console.error('[auth] WHATSAPP_APP_SECRET is not set');
    res.status(500).json({ error: 'Server misconfigured' });
    return;
  }

  const signature = req.headers['x-hub-signature-256'] as string | undefined;
  if (!signature) {
    res.status(401).json({ error: 'Unauthorized: Missing signature' });
    return;
  }

  // The proxy signs the endpoint name — path without leading slash (e.g. "status", "qr", "ping")
  const endpoint = req.path.slice(1);
  const sigBuf = Buffer.from(signature);

  // Timing-safe comparison to prevent length/timing oracle attacks (GR#11)
  const matches = (key: string): boolean => {
    const expBuf = Buffer.from(`sha256=${crypto.createHmac('sha256', key).update(endpoint).digest('hex')}`);
    return sigBuf.length === expBuf.length && crypto.timingSafeEqual(sigBuf, expBuf);
  };

  if (matches(secret)) {
    next();
    return;
  }

  // v02: rotation grace — accept the previous secret while callers migrate, but make it visible.
  const previous = process.env.WHATSAPP_APP_SECRET_PREVIOUS;
  if (previous && matches(previous)) {
    console.warn(`[auth] Request to /${endpoint} signed with PREVIOUS secret — a caller has not rotated yet`);
    next();
    return;
  }

  res.status(401).json({ error: 'Unauthorized: Invalid signature' });
}

// Health check endpoint — intentionally PUBLIC (no auth)
// Docker HEALTHCHECK and the admin health monitor route both call /health without credentials.
// This endpoint returns no sensitive data; full status with QR requires /status (authenticated).
app.get('/health', (req: Request, res: Response) => {
  const status = whatsappClient?.getStatus() || {
    ready: false,
    qrCode: null,
    storage: 'unknown',
    lastSuccessfulPing: null,
    consecutiveFailures: 0,
  };

  res.json({
    status: 'ok',
    version: WORKER_VERSION,
    whatsapp: {
      connected: status.ready,
      awaitingQR: !!status.qrCode,
      storage: status.storage,
      lastSuccessfulPing: status.lastSuccessfulPing,
      consecutiveFailures: status.consecutiveFailures,
    },
    timestamp: new Date().toISOString(),
  });
});

// Status endpoint with more details
app.get('/status', verifyHmacSignature, async (req: Request, res: Response) => {
  const status = whatsappClient?.getStatus() || {
    ready: false,
    qrCode: null,
    storage: 'unknown',
    lastSuccessfulPing: null,
    consecutiveFailures: 0,
  };

  let groups: Array<{ id: string; name: string }> = [];
  if (status.ready) {
    try {
      groups = await whatsappClient.getGroups();
    } catch (e) {
      console.error('Error getting groups:', e);
    }
  }

  // Calculate time since last ping
  const lastPingAgo = status.lastSuccessfulPing
    ? Math.round((Date.now() - new Date(status.lastSuccessfulPing).getTime()) / 1000)
    : null;

  res.json({
    status: 'ok',
    whatsapp: {
      connected: status.ready,
      awaitingQR: !!status.qrCode,
      storage: status.storage,
      groups: groups.map(g => g.name),
      keepAlive: {
        lastSuccessfulPing: status.lastSuccessfulPing,
        lastPingSecondsAgo: lastPingAgo,
        consecutiveFailures: status.consecutiveFailures,
      },
    },
    timestamp: new Date().toISOString(),
  });
});

// QR Code endpoint (for remote setup)
// SECURITY: CRITICAL - Protected with HMAC signature to prevent session hijacking
app.get('/qr', verifyHmacSignature, (req: Request, res: Response) => {
  const status = whatsappClient?.getStatus();

  if (!status?.qrCode) {
    res.status(404).json({
      error: 'No QR code available',
      reason: status?.ready ? 'Already authenticated' : 'Initializing...',
    });
    return;
  }

  // Return QR code as text (can be scanned from logs or rendered)
  res.type('text/plain').send(status.qrCode);
});

// Manual ping endpoint (for testing keep-alive)
app.post('/ping', verifyHmacSignature, async (req: Request, res: Response) => {
  const status = whatsappClient?.getStatus();

  if (!status?.ready) {
    res.status(503).json({ error: 'WhatsApp not ready' });
    return;
  }

  try {
    const pingResult = await whatsappClient.forceKeepAlivePing();
    res.json({
      success: pingResult.success,
      state: pingResult.state,
      error: pingResult.error,
      timestamp: new Date().toISOString(),
    });
  } catch (error: any) {
    res.status(500).json({
      success: false,
      error: error.message,
      timestamp: new Date().toISOString(),
    });
  }
});

// Manual trigger endpoint (for testing) — SECURITY: auth was missing, now protected
app.post('/trigger-test', verifyHmacSignature, async (req: Request, res: Response) => {
  const status = whatsappClient?.getStatus();

  if (!status?.ready) {
    res.status(503).json({ error: 'WhatsApp not ready' });
    return;
  }

  try {
    const groups = await whatsappClient.getGroups();
    res.json({
      message: 'WhatsApp is ready',
      groups: groups.map(g => ({ id: g.id, name: g.name })),
    });
  } catch (error) {
    res.status(500).json({ error: String(error) });
  }
});

// Process queue endpoint for Container Apps scale-to-zero
// This endpoint is called when a message is queued, triggering scale-up
app.post('/process-queue', verifyHmacSignature, async (req: Request, res: Response) => {
  console.log('📬 Received request to process queue');

  const status = whatsappClient?.getStatus();

  if (!status?.ready) {
    // WhatsApp not ready yet - queue will be processed once ready
    res.json({
      message: 'WhatsApp initializing, queue will be processed when ready',
      status: 'pending',
    });
    return;
  }

  try {
    // Process all pending messages
    await queueProcessor.processAllPending();
    res.json({
      message: 'Queue processing triggered',
      status: 'success',
      timestamp: new Date().toISOString(),
    });
  } catch (error: any) {
    console.error('Error processing queue:', error);
    res.status(500).json({
      error: error.message,
      status: 'error',
      timestamp: new Date().toISOString(),
    });
  }
});

async function main() {
  console.log('🏎️ Prix Six WhatsApp Worker Starting...');
  console.log('='.repeat(50));

  // Initialize Firebase
  initializeFirebase();

  // Start Express server first (for health checks)
  app.listen(PORT, () => {
    console.log(`🌐 Health check server running on port ${PORT}`);
  });

  // Initialize WhatsApp client
  whatsappClient = new WhatsAppClient();

  // Initialize queue processor
  queueProcessor = new QueueProcessor(whatsappClient);

  // Start WhatsApp client
  await whatsappClient.initialize();

  // Wait for WhatsApp to be ready before processing queue (2-minute timeout)
  const READY_TIMEOUT_MS = 120_000;
  const waitForReady = (): Promise<void> => {
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        clearInterval(checkReady);
        reject(new Error('WhatsApp client did not become ready within 2 minutes — may need QR scan or session restore failed'));
      }, READY_TIMEOUT_MS);
      const checkReady = setInterval(() => {
        const status = whatsappClient.getStatus();
        if (status.ready) {
          clearInterval(checkReady);
          clearTimeout(timeout);
          resolve();
        }
      }, 1000);
    });
  };

  console.log('⏳ Waiting for WhatsApp to be ready (timeout: 2 min)...');
  try {
    await waitForReady();
  } catch (err: any) {
    console.warn(`⚠️ ${err.message}`);
    console.warn('⚠️ Server will keep running — QR code is available at /qr endpoint');
    // Don't exit — the Express server is already listening and can serve QR codes
    // Queue processing will start once the client eventually becomes ready
  }

  // Start queue listener
  queueProcessor.startListening();

  console.log('='.repeat(50));
  console.log('✅ Prix Six WhatsApp Worker is running!');
  console.log('='.repeat(50));
}

// GUID: WHATSAPP_WORKER_INDEX-001-v01
// [Intent] COST-OPEX-MIN-001 step 3: ordered graceful stop on SIGTERM/SIGINT. Container Apps sends
//          SIGTERM when it scales the replica to zero (after every wake now) and kills it 30 s later
//          (default terminationGracePeriodSeconds). Order: (1) stop taking queue work, (2) wait up to
//          15 s for the send in hand, (3) close the WhatsApp socket without logout, flush creds and
//          run the final auth sync, (4) exit. A 25 s budget timer forces the exit if any step hangs.
// [Inbound Trigger] SIGTERM from the Container Apps scaler; SIGINT on a local Ctrl+C.
// [Downstream Impact] whatsapp_status/current ends as status 'shutdown' (read by the admin health
//                     route as "asleep"). A send cut off by the budget stays PROCESSING and is
//                     reverted to PENDING by whatsAppQueueWatchdog after 5 min.
const SHUTDOWN_BUDGET_MS = 25_000;
const SEND_DRAIN_MS = 15_000;
let shuttingDown = false;

async function gracefulShutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`🛑 Received ${signal}, shutting down gracefully...`);
  const force = setTimeout(() => {
    console.error(`🛑 Graceful shutdown exceeded ${SHUTDOWN_BUDGET_MS / 1000}s — forcing exit`);
    process.exit(1);
  }, SHUTDOWN_BUDGET_MS);
  force.unref();
  try {
    // Review fix: no reconnect from this moment on (a 'close' during the drain must not start a
    // reconnect storm against a replacement replica); the socket stays open for the send in hand.
    whatsappClient?.markStopping();
    if (queueProcessor) {
      queueProcessor.beginShutdown();
      await queueProcessor.waitForIdle(SEND_DRAIN_MS);
    }
    if (whatsappClient) {
      await whatsappClient.shutdown(signal);
    }
    console.log('🛑 Shutdown complete');
  } catch (err: any) {
    console.error('🛑 Error during graceful shutdown:', err?.message || err);
  }
  process.exit(0);
}

process.on('SIGTERM', () => { void gracefulShutdown('SIGTERM'); });
process.on('SIGINT', () => { void gracefulShutdown('SIGINT'); });

// Start the application
main().catch((error) => {
  console.error('💥 Fatal error:', error);
  process.exit(1);
});
