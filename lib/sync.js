import { mergeRanges } from './db.js';

const PAGE_SIZE = 1000;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
// The newest hour is always refetched, so calls that were still in progress get their final status.
const FRESH_MS = HOUR;
// Slices overlap by a second so a call sitting exactly on a boundary is never missed.
const OVERLAP_MS = 1000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const iso = (ms) => new Date(ms).toISOString();

// The API returns one year of history, starting at the beginning of the UTC day a year ago.
// A day of margin keeps us clear of the exceeds_history_logs_limit error.
export function historyLimit(now = Date.now()) {
  const today = new Date(now);
  today.setUTCHours(0, 0, 0, 0);
  return today.getTime() - 364 * DAY;
}

/*
 * Fetches a time window into the cache as fast as the API allows.
 *
 * The list endpoint only pages newest-first through one cursor, so a single chain is limited to
 * one page per round trip. Instead the window is split into slices fetched in parallel. After the
 * first page of a slice we know the oldest timestamp it reached and how dense the slice is; the
 * unread remainder is split again in proportion to that density and pushed back onto the queue,
 * so busy hours fan out across workers while quiet days cost a single request.
 */
export class Syncer {
  // `kind` names the coverage track, `path` the list endpoint, `upsert` stores a page of rows and
  // `finalize` runs after each batch (call-leg grouping for voice).
  constructor(store, client, { kind, path, upsert, finalize = () => {}, concurrency = 4 }) {
    this.store = store;
    this.client = client;
    this.kind = kind;
    this.path = path;
    this.upsert = upsert;
    this.finalize = finalize;
    this.concurrency = concurrency;
    this.job = null;
    this.nextId = 1;
  }

  status() {
    if (!this.job) return { state: 'idle' };
    const { cancelled, queue, ...job } = this.job;
    return { ...job, queued: queue.length };
  }

  start(start, end, { force = false } = {}) {
    const running = this.job && this.job.state === 'running';
    if (running && !force && this.job.start === start && this.job.end === end) return this.status();
    if (running) this.job.cancelled = true;

    const job = {
      id: this.nextId++, state: 'running', start, end, force,
      startedAt: Date.now(), finishedAt: null,
      fetched: 0, requests: 0, active: 0, error: null,
      queue: [], cancelled: false,
    };
    this.job = job;
    this.run(job).catch((err) => {
      job.state = 'error';
      job.error = err.message;
    });
    return this.status();
  }

  async run(job) {
    const fetchStartedAt = Date.now();
    const start = Math.max(job.start, historyLimit(fetchStartedAt));
    const end = Math.min(job.end, fetchStartedAt);
    job.freshCutoff = fetchStartedAt - FRESH_MS;

    let ranges = job.force ? [[start, end]] : this.store.gaps(this.kind, start, end);
    if (end > job.freshCutoff) ranges = mergeRanges([...ranges, [Math.max(start, job.freshCutoff), end]]);

    for (const [s, e] of ranges) {
      // Seed long ranges with a few slices so all workers start busy; density-based splitting
      // takes over from there.
      const parts = e - s > DAY ? this.concurrency : 1;
      job.queue.push(...splitRange(s, e, parts).map(([a, b]) => ({ start: a, end: b })));
    }

    let sincePageResolve = 0;
    const worker = async () => {
      while (!job.cancelled) {
        const slice = job.queue.shift();
        if (!slice) {
          if (job.active === 0) return;
          await sleep(50);
          continue;
        }
        job.active++;
        try {
          await this.fetchSlice(job, slice);
        } catch (err) {
          job.error = err.message;
          job.cancelled = true;
        } finally {
          job.active--;
        }
        // Keep call grouping reasonably current while a long sync streams in.
        if (++sincePageResolve >= 20) {
          sincePageResolve = 0;
          this.finalize();
        }
      }
    };

    await Promise.all(Array.from({ length: this.concurrency }, worker));
    this.finalize();
    job.finishedAt = Date.now();
    job.state = job.error ? 'error' : job.cancelled ? 'cancelled' : 'done';
  }

  async fetchSlice(job, slice) {
    const page = slice.next
      ? await this.client.get(slice.next)
      : await this.client.get(`${this.path}?${new URLSearchParams({
        created_after: iso(slice.start),
        created_before: iso(slice.end),
        page_size: PAGE_SIZE,
      })}`);
    job.requests++;
    if (job.cancelled) return;

    const rows = page.data ?? [];
    job.fetched += this.upsert(rows);
    const coverEnd = Math.min(slice.end, job.freshCutoff);

    const next = page.links?.next;
    if (!next || rows.length === 0) {
      this.store.addCoverage(this.kind, slice.start, coverEnd);
      return;
    }

    // Results are newest first, so everything newer than the oldest row on this page is cached.
    const oldest = Math.min(...rows.map((r) => Date.parse(r.created_at)));
    this.store.addCoverage(this.kind, oldest, coverEnd);

    const remainingEnd = oldest + OVERLAP_MS;
    if (remainingEnd >= slice.end || remainingEnd - slice.start < 10 * OVERLAP_MS) {
      // A dense burst inside a few seconds: time splitting can't help, follow the cursor.
      job.queue.push({ ...slice, next });
      return;
    }

    const perMs = rows.length / Math.max(1, slice.end - oldest);
    const expectedPages = Math.ceil((perMs * (remainingEnd - slice.start)) / PAGE_SIZE);
    const parts = Math.max(1, Math.min(expectedPages, this.concurrency * 2));
    // Newest parts first so recent data shows up in the UI before older history.
    for (const [a, b] of splitRange(slice.start, remainingEnd, parts).reverse()) {
      job.queue.push({ start: a, end: b });
    }
  }
}

function splitRange(start, end, parts) {
  const step = (end - start) / parts;
  return Array.from({ length: parts }, (_, i) => [
    Math.floor(start + i * step),
    i === parts - 1 ? end : Math.min(end, Math.ceil(start + (i + 1) * step) + OVERLAP_MS),
  ]);
}
