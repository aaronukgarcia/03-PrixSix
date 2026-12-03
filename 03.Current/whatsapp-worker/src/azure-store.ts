// GUID: AZURE_STORE-000-v06
// [Intent] Azure Blob Storage adapter for Baileys auth state persistence.
//          v06 (2026-12-03, COST-OPEX-MIN-001 step 3, hostile-review fixes): the worker now stops after
//          every wake, so the final sync on shutdown runs often and must be safe:
//          (1) restoreFromBlob retries 3 times (2 s, 5 s backoff) and returns 'restored' | 'empty' |
//              'failed'. On 'failed' uploadsDisabled is sticky (no upload, prune or blob clear for the
//              life of the process) and the client refuses to connect (second review D5): a partial
//              restore would otherwise run on fresh unpaired creds (creds.json missing) and overwrite
//              the paired session in blob, or on divergent keys (creds.json present, sessions missing)
//              that could not be saved. Container Apps restarts the container, which retries. The
//              container check (ensureContainer) is part of each attempt (third review #5).
//              clearForLogout() blocks uploads the same way after WhatsApp logs the device out (second
//              review D1, third review #6): it blocks new syncs, waits for one in flight, then clears.
//          (2) stopSync() waits for an in-flight sync AND its queued follow-up, then runs one more
//              sync that starts after every write we know of, and returns whether that sync completed
//              (third review #3; runSync records lastSyncOk). v05 awaited only the in-flight run and
//              left the follow-up to be killed by process.exit.
//          (3) a .json file that does not parse is NOT uploaded (Baileys writes in place without an
//              atomic rename, and this sync reads without its file mutex, so it can catch a file
//              half-written). The blob keeps the previous good copy; the file still counts as seen so
//              it is not pruned.
//          Downloads auth files from blob on init, syncs back periodically and on creds.update.
//          Replaces the whatsapp-web.js RemoteAuth zip-based approach with per-file blob storage.
//          v05 (2026-09-11, COST-BLOB-001): INCREMENTAL sync. v04 re-uploaded EVERY auth file
//          (552 blobs) on every 5-min tick AND on every creds.update — 2.1M PutBlob calls in
//          11 days (~£24/month, growing). Now: (1) a SHA-256 map of what is already in blob
//          (seeded on restore) gates each upload — unchanged files are skipped; (2) blobs whose
//          local file Baileys has deleted (consumed pre-keys) are pruned so the set stops
//          growing; (3) creds.update bursts are coalesced by requestSync() (debounced,
//          single-flight) instead of firing a full sync per event.
// [Inbound Trigger] Called by whatsapp-client.ts during initialization and on credential updates.
// [Downstream Impact] Session persistence across container restarts — avoids QR re-scan on redeploy.
//          Blob write volume is now proportional to files that actually changed (typically 1–5
//          per sync), not to the total file count.

import { BlobServiceClient, ContainerClient } from '@azure/storage-blob';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

const DEFAULT_CONTAINER = 'whatsapp-session';
const BLOB_PREFIX = 'baileys-auth';

export class AzureBlobAuthStore {
  private containerClient: ContainerClient;
  private localAuthDir: string;
  private syncInterval: NodeJS.Timeout | null = null;
  private readonly SYNC_INTERVAL_MS = 5 * 60 * 1000; // 5 minutes

  // v05: relativePath -> sha256 hex of the content currently held in blob storage.
  // Seeded by restoreFromBlob(); maintained by syncToBlob(). A file whose hash matches is
  // NOT re-uploaded. A key present here but absent locally is deleted from blob.
  private remoteHashes = new Map<string, string>();

  // v05: debounce + single-flight for creds.update bursts (Baileys can fire dozens per second
  // during key rotation). One sync runs at a time; a request arriving mid-sync queues exactly
  // one follow-up.
  private readonly DEBOUNCE_MS = 2000;
  private debounceTimer: NodeJS.Timeout | null = null;
  private syncInFlight: Promise<void> | null = null;
  private syncQueued = false;

  // v06: set when restoreFromBlob() fails part-way. While true, nothing is uploaded or pruned.
  private uploadsDisabled = false;
  private uploadsDisabledLogged = false;
  // Third review: set when the restore failed (the local dir may be partial); clearForLogout keeps the blob then.
  private restoreFailed = false;
  // Third review (#3): outcome of the most recent runSync, so the shutdown sync can report a failure.
  private lastSyncOk: boolean | null = null;

  constructor(connectionString: string, localAuthDir: string, containerName?: string) {
    // SECURITY: Validate connection string format (WHATSAPP-003)
    if (!connectionString.includes('AccountName=') || !connectionString.includes('AccountKey=')) {
      throw new Error('AZURE_STORAGE_CONNECTION_STRING is malformed — must contain AccountName and AccountKey');
    }

    try {
      const blobServiceClient = BlobServiceClient.fromConnectionString(connectionString);
      this.containerClient = blobServiceClient.getContainerClient(containerName || DEFAULT_CONTAINER);
    } catch (error: any) {
      // SECURITY: Sanitize error to prevent connection string exposure in logs
      throw new Error(`Failed to initialize Azure Blob Storage: ${error.code || 'Invalid configuration'}`);
    }

    this.localAuthDir = localAuthDir;
  }

  /**
   * Ensure the blob container exists before any operations
   */
  async ensureContainer(): Promise<void> {
    try {
      await this.containerClient.createIfNotExists();
      console.log(`☁️ Azure blob container ready: ${this.containerClient.containerName}`);
    } catch (error: any) {
      throw new Error(`Failed to create Azure blob container: ${error.message}`);
    }
  }

  /**
   * Download all auth files from Azure Blob to local directory.
   * Called once at startup before initializing the Baileys socket.
   * Returns true if any files were restored, false if starting fresh.
   * v05: seeds remoteHashes so the first sync after restore only uploads real changes.
   */
  /**
   * v06: restore with retries. 'restored' = files downloaded; 'empty' = the blob holds no session
   * (first pairing, or cleared after a logout); 'failed' = every attempt threw, so the local auth dir
   * may be partial. On 'failed' uploads stay disabled for the life of the process and the caller must
   * NOT connect (review D5: a partial restore usually still has creds.json, so Baileys would connect
   * on divergent keys that nothing could save).
   */
  async restoreFromBlob(attempts = 3, backoffMs = [2000, 5000]): Promise<'restored' | 'empty' | 'failed'> {
    let lastError = '';
    for (let attempt = 1; attempt <= attempts; attempt++) {
      try {
        // Third review (#5): the container check is part of each attempt, so one blob blip here retries too.
        await this.ensureContainer();
        const count = await this.restoreOnce();
        if (count > 0) {
          console.log(`☁️ Restored ${count} auth files from Azure Blob Storage${attempt > 1 ? ` (attempt ${attempt})` : ''}`);
          return 'restored';
        }
        console.log('☁️ No existing auth files in Azure — starting fresh (QR scan required)');
        return 'empty';
      } catch (error: any) {
        lastError = error?.message || String(error);
        console.error(`☁️ Restore attempt ${attempt}/${attempts} failed: ${lastError}`);
        if (attempt < attempts) {
          await new Promise((resolve) => setTimeout(resolve, backoffMs[Math.min(attempt - 1, backoffMs.length - 1)]));
        }
      }
    }
    // Sticky: the local auth dir may now be partial (or empty), so never write it back.
    this.uploadsDisabled = true;
    this.restoreFailed = true;
    console.error(`☁️ Failed to restore auth from Azure after ${attempts} attempts — uploads DISABLED for this process so the paired session in blob is not overwritten: ${lastError}`);
    return 'failed';
  }

  /** One restore pass; throws on any blob error. Returns the number of files downloaded. */
  private async restoreOnce(): Promise<number> {
    this.remoteHashes.clear();
    if (!fs.existsSync(this.localAuthDir)) {
      fs.mkdirSync(this.localAuthDir, { recursive: true });
    }

    let fileCount = 0;
    for await (const blob of this.containerClient.listBlobsFlat({ prefix: `${BLOB_PREFIX}/` })) {
      const blobClient = this.containerClient.getBlobClient(blob.name);
      const fileName = blob.name.replace(`${BLOB_PREFIX}/`, '');
      const localPath = path.join(this.localAuthDir, fileName);

      const dir = path.dirname(localPath);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }

      const downloadResponse = await blobClient.download(0);
      const body = await streamToBuffer(downloadResponse.readableStreamBody!);
      fs.writeFileSync(localPath, body);
      this.remoteHashes.set(fileName, sha256(body));
      fileCount++;
    }

    return fileCount;
  }

  /** v06: true when a restore failed (or uploads were disabled) and this process must not write auth state back. */
  isUploadDisabled(): boolean {
    return this.uploadsDisabled;
  }

  /**
   * v06 (review D1): stop every sync and block every later upload, prune and clear for the life of
   * the process. Used by clearForLogout() after WhatsApp logs the device out: without it the periodic
   * sync or the shutdown sync would upload the revoked session straight back over the cleared blob,
   * leaving every later wake stuck on a 401 with no QR.
   */
  disableUploads(reason: string): void {
    this.stopTimers();
    this.uploadsDisabled = true;
    this.uploadsDisabledLogged = true;
    console.warn(`☁️ Auth uploads disabled for this process: ${reason}`);
  }

  /**
   * v05: Debounced, single-flight sync request. Use this from event handlers (creds.update).
   * Many calls within DEBOUNCE_MS collapse into one syncToBlob(); a call during an in-flight
   * sync schedules exactly one follow-up so no change is lost.
   */
  requestSync(): void {
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      this.syncToBlob().catch(err => console.error('☁️ Requested sync failed:', err.message));
    }, this.DEBOUNCE_MS);
  }

  /**
   * Sync local auth files to Azure Blob Storage — INCREMENTAL (v05).
   * Uploads only files whose content hash differs from what blob already holds; deletes blobs
   * whose local file no longer exists. Single-flight: concurrent callers share the running
   * sync and at most one follow-up is queued.
   */
  async syncToBlob(): Promise<void> {
    if (this.syncInFlight) {
      this.syncQueued = true;
      return this.syncInFlight;
    }
    this.syncInFlight = this.runSync().finally(() => {
      this.syncInFlight = null;
      if (this.syncQueued) {
        this.syncQueued = false;
        this.syncToBlob().catch(err => console.error('☁️ Follow-up sync failed:', err.message));
      }
    });
    return this.syncInFlight;
  }

  private async runSync(): Promise<void> {
    // Fourth review #1: pessimistic until a full pass completes, so an early return or a skipped
    // (torn) file never leaves an earlier run's 'ok' behind for stopSync to report.
    this.lastSyncOk = false;
    if (this.uploadsDisabled) {
      if (!this.uploadsDisabledLogged) {
        console.warn('☁️ Auth sync skipped: restore failed earlier in this process (uploads disabled)');
        this.uploadsDisabledLogged = true;
      }
      return;
    }
    try {
      if (!fs.existsSync(this.localAuthDir)) return;

      const files = this.getFilesRecursive(this.localAuthDir);
      const seen = new Set<string>();
      let uploaded = 0;
      let skipped = 0;
      let deleted = 0;
      let torn = 0;

      for (const filePath of files) {
        const relativePath = path.relative(this.localAuthDir, filePath).replace(/\\/g, '/');
        seen.add(relativePath);

        let content: Buffer;
        try {
          content = fs.readFileSync(filePath);
        } catch (readErr: any) {
          // Baileys deletes consumed pre-key files between readdir and read — benign race.
          if (readErr.code === 'ENOENT') { seen.delete(relativePath); continue; }
          throw readErr;
        }

        const hash = sha256(content);
        if (this.remoteHashes.get(relativePath) === hash) {
          skipped++;
          continue;
        }

        // v06: never upload a half-written JSON file (see header). It stays in `seen`, so its good
        // blob copy is neither overwritten nor pruned; the next sync retries it.
        if (relativePath.endsWith('.json')) {
          try {
            JSON.parse(content.toString('utf8'));
          } catch {
            torn++;
            continue;
          }
        }

        const blockBlobClient = this.containerClient.getBlockBlobClient(`${BLOB_PREFIX}/${relativePath}`);
        await blockBlobClient.upload(content, content.length, {
          blobHTTPHeaders: { blobContentType: 'application/octet-stream' },
          metadata: { syncedAt: new Date().toISOString() },
        });
        this.remoteHashes.set(relativePath, hash);
        uploaded++;
      }

      // Prune blobs for files Baileys has removed locally (consumed pre-keys, rotated sessions).
      for (const relativePath of Array.from(this.remoteHashes.keys())) {
        if (seen.has(relativePath)) continue;
        try {
          await this.containerClient.deleteBlob(`${BLOB_PREFIX}/${relativePath}`);
        } catch (delErr: any) {
          // Already gone (404) is fine; anything else is logged and the entry is kept for retry.
          if (delErr.statusCode !== 404) {
            console.error(`☁️ Failed to prune blob ${relativePath}:`, delErr.message);
            continue;
          }
        }
        this.remoteHashes.delete(relativePath);
        deleted++;
      }

      this.lastSyncOk = torn === 0;
      if (uploaded > 0 || deleted > 0 || torn > 0) {
        console.log(`☁️ Auth sync: ${uploaded} uploaded, ${deleted} pruned, ${skipped} unchanged${torn ? `, ${torn} skipped as unparseable (mid-write)` : ''}`);
      }
    } catch (error: any) {
      this.lastSyncOk = false;
      console.error('☁️ Failed to sync auth to Azure:', error.message);
    }
  }

  /**
   * Start periodic background sync (every 5 minutes) — safety net for anything the
   * creds.update path missed. Cheap now: unchanged files cost zero blob operations.
   */
  startPeriodicSync(): void {
    if (this.syncInterval) clearInterval(this.syncInterval);
    this.syncInterval = setInterval(() => this.syncToBlob(), this.SYNC_INTERVAL_MS);
    console.log(`☁️ Started periodic auth sync (every ${this.SYNC_INTERVAL_MS / 1000}s, incremental)`);
  }

  /**
   * v06: stop the periodic and debounced syncs WITHOUT a final upload (used when the session is not
   * paired, or a restore failed, so nothing local should be written back).
   */
  stopTimers(): void {
    if (this.syncInterval) {
      clearInterval(this.syncInterval);
      this.syncInterval = null;
    }
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
  }

  /**
   * Stop periodic sync and do one final sync.
   * v06: wait out any in-flight sync and its queued follow-up first, then run one more sync that
   * starts after every local write we know of, and wait for that too (and any follow-up it queues).
   */
  async stopSync(): Promise<boolean> {
    this.stopTimers();
    while (this.syncInFlight) await this.syncInFlight;
    await this.syncToBlob();
    while (this.syncInFlight) await this.syncInFlight;
    // Third review (#3): true only if the last sync (the one that ran after every known write) completed.
    return this.lastSyncOk === true;
  }

  /**
   * Third review (#6, replaces clearBlob): WhatsApp has logged the device out. Block every new sync
   * first, wait for a sync already in flight (it could otherwise re-upload files after they are
   * deleted), then delete the revoked session from blob. Nothing is uploaded again in this process.
   * If the restore failed earlier, the logout may be caused by our own partial state, so the remote
   * session is kept for the next wake to retry (in practice such a process never connects).
   */
  async clearForLogout(): Promise<void> {
    const restoreFailed = this.restoreFailed;
    this.disableUploads('logged out by WhatsApp');
    while (this.syncInFlight) await this.syncInFlight;
    if (restoreFailed) {
      console.warn('☁️ Logout: restore failed in this process, remote session kept for the next wake');
      return;
    }
    try {
      for await (const blob of this.containerClient.listBlobsFlat({ prefix: `${BLOB_PREFIX}/` })) {
        await this.containerClient.deleteBlob(blob.name);
      }
      this.remoteHashes.clear();
      console.log('☁️ Cleared all auth files from Azure Blob (logged out)');
    } catch (error: any) {
      console.error('☁️ Failed to clear Azure auth after logout:', error.message);
    }
  }

  private getFilesRecursive(dir: string): string[] {
    const files: string[] = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        files.push(...this.getFilesRecursive(fullPath));
      } else {
        files.push(fullPath);
      }
    }
    return files;
  }
}

function sha256(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

async function streamToBuffer(readableStream: NodeJS.ReadableStream): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    readableStream.on('data', (data: Buffer) => chunks.push(data));
    readableStream.on('end', () => resolve(Buffer.concat(chunks)));
    readableStream.on('error', reject);
  });
}
