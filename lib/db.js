import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT } from './config.js';

// Bump when normalize() or the schema changes; the cache is rebuilt from the API.
const SCHEMA_VERSION = 5;

// Statuses grouped into the outcome buckets used by stats and the volume chart.
const OUTCOMES = {
  completed: 'completed', ended: 'completed',
  failed: 'failed', busy: 'failed', 'no-answer': 'failed', canceled: 'failed',
  queued: 'active', initiated: 'active', ringing: 'active', 'in-progress': 'active',
  answered: 'active', created: 'active', ending: 'active', joined: 'active',
};

export const outcomeOf = (status) => OUTCOMES[status] ?? 'unknown';
export const isFinal = (status) => ['completed', 'failed'].includes(outcomeOf(status));

// Messages: `sent` means the carrier accepted it but no delivery receipt has arrived (yet), so it
// is kept apart from delivered and is not treated as final.
const MESSAGE_OUTCOMES = {
  delivered: 'delivered', received: 'delivered', sent: 'sent',
  failed: 'failed', undelivered: 'failed', queued: 'pending', initiated: 'pending',
};

export const messageOutcomeOf = (status) => MESSAGE_OUTCOMES[status] ?? 'unknown';
export const isMessageFinal = (status) => ['delivered', 'failed'].includes(messageOutcomeOf(status));

// One cache file per space + project so switching credentials never mixes data.
export function openDb({ space, projectId }) {
  const dir = join(ROOT, 'data');
  mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(join(dir, `${space}_${projectId.slice(0, 8)}.sqlite`));
  db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA temp_store = MEMORY;');

  const version = db.prepare('PRAGMA user_version').get().user_version;
  if (version !== SCHEMA_VERSION) {
    db.exec(`
      DROP TABLE IF EXISTS logs; DROP TABLE IF EXISTS log_raw;
      DROP TABLE IF EXISTS coverage; DROP TABLE IF EXISTS events;
      DROP TABLE IF EXISTS messages; DROP TABLE IF EXISTS message_raw;
    `);
  }

  // `logs` is clustered by time (WITHOUT ROWID, keyed on created_at first) so a window query reads
  // rows sequentially instead of hopping through an index. Raw JSON lives in its own table to keep
  // those scans narrow.
  db.exec(`
    CREATE TABLE IF NOT EXISTS logs (
      created_at INTEGER NOT NULL,
      id TEXT NOT NULL,
      parent_id TEXT,
      root_id TEXT NOT NULL,
      type TEXT, direction TEXT, status TEXT, outcome TEXT, source TEXT,
      from_addr TEXT, to_addr TEXT,
      duration_ms INTEGER, billing_ms INTEGER, charge REAL, itemized REAL,
      mos REAL, quality_pct REAL, in_packets INTEGER, grade TEXT,
      fetched_at INTEGER NOT NULL,
      PRIMARY KEY (created_at, id)
    ) WITHOUT ROWID;
    CREATE UNIQUE INDEX IF NOT EXISTS logs_id ON logs (id);
    CREATE INDEX IF NOT EXISTS logs_root ON logs (root_id);
    CREATE INDEX IF NOT EXISTS logs_parent ON logs (parent_id) WHERE parent_id IS NOT NULL;
    CREATE TABLE IF NOT EXISTS log_raw (id TEXT PRIMARY KEY, raw TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS messages (
      created_at INTEGER NOT NULL,
      id TEXT NOT NULL,
      type TEXT, direction TEXT, status TEXT, outcome TEXT, source TEXT, kind TEXT,
      from_addr TEXT, to_addr TEXT,
      segments INTEGER, charge REAL, itemized REAL, error_code TEXT, error_message TEXT,
      fetched_at INTEGER NOT NULL,
      PRIMARY KEY (created_at, id)
    ) WITHOUT ROWID;
    CREATE UNIQUE INDEX IF NOT EXISTS messages_id ON messages (id);
    CREATE INDEX IF NOT EXISTS messages_pair ON messages (from_addr, to_addr);
    CREATE TABLE IF NOT EXISTS message_raw (id TEXT PRIMARY KEY, raw TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS coverage (kind TEXT NOT NULL, start_ms INTEGER NOT NULL, end_ms INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS events (log_id TEXT PRIMARY KEY, data TEXT NOT NULL, fetched_at INTEGER NOT NULL);
    PRAGMA user_version = ${SCHEMA_VERSION};
  `);

  return new Store(db);
}

// Quality thresholds: MOS (cXML calls) and audio_in_quality_percentage (Relay calls).
// The API reports a perfect score when no inbound packets arrived, so zero packets on a completed
// call of 5s or more is flagged as no audio. Shorter or unanswered calls are too brief to judge.
function gradeOf(mos, pct, inPackets, outcome, durationMs) {
  if (mos == null && pct == null) return null;
  if (inPackets === 0) return outcome === 'completed' && durationMs >= 5000 ? 'no_audio' : null;
  if (mos != null) return mos >= 4 ? 'good' : mos >= 3.6 ? 'fair' : 'poor';
  return pct >= 95 ? 'good' : pct >= 85 ? 'fair' : 'poor';
}

// Sum of charge_details. The API's `charge` field is sometimes 0 while the itemized charges are
// not, so both are kept and shown.
const itemizedOf = (log) => (log.charge_details?.length
  ? Math.round(log.charge_details.reduce((acc, c) => acc + (c.charge ?? 0), 0) * 1e6) / 1e6
  : null);

// Flattens the API's per-type shapes (nested qos_metrics vs flat audio_* fields) into one row.
export function normalize(log) {
  const qos = log.qos_metrics ?? {};
  const mos = log.audio_in_mos != null ? Number.parseFloat(log.audio_in_mos) : null;
  const pct = qos.audio_in_quality_percentage ?? null;
  const inPackets = log.audio_in_media_packet_count ?? qos.audio_in_media_packet_count ?? null;
  const durationMs = log.duration_ms ?? (log.duration != null ? log.duration * 1000 : null);
  return {
    id: log.id,
    created_at: Date.parse(log.created_at),
    parent_id: log.parent_id ?? null,
    type: log.type ?? null,
    direction: log.direction ?? null,
    status: log.status ?? null,
    outcome: outcomeOf(log.status),
    source: log.source ?? null,
    from_addr: log.from ?? null,
    to_addr: log.to ?? null,
    duration_ms: durationMs,
    billing_ms: log.billing_ms ?? null,
    charge: log.charge ?? null,
    itemized: itemizedOf(log),
    mos: Number.isFinite(mos) ? mos : null,
    quality_pct: pct,
    in_packets: inPackets,
    grade: gradeOf(Number.isFinite(mos) ? mos : null, pct, inPackets, outcomeOf(log.status), durationMs),
  };
}

export function normalizeMessage(m) {
  return {
    id: m.id,
    created_at: Date.parse(m.created_at),
    type: m.type ?? null,
    direction: m.direction ?? null,
    status: m.status ?? null,
    outcome: messageOutcomeOf(m.status),
    source: m.source ?? null,
    kind: m.kind ?? null,
    from_addr: m.from ?? null,
    to_addr: m.to ?? null,
    segments: m.number_of_segments ?? null,
    charge: m.charge ?? null,
    itemized: itemizedOf(m),
    error_code: m.error_code ?? null,
    error_message: m.error_message ?? null,
  };
}

class Store {
  constructor(db) {
    this.db = db;
    // Bumped whenever cached logs change; query results are cached against it.
    this.version = 0;
    this.upsertLog = db.prepare(`
      INSERT INTO logs (id, created_at, parent_id, root_id, type, direction, status, outcome, source,
        from_addr, to_addr, duration_ms, billing_ms, charge, itemized, mos, quality_pct, in_packets, grade, fetched_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (created_at, id) DO UPDATE SET
        parent_id = excluded.parent_id, status = excluded.status, outcome = excluded.outcome,
        duration_ms = excluded.duration_ms, billing_ms = excluded.billing_ms, charge = excluded.charge,
        itemized = excluded.itemized,
        mos = excluded.mos, quality_pct = excluded.quality_pct, in_packets = excluded.in_packets,
        grade = excluded.grade, fetched_at = excluded.fetched_at
    `);
    this.upsertRaw = db.prepare(
      'INSERT INTO log_raw (id, raw) VALUES (?, ?) ON CONFLICT (id) DO UPDATE SET raw = excluded.raw',
    );
    this.upsertMessage = db.prepare(`
      INSERT INTO messages (id, created_at, type, direction, status, outcome, source, kind,
        from_addr, to_addr, segments, charge, itemized, error_code, error_message, fetched_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (created_at, id) DO UPDATE SET
        status = excluded.status, outcome = excluded.outcome, segments = excluded.segments,
        charge = excluded.charge, itemized = excluded.itemized, error_code = excluded.error_code, error_message = excluded.error_message,
        fetched_at = excluded.fetched_at
    `);
    this.upsertMessageRaw = db.prepare(
      'INSERT INTO message_raw (id, raw) VALUES (?, ?) ON CONFLICT (id) DO UPDATE SET raw = excluded.raw',
    );
  }

  transaction(fn) {
    this.db.exec('BEGIN');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  // Skips deleted-log stubs, which carry no call data.
  upsertLogs(logs) {
    const now = Date.now();
    let count = 0;
    this.transaction(() => {
      for (const log of logs) {
        if (!log?.id || log.discarded_at || !log.created_at) continue;
        const n = normalize(log);
        this.upsertLog.run(
          n.id, n.created_at, n.parent_id, n.id, n.type, n.direction, n.status, n.outcome, n.source,
          n.from_addr, n.to_addr, n.duration_ms, n.billing_ms, n.charge, n.itemized, n.mos, n.quality_pct,
          n.in_packets, n.grade, now,
        );
        this.upsertRaw.run(n.id, JSON.stringify(log));
        count++;
      }
    });
    if (count) this.version++;
    return count;
  }

  upsertMessages(messages) {
    const now = Date.now();
    let count = 0;
    this.transaction(() => {
      for (const m of messages) {
        if (!m?.id || !m.created_at) continue;
        const n = normalizeMessage(m);
        this.upsertMessage.run(
          n.id, n.created_at, n.type, n.direction, n.status, n.outcome, n.source, n.kind,
          n.from_addr, n.to_addr, n.segments, n.charge, n.itemized, n.error_code, n.error_message, now,
        );
        this.upsertMessageRaw.run(n.id, JSON.stringify(m));
        count++;
      }
    });
    if (count) this.version++;
    return count;
  }

  getMessage(id) {
    return this.db.prepare('SELECT * FROM messages WHERE id = ?').get(id);
  }

  getMessageRaw(id) {
    const row = this.db.prepare('SELECT raw FROM message_raw WHERE id = ?').get(id);
    return row ? JSON.parse(row.raw) : null;
  }

  // Cached messages between two addresses in either direction, newest first.
  conversation(a, b, limit = 200) {
    return this.db.prepare(`
      SELECT * FROM messages
      WHERE (from_addr = ? AND to_addr = ?) OR (from_addr = ? AND to_addr = ?)
      ORDER BY created_at DESC, id DESC LIMIT ?
    `).all(a, b, b, a, limit);
  }

  // Points every leg at the top-most ancestor present in the cache. New rows start as their own
  // root; each pass lifts children one level, so the loop runs as many times as the tree is deep.
  resolveRoots() {
    const lift = this.db.prepare(`
      UPDATE logs SET root_id = (SELECT p.root_id FROM logs p INDEXED BY logs_id WHERE p.id = logs.parent_id)
      WHERE parent_id IS NOT NULL
        AND EXISTS (SELECT 1 FROM logs p INDEXED BY logs_id WHERE p.id = logs.parent_id AND p.root_id != logs.root_id)
    `);
    for (let i = 0; i < 50; i++) {
      if (lift.run().changes === 0) break;
      this.version++;
    }
  }

  getRaw(id) {
    const row = this.db.prepare('SELECT raw FROM log_raw WHERE id = ?').get(id);
    return row ? JSON.parse(row.raw) : null;
  }

  getRow(id) {
    return this.db.prepare('SELECT * FROM logs WHERE id = ?').get(id);
  }

  getTree(rootId) {
    return this.db.prepare('SELECT * FROM logs WHERE root_id = ? ORDER BY created_at, id').all(rootId);
  }

  getEvents(id) {
    const row = this.db.prepare('SELECT data FROM events WHERE log_id = ?').get(id);
    return row ? JSON.parse(row.data) : null;
  }

  saveEvents(id, events) {
    this.db.prepare(`
      INSERT INTO events (log_id, data, fetched_at) VALUES (?, ?, ?)
      ON CONFLICT (log_id) DO UPDATE SET data = excluded.data, fetched_at = excluded.fetched_at
    `).run(id, JSON.stringify(events), Date.now());
  }

  // Coverage is the set of time ranges known to be fully cached, per log kind ('voice' or
  // 'messages'), kept merged and sorted.
  getCoverage(kind) {
    return this.db.prepare('SELECT start_ms, end_ms FROM coverage WHERE kind = ? ORDER BY start_ms').all(kind)
      .map((r) => [r.start_ms, r.end_ms]);
  }

  addCoverage(kind, start, end) {
    if (!(end > start)) return;
    const merged = mergeRanges([...this.getCoverage(kind), [start, end]]);
    this.transaction(() => {
      this.db.prepare('DELETE FROM coverage WHERE kind = ?').run(kind);
      const insert = this.db.prepare('INSERT INTO coverage (kind, start_ms, end_ms) VALUES (?, ?, ?)');
      for (const [s, e] of merged) insert.run(kind, s, e);
    });
  }

  gaps(kind, start, end) {
    const out = [];
    let cursor = start;
    for (const [s, e] of this.getCoverage(kind)) {
      if (e <= cursor) continue;
      if (s >= end) break;
      if (s > cursor) out.push([cursor, s]);
      cursor = Math.max(cursor, e);
      if (cursor >= end) break;
    }
    if (cursor < end) out.push([cursor, end]);
    return out;
  }

}

// Ranges within a second of each other are merged; sync slices overlap by a second on purpose.
export function mergeRanges(ranges) {
  const sorted = ranges.filter(([s, e]) => e > s).sort((a, b) => a[0] - b[0]);
  const out = [];
  for (const [s, e] of sorted) {
    const last = out.at(-1);
    if (last && s <= last[1] + 1000) last[1] = Math.max(last[1], e);
    else out.push([s, e]);
  }
  return out;
}
