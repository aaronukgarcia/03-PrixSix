#!/usr/bin/env node
// GUID: WORKER_SCALE_SCHEDULE-000-v02
// [Intent] COST-OPEX-MIN-001 step 3 (Aaron, 2026-12-03, "wake on demand"): the WhatsApp worker
//          container runs ONLY when there is something to send. Every enqueue already wakes it:
//          the app's wakeWhatsAppWorker() POSTs /process-queue, the 07:00 hot-news function polls
//          /health, and whatsAppQueueWatchdog POSTs /process-queue for anything PENDING > 10 min.
//          Container Apps ingress starts a replica from zero on that request, the worker drains
//          the queue, and the replica scales back to zero after the cooldown (300 s).
//          Evidence (2026-12-03): every one of 68 queued messages in the previous 21 days went out
//          within a minute, including 14-17 Nov when no race window was open.
//          v01 (COST-CONTAINER-001, 2026-10-12) held one replica up non-stop from three days before
//          each race to two days after (~GBP 14 a month in a three-race month). v02 drops those
//          windows. The only cron rule left is a weekly 10-minute keep-alive so WhatsApp does not
//          unlink the companion device during long quiet spells (winter break, summer break).
//          No race calendar is read any more, so nothing needs regenerating when the season changes.
// [Inbound Trigger] node scale-schedule.js [--json | --patch]
//                   --json  : print the rules array
//                   --patch : print the full ARM merge-patch body for the container app
//                   default : human-readable summary
// [Downstream Impact] Output is applied with `az rest --method patch` by deploy-container-app.ps1.
//                     A merge-patch replaces the whole rules array, so the old race rules go.
//                     The admin health route no longer predicts a schedule: it reads the worker's
//                     own status doc (whatsapp_status/current) and only probes a worker that is up.
'use strict';

// Weekly keep-alive: Wednesday 12:00-12:10 UTC. Mid-week, daytime in the UK, and clear of every
// race weekend (Thursday to Monday), so it never overlaps a deadline reminder.
const KEEPALIVE = { name: 'keepalive-weekly', dow: 3, hour: 12, startMinute: 0, endMinute: 10 };

const rules = [
  {
    name: KEEPALIVE.name,
    custom: {
      type: 'cron',
      metadata: {
        timezone: 'Etc/UTC',
        start: `${KEEPALIVE.startMinute} ${KEEPALIVE.hour} * * ${KEEPALIVE.dow}`,
        end: `${KEEPALIVE.endMinute} ${KEEPALIVE.hour} * * ${KEEPALIVE.dow}`,
        desiredReplicas: '1',
      },
    },
  },
];

const args = process.argv.slice(2);
if (args.includes('--json')) {
  process.stdout.write(JSON.stringify(rules, null, 2) + '\n');
} else if (args.includes('--patch')) {
  // minReplicas 0: off unless a request or the keep-alive rule wakes it. maxReplicas 1: never two
  // sockets on the same WhatsApp credentials (the v06 connectionReplaced storm).
  const body = { properties: { template: { scale: { minReplicas: 0, maxReplicas: 1, rules } } } };
  process.stdout.write(JSON.stringify(body) + '\n');
} else {
  const now = new Date();
  const inKeepAlive =
    now.getUTCDay() === KEEPALIVE.dow &&
    now.getUTCHours() === KEEPALIVE.hour &&
    now.getUTCMinutes() >= KEEPALIVE.startMinute &&
    now.getUTCMinutes() < KEEPALIVE.endMinute;
  const pad = (n) => String(n).padStart(2, '0');
  console.log('WhatsApp worker scale: minReplicas 0, maxReplicas 1, wakes on demand (HTTP request to the worker).');
  console.log(`Keep-alive rule ${KEEPALIVE.name}: Wednesdays ${pad(KEEPALIVE.hour)}:${pad(KEEPALIVE.startMinute)}-${pad(KEEPALIVE.hour)}:${pad(KEEPALIVE.endMinute)} UTC.`);
  console.log(`Right now the keep-alive rule is: ${inKeepAlive ? 'ACTIVE (1 replica)' : 'inactive (replica only if a request woke it)'}`);
}
