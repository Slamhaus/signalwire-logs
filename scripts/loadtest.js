// Load test for the sync engine and queries against a fake API (no network, no credentials).
// Usage: npm run loadtest -- [totalLogs=600000] [days=3] [latencyMs=250] [concurrency=4] [voice|messages]
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { openDb } from '../lib/db.js';
import { Syncer } from '../lib/sync.js';
import { ROOT } from '../lib/config.js';
import { KINDS, parseFilters, queryRows, querySummary } from '../lib/query.js';

const [total = 600_000, days = 3, latency = 250, concurrency = 4] = process.argv.slice(2, 6).map(Number);
const kind = process.argv[6] === 'messages' ? 'messages' : 'voice';
const K = KINDS[kind];
const end = Date.now() - 2 * 3_600_000;
const start = end - days * 86_400_000;

// Bursty traffic: business hours get 10x the overnight rate. Sorted newest first like the API.
const times = [];
while (times.length < total) {
  const t = start + Math.random() * (end - start);
  const hour = new Date(t).getUTCHours();
  if (hour >= 14 && hour <= 23 ? true : Math.random() < 0.1) times.push(Math.floor(t));
}
times.sort((a, b) => b - a);
const id = (i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
const logs = kind === 'messages' ? times.map((t, i) => ({
  id: id(i),
  created_at: new Date(t).toISOString(),
  from: `+1555${String(i % 9_000_000).padStart(7, '0')}`, to: '+15550001111',
  direction: i % 3 ? 'inbound' : 'outbound-api', status: i % 25 ? (i % 3 ? 'received' : 'delivered') : 'undelivered',
  kind: i % 10 ? 'sms' : 'mms', source: 'laml', type: 'laml_message', url: null,
  number_of_segments: 1 + (i % 3), charge: 0.004, charge_details: [{ description: 'SMS', charge: 0.004 }],
  error_code: i % 25 ? null : '30007', error_message: i % 25 ? null : 'Carrier violation',
})) : times.map((t, i) => ({
  id: id(i),
  created_at: new Date(t).toISOString(),
  from: `+1555${String(i % 9_000_000).padStart(7, '0')}`, to: '+15550001111',
  direction: i % 3 ? 'inbound' : 'outbound', status: i % 25 ? 'completed' : 'failed',
  type: 'relay_pstn_call', source: 'realtime_api', charge: 0.004, charge_details: [],
  duration_ms: (i % 300) * 1000, billing_ms: 60000, url: null,
  parent_id: i % 4 === 1 ? `00000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}` : null,
  qos_metrics: { audio_in_quality_percentage: 80 + (i % 21), audio_in_media_packet_count: 900 },
}));

// Binary search over the newest-first array.
const firstAtOrBefore = (ms) => { let lo = 0, hi = logs.length; while (lo < hi) { const m = (lo + hi) >> 1; Date.parse(logs[m].created_at) > ms ? (lo = m + 1) : (hi = m); } return lo; };
let requests = 0;
const page = (after, before, offset, size) => {
  const from = firstAtOrBefore(before) + offset;
  const rows = [];
  for (let i = from; i < logs.length && rows.length < size && Date.parse(logs[i].created_at) >= after; i++) rows.push(logs[i]);
  const more = from + rows.length < logs.length && Date.parse(logs[from + rows.length].created_at) >= after;
  return { data: rows, links: more ? { next: `fake:?a=${after}&b=${before}&o=${offset + size}&s=${size}` } : {} };
};
// Serves first pages (a list path with created_after/created_before) and the `fake:` next links.
const fake = {
  async get(url) {
    requests++;
    await new Promise((r) => setTimeout(r, latency));
    const q = new URL(url, 'http://fake.invalid').searchParams;
    return q.has('created_after')
      ? page(Date.parse(q.get('created_after')), Date.parse(q.get('created_before')), 0, Number(q.get('page_size')))
      : page(+q.get('a'), +q.get('b'), +q.get('o'), +q.get('s'));
  },
};

const cfg = { space: 'loadtest.invalid', projectId: 'loadtest' };
const dbFiles = ['', '-wal', '-shm'].map((ext) => join(ROOT, 'data', `loadtest.invalid_loadtest.sqlite${ext}`));
for (const file of dbFiles) rmSync(file, { force: true });
const store = openDb(cfg);
const syncer = new Syncer(store, fake, kind === 'messages'
  ? { kind, path: '/api/messaging/logs', concurrency, upsert: (rows) => store.upsertMessages(rows) }
  : { kind, path: '/api/voice/logs', concurrency, upsert: (rows) => store.upsertLogs(rows), finalize: () => store.resolveRoots() });

console.log(`${kind}: ${total.toLocaleString()} logs over ${days} days, ${latency}ms per request, concurrency ${concurrency}`);
console.log(`single cursor chain would need ${Math.ceil(total / 1000)} sequential requests = ~${Math.ceil((total / 1000) * latency / 1000)}s`);
let t0 = Date.now();
syncer.start(start - 1000, end + 1000);
while (syncer.status().state === 'running') await new Promise((r) => setTimeout(r, 100));
const st = syncer.status();
const cached = store.db.prepare(`SELECT COUNT(*) n FROM ${K.table}`).get().n;
console.log(`sync: ${st.state} in ${((Date.now() - t0) / 1000).toFixed(1)}s, ${requests} requests, ${cached.toLocaleString()} cached, ${cached === total ? 'NO ROWS MISSING' : `MISSING ${total - cached}`}`);

// Second sync of the same window should hit the cache only.
requests = 0; t0 = Date.now();
syncer.start(start - 1000, end + 1000);
while (syncer.status().state === 'running') await new Promise((r) => setTimeout(r, 50));
console.log(`re-sync: ${requests} requests in ${Date.now() - t0}ms`);

const time = (label, params) => {
  const f = parseFilters(K, new URLSearchParams({ start: start - 1000, end: end + 1000, ...params }));
  let t = performance.now();
  const r = queryRows(store, K, f);
  const rowsMs = performance.now() - t;
  t = performance.now();
  querySummary(store, K, f);
  const sumMs = performance.now() - t;
  t = performance.now();
  queryRows(store, K, { ...f, offset: f.offset + 100 });
  const nextMs = performance.now() - t;
  console.log(`${label.padEnd(34)} rows ${rowsMs.toFixed(0).padStart(5)}ms  summary ${sumMs.toFixed(0).padStart(5)}ms  next page ${nextMs.toFixed(0).padStart(4)}ms  total=${r.total.toLocaleString()}`);
};
if (kind === 'messages') {
  time('query: no filters', {});
  time('query: undelivered + outbound-api', { status: 'undelivered', direction: 'outbound-api' });
  time('query: error 30007', { error_code: '30007' });
  time('query: number search', { q: '555123' });
  time('query: sort by segments, page 50', { sort: 'segments', offset: 5000 });
  time('query: one hour window', { start: end - 3_600_000 });
} else {
  time('query: grouped, no filters', {});
  time('query: flat, no filters', { group: '0' });
  time('query: failed + inbound', { status: 'failed', direction: 'inbound' });
  time('query: number search', { q: '555123' });
  time('query: sort by duration, page 50', { sort: 'duration', offset: 5000 });
  time('query: one hour window', { start: end - 3_600_000 });
}
// KEEP=1 leaves the database in data/ for poking at with other queries.
if (!process.env.KEEP) for (const file of dbFiles) rmSync(file, { force: true });
