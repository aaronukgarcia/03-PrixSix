// GUID: WHATSAPP_CLIENT-000-v09
// [Intent] WhatsApp client wrapper using Baileys (WebSocket protocol, no Puppeteer/Chromium).
//          Drop-in replacement for the whatsapp-web.js based client — same public interface.
// [Inbound Trigger] Instantiated by index.ts at server startup.
// [Downstream Impact] Provides sendMessage, sendToGroup, getStatus, getGroups, waitForStable,
//                     shutdown for queue-processor, index.ts and Express endpoints. Logs status
//                     changes to Firestore.
//
// @FEATURE (v09, COST-OPEX-MIN-001 step 3 — 2026-12-03, "wake on demand"): the container now stops
//      after every wake (a few minutes after its last request) instead of once per race weekend, so
//      a clean stop matters every time. shutdown() closes the socket WITHOUT logging out, saves creds
//      and runs one final incremental auth sync, so Signal session and sender-key files written since
//      the last 5-minute sync reach blob storage before the replica is killed (losing them is what
//      turns the next wake into badSession / Bad MAC errors). It records status 'shutdown'. The
//      keep-alive tick also writes heartbeatAt on whatsapp_status/current, so the admin health route
//      can tell "up now" from "asleep" from Firestore alone, without a probe that would wake it.
//      Hostile-review fixes (same day): auth state is written back on shutdown ONLY for a paired
//      session (creds.me set) whose restore succeeded — fresh creds from a failed restore would
//      otherwise overwrite the good session in blob; a 1 s settle after sock.end lets in-flight key
//      writes land before the final sync; markStopping() blocks reconnects from the first moment of
//      SIGTERM, before the queue drain.
//      Second-review fixes (same day): a failed restore (3 attempts) writes status 'restore_failed'
//      and initialize() throws, so the worker never connects on a partial auth dir (D5); a logged-out
//      session disables every later upload so the revoked creds are not synced back (D1); 'shutdown'
//      is written before the settle and final sync and carries everReady/loggedOut/writeBack (D6, D7);
//      shutdown keeps the creds.update listeners so Baileys' merger still runs (D8); waitForStable
//      gives up as soon as shutdown begins, so a send cut by shutdown fails inside the drain.
//
// @COST_FIX (v08, COST-BLOB-001 — 2026-09-11): creds.update now calls azureStore.requestSync()
//      (debounced, single-flight, incremental) instead of a full syncToBlob() per event. Combined with
//      the 5-min timer doing the same full re-upload, the worker was issuing ~200k PutBlob/day
//      (2.1M in 11 days, ~£24/month) for 552 auth files that rarely change. See AZURE_STORE-000-v05.
//
// @BUG_FIX (v07, self-inflicted rate-overlimit query storm — 2026-07-03): WhatsApp began returning
// `rate-overlimit` on sends (7am Hot News + submission notices silently FAILED / needed retries), and
// it degraded with socket uptime — worst since minReplicas:1 keep-warm (v3.2.8) made the socket
// persist for days. ROOT CAUSE: groupFetchAllParticipating() — a heavyweight, WhatsApp-rate-limited IQ
// query — was used as a general primitive on THREE hot paths, uncached: (a) the keep-alive ping every
// 180s, (b) waitForStable() before EVERY send, (c) sendToGroup() to resolve the group JID on EVERY
// send + retry. On an always-on socket those IQ queries accumulate against the account's rate limit
// until WhatsApp throttles; then the keep-alive's own 3-strikes-→-reconnect handler tore down a
// healthy socket, whose reconnect fired MORE init-queries — a self-reinforcing spiral. FIX:
//   1. Cache the group JID (resolveGroupJid + jidCache) — sendToGroup does ONE groupFetch on the first
//      send after (re)connect, then reuses the JID. Group JIDs are permanent, so the cache survives
//      reconnects. Removes a groupFetch from every steady-state send.
//   2. waitForStable() no longer runs groupFetch as its probe — it time-gates (continuously open >=
//      STABILIZE_MS) + checks sock.user. The first send's resolveGroupJid still does a real query, so
//      the cold-start false-SENT guard (v05) is preserved for that first send, then the socket is warm.
//   3. Keep-alive is now a LIGHTWEIGHT in-memory liveness check (sock.user + WS readyState), no IQ
//      query, and a `rate-overlimit`-class failure is NOT treated as a dead socket. Real disconnects
//      still arrive via connection.update 'close', which handles reconnect. Net effect: IQ-query volume
//      drops ~10-20x, so the always-on socket stops accumulating the throttle and keep-warm can stay.
// FOLLOW-UP (not in v07): queue-processor retries re-fire immediately (3 in ~14s) with no backoff; a
// rate-overlimit-aware backoff belongs there, but it interacts with the fragile isProcessing single-
// flight (which drops concurrent messages) so it was deferred to avoid a regression in the queue model.
//
// @BUG_FIX (v06, SELF-INFLICTED connectionReplaced storm — 2026-06-26): the flap that "looked like a
// second device" was the worker fighting ITS OWN orphaned sockets. connectSocket() created a new
// Baileys socket WITHOUT ending the previous one, and TWO paths (the connection 'close' handler AND
// the keep-alive 3-fail handler) each scheduled a reconnect with no single-flight guard. After any
// disconnect (WhatsApp restartRequired/timedOut), a scheduled reconnect spun up a 2nd socket on the
// same creds → connectionReplaced → which scheduled ANOTHER reconnect → a self-perpetuating ~10s
// (== RECONNECT_DELAY_MS) storm. FIX: (1) scheduleReconnect() single-flight guard so only one
// reconnect is ever pending; (2) connectSocket() tears down the old socket (removeAllListeners + end)
// before creating a new one, so two sockets never run on the same credentials. The earlier
// "external competitor / re-pair" theory was a dead end (Azure swept clean, flap period == our own
// reconnect timer).
//
// @BUG_FIX (v05, cold-start false-SENT — 2026-06-20): the connection reports `isReady` the instant
// Baileys' socket opens, but the socket isn't yet usable — its init-queries window is still settling
// (we observe `getUSyncDevices` 408 timeouts right after open). A queued message relayed in that
// window resolves locally (marked SENT) but WhatsApp may never receive it — the reported "7am +
// prediction didn't arrive" symptom. FIX: waitForStable() — only treat the connection as send-ready
// once it has been continuously OPEN for STABILIZE_MS *and* a real query (groupFetchAllParticipating)
// succeeds. queue-processor awaits this before every send. A reconnect resets the timer. This is the
// same settle the 7am Cloud Function does via warmAndWaitReady, now applied to ALL queued messages.

import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  WASocket,
  ConnectionState,
} from '@whiskeysockets/baileys';
import pino from 'pino';
import { AzureBlobAuthStore } from './azure-store';
import { getFirestore } from './firebase-config';
import * as path from 'path';

// Use Azure Blob Storage in production (when connection string is set)
const useAzureStorage = !!process.env.AZURE_STORAGE_CONNECTION_STRING;

// Keep-alive interval for Firestore status monitoring (Baileys handles WS keep-alive internally)
const KEEP_ALIVE_INTERVAL_MS = 3 * 60 * 1000;

// Reconnect delay after disconnect
const RECONNECT_DELAY_MS = 10000;

// Auth folder paths
const AUTH_DIR_DOCKER = '/app/auth_info';
const AUTH_DIR_WINDOWS = path.join(process.cwd(), 'auth_info');
const isWindows = process.platform === 'win32';

// Status types for logging (same as v03 for Firestore compatibility)
type WhatsAppStatus = 'initializing' | 'qr_received' | 'authenticated' | 'ready' | 'disconnected' | 'auth_failure' | 'keep_alive_ping' | 'keep_alive_fail' | 'reconnecting' | 'shutdown' | 'restore_failed';

export class WhatsAppClient {
  private sock: WASocket | null = null;
  private isReady: boolean = false;
  private azureStore: AzureBlobAuthStore | null = null;
  private qrCodeData: string | null = null;
  private keepAliveInterval: NodeJS.Timeout | null = null;
  private lastStatus: WhatsAppStatus = 'initializing';
  private consecutiveFailures: number = 0;
  private lastSuccessfulPing: Date | null = null;
  private authDir: string;
  private shouldReconnect: boolean = true;
  // Single-flight reconnect guard (v06): true while a reconnect timer is pending, so the 'close'
  // handler and the keep-alive-fail handler can never schedule two overlapping reconnects.
  private reconnecting: boolean = false;
  private groupNameCache: Map<string, string> = new Map();
  // v07: cache of lowercased group-name search term -> resolved group JID. Group JIDs are permanent,
  // so this survives reconnects and eliminates a groupFetchAllParticipating() on every steady-state
  // send. Invalidated for a specific entry only if a send to that cached JID throws (stale JID).
  private jidCache: Map<string, string> = new Map();
  // Timestamp (ms) of the most recent successful 'open'. Reset to null on close. Used by
  // waitForStable() to require the socket has been continuously open long enough to settle.
  private readyAt: number | null = null;
  // How long the connection must be continuously open before we trust it for sends (see v05 @BUG_FIX).
  private readonly STABILIZE_MS = 15000;
  // v09: the saveCreds of the current socket, so shutdown() can flush creds.json before the final
  // blob sync; and a one-way stop flag so a reconnect timer that fires after shutdown() is a no-op.
  private saveCreds: (() => Promise<void>) | null = null;
  private stopped: boolean = false;
  // v09 review fix: the live creds object of the current socket (Baileys mutates it in place on
  // creds.update), so shutdown() can tell a paired session (creds.me set) from fresh unpaired creds.
  private authCreds: { me?: unknown } | null = null;
  // How long shutdown() waits after closing the socket for Baileys' in-flight key writes to land.
  private readonly SETTLE_AFTER_END_MS = 1000;
  // Second review D7: true once this process has reached 'open' at least once ('wasReady' only says
  // whether it was connected at the moment SIGTERM arrived).
  private everReady: boolean = false;
  // Second review D1: set when WhatsApp logs the device out; the revoked session must never be saved.
  private loggedOut: boolean = false;

  constructor() {
    this.authDir = isWindows ? AUTH_DIR_WINDOWS : AUTH_DIR_DOCKER;
  }

  /**
   * Initialize the Baileys WhatsApp client.
   * Restores session from Azure Blob if available, otherwise starts fresh (QR scan needed).
   */
  async initialize(): Promise<void> {
    console.log('\n' + '='.repeat(50));
    console.log('🚀 Initialising WhatsApp client (Baileys)...');
    console.log(`📂 Auth dir: ${this.authDir}`);
    console.log(`☁️ Storage: ${useAzureStorage ? 'Azure Blob' : 'Local filesystem'}`);
    console.log('='.repeat(50) + '\n');

    await this.logStatusChange('initializing');

    // Set up Azure session persistence if configured
    if (useAzureStorage) {
      const connectionString = process.env.AZURE_STORAGE_CONNECTION_STRING!;
      const containerName = process.env.AZURE_STORAGE_CONTAINER || 'whatsapp-session';
      this.azureStore = new AzureBlobAuthStore(connectionString, this.authDir, containerName);
      // The container check runs inside each restore attempt (third review #5).
      const restore = await this.azureStore.restoreFromBlob();
      if (restore === 'failed') {
        // Second review D5: never connect on a partial auth dir. Exit via main().catch, so Container
        // Apps restarts the container and the next start retries the restore; queued messages stay
        // PENDING for the watchdog to re-wake.
        await this.logStatusChange('restore_failed', { attempts: 3 });
        throw new Error('Auth restore from Azure failed after 3 attempts; not connecting on a partial session');
      }
    }

    await this.connectSocket();
  }

  /**
   * Create and connect the Baileys WebSocket
   */
  private async connectSocket(): Promise<void> {
    // A reconnect (if one was pending) is now being consumed — clear the guard so a future
    // disconnect can schedule the NEXT one, but not until then.
    this.reconnecting = false;

    // v09: never open a socket after shutdown() — a reconnect timer can outlive the stop.
    if (this.stopped) return;

    // Tear down any previous socket BEFORE creating a new one, so we never run two sockets on the
    // same credentials (that self-replacement is the v06 connectionReplaced storm). Remove listeners
    // first so the old socket's 'close' can't fire our handler and schedule yet another reconnect.
    if (this.sock) {
      try { (this.sock.ev as any).removeAllListeners(); } catch { /* ignore */ }
      try { this.sock.end(undefined as any); } catch { /* ignore */ }
      this.sock = null;
    }

    const { state, saveCreds } = await useMultiFileAuthState(this.authDir);
    this.saveCreds = saveCreds;
    this.authCreds = state.creds as { me?: unknown };
    const { version } = await fetchLatestBaileysVersion();
    if (this.stopped) return; // shutdown() ran while we were awaiting — do not open a socket now

    const logger = pino({ level: process.env.LOG_LEVEL || 'warn' });

    this.sock = makeWASocket({
      version,
      auth: state,
      logger,
      printQRInTerminal: true,
      // Don't mark messages as read automatically
      markOnlineOnConnect: false,
    });

    // Credential updates — save locally and sync to Azure
    this.sock.ev.on('creds.update', async () => {
      await saveCreds();
      // While stopping, shutdown() decides what (if anything) is written back; no new syncs from here.
      if (this.stopped) return;
      // v08 (COST-BLOB-001): debounced incremental sync — creds.update bursts collapse into one
      // upload of only the changed files, instead of a full re-upload of every auth file per event.
      if (this.azureStore) {
        this.azureStore.requestSync();
      }
    });

    // Connection state changes — maps to our status events
    this.sock.ev.on('connection.update', async (update: Partial<ConnectionState>) => {
      const { connection, lastDisconnect, qr } = update;

      // QR code available
      if (qr) {
        this.qrCodeData = qr;
        await this.logStatusChange('qr_received', { qrLength: qr.length });
        console.log('\n' + '='.repeat(50));
        console.log('📱 SCAN THIS QR CODE WITH WHATSAPP:');
        console.log('='.repeat(50));
        console.log('QR Data (first 50 chars):', qr.substring(0, 50) + '...');
        console.log('='.repeat(50) + '\n');
      }

      // Connected successfully
      if (connection === 'open') {
        this.isReady = true;
        this.everReady = true;
        this.readyAt = Date.now(); // start the stabilization clock (see waitForStable)
        this.qrCodeData = null;
        this.consecutiveFailures = 0;
        this.lastSuccessfulPing = new Date();
        this.shouldReconnect = true;

        const clientInfo = {
          pushname: this.sock?.user?.name || 'unknown',
          platform: 'baileys',
          phone: this.sock?.user?.id?.split(':')[0] || 'unknown',
        };

        await this.logStatusChange('authenticated');
        await this.logStatusChange('ready', clientInfo);
        console.log('✅ WhatsApp client is ready!');
        console.log('📱 Connected as:', clientInfo.pushname);

        // Start keep-alive monitoring and Azure periodic sync
        this.startKeepAlive();
        if (this.azureStore) {
          this.azureStore.startPeriodicSync();
        }
      }

      // Disconnected
      if (connection === 'close') {
        this.isReady = false;
        this.readyAt = null; // reset the stabilization clock; next 'open' restarts the settle
        this.stopKeepAlive();

        const statusCode = (lastDisconnect?.error as any)?.output?.statusCode;
        const reason = DisconnectReason[statusCode] || `code ${statusCode}`;

        await this.logStatusChange('disconnected', { reason, statusCode });
        console.log('⚠️ WhatsApp disconnected:', reason);

        // If logged out, clear session and stop
        if (statusCode === DisconnectReason.loggedOut) {
          await this.logStatusChange('auth_failure', { message: 'Logged out by WhatsApp' });
          console.error('❌ Logged out — session cleared. QR scan required on next restart.');
          this.shouldReconnect = false;
          this.loggedOut = true;
          if (this.azureStore) {
            // Second review D1 / third review #6: block every later upload, wait for a sync in flight,
            // then clear the revoked session, so nothing writes it back over the cleared blob.
            await this.azureStore.clearForLogout();
          }
          return;
        }

        // Auto-reconnect for all other disconnect reasons (single-flight — see scheduleReconnect).
        if (this.shouldReconnect) {
          await this.logStatusChange('reconnecting', { afterReason: reason });
          this.scheduleReconnect(reason);
        }
      }
    });

    // Incoming messages — log Prix6.Win group messages to Firestore
    this.sock.ev.on('messages.upsert', ({ messages }) => {
      for (const msg of messages) {
        if (!msg.key.fromMe && msg.message) {
          const text = msg.message.conversation || msg.message.extendedTextMessage?.text || '';
          if (!text) continue;

          const remoteJid = msg.key.remoteJid || '';
          console.log(`📨 Message from ${remoteJid}: ${text.substring(0, 50)}...`);

          // Log Prix6.Win group messages to Firestore (fire-and-forget)
          if (remoteJid.endsWith('@g.us')) {
            this.logGroupMessage(remoteJid, msg.key.participant || '', text).catch(() => {});
          }
        }
      }
    });
  }

  /**
   * Schedule a single reconnect after RECONNECT_DELAY_MS. Single-flight: if a reconnect is already
   * pending (this.reconnecting), do nothing — this is what prevents the 'close' handler and the
   * keep-alive-fail handler from each spawning a socket and triggering the connectionReplaced storm.
   * The guard is cleared at the top of connectSocket() when the pending reconnect actually runs.
   */
  private scheduleReconnect(reason: string): void {
    if (!this.shouldReconnect) return;
    if (this.reconnecting) {
      console.log(`↩️  Reconnect already pending — ignoring duplicate trigger (${reason})`);
      return;
    }
    this.reconnecting = true;
    console.log(`🔄 Reconnecting in ${RECONNECT_DELAY_MS / 1000}s... (${reason})`);
    setTimeout(() => this.connectSocket().catch(e => console.error('Reconnect failed:', e?.message)), RECONNECT_DELAY_MS);
  }

  /**
   * Wait until the connection is genuinely send-ready: continuously OPEN for at least STABILIZE_MS
   * with an authenticated socket (sock.user set). Resolves true when stable, false if it can't
   * stabilise within timeoutMs. Called by the queue-processor before every send to avoid the
   * cold-start false-SENT (a relay on a just-opened, not-yet-settled socket that resolves locally but
   * never reaches WhatsApp). A reconnect resets readyAt, so this re-waits the full settle.
   *
   * v07: previously this probed with groupFetchAllParticipating() — a rate-limited IQ query — on every
   * send, a major driver of the rate-overlimit throttle. The STABILIZE_MS time-gate already clears the
   * post-open settle window (the getUSyncDevices 408s occur in the first few seconds), and the first
   * send's resolveGroupJid() still issues ONE real query, so the false-SENT guard is preserved for the
   * first send while steady-state sends no longer each pay an IQ query here.
   */
  async waitForStable(timeoutMs: number = 90000): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      // Shutdown has begun: give up now so the send fails inside the drain and goes back PENDING
      // without spending a retry (queue-processor), instead of outliving the drain.
      if (this.stopped) return false;
      if (
        this.isReady && this.sock && this.sock.user &&
        this.readyAt !== null && (Date.now() - this.readyAt) >= this.STABILIZE_MS
      ) {
        return true;
      }
      await new Promise((resolve) => setTimeout(resolve, 2000));
    }
    console.error(`❌ waitForStable: connection did not stabilise within ${timeoutMs / 1000}s`);
    return false;
  }

  /**
   * Send a message to a specific chat ID (JID)
   */
  async sendMessage(chatId: string, message: string): Promise<boolean> {
    if (!this.isReady || !this.sock) {
      console.error('❌ Cannot send message — WhatsApp not ready');
      return false;
    }

    try {
      await this.sock.sendMessage(chatId, { text: message });
      console.log(`✅ Message sent to ${chatId}`);
      return true;
    } catch (error: any) {
      console.error(`❌ Failed to send message to ${chatId}:`, error.message);
      return false;
    }
  }

  /**
   * Resolve a group name (case-insensitive substring match) to its permanent JID, caching the result.
   * v07: this is the ONLY steady-state caller of groupFetchAllParticipating() on the send path, and it
   * runs it at most once per group per (re)connect — a cache hit on every subsequent send. Populates
   * groupNameCache (jid -> subject) as a side effect so inbound logging benefits too.
   */
  private async resolveGroupJid(groupName: string): Promise<string | null> {
    const searchName = groupName.toLowerCase();
    const cached = this.jidCache.get(searchName);
    if (cached) return cached;
    if (!this.sock) return null;

    const groups = await this.sock.groupFetchAllParticipating();
    for (const [jid, data] of Object.entries(groups)) {
      this.groupNameCache.set(jid, data.subject);
    }
    const match = Object.entries(groups).find(([, data]) =>
      data.subject.toLowerCase().includes(searchName)
    );
    if (!match) {
      const available = Object.values(groups).map(g => g.subject);
      console.error(`❌ Group "${groupName}" not found. Available groups:`, available);
      return null;
    }
    this.jidCache.set(searchName, match[0]);
    return match[0];
  }

  /**
   * Send a message to a WhatsApp group by name (case-insensitive substring match).
   * v07: resolves the JID via the cache (one groupFetch per (re)connect, not per send). If a send to a
   * cached JID throws, the cache entry is invalidated so the next attempt re-resolves it.
   */
  async sendToGroup(groupName: string, message: string): Promise<boolean> {
    if (!this.isReady || !this.sock) {
      console.error('❌ Cannot send to group — WhatsApp not ready');
      return false;
    }

    try {
      const groupJid = await this.resolveGroupJid(groupName);
      if (!groupJid) return false;

      try {
        await this.sock.sendMessage(groupJid, { text: message });
      } catch (sendErr) {
        // A cached JID could (rarely) be stale — drop it so the next retry re-resolves fresh.
        this.jidCache.delete(groupName.toLowerCase());
        throw sendErr;
      }
      console.log(`✅ Message sent to group "${groupName}" (${groupJid})`);
      return true;
    } catch (error: any) {
      console.error(`❌ Failed to send to group "${groupName}":`, error.message);
      return false;
    }
  }

  /**
   * v09 (COST-OPEX-MIN-001): graceful stop for scale-in. Called by index.ts on SIGTERM, after the
   * queue processor has finished any in-flight send. Order matters:
   *   1. stop reconnects and keep-alive, so nothing re-opens a socket behind us;
   *   2. close the socket WITHOUT logout (sock.end, not sock.logout) — the linked-device session must
   *      survive to the next wake; listeners are removed first so the 'close' does not schedule a
   *      reconnect or log a spurious 'disconnected';
   *   3. flush creds.json and run one final incremental blob sync (only changed files upload);
   *   4. record status 'shutdown' so the admin health route reports "asleep" without probing.
   * Never throws: every step is best-effort, because the replica is killed ~30 s after SIGTERM anyway.
   */
  async shutdown(reason: string): Promise<void> {
    this.markStopping();
    this.stopKeepAlive();
    const wasReady = this.isReady;
    this.isReady = false;
    this.readyAt = null;

    if (this.sock) {
      // Second review D8: remove only OUR status and message listeners. The creds.update listeners
      // stay, so Baileys' internal merger (Socket/socket.js) still folds a late creds update into the
      // creds object saveCreds writes; our own creds.update handler saves locally and, now that
      // `stopped` is set, starts no sync.
      try { (this.sock.ev as any).removeAllListeners('connection.update'); } catch { /* ignore */ }
      try { (this.sock.ev as any).removeAllListeners('messages.upsert'); } catch { /* ignore */ }
      try { this.sock.end(undefined as any); } catch { /* ignore */ }
      this.sock = null;
    }

    // Review fixes: only a PAIRED session whose restore succeeded and which WhatsApp has not logged
    // out is written back. Fresh creds from an empty restore have no `me`; a failed restore never
    // connects (initialize throws); a logged-out session was cleared from blob and must stay cleared.
    const paired = !!this.authCreds?.me;
    const uploadsDisabled = this.azureStore?.isUploadDisabled() ?? false;
    const writeBack = paired && !this.loggedOut && !uploadsDisabled;

    // Second review D6: record the clean stop BEFORE the settle and the final sync, so a sync that
    // overruns the 25 s budget (index.ts force exit) still leaves 'shutdown' rather than a stale
    // 'ready' that the panel would read as a crash.
    // finalSync: 'pending' now, then 'ok' or 'failed' once the final sync returns (third review #3).
    await this.logStatusChange('shutdown', {
      reason, wasReady, everReady: this.everReady, paired, loggedOut: this.loggedOut, writeBack,
      // Fourth review #5: only an Azure-backed worker has a final sync to wait for.
      finalSync: writeBack && this.azureStore ? 'pending' : 'skipped',
    });

    if (!writeBack) {
      console.warn(`🛑 shutdown: auth state NOT written back (paired=${paired}, loggedOut=${this.loggedOut}, uploadsDisabled=${uploadsDisabled})`);
      this.azureStore?.stopTimers();
      return;
    }

    // Let key writes Baileys started before sock.end (e.g. decrypting a late inbound message) land,
    // so the final sync does not read a file mid-write. The sync also refuses unparseable JSON.
    await new Promise((resolve) => setTimeout(resolve, this.SETTLE_AFTER_END_MS));
    try {
      if (this.saveCreds) await this.saveCreds();
    } catch (err: any) {
      console.error('🛑 shutdown: saveCreds failed:', err?.message || err);
    }

    if (this.azureStore) {
      let synced = false;
      try {
        synced = await this.azureStore.stopSync();
        console.log(synced ? '☁️ shutdown: final auth sync done' : '☁️ shutdown: final auth sync FAILED');
      } catch (err: any) {
        console.error('☁️ shutdown: final auth sync failed:', err?.message || err);
      }
      await this.writeShutdownSyncResult(synced ? 'ok' : 'failed');
    }
  }

  /**
   * v09 review fix: called by index.ts the moment SIGTERM arrives, BEFORE the queue drain. From here
   * on no reconnect is scheduled and no new socket opens, so a 'close' during the drain (for example
   * connectionReplaced by a replacement replica) cannot start a reconnect storm. The open socket
   * stays up for the send in hand.
   */
  markStopping(): void {
    this.stopped = true;
    this.shouldReconnect = false;
  }

  /**
   * v09: heartbeat for the admin health route — one merge write on whatsapp_status/current per
   * keep-alive tick while connected (every 3 min, only while a replica is up). No log entry.
   */
  /**
   * Third review #3: record the final sync's outcome on the 'shutdown' status (details.finalSync) without
   * touching status or updatedAt, so the health panel can flag a session whose last save failed.
   */
  private async writeShutdownSyncResult(result: 'ok' | 'failed'): Promise<void> {
    try {
      await getFirestore().collection('whatsapp_status').doc('current').set(
        // loggedOut too: a logout that lands during the drain (after the 'shutdown' write) must still
        // read as a QR re-pair, not as a failed save (fourth review #1).
        { details: { finalSync: result, loggedOut: this.loggedOut } },
        { merge: true },
      );
    } catch (error) {
      console.error('Failed to record final sync result:', error);
    }
  }

  private async writeHeartbeat(): Promise<void> {
    if (this.stopped) return; // fourth review #2
    try {
      await getFirestore().collection('whatsapp_status').doc('current').set(
        // Third review #7: re-assert this replica's status too, so a late 'shutdown' from an old
        // replica (revision rollout overlap) is corrected within one keep-alive tick.
        { heartbeatAt: new Date(), status: this.lastStatus },
        { merge: true },
      );
    } catch (error) {
      console.error('Failed to write heartbeat:', error);
    }
  }

  /**
   * Get current client status (same shape as v03 for admin UI compatibility)
   */
  getStatus(): {
    ready: boolean;
    qrCode: string | null;
    storage: string;
    lastSuccessfulPing: Date | null;
    consecutiveFailures: number;
  } {
    return {
      ready: this.isReady,
      qrCode: this.qrCodeData,
      storage: useAzureStorage ? 'azure' : 'local',
      lastSuccessfulPing: this.lastSuccessfulPing,
      consecutiveFailures: this.consecutiveFailures,
    };
  }

  /**
   * Get all groups as array of {id, name}
   */
  async getGroups(): Promise<Array<{ id: string; name: string }>> {
    if (!this.isReady || !this.sock) return [];

    try {
      const groups = await this.sock.groupFetchAllParticipating();
      return Object.entries(groups).map(([jid, data]) => ({
        id: jid,
        name: data.subject,
      }));
    } catch (error: any) {
      console.error('Failed to fetch groups:', error.message);
      return [];
    }
  }

  /**
   * Manual keep-alive ping for testing/debugging
   */
  async forceKeepAlivePing(): Promise<{ success: boolean; state?: string; error?: string }> {
    if (!this.isReady || !this.sock) {
      return { success: false, error: 'WhatsApp not ready' };
    }

    try {
      const groups = await this.sock.groupFetchAllParticipating();
      const state = this.sock.user ? 'CONNECTED' : 'DISCONNECTED';
      this.lastSuccessfulPing = new Date();
      this.consecutiveFailures = 0;
      return { success: true, state };
    } catch (error: any) {
      this.consecutiveFailures++;
      return { success: false, error: error.message };
    }
  }

  /**
   * Start keep-alive monitoring — periodically pings WhatsApp and logs to Firestore
   */
  private startKeepAlive(): void {
    if (this.keepAliveInterval) clearInterval(this.keepAliveInterval);

    console.log(`⏰ Starting keep-alive monitoring (every ${KEEP_ALIVE_INTERVAL_MS / 1000}s)`);
    this.keepAliveInterval = setInterval(() => this.performKeepAlivePing(), KEEP_ALIVE_INTERVAL_MS);
  }

  private stopKeepAlive(): void {
    if (this.keepAliveInterval) {
      clearInterval(this.keepAliveInterval);
      this.keepAliveInterval = null;
      console.log('⏰ Keep-alive stopped');
    }
  }

  private async performKeepAlivePing(): Promise<void> {
    if (!this.isReady || !this.sock) return;

    // v07: LIGHTWEIGHT liveness only — NO groupFetchAllParticipating() (that IQ query was the main
    // driver of the rate-overlimit throttle). Baileys keeps the WS alive itself and emits
    // connection.update 'close' on real disconnects (which drives reconnect). Here we merely observe
    // the socket: an authenticated user + an OPEN WebSocket means healthy. A throttle (rate-overlimit)
    // is NOT a dead socket, so it must never trigger a reconnect the way the old query-failure path did.
    const ws: any = (this.sock as any).ws;
    const wsState = ws?.readyState;
    const wsOpen = wsState === undefined ? true : (wsState === 1 /* WebSocket.OPEN */);
    const connected = !!this.sock.user && wsOpen;

    if (connected) {
      this.lastSuccessfulPing = new Date();
      this.consecutiveFailures = 0;
      // Fourth review #4: a recovered blip must not leave keep_alive_fail behind (the heartbeat
      // re-asserts lastStatus, and the panel reads keep_alive_fail as unhealthy).
      if (this.lastStatus === 'keep_alive_fail') {
        await this.logStatusChange('ready', { recoveredFrom: 'keep_alive_fail' });
      }
      await this.writeHeartbeat(); // v09: lets the health route see "up now" without probing

      // Log to Firestore ~10% of the time to reduce spam
      if (Math.random() < 0.1) {
        await this.logStatusChange('keep_alive_ping', {
          state: 'CONNECTED',
          timestamp: new Date().toISOString(),
        });
      }
      return;
    }

    // Not connected at the socket level — this is a genuine liveness problem, not a rate limit.
    this.consecutiveFailures++;
    console.warn(`⚠️ Keep-alive: socket not healthy (user=${!!this.sock.user}, wsState=${wsState}) — failure ${this.consecutiveFailures}`);
    await this.logStatusChange('keep_alive_fail', {
      error: `socket not healthy (wsState=${wsState})`,
      consecutiveFailures: this.consecutiveFailures,
    });

    // After 3 consecutive genuinely-unhealthy checks, force a reconnect (single-flight guarded).
    if (this.consecutiveFailures >= 3) {
      console.warn('⚠️ 3+ consecutive unhealthy keep-alive checks — reconnecting...');
      this.isReady = false;
      this.stopKeepAlive();
      await this.logStatusChange('reconnecting', { afterReason: '3+ unhealthy keep-alive checks' });
      this.scheduleReconnect('3+ unhealthy keep-alive checks');
    }
  }

  /**
   * Log an inbound group message to Firestore (whatsapp_messages collection).
   * Only logs messages from the target group (Prix6.Win) to avoid noise.
   */
  private async logGroupMessage(groupJid: string, participant: string, text: string): Promise<void> {
    try {
      // Only log messages from the target group
      const targetGroup = (process.env.WHATSAPP_GROUP_NAME || 'Prix6.Win').toLowerCase();

      // Resolve group name (cache after first lookup)
      if (!this.groupNameCache.has(groupJid) && this.sock) {
        try {
          const groups = await this.sock.groupFetchAllParticipating();
          for (const [jid, data] of Object.entries(groups)) {
            this.groupNameCache.set(jid, data.subject);
          }
        } catch { /* non-critical */ }
      }

      const groupName = this.groupNameCache.get(groupJid) || '';
      if (!groupName.toLowerCase().includes(targetGroup)) return;

      const db = getFirestore();
      await db.collection('whatsapp_messages').add({
        groupJid,
        groupName,
        participant,
        text: text.substring(0, 2000),
        timestamp: new Date(),
      });
    } catch (error) {
      console.error('Failed to log group message:', error);
    }
  }

  /**
   * Log status changes to Firestore (whatsapp_status_log and whatsapp_status/current)
   */
  private async logStatusChange(status: WhatsAppStatus, details: Record<string, any> = {}): Promise<void> {
    // Fourth review #2: once shutdown has begun only 'shutdown' is written, so a keep-alive tick or a
    // close handler already in flight cannot land a status over it.
    if (this.stopped && status !== 'shutdown') return;
    this.lastStatus = status;

    try {
      const db = getFirestore();
      const timestamp = new Date();

      const logEntry = {
        status,
        details,
        platform: 'baileys',
        storage: useAzureStorage ? 'azure' : 'local',
        consecutiveFailures: this.consecutiveFailures,
        lastSuccessfulPing: this.lastSuccessfulPing,
      };

      // Add to historical log
      await db.collection('whatsapp_status_log').add({
        ...logEntry,
        timestamp,
      });

      // Update current status document
      await db.collection('whatsapp_status').doc('current').set({
        ...logEntry,
        updatedAt: timestamp,
      }, { merge: true });

    } catch (error) {
      console.error('Failed to log status to Firestore:', error);
    }
  }
}
