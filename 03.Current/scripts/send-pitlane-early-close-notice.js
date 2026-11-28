/**
 * One-off: tell active players why the pit lane closed an hour early for the Bahrain Grand Prix
 * at Sepang on 2026-10-03 (BUG-SCHED-SYNC-001, fixed in v3.25.4).
 *
 * Recipients: every non-bot user with a login record in the last 3 months (or a prediction
 * submitted since the last race), primary email plus a verified secondary. Sends via Microsoft Graph (aaron@garcia.ltd), logs each
 * send to email_logs (campaign pitlane-early-close-2026-10-03), and queues one WhatsApp message to
 * the configured group.
 *
 * SAFE BY DEFAULT: dry-run. Add --execute to actually send.
 *
 * Dry run:  node scripts/send-pitlane-early-close-notice.js
 * Send:     node scripts/send-pitlane-early-close-notice.js --execute
 */

const path = require('path');
const fs = require('fs');

// Load Graph creds from app/.env.local
const envPath = path.join(__dirname, '..', 'app', '.env.local');
if (fs.existsSync(envPath)) {
  for (const line of fs.readFileSync(envPath, 'utf-8').split('\n')) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const i = t.indexOf('='); if (i === -1) continue;
    const k = t.slice(0, i).trim(); let v = t.slice(i + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    if (!process.env[k]) process.env[k] = v;
  }
}

// Resolve packages from app/ (firebase-admin 14 exposes only subpath exports, so require them by name)
const appRequire = require('module').createRequire(path.join(__dirname, '..', 'app', 'package.json'));
const { initializeApp, cert } = appRequire('firebase-admin/app');
const { getFirestore, Timestamp, FieldValue } = appRequire('firebase-admin/firestore');
const { ClientSecretCredential } = appRequire('@azure/identity');
const { Client } = appRequire('@microsoft/microsoft-graph-client');
const { TokenCredentialAuthenticationProvider } = appRequire('@microsoft/microsoft-graph-client/authProviders/azureTokenCredentials');

initializeApp({ credential: cert(path.join(__dirname, '..', 'service-account.json')) });
const db = getFirestore();

const EXECUTE = process.argv.includes('--execute');
const SENDER_EMAIL = process.env.GRAPH_SENDER_EMAIL || 'aaron@garcia.ltd';
const CAMPAIGN = 'pitlane-early-close-2026-10-03';
const ACTIVE_SINCE = new Date(Date.now() - 92 * 24 * 60 * 60 * 1000); // 3 months
const SUBMITTED_SINCE = new Date('2026-09-27T00:00:00Z'); // after the Azerbaijan GP was scored (carry-forwards are stamped at scoring)
const SUBJECT = 'Prix Six: why the pit lane closed an hour early on Saturday';

const WHATSAPP_MESSAGE = [
  '🏁 *Prix Six — pit lane closed an hour early this morning. Sorry.*',
  '',
  'The pit lane for the Bahrain GP (Sepang) shut at 08:00 UK time. Qualifying did not start until 09:00. It was reopened by hand at 08:54 and closed again when qualifying began.',
  '',
  '*Why:* this race was added to the calendar in August before the session times were published, so qualifying went in as a provisional time. A daily job is supposed to replace provisional times with the official ones. It had a bug and had never actually updated anything, and it reported success every day, so nobody noticed.',
  '',
  '*Fixed:* the job now works and raises an alarm if it cannot match a race. The times for all remaining races have been checked against the official schedule. Next deadline is Singapore sprint qualifying: Friday 9 October, 13:30 UK time.',
  '',
  'Predictions made before qualifying started count as normal. If you were trying to change your picks in that hour and could not, say so here.',
].join('\n');

function getGraphClient() {
  const tenantId = process.env.GRAPH_TENANT_ID?.trim();
  const clientId = process.env.GRAPH_CLIENT_ID?.trim();
  const clientSecret = process.env.GRAPH_CLIENT_SECRET?.trim();
  if (!tenantId || !clientId || !clientSecret) throw new Error('Graph creds missing in .env.local');
  const credential = new ClientSecretCredential(tenantId, clientId, clientSecret);
  const authProvider = new TokenCredentialAuthenticationProvider(credential, { scopes: ['https://graph.microsoft.com/.default'] });
  return Client.initWithMiddleware({ authProvider });
}

function guid() {
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => { const r = (Math.random() * 16) | 0; return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16); });
}

function esc(s) { return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }

function buildHtml(teamName) {
  return `<!DOCTYPE html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"></head>
<body style="font-family:Arial,sans-serif;line-height:1.6;color:#333;max-width:600px;margin:0 auto;padding:20px;">
  <div style="background:#1a1a2e;color:white;padding:20px;text-align:center;border-radius:8px 8px 0 0;">
    <h1 style="margin:0;font-size:24px;">Prix Six</h1>
    <p style="margin:5px 0 0;opacity:0.9;">The pit lane closed an hour early. Sorry.</p>
  </div>
  <div style="background:#f8f9fa;padding:24px;border:1px solid #ddd;border-top:none;border-radius:0 0 8px 8px;">
    <p style="margin-top:0;">Hi <strong>${esc(teamName)}</strong>,</p>
    <p>On Saturday 3 October the pit lane for the <strong>Bahrain Grand Prix at Sepang</strong> closed at <strong>08:00 UK time</strong>. Qualifying did not start until <strong>09:00</strong>. It was reopened by hand at 08:54 and closed again when qualifying began, so for 54 minutes nobody could submit or change a prediction. That was our mistake, and we are sorry.</p>
    <p><strong>Why it happened.</strong> This race was added to the calendar in August, before the official session times were published, so qualifying was entered as a provisional time that turned out to be an hour early. A daily job is supposed to replace provisional times with the official ones. It had a bug: it was looking for a piece of information that the official timing feed does not supply, so it never matched a single race, yet it reported success every day. Nothing told us it was not working.</p>
    <p><strong>What we have changed.</strong></p>
    <ul style="padding-left:20px;">
      <li>The job now matches races correctly and raises an alarm if it ever fails to match one.</li>
      <li>The times for every remaining race have been checked against the official schedule. Four more were wrong and are now corrected, including Las Vegas, which would have closed a day early.</li>
      <li>The next deadline is <strong>Singapore sprint qualifying: Friday 9 October, 13:30 UK time</strong>.</li>
    </ul>
    <p><strong>Your prediction.</strong> Anything submitted before qualifying started counts as normal. If you were trying to change your picks during that hour and could not, reply to this email or say so in the WhatsApp group.</p>
    <p style="margin-bottom:0;">— The Prix Six team</p>
  </div>
  <div style="text-align:center;padding:14px;font-size:12px;color:#888;">
    <p style="margin:0;">Race times are on the schedule page at <a href="https://prix6.win/schedule" style="color:#e63946;">prix6.win/schedule</a></p>
  </div>
</body></html>`;
}

async function main() {
  console.log(`\n=== Pit lane early-close notice (${EXECUTE ? 'EXECUTE — WILL SEND' : 'DRY RUN'}) ===`);
  console.log(`Active since: ${ACTIVE_SINCE.toISOString()}\n`);

  const already = await db.collection('email_logs').where('campaign', '==', CAMPAIGN).limit(1).get();
  if (!already.empty) throw new Error(`campaign ${CAMPAIGN} already has email_logs entries — refusing to send twice`);

  // "Active" = any login record in the last 3 months. users.lastLogin alone is NOT enough: it is
  // only written by the PIN login route, so Google/Apple sign-ins never set it. Take the latest of
  // users.lastLogin, user_logons.logonTimestamp and audit_logs login_success. A long-lived session
  // also leaves no login record, so anyone who submitted a prediction since the last race counts too.
  const dt = v => v?.toDate?.() || (typeof v === 'string' || typeof v === 'number' ? new Date(v) : null);
  const lastLoginBy = new Map();
  const note = (uid, t) => { if (uid && t && !Number.isNaN(t.getTime()) && (!lastLoginBy.has(uid) || lastLoginBy.get(uid) < t)) lastLoginBy.set(uid, t); };
  (await db.collection('user_logons').get()).forEach(d => { const x = d.data(); note(x.userId, dt(x.logonTimestamp)); });
  (await db.collection('audit_logs').where('action', '==', 'login_success').get()).forEach(d => { const x = d.data(); note(x.userId, dt(x.timestamp)); });

  const usersSnap = await db.collection('users').get();
  const seen = new Set();
  const recipients = [];
  const skipped = { bot: 0, inactive: 0, noEmail: 0 };
  for (const doc of usersSnap.docs) {
    const u = doc.data();
    if (u.isBot) { skipped.bot++; continue; }
    note(doc.id, dt(u.lastLogin));
    const last = lastLoginBy.get(doc.id) || null;
    let why = last && last >= ACTIVE_SINCE ? `last login ${last.toISOString().slice(0, 10)}` : null;
    if (!why) {
      let lastSub = null;
      (await doc.ref.collection('predictions').get()).forEach(p => { const t = dt(p.data().submittedAt); if (t && (!lastSub || t > lastSub)) lastSub = t; });
      if (lastSub && lastSub >= SUBMITTED_SINCE) why = `no recent login record, but submitted ${lastSub.toISOString().slice(0, 10)}`;
    }
    if (!why) { skipped.inactive++; continue; }
    if (!u.email) { skipped.noEmail++; continue; }
    const addrs = [u.email];
    if (u.secondaryEmail && u.secondaryEmailVerified) addrs.push(u.secondaryEmail);
    const fresh = addrs.filter(a => { const k = a.trim().toLowerCase(); if (seen.has(k)) return false; seen.add(k); return true; });
    if (fresh.length) recipients.push({ teamName: u.teamName || 'there', addrs: fresh, why });
  }

  const totalAddrs = recipients.reduce((n, r) => n + r.addrs.length, 0);
  console.log(`Users: ${usersSnap.size} | recipients: ${recipients.length} users, ${totalAddrs} addresses | skipped: ${JSON.stringify(skipped)}`);
  recipients.sort((a, b) => a.teamName.localeCompare(b.teamName)).forEach(r => console.log(`  ${r.teamName} (${r.why}) — ${r.addrs.length} address(es)`));

  const waCfg = (await db.collection('admin_configuration').doc('whatsapp_alerts').get()).data() || {};
  const group = waCfg.targetGroup || 'Prix6.Win';
  console.log(`\nWhatsApp: group "${group}", masterEnabled=${waCfg.masterEnabled}, testMode=${waCfg.testMode}, ${WHATSAPP_MESSAGE.length} chars`);

  if (!EXECUTE) { console.log('\n[DRY RUN] Nothing sent. Re-run with --execute to send.'); return; }
  if (waCfg.testMode) throw new Error('whatsapp_alerts.testMode is true — refusing to send a real notice');

  const graph = getGraphClient();
  let sent = 0, failed = 0;
  for (const r of recipients) {
    const html = buildHtml(r.teamName);
    for (const addr of r.addrs) {
      const emailGuid = guid();
      const log = { to: addr, subject: SUBJECT, html, pin: 'N/A', timestamp: Timestamp.now(), emailGuid, teamName: r.teamName, type: 'pitlane_early_close_notice', campaign: CAMPAIGN };
      try {
        await graph.api(`/users/${SENDER_EMAIL}/sendMail`).post({ message: { subject: SUBJECT, body: { contentType: 'HTML', content: html }, toRecipients: [{ emailAddress: { address: addr } }] } });
        await db.collection('email_logs').add({ ...log, status: 'sent' });
        console.log(`  sent → ${r.teamName}`);
        sent++;
      } catch (e) {
        await db.collection('email_logs').add({ ...log, status: 'failed', error: e.message });
        console.error(`  FAILED → ${r.teamName}: ${e.message}`);
        failed++;
      }
    }
  }
  console.log(`\nEmail done. Sent ${sent}, failed ${failed}.`);

  const q = await db.collection('whatsapp_queue').add({
    groupName: group, message: WHATSAPP_MESSAGE, status: 'PENDING',
    createdAt: FieldValue.serverTimestamp(), retryCount: 0, source: CAMPAIGN,
  });
  console.log(`WhatsApp queued: whatsapp_queue/${q.id}`);
}

main().then(() => process.exit(0)).catch(e => { console.error(e.message || e); process.exit(1); });
