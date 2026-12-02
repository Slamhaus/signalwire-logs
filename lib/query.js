// Turns URL query parameters into SQL over the cached logs. Every value is bound as a parameter;
// only whitelisted column names from the descriptors below are interpolated.

const sum = (expr, alias) => `COALESCE(SUM(${expr}), 0) AS ${alias}`;

// One descriptor per log kind. Everything kind-specific about querying lives here.
export const KINDS = {
  voice: {
    name: 'voice',
    table: 'logs',
    rawTable: 'log_raw',
    idIndex: 'logs_id',
    lists: ['direction', 'status', 'type', 'source', 'grade'],
    labels: {},
    sorts: {
      created_at: 'created_at', duration: 'duration_ms', charge: 'charge', from: 'from_addr',
      to: 'to_addr', status: 'status', type: 'type', quality: 'COALESCE(mos / 4.5 * 100, quality_pct)',
    },
    columns: `id, created_at, parent_id, root_id, type, direction, status, outcome, source,
      from_addr, to_addr, duration_ms, billing_ms, charge, itemized, mos, quality_pct, in_packets, grade`,
    outcomes: ['completed', 'failed', 'active'],
    duration: 'duration_ms',
    groupable: true,
    stats: (filtered) => `
      COUNT(*) AS legs,
      ${filtered ? 'COUNT(DISTINCT root_id)' : 'COALESCE(SUM(root_id = id), 0)'} AS calls,
      ${sum("outcome = 'completed'", 'completed')}, ${sum("outcome = 'failed'", 'failed')},
      ${sum("outcome = 'active'", 'active')},
      ${sum('duration_ms', 'duration_ms')}, ${sum('billing_ms', 'billing_ms')},
      AVG(CASE WHEN outcome = 'completed' THEN duration_ms END) AS avg_completed_ms,
      ${sum('charge', 'charge')}, ${sum('itemized', 'itemized')},
      ${sum("grade IN ('poor', 'no_audio')", 'poor_quality')}, ${sum('grade IS NOT NULL', 'graded')},
      ${sum("direction = 'inbound'", 'inbound')}, ${sum("direction LIKE 'outbound%'", 'outbound')}`,
  },
  messages: {
    name: 'messages',
    table: 'messages',
    rawTable: 'message_raw',
    idIndex: 'messages_id',
    lists: ['direction', 'status', 'kind', 'source', 'error_code'],
    // Facet options for these keys carry a human label from another column.
    labels: { error_code: 'error_message' },
    sorts: {
      created_at: 'created_at', charge: 'charge', from: 'from_addr', to: 'to_addr', status: 'status',
      kind: 'kind', segments: 'segments', error: 'error_code',
    },
    columns: `id, created_at, type, direction, status, outcome, source, kind, from_addr, to_addr,
      segments, charge, itemized, error_code, error_message`,
    outcomes: ['delivered', 'sent', 'failed', 'pending'],
    duration: null,
    groupable: false,
    stats: () => `
      COUNT(*) AS messages,
      ${sum("kind = 'sms'", 'sms')}, ${sum("kind = 'mms'", 'mms')},
      ${sum("outcome = 'delivered'", 'delivered')}, ${sum("outcome = 'sent'", 'sent')},
      ${sum("outcome = 'failed'", 'failed')}, ${sum("outcome = 'pending'", 'pending')},
      ${sum('segments', 'segments')}, ${sum('charge', 'charge')}, ${sum('itemized', 'itemized')},
      ${sum("direction = 'inbound'", 'inbound')}, ${sum("direction LIKE 'outbound%'", 'outbound')},
      ${sum("direction LIKE 'outbound%' AND outcome = 'delivered'", 'out_delivered')},
      ${sum("direction LIKE 'outbound%' AND outcome = 'sent'", 'out_sent')},
      ${sum("direction LIKE 'outbound%' AND outcome = 'failed'", 'out_failed')},
      ${sum("direction = 'inbound' AND outcome = 'failed'", 'in_failed')}`,
  },
};

const BUCKETS = [
  60_000, 300_000, 900_000, 1_800_000, 3_600_000, 3 * 3_600_000, 6 * 3_600_000,
  12 * 3_600_000, 86_400_000, 7 * 86_400_000, 30 * 86_400_000,
];
const NONE = 'none';

export function parseFilters(K, params) {
  const num = (key) => {
    const v = params.get(key);
    return v === null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v);
  };
  const list = (key) => (params.get(key) || '').split(',').map((s) => s.trim()).filter(Boolean);

  const end = num('end') ?? Date.now();
  const start = num('start') ?? end - 86_400_000;
  const filters = {
    start, end,
    q: (params.get('q') || '').trim(),
    minDur: K.duration ? num('minDur') : null,
    maxDur: K.duration ? num('maxDur') : null,
    charged: params.get('charged') === '1',
    group: K.groupable && params.get('group') !== '0',
    sort: K.sorts[params.get('sort')] ? params.get('sort') : 'created_at',
    order: params.get('order') === 'asc' ? 'ASC' : 'DESC',
    limit: Math.min(1000, Math.max(1, num('limit') ?? 100)),
    offset: Math.max(0, num('offset') ?? 0),
    tzOffset: num('tzOffset') ?? 0,
  };
  for (const key of K.lists) filters[key] = list(key);
  return filters;
}

const likeEscape = (s) => s.replace(/[\\%_]/g, (c) => `\\${c}`);

// Builds the WHERE clause. `exclude` drops one list filter so facet counts show what each option
// would match given every other filter.
function where(K, f, exclude) {
  const clauses = ['created_at >= ?', 'created_at <= ?'];
  const params = [f.start, f.end];

  for (const key of K.lists) {
    const values = f[key];
    if (key === exclude || !values.length) continue;
    const named = values.filter((v) => v !== NONE);
    const parts = [];
    if (named.length) {
      parts.push(`${key} IN (${named.map(() => '?').join(',')})`);
      params.push(...named);
    }
    if (values.includes(NONE)) parts.push(`${key} IS NULL`);
    clauses.push(`(${parts.join(' OR ')})`);
  }

  if (f.q) {
    // Phone-looking input matches on digits so "+1 (555) 010-2000" finds "+15550102000".
    const isPhone = /^[\d\s+().-]+$/.test(f.q) && /\d/.test(f.q);
    const needle = `%${likeEscape(isPhone ? f.q.replace(/\D/g, '') : f.q)}%`;
    clauses.push("(from_addr LIKE ? ESCAPE '\\' OR to_addr LIKE ? ESCAPE '\\' OR id LIKE ? ESCAPE '\\')");
    params.push(needle, needle, `${likeEscape(f.q.toLowerCase())}%`);
  }
  if (f.minDur != null) { clauses.push(`${K.duration} >= ?`); params.push(f.minDur * 1000); }
  if (f.maxDur != null) { clauses.push(`${K.duration} <= ?`); params.push(f.maxDur * 1000); }
  if (f.charged) clauses.push('charge > 0');

  return { sql: clauses.join(' AND '), params };
}

const hasFilters = (K, f) => Boolean(f.q || f.minDur != null || f.maxDur != null || f.charged
  || K.lists.some((key) => f[key].length));

// Results that don't depend on sort or paging are cached per filter set and cache version, so
// paging, sorting and re-opening a window are instant even over hundreds of thousands of logs.
const cache = new Map();
function cached(store, K, f, what, compute) {
  const { sort, order, limit, offset, ...rest } = f;
  const key = `${K.name}|${what}|${store.version}|${JSON.stringify(rest)}`;
  if (cache.has(key)) return cache.get(key);
  const value = compute();
  cache.set(key, value);
  if (cache.size > 50) cache.delete(cache.keys().next().value);
  return value;
}

// The visible page of rows plus the total count.
export function queryRows(store, K, f) {
  const { db } = store;
  const w = where(K, f);
  const filtered = hasFilters(K, f);
  const order = `${K.sorts[f.sort]} ${f.order}, id ${f.order}`;

  if (!f.group) {
    const total = cached(store, K, f, 'total', () => db.prepare(`SELECT COUNT(*) AS n FROM ${K.table} WHERE ${w.sql}`).get(...w.params).n);
    const rows = db.prepare(`SELECT ${K.columns} FROM ${K.table} WHERE ${w.sql} ORDER BY ${order} LIMIT ? OFFSET ?`)
      .all(...w.params, f.limit, f.offset);
    return { rows, total };
  }

  // One row per call: the root leg of every tree that has at least one matching leg. Without
  // filters every root in the window qualifies, which avoids a DISTINCT over the whole window.
  const matched = `SELECT DISTINCT root_id FROM logs WHERE ${w.sql}`;
  const total = cached(store, K, f, 'total', () => (filtered
    ? db.prepare(`SELECT COUNT(*) AS n FROM (${matched})`).get(...w.params).n
    : db.prepare(`SELECT COUNT(*) AS n FROM logs WHERE ${w.sql} AND root_id = id`).get(...w.params).n));
  const rows = filtered
    ? db.prepare(`
        SELECT ${K.columns} FROM logs INDEXED BY logs_id WHERE id IN (${matched})
        ORDER BY ${order} LIMIT ? OFFSET ?
      `).all(...w.params, f.limit, f.offset)
    : db.prepare(`
        SELECT ${K.columns} FROM logs WHERE ${w.sql} AND root_id = id
        ORDER BY ${order} LIMIT ? OFFSET ?
      `).all(...w.params, f.limit, f.offset);

  if (rows.length) {
    const ids = rows.map((r) => r.id);
    const legs = db.prepare(`
      SELECT root_id, COUNT(*) AS legs, SUM(charge) AS tree_charge, SUM(itemized) AS tree_itemized
      FROM logs WHERE root_id IN (${ids.map(() => '?').join(',')}) GROUP BY root_id
    `).all(...ids);
    const byRoot = new Map(legs.map((l) => [l.root_id, l]));
    for (const row of rows) {
      row.legs = byRoot.get(row.id)?.legs ?? 1;
      row.tree_charge = byRoot.get(row.id)?.tree_charge ?? row.charge;
      row.tree_itemized = byRoot.get(row.id)?.tree_itemized ?? row.itemized;
    }
  }
  return { rows, total };
}

// Stats tiles, volume chart and facet counts for the whole filtered window.
export function querySummary(store, K, f) {
  return cached(store, K, f, 'summary', () => {
    const w = where(K, f);
    return {
      stats: store.db.prepare(`SELECT ${K.stats(hasFilters(K, f))} FROM ${K.table} WHERE ${w.sql}`).get(...w.params),
      buckets: buckets(store.db, K, w, f),
      facets: facets(store.db, K, f),
    };
  });
}

// Picks the smallest bucket that keeps the chart under ~72 bars, aligned to the viewer's timezone.
// One primary-key range query per bar beats a GROUP BY, which would sort the whole window.
function buckets(db, K, w, f) {
  const span = Math.max(1, f.end - f.start);
  const size = BUCKETS.find((b) => span / b <= 72) ?? BUCKETS.at(-1);
  const offset = f.tzOffset * 60_000;
  // The window bounds are always the first two parameters of where(); each bar swaps in its own.
  const stmt = db.prepare(`
    SELECT COUNT(*) AS n, ${K.outcomes.map((o) => sum(`outcome = '${o}'`, o)).join(', ')}
    FROM ${K.table} WHERE ${w.sql}
  `);
  const rest = w.params.slice(2);
  const data = [];
  for (let t = Math.floor((f.start + offset) / size) * size - offset; t <= f.end; t += size) {
    const r = stmt.get(Math.max(t, f.start), Math.min(t + size - 1, f.end), ...rest);
    if (!r.n) continue;
    const bar = { t, unknown: r.n };
    for (const o of K.outcomes) {
      bar[o] = r[o];
      bar.unknown -= r[o];
    }
    data.push(bar);
  }
  return { size, offset, data };
}

function facets(db, K, f) {
  const out = {};
  for (const key of K.lists) {
    const w = where(K, f, key);
    const label = K.labels[key];
    out[key] = db.prepare(`
      SELECT ${key} AS value, ${label ? `MAX(${label})` : 'NULL'} AS label, COUNT(*) AS n
      FROM ${K.table} WHERE ${w.sql} GROUP BY ${key} ORDER BY n DESC
    `).all(...w.params).map((r) => ({ value: r.value ?? NONE, n: r.n, ...(r.label ? { label: r.label } : {}) }));
  }
  return out;
}

// Streams every matching row (flat, newest first) for CSV export, in keyset-paged chunks.
export function* exportRows(store, K, f) {
  const w = where(K, f);
  const stmt = store.db.prepare(`
    SELECT l.*, (SELECT r.raw FROM ${K.rawTable} r WHERE r.id = l.id) AS raw FROM ${K.table} l
    WHERE ${w.sql} AND (l.created_at < ? OR (l.created_at = ? AND l.id < ?))
    ORDER BY l.created_at DESC, l.id DESC LIMIT 5000
  `);
  let cursor = [Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER, '￿'];
  for (;;) {
    const chunk = stmt.all(...w.params, ...cursor);
    if (!chunk.length) return;
    yield* chunk;
    const last = chunk.at(-1);
    cursor = [last.created_at, last.created_at, last.id];
  }
}
