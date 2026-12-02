import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize, sep } from 'node:path';
import { loadConfig, ROOT } from './lib/config.js';
import { SignalWireClient, ApiError } from './lib/signalwire.js';
import { openDb, isFinal, isMessageFinal } from './lib/db.js';
import { Syncer, historyLimit } from './lib/sync.js';
import { KINDS, parseFilters, queryRows, querySummary, exportRows } from './lib/query.js';

let config;
try {
  config = loadConfig();
} catch (err) {
  console.error(`\n  ${err.message}\n`);
  process.exit(1);
}

const client = new SignalWireClient(config);
const store = openDb(config);
const { concurrency } = config;

// Each log kind has its own sync job and its own availability: a token may have only the Voice or
// only the Messaging scope, and the dashboard then shows just that tab.
const kinds = {
  voice: {
    K: KINDS.voice,
    label: 'Voice',
    apiPath: '/api/voice/logs',
    syncer: new Syncer(store, client, {
      kind: 'voice', path: '/api/voice/logs', concurrency,
      upsert: (rows) => store.upsertLogs(rows),
      finalize: () => store.resolveRoots(),
    }),
    error: null,
  },
  messages: {
    K: KINDS.messages,
    label: 'Messaging',
    apiPath: '/api/messaging/logs',
    syncer: new Syncer(store, client, {
      kind: 'messages', path: '/api/messaging/logs', concurrency,
      upsert: (rows) => store.upsertMessages(rows),
    }),
    error: null,
  },
};

const PUBLIC = join(ROOT, 'public');
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.ico': 'image/x-icon',
};
const ID_RE = /^[A-Za-z0-9-]{1,64}$/;
const KIND = '(voice|messages)';

function kindOf(name) {
  const kind = kinds[name];
  if (kind.error) throw new HttpError(403, kind.error);
  return kind;
}

const routes = [
  ['GET', /^\/api\/config$/, () => ({
    space: config.space,
    projectId: config.projectId,
    historyStart: historyLimit(),
    kinds: Object.fromEntries(Object.entries(kinds).map(([name, k]) => [name, { label: k.label, error: k.error }])),
  })],
  ['GET', new RegExp(`^/api/${KIND}/sync$`), (req, url, [name]) => kindOf(name).syncer.status()],
  ['POST', new RegExp(`^/api/${KIND}/sync$`), async (req, url, [name]) => {
    const kind = kindOf(name);
    const body = await readJson(req);
    const start = Number(body.start);
    const end = Number(body.end);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) {
      throw new HttpError(400, 'start and end must be epoch milliseconds with start < end');
    }
    return kind.syncer.start(start, end, { force: body.force === true });
  }],
  ['GET', new RegExp(`^/api/${KIND}/logs$`), (req, url, [name]) => {
    const { K } = kindOf(name);
    return queryRows(store, K, parseFilters(K, url.searchParams));
  }],
  ['GET', new RegExp(`^/api/${KIND}/summary$`), (req, url, [name]) => {
    const { K } = kindOf(name);
    return querySummary(store, K, parseFilters(K, url.searchParams));
  }],
  ['GET', /^\/api\/voice\/logs\/([^/]+)$/, (req, url, [id]) => (kindOf('voice'), logDetail(id))],
  ['GET', /^\/api\/voice\/logs\/([^/]+)\/events$/, (req, url, [id]) => (kindOf('voice'), logEvents(id))],
  ['GET', /^\/api\/messages\/logs\/([^/]+)$/, (req, url, [id]) => (kindOf('messages'), messageDetail(id))],
  ['GET', new RegExp(`^/api/${KIND}/export\\.csv$`), (req, url, [name], res) => exportCsv(name, url, res)],
];

async function logDetail(id) {
  if (!ID_RE.test(id)) throw new HttpError(400, 'Invalid log id');
  let row = store.getRow(id);

  // Unknown ids (pasted from elsewhere) and calls that were still in progress are fetched live.
  if (!row || !isFinal(row.status)) {
    try {
      let log = await client.getLog(id);
      const fetched = [log];
      // Pull in missing ancestors so the call tree is complete.
      for (let i = 0; i < 5 && log.parent_id && !store.getRow(log.parent_id); i++) {
        log = await client.getLog(log.parent_id);
        fetched.push(log);
      }
      store.upsertLogs(fetched);
      store.resolveRoots();
      row = store.getRow(id);
    } catch (err) {
      if (!row) throw err.status === 404 ? new HttpError(404, `No voice log found with id ${id}`) : err;
    }
  }

  return { log: row, raw: store.getRaw(id), tree: store.getTree(row.root_id) };
}

async function logEvents(id) {
  if (!ID_RE.test(id)) throw new HttpError(400, 'Invalid log id');
  const cached = store.getEvents(id);
  if (cached) return { events: cached, cached: true };

  const events = await client.listAllEvents(id);
  const row = store.getRow(id);
  // Only cache once the call is over; earlier, more events may still arrive.
  if (row && isFinal(row.status) && row.created_at < Date.now() - 3_600_000) store.saveEvents(id, events);
  return { events, cached: false };
}

async function messageDetail(id) {
  if (!ID_RE.test(id)) throw new HttpError(400, 'Invalid message id');
  let row = store.getMessage(id);

  // Unknown ids and messages still waiting on a delivery receipt are fetched live.
  if (!row || !isMessageFinal(row.status)) {
    try {
      store.upsertMessages([await client.getMessage(id)]);
      row = store.getMessage(id);
    } catch (err) {
      if (!row) throw err.status === 404 ? new HttpError(404, `No message log found with id ${id}`) : err;
    }
  }

  return {
    message: row,
    raw: store.getMessageRaw(id),
    conversation: row.from_addr && row.to_addr ? store.conversation(row.from_addr, row.to_addr) : [],
  };
}

const chargeDetails = (r) => (JSON.parse(r.raw).charge_details ?? []).map((c) => `${c.description}: ${c.charge}`).join('; ');
const CSV_COLUMNS = {
  voice: [
    ['id', (r) => r.id],
    ['parent_id', (r) => r.parent_id],
    ['created_at_utc', (r) => new Date(r.created_at).toISOString()],
    ['direction', (r) => r.direction],
    ['type', (r) => r.type],
    ['source', (r) => r.source],
    ['status', (r) => r.status],
    ['from', (r) => r.from_addr],
    ['to', (r) => r.to_addr],
    ['duration_seconds', (r) => (r.duration_ms == null ? '' : (r.duration_ms / 1000).toFixed(3))],
    ['billable_seconds', (r) => (r.billing_ms == null ? '' : (r.billing_ms / 1000).toFixed(3))],
    ['charge_usd', (r) => r.charge],
    ['itemized_usd', (r) => r.itemized],
    ['charge_details', chargeDetails],
    ['mos', (r) => r.mos],
    ['quality_percent', (r) => r.quality_pct],
    ['quality', (r) => r.grade],
  ],
  messages: [
    ['id', (r) => r.id],
    ['created_at_utc', (r) => new Date(r.created_at).toISOString()],
    ['direction', (r) => r.direction],
    ['kind', (r) => r.kind],
    ['type', (r) => r.type],
    ['source', (r) => r.source],
    ['status', (r) => r.status],
    ['from', (r) => r.from_addr],
    ['to', (r) => r.to_addr],
    ['segments', (r) => r.segments],
    ['charge_usd', (r) => r.charge],
    ['itemized_usd', (r) => r.itemized],
    ['charge_details', chargeDetails],
    ['error_code', (r) => r.error_code],
    ['error_message', (r) => r.error_message],
  ],
};

function csvCell(value) {
  if (value == null) return '';
  let s = String(value);
  // Neutralize spreadsheet formulas, but leave E.164 numbers like +15550100 alone.
  if (/^[=@\t\r]/.test(s) || (/^[+-]/.test(s) && !/^[+-]?\d+(\.\d+)?$/.test(s))) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function exportCsv(name, url, res) {
  const { K } = kindOf(name);
  const columns = CSV_COLUMNS[name];
  const f = parseFilters(K, url.searchParams);
  const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
  const prefix = name === 'voice' ? 'voice-logs' : 'message-logs';
  res.writeHead(200, {
    'Content-Type': 'text/csv; charset=utf-8',
    'Content-Disposition': `attachment; filename="${prefix}-${config.space.split('.')[0]}-${stamp}.csv"`,
  });
  res.write(columns.map(([col]) => col).join(',') + '\n');
  let buffer = '';
  for (const row of exportRows(store, K, f)) {
    buffer += columns.map(([, get]) => csvCell(get(row))).join(',') + '\n';
    if (buffer.length > 256_000) {
      res.write(buffer);
      buffer = '';
    }
  }
  res.end(buffer);
  return undefined;
}

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

async function readJson(req) {
  let body = '';
  for await (const chunk of req) {
    body += chunk;
    if (body.length > 10_000) throw new HttpError(413, 'Request body too large');
  }
  try {
    return body ? JSON.parse(body) : {};
  } catch {
    throw new HttpError(400, 'Invalid JSON body');
  }
}

function sendJson(res, status, payload) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(payload));
}

async function serveStatic(pathname, res) {
  const file = normalize(join(PUBLIC, pathname === '/' ? 'index.html' : decodeURIComponent(pathname)));
  if (!file.startsWith(PUBLIC + sep)) return sendJson(res, 403, { error: 'Forbidden' });
  try {
    const data = await readFile(file);
    res.writeHead(200, { 'Content-Type': MIME[extname(file)] ?? 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(data);
  } catch {
    sendJson(res, 404, { error: 'Not found' });
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  try {
    if (!url.pathname.startsWith('/api/')) {
      if (req.method !== 'GET') return sendJson(res, 405, { error: 'Method not allowed' });
      return await serveStatic(url.pathname, res);
    }
    for (const [method, pattern, handler] of routes) {
      const match = url.pathname.match(pattern);
      if (!match || method !== req.method) continue;
      const result = await handler(req, url, match.slice(1), res);
      if (result !== undefined) sendJson(res, 200, result);
      return;
    }
    sendJson(res, 404, { error: 'Not found' });
  } catch (err) {
    const status = err instanceof HttpError ? err.status : err instanceof ApiError ? (err.status >= 400 ? err.status : 502) : 500;
    if (status >= 500 && !(err instanceof ApiError)) console.error(err);
    if (!res.headersSent) sendJson(res, status, { error: err.message, code: err.code });
    else res.end();
  }
});

// Check each log kind once at startup. Bad credentials stop the server; a missing scope only
// disables that tab. Network trouble is reported but not fatal.
await Promise.all(Object.entries(kinds).map(async ([name, kind]) => {
  try {
    await client.get(`${kind.apiPath}?page_size=1`);
  } catch (err) {
    if (err instanceof ApiError && err.status === 401) {
      console.error(`\n  ${err.message}\n  Space: ${config.space}\n`);
      process.exit(1);
    }
    if (err instanceof ApiError && err.status === 403) {
      kind.error = `This API token does not have the ${kind.label} scope, so ${kind.label.toLowerCase()} logs are unavailable. Enable the scope on the token in the SignalWire Dashboard and restart.`;
      console.warn(`  ${kind.label} logs disabled: the API token is missing the ${kind.label} scope.`);
    } else {
      console.warn(`  Warning: could not check ${kind.label.toLowerCase()} logs on ${config.space} (${err.message}). Starting anyway.`);
    }
  }
}));
if (Object.values(kinds).every((k) => k.error)) {
  console.error('\n  The API token has neither the Voice nor the Messaging scope. Enable at least one and restart.\n');
  process.exit(1);
}

server.listen(config.port, config.host, () => {
  console.log(`\n  SignalWire logs for ${config.space}`);
  console.log(`  http://${config.host === '0.0.0.0' ? 'localhost' : config.host}:${config.port}\n`);
});
