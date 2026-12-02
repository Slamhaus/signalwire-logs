// SignalWire Logs dashboard (voice and messaging). Every API value is rendered through textContent
// (via h()), never innerHTML; webhook bodies in particular are arbitrary customer HTML.

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value == null || value === false) continue;
    if (key === 'class') el.className = value;
    else if (key === 'text') el.textContent = value;
    else if (key.startsWith('on')) el.addEventListener(key.slice(2), value);
    else el.setAttribute(key, value === true ? '' : value);
  }
  for (const child of children.flat()) {
    if (child == null || child === false) continue;
    el.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return el;
}

// Static icon markup only; never interpolate data into these.
const ICONS = {
  inbound: '<svg viewBox="0 0 24 24"><path d="M17 7 7 17M7 9v8h8"/></svg>',
  outbound: '<svg viewBox="0 0 24 24"><path d="M7 17 17 7M9 7h8v8"/></svg>',
  unknown: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="3"/></svg>',
  chevron: '<svg viewBox="0 0 24 24"><path d="m6 9 6 6 6-6"/></svg>',
  copy: '<svg viewBox="0 0 24 24"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h8"/></svg>',
  close: '<svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6 6 18"/></svg>',
};
const icon = (name, cls = '') => {
  const span = h('span', { class: cls, 'aria-hidden': 'true' });
  span.innerHTML = ICONS[name];
  return span;
};

/* ---------- Labels ---------- */

const TYPE_LABEL = {
  relay_pstn_call: 'PSTN', relay_sip_call: 'SIP', relay_webrtc_call: 'WebRTC', laml_call: 'cXML',
  fabric_subscriber_device_leg: 'Fabric', video_room_pstn_leg: 'Video PSTN', video_room_sip_leg: 'Video SIP',
  dialogflow_call: 'Dialogflow',
};
const DIRECTION_LABEL = {
  inbound: 'Inbound', outbound: 'Outbound', 'outbound-api': 'Outbound (API)', 'outbound-dial': 'Outbound (Dial)',
  'outbound-call': 'Outbound (during call)', 'outbound-reply': 'Outbound (reply)',
};
const SOURCE_LABEL = { realtime_api: 'SWML / Relay', laml: 'cXML', dialogflow: 'Dialogflow' };
const GRADE_LABEL = { good: 'Good', fair: 'Fair', poor: 'Poor', no_audio: 'No audio', none: 'Not measured' };
const capitalize = (s) => s.charAt(0).toUpperCase() + s.slice(1);
const statusLabel = (s) => (!s || s === 'none' ? 'No status' : capitalize(s.replace(/-/g, ' ')));
const directionLabel = (v) => (!v || v === 'none' ? 'No direction' : DIRECTION_LABEL[v] ?? v);
const sourceLabel = (v) => (v === 'none' ? 'Unknown' : SOURCE_LABEL[v] ?? v);
const kindLabel = (v) => (!v || v === 'none' ? 'Unknown' : v.toUpperCase());
const ERROR_CODES_URL = 'https://signalwire.com/docs/compatibility-api/rest/error-codes';

/* ---------- Formatting ---------- */

const nf = new Intl.NumberFormat();
const fmtNum = (n) => nf.format(n ?? 0);

function fmtDur(ms) {
  if (ms == null) return '-';
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const total = Math.round(ms / 1000);
  const hrs = Math.floor(total / 3600);
  const min = Math.floor((total % 3600) / 60);
  const sec = String(total % 60).padStart(2, '0');
  return hrs ? `${hrs}:${String(min).padStart(2, '0')}:${sec}` : `${min}:${sec}`;
}

function fmtLongDur(ms) {
  const min = Math.round((ms ?? 0) / 60_000);
  if (min < 60) return `${min}m`;
  const hrs = Math.floor(min / 60);
  return hrs < 48 ? `${hrs}h ${min % 60}m` : `${fmtNum(hrs)}h`;
}

function fmtMoney(v, { total = false } = {}) {
  if (v == null) return '-';
  if (v === 0) return '$0';
  return `$${v.toFixed(total && v >= 1 ? 2 : 4)}`;
}

const pct = (a, b) => (b ? `${((a / b) * 100).toFixed(1)}%` : '-');
// The API's `charge` is sometimes 0 while charge_details are not; show the itemized total then.
const chargesDiffer = (charge, itemized) => itemized != null && Math.abs((charge ?? 0) - itemized) > 0.00005;

const tzOpt = () => (shared.tz === 'utc' ? { timeZone: 'UTC' } : {});

function fmtDateTime(ms, { seconds = true, year } = {}) {
  const d = new Date(ms);
  const showYear = year ?? d.getFullYear() !== new Date().getFullYear();
  return d.toLocaleString(undefined, {
    month: 'short', day: 'numeric', year: showYear ? 'numeric' : undefined,
    hour: 'numeric', minute: '2-digit', second: seconds ? '2-digit' : undefined, ...tzOpt(),
  }) + (shared.tz === 'utc' ? ' UTC' : '');
}

function fmtTime(ms) {
  const d = new Date(ms);
  const base = d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false, ...tzOpt() });
  return `${base}.${String(d.getUTCMilliseconds()).padStart(3, '0')}`;
}

// datetime-local inputs are naive; interpret them in the selected timezone.
const toInputValue = (ms) => {
  const shift = shared.tz === 'utc' ? 0 : new Date(ms).getTimezoneOffset() * 60_000;
  return new Date(ms - shift).toISOString().slice(0, 16);
};
const fromInputValue = (v) => (shared.tz === 'utc' ? Date.parse(`${v}Z`) : new Date(v).getTime());

/* ---------- Views ---------- */

// Everything that differs between the Voice and Messaging tabs. Rendering functions are defined
// further down and looked up by name at call time.
const VIEWS = {
  voice: {
    label: 'Voice',
    nouns: ['call', 'calls'],
    chartTitle: 'Call volume',
    search: 'Search number, SIP address or call ID',
    facets: [
      ['direction', 'Direction', directionLabel],
      ['status', 'Status', statusLabel],
      ['type', 'Call type', (v) => (v === 'none' ? 'Unknown' : TYPE_LABEL[v] ? `${TYPE_LABEL[v]}  (${v})` : v)],
      ['source', 'Source', sourceLabel],
      ['grade', 'Quality', (v) => GRADE_LABEL[v] ?? v],
    ],
    columns: [
      ['type', 'Call'], ['from', 'From'], ['to', 'To'], ['created_at', 'Started'],
      ['duration', 'Duration', 'num'], ['status', 'Status'], ['quality', 'Quality'], ['charge', 'Charge', 'num'],
    ],
    series: [
      { label: 'Completed', cls: 'completed', keys: ['completed'] },
      { label: 'Failed', cls: 'failed', keys: ['failed'] },
      { label: 'Other', cls: 'other', keys: ['active', 'unknown'] },
    ],
    defaults: { direction: [], status: [], type: [], source: [], grade: [], minDur: '', maxDur: '', group: true },
    controls: { duration: true, group: true },
    row: (r, opts) => voiceRow(r, opts),
    stats: (s, facets) => voiceStats(s, facets),
    open: (id) => openVoice(id),
  },
  messages: {
    label: 'Messaging',
    nouns: ['message', 'messages'],
    chartTitle: 'Message volume',
    search: 'Search number or message ID',
    facets: [
      ['direction', 'Direction', directionLabel],
      ['status', 'Status', statusLabel],
      ['kind', 'SMS / MMS', kindLabel],
      ['source', 'Source', sourceLabel],
      ['error_code', 'Error', (v, opt) => (v === 'none' ? 'No error' : `${v}${opt?.label ? `  ${opt.label}` : ''}`)],
    ],
    columns: [
      ['kind', 'Message'], ['from', 'From'], ['to', 'To'], ['created_at', 'Sent'],
      ['segments', 'Segments', 'num'], ['status', 'Status'], ['error', 'Error'], ['charge', 'Charge', 'num'],
    ],
    series: [
      { label: 'Delivered / received', cls: 'completed', keys: ['delivered'] },
      { label: 'Failed', cls: 'failed', keys: ['failed'] },
      { label: 'Sent / pending', cls: 'other', keys: ['sent', 'pending', 'unknown'] },
    ],
    defaults: { direction: [], status: [], kind: [], source: [], error_code: [] },
    controls: {},
    row: (r) => messageRow(r),
    stats: (s, facets) => messageStats(s, facets),
    open: (id) => openMessage(id),
  },
};

/* ---------- State ---------- */

const RANGES = { '1h': 3_600_000, '24h': 86_400_000, '7d': 7 * 86_400_000, '30d': 30 * 86_400_000, '90d': 90 * 86_400_000, '1y': 364 * 86_400_000 };
const SHARED_DEFAULTS = { view: 'voice', range: '24h', start: 0, end: 0, tz: 'local' };
const COMMON_DEFAULTS = { q: '', charged: false, sort: 'created_at', order: 'desc', page: 0, pageSize: 100 };
const viewDefaults = (view) => ({ ...COMMON_DEFAULTS, ...structuredClone(VIEWS[view].defaults) });

// The time range and timezone are shared by both tabs; filters, sort and paging are per tab.
const shared = { ...SHARED_DEFAULTS };
const perView = { voice: viewDefaults('voice'), messages: viewDefaults('messages') };
const V = () => VIEWS[shared.view];
const F = () => perView[shared.view];
const listKeys = () => V().facets.map(([key]) => key);

let config = { historyStart: 0, kinds: {} };
let lastRows = null;
let lastSummary = null;
const trees = new Map();
const expanded = new Set();
let selectedId = null;
let rowsSeq = 0;
let summarySeq = 0;

function coerce(value, def) {
  if (Array.isArray(def)) return value ? value.split(',') : [];
  if (typeof def === 'boolean') return value === '1';
  if (typeof def === 'number') return Number(value) || def;
  return value;
}

function readHash() {
  const p = new URLSearchParams(location.hash.slice(1));
  const view = p.get('view');
  shared.view = VIEWS[view] ? view : SHARED_DEFAULTS.view;
  for (const [key, def] of Object.entries(SHARED_DEFAULTS)) {
    if (key !== 'view') shared[key] = p.has(key) ? coerce(p.get(key), def) : def;
  }
  if (!RANGES[shared.range] && shared.range !== 'custom') shared.range = SHARED_DEFAULTS.range;
  const defaults = viewDefaults(shared.view);
  for (const [key, def] of Object.entries(defaults)) F()[key] = p.has(key) ? coerce(p.get(key), def) : def;
  return p.get('open');
}

function writeHash() {
  const p = new URLSearchParams();
  const put = (key, v, def) => {
    if (Array.isArray(def)) { if (v.length) p.set(key, v.join(',')); }
    else if (typeof def === 'boolean') { if (v !== def) p.set(key, v ? '1' : '0'); }
    else if (v !== def && v !== '') p.set(key, v);
  };
  p.set('view', shared.view);
  for (const [key, def] of Object.entries(SHARED_DEFAULTS)) {
    if (key === 'view' || ((key === 'start' || key === 'end') && shared.range !== 'custom')) continue;
    put(key, shared[key], def);
  }
  for (const [key, def] of Object.entries(viewDefaults(shared.view))) put(key, F()[key], def);
  if (selectedId) p.set('open', selectedId);
  history.replaceState(null, '', `#${p}`);
}

function computeWindow() {
  if (shared.range !== 'custom') {
    shared.end = Date.now();
    shared.start = shared.end - RANGES[shared.range];
  }
  if (config.historyStart && shared.start < config.historyStart) shared.start = config.historyStart;
}

const apiBase = () => `/api/${shared.view}`;

function queryParams(extra = {}) {
  const f = F();
  const p = new URLSearchParams({
    start: shared.start, end: shared.end, sort: f.sort, order: f.order,
    tzOffset: shared.tz === 'utc' ? 0 : -new Date(shared.end).getTimezoneOffset(),
  });
  if (V().controls.group) p.set('group', f.group ? '1' : '0');
  if (f.q) p.set('q', f.q);
  if (V().controls.duration) {
    if (f.minDur !== '') p.set('minDur', f.minDur);
    if (f.maxDur !== '') p.set('maxDur', f.maxDur);
  }
  if (f.charged) p.set('charged', '1');
  for (const key of listKeys()) if (f[key].length) p.set(key, f[key].join(','));
  for (const [k, v] of Object.entries(extra)) p.set(k, v);
  return p;
}

async function api(path, options) {
  const res = await fetch(path, options);
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `Request failed (${res.status})`);
  return body;
}

function showBanner(message) {
  const banner = $('#banner');
  banner.textContent = message ?? '';
  banner.hidden = !message;
}

/* ---------- Sync ---------- */

let syncTimer = null;
let syncSeen = { key: null, fetched: -1, summaryAt: 0 };

async function startSync(force = false) {
  computeWindow();
  try {
    await api(`${apiBase()}/sync`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ start: shared.start, end: shared.end, force }),
    });
  } catch (err) {
    showBanner(err.message);
  }
  pollSync();
}

async function pollSync() {
  clearTimeout(syncTimer);
  const view = shared.view;
  let status;
  try {
    status = await api(`/api/${view}/sync`);
  } catch (err) {
    setSyncStatus('error', `Lost connection to the local server: ${err.message}`);
    return;
  }
  if (view !== shared.view) return;

  if (status.state === 'running') {
    setSyncStatus('running', `Syncing from SignalWire... ${fmtNum(status.fetched)} ${V().nouns[1]}`);
    // Stream new rows in every second, but refresh the heavier summary at most every 3 seconds.
    const key = `${view}:${status.id}`;
    if (key !== syncSeen.key || status.fetched !== syncSeen.fetched) {
      const summary = Date.now() - syncSeen.summaryAt > 3000;
      if (summary) syncSeen.summaryAt = Date.now();
      syncSeen = { ...syncSeen, key, fetched: status.fetched };
      await load({ quiet: true, summary });
    }
    syncTimer = setTimeout(pollSync, 1000);
    return;
  }

  await load({ quiet: true });
  if (status.state === 'error') {
    setSyncStatus('error', `Sync failed: ${status.error}`);
    showBanner(`Sync failed: ${status.error}`);
  } else if (status.state === 'done') {
    const secs = ((status.finishedAt - status.startedAt) / 1000).toFixed(1);
    setSyncStatus('done', status.fetched
      ? `Up to date. Synced ${fmtNum(status.fetched)} ${V().nouns[1]} in ${secs}s`
      : 'Up to date');
  }
}

function setSyncStatus(kind, text) {
  const el = $('#sync-status');
  el.className = `sync-status ${kind}`;
  el.replaceChildren(kind === 'running' ? h('span', { class: 'spinner', 'aria-hidden': 'true' }) : '', text);
}

/* ---------- Load + render ---------- */

// Rows and the summary (stats, chart, facets) load separately so the table never waits on the
// heavier aggregate. Each has its own sequence number so a stale response is dropped.
async function load({ quiet = false, summary = true } = {}) {
  writeHash();
  $('#export').href = `${apiBase()}/export.csv?${queryParams()}`;
  renderControls();
  try {
    await Promise.all([loadRows(), summary && loadSummary()]);
    if (!quiet) showBanner(null);
  } catch (err) {
    showBanner(err.message);
  }
}

async function loadRows() {
  const seq = ++rowsSeq;
  const f = F();
  const result = await api(`${apiBase()}/logs?${queryParams({ limit: f.pageSize, offset: f.page * f.pageSize })}`);
  if (seq !== rowsSeq) return;
  lastRows = result;
  renderTable(result);
}

async function loadSummary() {
  const seq = ++summarySeq;
  const result = await api(`${apiBase()}/summary?${queryParams()}`);
  if (seq !== summarySeq) return;
  lastSummary = result;
  renderFacets(result.facets);
  $('#stats').replaceChildren(...V().stats(result.stats, result.facets));
  renderChart(result.buckets);
}

function setFilter(changes) {
  Object.assign(F(), changes, { page: 0 });
  load();
}

// Builds the parts of the page whose structure depends on the tab: filter menus, table header,
// legend and labels. Called on startup and when switching tabs.
function renderShell() {
  const view = V();
  document.title = `${view.label} Logs${config.space ? ` - ${config.space}` : ''}`;
  for (const tab of $$('#tabs button')) {
    tab.setAttribute('aria-selected', String(tab.dataset.view === shared.view));
    const error = config.kinds?.[tab.dataset.view]?.error;
    tab.disabled = Boolean(error);
    tab.title = error ?? '';
  }
  $('#q').placeholder = view.search;
  $('#dur').hidden = !view.controls.duration;
  $('#group-wrap').hidden = !view.controls.group;
  $('#chart-title').textContent = view.chartTitle;
  $('#chart').setAttribute('aria-label', `${capitalize(view.nouns[1])} over time`);
  $('#legend').replaceChildren(...view.series.map((s) => h('span', {}, h('i', { class: `sw ${s.cls}` }), s.label)));

  $('#facet-filters').replaceChildren(...view.facets.map(([key, title]) => {
    const dd = h('details', { class: 'dd', 'data-key': key }, h('summary', { text: title }), h('div', { class: 'menu' }));
    dd.addEventListener('toggle', () => {
      if (dd.open) for (const other of $$('.dd[open]')) if (other !== dd) other.open = false;
    });
    return dd;
  }));

  $('#head-row').replaceChildren(...view.columns.map(([sort, label, cls]) => h('th', { 'data-sort': sort, class: cls, text: label })));
  $('#stats').replaceChildren();
  $('#rows').replaceChildren();
  $('#pager').replaceChildren();
  $('#chart').replaceChildren();
  $('#bucket-label').textContent = '';
}

function renderControls() {
  const f = F();
  for (const b of $$('#ranges button')) b.setAttribute('aria-pressed', String(b.dataset.range === shared.range));
  for (const b of $$('#tz-toggle button')) b.setAttribute('aria-pressed', String(b.dataset.tz === shared.tz));
  $('#custom-range').hidden = shared.range !== 'custom';
  if (shared.range === 'custom' && document.activeElement?.type !== 'datetime-local') {
    $('#from').value = toInputValue(shared.start);
    $('#to').value = toInputValue(shared.end);
  }
  if (document.activeElement !== $('#q')) $('#q').value = f.q;
  if (V().controls.duration) {
    $('#minDur').value = f.minDur;
    $('#maxDur').value = f.maxDur;
  }
  $('#charged').checked = f.charged;
  $('#group').checked = Boolean(f.group);
  const filtered = f.q || f.charged || f.minDur || f.maxDur || listKeys().some((k) => f[k].length);
  $('#clear').hidden = !filtered;
  for (const th of $$('#head-row th')) {
    if (th.dataset.sort === f.sort) th.setAttribute('aria-sort', f.order === 'asc' ? 'ascending' : 'descending');
    else th.removeAttribute('aria-sort');
  }
}

function renderFacets(facets) {
  const f = F();
  for (const [key, title, label] of V().facets) {
    const dd = $(`.dd[data-key="${key}"]`);
    if (!dd) continue;
    const selected = f[key];
    dd.querySelector('summary').replaceChildren(title, selected.length ? h('span', { class: 'count', text: selected.length }) : '');
    dd.classList.toggle('active', selected.length > 0);

    // Keep selected options visible even when other filters leave them with zero matches.
    const options = [...(facets[key] ?? [])];
    for (const value of selected) if (!options.some((o) => o.value === value)) options.push({ value, n: 0 });

    dd.querySelector('.menu').replaceChildren(
      ...(options.length ? options.map((opt) => h('label', { class: opt.n ? '' : 'zero' },
        h('input', {
          type: 'checkbox', checked: selected.includes(opt.value),
          onchange: (e) => setFilter({ [key]: e.target.checked ? [...f[key], opt.value] : f[key].filter((v) => v !== opt.value) }),
        }),
        label(opt.value, opt),
        h('span', { class: 'n', text: fmtNum(opt.n) }),
      )) : [h('div', { class: 'empty', text: `No ${V().nouns[1]} in this window` })]),
      selected.length ? h('div', { class: 'menu-actions' }, h('button', {
        type: 'button', class: 'link-btn', text: 'Clear', onclick: () => setFilter({ [key]: [] }),
      })) : '',
    );
  }
}

function stat({ label, value, sub, onclick, title }) {
  return h(onclick ? 'button' : 'div', { class: 'stat', type: onclick ? 'button' : null, onclick, title },
    h('span', { class: 'label' }, label),
    h('span', { class: 'value', text: value }),
    h('span', { class: 'sub', text: sub ?? '' }),
  );
}

function spendStat(s, noun) {
  return stat({
    label: 'Spend',
    value: fmtMoney(s.charge, { total: true }),
    sub: chargesDiffer(s.charge, s.itemized) ? `itemized charges: ${fmtMoney(s.itemized, { total: true })}` : `sum of ${noun} charges`,
    title: 'Sum of the charge field. When it differs from the sum of the itemized charge details, both are shown.',
  });
}

function voiceStats(s) {
  const decided = s.completed + s.failed;
  return [
    stat({ label: 'Calls', value: fmtNum(s.calls), sub: `${fmtNum(s.legs)} legs` }),
    stat({ label: 'Completion rate', value: pct(s.completed, decided), sub: `${fmtNum(s.completed)} completed legs` }),
    stat({
      label: [h('i', { class: 'dot failed' }), 'Failed'], value: fmtNum(s.failed), sub: 'busy, no answer, failed, canceled',
      title: 'Show only failed legs', onclick: () => setFilter({ status: ['failed', 'busy', 'no-answer', 'canceled'] }),
    }),
    stat({ label: 'Talk time', value: fmtLongDur(s.duration_ms), sub: `avg ${fmtDur(s.avg_completed_ms)} per completed leg` }),
    stat({ label: 'Billable', value: fmtLongDur(s.billing_ms), sub: 'billable time across legs' }),
    spendStat(s, 'leg'),
    stat({
      label: 'Poor quality', value: fmtNum(s.poor_quality), sub: `${pct(s.poor_quality, s.graded)} of ${fmtNum(s.graded)} measured`,
      title: 'Show only poor quality and no-audio legs', onclick: () => setFilter({ grade: ['poor', 'no_audio'] }),
    }),
    stat({ label: 'Inbound share', value: pct(s.inbound, s.inbound + s.outbound), sub: `${fmtNum(s.inbound)} in, ${fmtNum(s.outbound)} out` }),
  ];
}

function messageStats(s, facets) {
  const outDecided = s.out_delivered + s.out_failed;
  const topError = (facets.error_code ?? []).find((o) => o.value !== 'none');
  return [
    stat({ label: 'Messages', value: fmtNum(s.messages), sub: `${fmtNum(s.sms)} SMS, ${fmtNum(s.mms)} MMS` }),
    stat({
      label: 'Outbound delivery rate', value: pct(s.out_delivered, outDecided),
      sub: s.outbound ? `${fmtNum(s.out_sent)} sent without a delivery receipt` : 'no outbound messages',
      title: 'Delivered / (delivered + failed or undelivered), outbound only',
    }),
    stat({
      label: [h('i', { class: 'dot failed' }), 'Failed'], value: fmtNum(s.failed),
      sub: `${fmtNum(s.out_failed)} outbound, ${fmtNum(s.in_failed)} inbound`,
      title: 'Show only failed and undelivered messages', onclick: () => setFilter({ status: ['failed', 'undelivered'] }),
    }),
    stat({
      label: 'Top error', value: topError ? topError.value : '-',
      sub: topError ? `${topError.label ?? ''} (${fmtNum(topError.n)})` : 'no errors in this window',
      title: topError ? 'Show only messages with this error' : null,
      onclick: topError ? () => setFilter({ error_code: [topError.value] }) : null,
    }),
    stat({ label: 'Segments', value: fmtNum(s.segments), sub: s.messages ? `avg ${(s.segments / s.messages).toFixed(2)} per message` : '' }),
    spendStat(s, 'message'),
    stat({ label: 'Inbound share', value: pct(s.inbound, s.inbound + s.outbound), sub: `${fmtNum(s.inbound)} in, ${fmtNum(s.outbound)} out` }),
  ];
}

/* ---------- Chart ---------- */

const SVG_NS = 'http://www.w3.org/2000/svg';
const svg = (tag, attrs = {}) => {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  return el;
};
const SERIES_COLOR = { completed: 'var(--good)', failed: 'var(--critical)', other: 'var(--other-bar)' };

function bucketLabel(size) {
  const min = size / 60_000;
  if (min < 60) return `${min} min`;
  if (min < 1440) return `${min / 60} hour${min === 60 ? '' : 's'}`;
  const days = min / 1440;
  return days === 1 ? 'day' : days === 7 ? 'week' : `${days} days`;
}

function niceMax(v) {
  if (v <= 4) return 4;
  const pow = 10 ** Math.floor(Math.log10(v));
  const n = v / pow;
  return (n <= 2 ? 2 : n <= 5 ? 5 : 10) * pow;
}

// Rect with only the top corners rounded, so stacks stay anchored to the baseline.
function topRounded(x, y, w, hgt, r) {
  r = Math.min(r, w / 2, hgt);
  return `M${x},${y + hgt}V${y + r}Q${x},${y} ${x + r},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${y + hgt}Z`;
}

function renderChart(buckets) {
  const host = $('#chart');
  const width = host.clientWidth;
  const height = host.clientHeight;
  if (!width) return;
  $('#bucket-label').textContent = `per ${bucketLabel(buckets.size)}`;

  const { series: seriesDef } = V();
  const { size, offset } = buckets;
  const byT = new Map(buckets.data.map((b) => [b.t, b]));
  const series = [];
  for (let t = Math.floor((shared.start + offset) / size) * size - offset; t <= shared.end; t += size) {
    const b = byT.get(t) ?? {};
    const bar = { t, total: 0 };
    for (const s of seriesDef) {
      bar[s.cls] = s.keys.reduce((acc, k) => acc + (b[k] ?? 0), 0);
      bar.total += bar[s.cls];
    }
    series.push(bar);
  }

  const m = { top: 8, right: 4, bottom: 22, left: 40 };
  const iw = width - m.left - m.right;
  const ih = height - m.top - m.bottom;
  const max = niceMax(Math.max(1, ...series.map((b) => b.total)));
  const y = (v) => m.top + ih - (v / max) * ih;
  const band = iw / series.length;
  const gap = band > 6 ? 2 : band > 3 ? 1 : 0;
  const barW = Math.max(1, band - gap);

  const root = svg('svg', { viewBox: `0 0 ${width} ${height}` });
  for (let i = 0; i <= 2; i++) {
    const v = (max / 2) * i;
    root.append(svg('line', { class: 'grid', x1: m.left, x2: width - m.right, y1: y(v), y2: y(v) }));
    const label = svg('text', { class: 'axis-label', x: m.left - 6, y: y(v) + 4, 'text-anchor': 'end' });
    label.textContent = fmtNum(v);
    root.append(label);
  }

  series.forEach((b, i) => {
    const x = m.left + i * band + gap / 2;
    const parts = seriesDef.filter((s) => b[s.cls] > 0);
    let acc = 0;
    parts.forEach((s, j) => {
      const y0 = y(acc);
      acc += b[s.cls];
      const y1 = y(acc);
      const isTop = j === parts.length - 1;
      // A 2px surface-colored gap separates stacked segments.
      const hgt = Math.max(isTop ? 1 : 0, y0 - y1 - (isTop ? 0 : gap));
      if (hgt <= 0) return;
      root.append(svg('path', { d: topRounded(x, y0 - hgt, barW, hgt, isTop && barW >= 8 ? 4 : 0), fill: SERIES_COLOR[s.cls] }));
    });
    const hit = svg('rect', { class: 'hit', x: m.left + i * band, y: m.top, width: band, height: ih });
    hit.addEventListener('mousemove', (e) => showChartTip(e, b, size));
    hit.addEventListener('mouseleave', hideTip);
    hit.addEventListener('click', () => {
      hideTip();
      shared.range = 'custom';
      shared.start = Math.max(b.t, shared.start);
      shared.end = Math.min(b.t + size, shared.end);
      F().page = 0;
      startSync();
    });
    root.append(hit);
  });

  // One x-axis label per ~110px. Dates once bars are a day or longer, date + hour when the window
  // spans days, time of day otherwise.
  const every = Math.max(1, Math.ceil(series.length / Math.max(2, Math.floor(iw / 110))));
  const multiDay = shared.end - shared.start > 86_400_000;
  series.forEach((b, i) => {
    if (i % every) return;
    const label = svg('text', { class: 'axis-label', x: m.left + i * band + band / 2, y: height - 6, 'text-anchor': i === 0 ? 'start' : 'middle' });
    const d = new Date(b.t);
    label.textContent = size >= 86_400_000
      ? d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', ...tzOpt() })
      : multiDay
        ? d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', ...tzOpt() })
        : d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit', ...tzOpt() });
    root.append(label);
  });

  if (!series.some((b) => b.total)) {
    const t = svg('text', { class: 'empty', x: m.left + iw / 2, y: m.top + ih / 2, 'text-anchor': 'middle' });
    t.textContent = `No ${V().nouns[1]} in this window`;
    root.append(t);
  }
  host.replaceChildren(root);
}

function showChartTip(e, b, size) {
  const tip = $('#tooltip');
  tip.replaceChildren(
    h('div', { class: 't-title', text: `${fmtDateTime(b.t, { seconds: false })} + ${bucketLabel(size)}` }),
    ...V().series.map((s) => h('div', { class: 't-row' }, h('i', { class: `sw ${s.cls}` }), s.label, h('b', { text: fmtNum(b[s.cls]) }))),
    h('div', { class: 't-row' }, 'Total', h('b', { text: fmtNum(b.total) })),
    h('div', { class: 't-hint', text: 'Click to zoom in' }),
  );
  tip.hidden = false;
  const r = tip.getBoundingClientRect();
  tip.style.left = `${Math.min(e.clientX + 14, innerWidth - r.width - 8)}px`;
  tip.style.top = `${Math.max(8, e.clientY - r.height - 12)}px`;
}

function hideTip() {
  $('#tooltip').hidden = true;
}

/* ---------- Table ---------- */

function dirIcon(direction) {
  const kind = direction === 'inbound' ? 'inbound' : direction?.startsWith('outbound') ? 'outbound' : 'unknown';
  const el = icon(kind, 'dir-icon');
  el.title = DIRECTION_LABEL[direction] ?? 'Unknown direction';
  return el;
}

function statusChip(row) {
  return h('span', { class: 'chip' }, h('i', { class: `dot ${row.outcome}` }), statusLabel(row.status));
}

function qualityBadge(row) {
  const grade = row.grade ?? 'none';
  const detail = row.mos != null ? `MOS ${row.mos}` : row.quality_pct != null ? `${row.quality_pct}%` : '';
  return h('span', { class: `chip q ${grade}`, title: detail || null },
    grade === 'none' ? '' : h('i', { class: 'dot' }),
    grade === 'none' ? '-' : GRADE_LABEL[grade],
    grade !== 'none' && grade !== 'no_audio' && detail ? h('span', { class: 'muted', text: detail }) : '');
}

function chargeCell(charge, itemized, title) {
  const differ = chargesDiffer(charge, itemized);
  return h('td', { class: 'num', title: differ ? `Itemized charges: ${fmtMoney(itemized)}` : title },
    fmtMoney(charge), differ ? h('div', { class: 'muted', text: `itemized ${fmtMoney(itemized)}` }) : '');
}

const addrCell = (addr) => h('td', {}, h('div', { class: 'addr mono', title: addr, text: addr ?? '-' }));

function idMeta(r, titleParts) {
  return h('div', { class: 'call-meta' },
    h('div', { class: 'call-title' }, ...titleParts),
    h('span', { class: 'call-id', text: r.id, title: r.id }));
}

function voiceRow(r, { depth = 0, isRoot = false } = {}) {
  const showLegs = F().group && isRoot && r.legs > 1;
  const legsBtn = showLegs ? h('button', {
    type: 'button', class: 'legs-btn', 'aria-expanded': String(expanded.has(r.id)),
    title: 'Show every leg of this call',
    onclick: (e) => { e.stopPropagation(); toggleLegs(r.id); },
  }, `${r.legs} legs`, icon('chevron')) : '';

  return h('tr', { class: [depth ? 'leg' : '', r.id === selectedId ? 'selected' : ''].join(' '), 'data-id': r.id, onclick: () => openDrawer(r.id) },
    h('td', {}, h('div', { class: 'call-cell' },
      depth ? h('span', { class: 'leg-indent', text: `${'  '.repeat(depth - 1)}└` }) : '',
      dirIcon(r.direction),
      idMeta(r, [
        h('span', { class: 'dir', text: DIRECTION_LABEL[r.direction] ?? 'Call' }),
        h('span', { class: 'type', text: TYPE_LABEL[r.type] ?? r.type ?? '?' }),
        legsBtn,
      ]))),
    addrCell(r.from_addr),
    addrCell(r.to_addr),
    h('td', { text: fmtDateTime(r.created_at) }),
    h('td', { class: 'num', text: fmtDur(r.duration_ms) }),
    h('td', {}, statusChip(r)),
    h('td', {}, qualityBadge(r)),
    showLegs ? chargeCell(r.tree_charge, r.tree_itemized, 'Total for all legs') : chargeCell(r.charge, r.itemized),
  );
}

function errorText(r) {
  return [r.error_code, r.error_message].filter(Boolean).join(' ');
}

function messageRow(r) {
  return h('tr', { class: r.id === selectedId ? 'selected' : '', 'data-id': r.id, onclick: () => openDrawer(r.id) },
    h('td', {}, h('div', { class: 'call-cell' },
      dirIcon(r.direction),
      idMeta(r, [
        h('span', { class: 'dir', text: DIRECTION_LABEL[r.direction] ?? 'Message' }),
        h('span', { class: 'type', text: kindLabel(r.kind) }),
      ]))),
    addrCell(r.from_addr),
    addrCell(r.to_addr),
    h('td', { text: fmtDateTime(r.created_at) }),
    h('td', { class: 'num', text: r.segments ?? '-' }),
    h('td', {}, statusChip(r)),
    h('td', {}, r.error_code || r.error_message
      ? h('div', { class: 'err-cell', title: errorText(r) }, r.error_code ? h('b', { text: r.error_code }) : '', r.error_message ?? '')
      : h('span', { class: 'muted', text: '-' })),
    chargeCell(r.charge, r.itemized),
  );
}

// Orders a call tree depth-first under its root and records each leg's depth.
function flattenTree(tree, rootId) {
  const children = new Map();
  for (const leg of tree) {
    if (leg.id === rootId) continue;
    const parent = leg.parent_id ?? rootId;
    if (!children.has(parent)) children.set(parent, []);
    children.get(parent).push(leg);
  }
  const out = [];
  const walk = (id, depth) => {
    for (const child of children.get(id) ?? []) {
      out.push({ leg: child, depth });
      walk(child.id, depth + 1);
    }
  };
  walk(rootId, 1);
  return out;
}

function renderTable({ rows, total }) {
  const view = V();
  const f = F();
  const body = $('#rows');
  if (!rows.length) {
    const syncing = $('#sync-status').classList.contains('running');
    const looksLikeId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(f.q);
    body.replaceChildren(h('tr', { class: 'empty-row' }, h('td', { colspan: view.columns.length },
      syncing ? `Loading ${view.nouns[1]} from SignalWire...` : `No ${view.nouns[1]} match these filters.`,
      looksLikeId && !syncing ? h('div', {}, h('button', {
        type: 'button', class: 'link-btn', text: `Look up this ${view.nouns[0]} ID directly in SignalWire`,
        onclick: () => openDrawer(f.q),
      })) : '')));
  } else {
    const out = [];
    for (const r of rows) {
      out.push(view.row(r, { isRoot: true }));
      if (view.controls.group && f.group && expanded.has(r.id) && trees.has(r.id)) {
        for (const { leg, depth } of flattenTree(trees.get(r.id), r.id)) out.push(voiceRow(leg, { depth }));
      }
    }
    body.replaceChildren(...out);
  }

  const noun = view.controls.group && !f.group ? 'legs' : view.nouns[1];
  const from = total ? f.page * f.pageSize + 1 : 0;
  const to = Math.min(total, (f.page + 1) * f.pageSize);
  const pages = Math.max(1, Math.ceil(total / f.pageSize));
  $('#pager').replaceChildren(
    h('span', { text: `${fmtNum(from)}-${fmtNum(to)} of ${fmtNum(total)} ${noun}` }),
    h('div', { class: 'controls-r' },
      h('label', {}, 'Rows ', h('select', {
        onchange: (e) => setFilter({ pageSize: Number(e.target.value) }),
      }, ...[50, 100, 250, 500].map((n) => h('option', { value: n, selected: n === f.pageSize, text: n })))),
      h('button', { type: 'button', class: 'btn', disabled: f.page === 0, text: 'Previous', onclick: () => { f.page--; load({ summary: false }); } }),
      h('span', { text: `Page ${fmtNum(f.page + 1)} of ${fmtNum(pages)}` }),
      h('button', { type: 'button', class: 'btn', disabled: f.page >= pages - 1, text: 'Next', onclick: () => { f.page++; load({ summary: false }); } }),
    ),
  );
}

async function toggleLegs(id) {
  if (expanded.has(id)) {
    expanded.delete(id);
  } else {
    expanded.add(id);
    if (!trees.has(id)) {
      try {
        const detail = await api(`/api/voice/logs/${encodeURIComponent(id)}`);
        trees.set(id, detail.tree);
      } catch (err) {
        expanded.delete(id);
        showBanner(err.message);
      }
    }
  }
  if (lastRows) renderTable(lastRows);
}

/* ---------- Drawer (shared) ---------- */

function copyBtn(value) {
  const b = h('button', { type: 'button', class: 'copy', title: 'Copy', 'aria-label': 'Copy to clipboard' });
  b.innerHTML = ICONS.copy;
  b.addEventListener('click', (e) => {
    e.stopPropagation();
    navigator.clipboard?.writeText(value).then(() => { b.title = 'Copied'; });
  });
  return b;
}

function kv(items) {
  return h('dl', { class: 'kv' }, ...items.filter(Boolean).map(([k, v]) => h('div', {}, h('dt', { text: k }), h('dd', {}, v))));
}

const monoCopy = (value) => [h('span', { class: 'mono', text: value ?? '-' }), value ? copyBtn(value) : ''];

function chargesCard(raw) {
  const details = raw.charge_details ?? [];
  if (!details.length && !raw.charge) return null;
  const itemized = details.reduce((acc, c) => acc + (c.charge ?? 0), 0);
  const differ = details.length && chargesDiffer(raw.charge, itemized);
  return h('section', { class: 'card' },
    h('h3', { text: 'Charges' }),
    h('table', { class: 'charges' }, h('tbody', {},
      ...details.map((c) => h('tr', {}, h('td', { text: c.description }), h('td', { text: fmtMoney(c.charge) }))),
      differ ? h('tr', {}, h('td', { text: 'Itemized total' }), h('td', { text: fmtMoney(itemized) })) : '',
      h('tr', {}, h('td', { text: differ ? 'Charge (from the log)' : 'Total' }), h('td', { text: fmtMoney(raw.charge) })))),
    differ ? h('p', { class: 'note', text: 'The charge field on this log does not match the sum of its itemized charges. Both are shown as the API returned them.' }) : '');
}

const rawCard = (raw, label) => h('section', { class: 'card' },
  h('details', {}, h('summary', { text: label }), h('pre', { class: 'code', text: JSON.stringify(raw, null, 2) })));

function drawerHead(title, sub, direction) {
  return h('div', { class: 'drawer-head' },
    direction !== undefined ? dirIcon(direction) : '',
    h('div', { class: 'grow' },
      h('h2', { text: title }),
      sub ? h('span', { class: 'mono muted', text: sub }) : ''),
    h('button', { type: 'button', class: 'icon-btn', 'aria-label': 'Close', onclick: closeDrawer }, icon('close')));
}

function openDrawer(id) {
  selectedId = id;
  writeHash();
  for (const tr of $$('#rows tr')) tr.classList.toggle('selected', tr.dataset.id === id);
  $('#drawer').hidden = false;
  $('#scrim').hidden = false;
  $('#drawer').replaceChildren(drawerHead('Details'), h('div', { class: 'drawer-body' },
    h('div', { class: 'loading' }, h('span', { class: 'spinner' }), 'Loading...')));
  V().open(id);
}

function drawerError(id, err) {
  if (selectedId !== id) return;
  $('#drawer').replaceChildren(drawerHead('Details'), h('div', { class: 'drawer-body' }, h('div', { class: 'card', text: err.message })));
}

function closeDrawer() {
  selectedId = null;
  writeHash();
  $('#drawer').hidden = true;
  $('#scrim').hidden = true;
  for (const tr of $$('#rows tr.selected')) tr.classList.remove('selected');
}

/* ---------- Voice drawer ---------- */

const QOS_FIELDS = [
  ['audio_in_mos', 'MOS (inbound)', (v) => v],
  ['audio_in_quality_percentage', 'Inbound quality', (v) => `${v}%`],
  ['audio_in_flaw_total', 'Inbound flaws', fmtNum],
  ['audio_in_media_packet_count', 'Packets received', fmtNum],
  ['audio_out_media_packet_count', 'Packets sent', fmtNum],
  ['audio_out_lost', 'Outbound packets lost', fmtNum],
  ['audio_rtt_avg', 'Round trip avg', (v) => `${v} ms`],
  ['audio_rtt_min', 'Round trip min', (v) => `${v} ms`],
  ['audio_rtt_max', 'Round trip max', (v) => `${v} ms`],
  ['audio_in_jitter_min', 'Inbound jitter min', (v) => `${v} ms²`],
  ['audio_in_jitter_max', 'Inbound jitter max', (v) => `${v} ms²`],
  ['audio_in_jitter_min_variance', 'Inbound jitter min', (v) => `${v} ms²`],
  ['audio_in_jitter_max_variance', 'Inbound jitter max', (v) => `${v} ms²`],
  ['audio_out_jitter_avg', 'Outbound jitter avg', (v) => `${v} ms`],
  ['audio_out_jitter_max', 'Outbound jitter max', (v) => `${v} ms`],
  ['audio_in_mean_interval', 'Mean packet interval', (v) => `${v} ms`],
  ['audio_in_skip_packet_count', 'Comfort-noise fills', fmtNum],
  ['audio_in_flush_packet_count', 'Flushed packets', fmtNum],
  ['audio_in_dtmf_packet_count', 'DTMF packets in', fmtNum],
  ['audio_out_dtmf_packet_count', 'DTMF packets out', fmtNum],
];

function qualityCard(raw, row) {
  const src = raw.qos_metrics ?? raw;
  const items = QOS_FIELDS.filter(([key]) => src[key] != null).map(([key, label, fmt]) => [label, fmt(src[key])]);
  if (!items.length) return null;
  const grade = row.grade ?? 'none';
  return h('section', { class: 'card' },
    h('h3', { text: 'Audio quality' }),
    grade !== 'none' ? h('p', { style: 'margin:0 0 10px' }, qualityBadge(row),
      grade === 'no_audio' ? h('span', { class: 'muted', text: ' No inbound audio packets were received on a completed call.' }) : '') : '',
    kv(items));
}

function treeCard(tree, current) {
  if (tree.length < 2) return null;
  const root = tree.find((l) => l.id === l.root_id) ?? tree[0];
  const ordered = [{ leg: root, depth: 0 }, ...flattenTree(tree, root.id)];
  return h('section', { class: 'card' },
    h('h3', { text: `Call legs (${tree.length})` }),
    h('div', { class: 'tree' }, ...ordered.map(({ leg, depth }) => h('button', {
      type: 'button', class: leg.id === current ? 'current' : '', style: `padding-left:${8 + depth * 20}px`,
      onclick: () => openDrawer(leg.id),
    },
    dirIcon(leg.direction),
    h('span', { class: 't-main' }, `${DIRECTION_LABEL[leg.direction] ?? 'Call'} ${TYPE_LABEL[leg.type] ?? ''}  `,
      h('span', { class: 'mono', text: `${leg.from_addr ?? '?'} → ${leg.to_addr ?? '?'}` })),
    h('span', { class: 't-side' }, statusChip(leg), `  ${fmtDur(leg.duration_ms)}`)))));
}

async function openVoice(id) {
  let detail;
  try {
    detail = await api(`/api/voice/logs/${encodeURIComponent(id)}`);
  } catch (err) {
    drawerError(id, err);
    return;
  }
  if (selectedId !== id) return;

  const { log: row, raw, tree } = detail;
  const eventsCard = h('section', { class: 'card' }, h('h3', { text: 'Event timeline' }), h('div', { class: 'loading' }, h('span', { class: 'spinner' }), 'Loading events...'));
  const issuesSlot = h('div', { hidden: true });
  const parent = tree.find((l) => l.id === row.parent_id);

  $('#drawer').replaceChildren(
    drawerHead(`${DIRECTION_LABEL[row.direction] ?? ''} ${TYPE_LABEL[row.type] ?? ''} call`.trim(),
      `${row.from_addr ?? '?'} → ${row.to_addr ?? '?'}`, row.direction),
    h('div', { class: 'drawer-body' },
      issuesSlot,
      h('section', { class: 'card' },
        h('h3', { text: 'Summary' }),
        kv([
          ['Call ID', monoCopy(row.id)],
          row.parent_id && ['Parent call', parent
            ? h('button', { type: 'button', class: 'link-btn mono', text: row.parent_id, onclick: () => openDrawer(row.parent_id) })
            : monoCopy(row.parent_id)],
          ['From', monoCopy(row.from_addr)],
          ['To', monoCopy(row.to_addr)],
          ['Started', h('span', {}, fmtDateTime(row.created_at, { year: true }), h('br'), h('span', { class: 'sub', text: new Date(row.created_at).toISOString() }))],
          ['Status', statusChip(row)],
          ['Duration', fmtDur(row.duration_ms)],
          ['Billable', row.billing_ms == null ? '-' : fmtDur(row.billing_ms)],
          ['Direction', DIRECTION_LABEL[row.direction] ?? row.direction ?? '-'],
          ['Type', `${TYPE_LABEL[row.type] ?? ''} (${row.type})`],
          ['Source', SOURCE_LABEL[row.source] ?? row.source ?? '-'],
          ['Charge', fmtMoney(row.charge)],
        ])),
      treeCard(tree, row.id),
      eventsCard,
      chargesCard(raw),
      qualityCard(raw, row),
      rawCard(raw, 'Raw log JSON'),
    ),
  );

  try {
    const { events } = await api(`/api/voice/logs/${encodeURIComponent(id)}/events`);
    if (selectedId !== id) return;
    renderEvents(eventsCard, issuesSlot, events);
  } catch (err) {
    if (selectedId !== id) return;
    eventsCard.replaceChildren(h('h3', { text: 'Event timeline' }), h('p', { class: 'muted', text: `Could not load events: ${err.message}` }));
  }
}

/* ---------- Voice events ---------- */

const EVENT_NAMES = {
  calling_call_state: 'Call state', calling_call_connect: 'Connect', calling_script_webhook: 'Script fetched',
  calling_error: 'Error', calling_call_dial: 'Dial', calling_call_play: 'Play', calling_call_record: 'Record',
  calling_call_collect: 'Collect', calling_call_detect: 'Detect', calling_call_tap: 'Tap',
  laml_processed: 'cXML fetched', laml_fetch_failed: 'cXML fetch failed',
  recording_start: 'Recording started', recording_stop: 'Recording stopped',
};
const eventName = (name) => EVENT_NAMES[name] ?? capitalize(name.replace(/^calling_/, '').replace(/_/g, ' '));

// Relay events carry a fractional `timestamp`; event_at is only second precision.
const eventTime = (e) => (typeof e.details?.timestamp === 'number' ? e.details.timestamp * 1000 : Date.parse(e.event_at));

function summarizeEvent(e) {
  const d = e.details ?? {};
  const p = d.params ?? {};
  const peer = p.peer?.device?.params;
  switch (e.name) {
    case 'calling_call_state':
      return [capitalize(p.call_state ?? '?'), p.end_reason && `reason: ${p.end_reason}`, p.end_source && `ended by ${p.end_source}`]
        .filter(Boolean).join(', ');
    case 'calling_call_connect':
      return [capitalize(p.connect_state ?? '?'), peer && `to ${peer.to_number ?? peer.to ?? '?'}`, p.peer?.call_id && !peer && `peer ${p.peer.call_id}`]
        .filter(Boolean).join(' ');
    case 'calling_script_webhook':
      return `${p.url ?? '?'}  HTTP ${p.response_code ?? '?'}`;
    case 'calling_error':
      return [p.error?.code, p.error?.message].filter(Boolean).join(': ') || JSON.stringify(p);
    case 'laml_processed':
    case 'laml_fetch_failed':
      return [`${d.method ?? ''} ${d.url ?? ''}  HTTP ${d.response_code ?? '?'}`,
        d.error_code && `error ${d.error_code}${d.error_message ? `: ${d.error_message}` : ''}`,
        d.fetch_duration_ms != null && `${d.fetch_duration_ms} ms`].filter(Boolean).join('  ·  ');
    case 'recording_start':
      return [d['Recording-ID'] && `Recording ${d['Recording-ID']}`, d.variable_recording_source].filter(Boolean).join(', ');
    case 'recording_stop':
      return [d['Hangup-Cause'], d.variable_record_seconds && `${d.variable_record_seconds}s recorded`].filter(Boolean).join(', ');
    default: {
      // Generic: show a few top-level scalar values.
      const src = Object.keys(p).length ? p : d;
      return Object.entries(src).filter(([, v]) => v != null && typeof v !== 'object' && String(v).length < 80)
        .slice(0, 4).map(([k, v]) => `${k}: ${v}`).join(', ');
    }
  }
}

function eventDetails(e) {
  const d = e.details ?? {};
  const p = d.params ?? {};
  const blocks = [];
  const url = p.url ?? d.url;
  if (url) {
    blocks.push(kv([
      ['URL', h('span', { class: 'mono', text: url })],
      d.method && ['Method', d.method],
      (p.response_code ?? d.response_code) != null && ['Response code', String(p.response_code ?? d.response_code)],
      d.fetch_duration_ms != null && ['Fetch time', `${d.fetch_duration_ms} ms`],
      d.error_code && ['Error', `${d.error_code} ${d.error_message ?? ''}`],
    ]));
  }
  if (d.request_params) {
    blocks.push(h('div', { class: 'code-label', text: 'Request parameters' }), h('pre', { class: 'code', text: JSON.stringify(d.request_params, null, 2) }));
  }
  const body = p.response_body ?? d.result;
  if (body) blocks.push(h('div', { class: 'code-label', text: 'Response body' }), h('pre', { class: 'code', text: body }));
  blocks.push(h('div', { class: 'code-label', text: 'Raw event' }), h('pre', { class: 'code', text: JSON.stringify(e, null, 2) }));
  return blocks;
}

function renderEvents(card, issuesSlot, events) {
  const sorted = events.map((e, i) => ({ e, i, t: eventTime(e) })).sort((a, b) => a.t - b.t || a.i - b.i);
  const t0 = sorted[0]?.t;

  card.replaceChildren(
    h('h3', { text: `Event timeline (${events.length})` }),
    events.length ? h('ol', { class: 'timeline' }, ...sorted.map(({ e, t }) => h('li', { class: 'ev' },
      h('div', { class: 'ev-time' }, fmtTime(t), h('span', { class: 'rel', text: `+${((t - t0) / 1000).toFixed(2)}s` })),
      h('div', { class: 'ev-main' },
        h('div', { class: 'ev-title' }, h('strong', { text: eventName(e.name) }), h('span', { class: `lvl ${e.level}`, text: e.level }), h('span', { class: 'muted mono', text: e.name })),
        h('div', { class: 'ev-summary', text: summarizeEvent(e) }),
        h('details', {}, h('summary', { text: 'Details' }), ...eventDetails(e)),
      )))) : h('p', { class: 'muted', text: 'No events were recorded for this call.' }),
  );

  const problems = sorted.filter(({ e }) => e.level === 'error' || e.level === 'warn');
  if (problems.length) {
    issuesSlot.replaceWith(h('section', { class: `card issues ${problems.some(({ e }) => e.level === 'error') ? '' : 'warn-only'}` },
      h('h3', { text: `Problems (${problems.length})` }),
      ...problems.map(({ e }) => h('div', { class: 'issue' },
        h('span', { class: `lvl ${e.level}`, text: e.level }),
        h('span', {}, h('strong', { text: `${eventName(e.name)}: ` }), summarizeEvent(e))))));
  }
}

/* ---------- Messaging drawer ---------- */

function conversationCard(row, conversation) {
  if (!row.from_addr || !row.to_addr) return null;
  const ordered = [...conversation].reverse();
  return h('section', { class: 'card' },
    h('div', { class: 'convo-head' },
      h('h3', { style: 'margin:0', text: `Conversation (${ordered.length}${ordered.length >= 200 ? '+' : ''})` }),
      h('span', { class: 'mono muted', text: `${row.from_addr} ⇄ ${row.to_addr}` })),
    h('div', { class: 'convo' }, ...ordered.map((m) => h('button', {
      type: 'button',
      class: `bubble ${m.direction === 'inbound' ? 'in' : 'out'} ${m.id === row.id ? 'current' : ''}`,
      onclick: () => openDrawer(m.id),
    },
    h('span', { class: 'b-top' },
      h('strong', { text: `${kindLabel(m.kind)}${m.segments > 1 ? ` · ${m.segments} segments` : ''}` }),
      statusChip(m)),
    h('span', { class: 'b-top', text: `${m.from_addr} → ${m.to_addr}` }),
    h('span', { class: 'b-top', text: fmtDateTime(m.created_at) }),
    m.error_code || m.error_message ? h('span', { class: 'b-err', text: errorText(m) }) : ''))),
    h('p', { class: 'note', text: 'Messages between these two numbers in either direction, from the logs cached so far. Message logs do not include the message text.' }));
}

async function openMessage(id) {
  let detail;
  try {
    detail = await api(`/api/messages/logs/${encodeURIComponent(id)}`);
  } catch (err) {
    drawerError(id, err);
    return;
  }
  if (selectedId !== id) return;

  const { message: row, raw, conversation } = detail;
  const failed = row.error_code || row.error_message;
  const drawer = $('#drawer');
  drawer.replaceChildren(
    drawerHead(`${DIRECTION_LABEL[row.direction] ?? ''} ${kindLabel(row.kind)}`.trim(),
      `${row.from_addr ?? '?'} → ${row.to_addr ?? '?'}`, row.direction),
    h('div', { class: 'drawer-body' },
      failed ? h('section', { class: 'card issues' },
        h('h3', { text: 'Error' }),
        h('div', { class: 'issue' },
          h('span', { class: 'lvl error', text: row.error_code ?? 'error' }),
          h('span', { text: row.error_message ?? 'No error message was provided.' })),
        h('p', { class: 'note' }, 'Look up what this code means in the ',
          h('a', { href: ERROR_CODES_URL, target: '_blank', rel: 'noopener noreferrer', class: 'link-btn', text: 'error code reference' }), '.')) : '',
      h('section', { class: 'card' },
        h('h3', { text: 'Summary' }),
        kv([
          ['Message ID', monoCopy(row.id)],
          ['From', monoCopy(row.from_addr)],
          ['To', monoCopy(row.to_addr)],
          ['Created', h('span', {}, fmtDateTime(row.created_at, { year: true }), h('br'), h('span', { class: 'sub', text: new Date(row.created_at).toISOString() }))],
          ['Status', statusChip(row)],
          ['Direction', DIRECTION_LABEL[row.direction] ?? row.direction ?? '-'],
          ['Type', kindLabel(row.kind)],
          ['Segments', row.segments ?? '-'],
          ['Source', SOURCE_LABEL[row.source] ?? row.source ?? '-'],
          ['Log type', h('span', { class: 'mono', text: row.type ?? '-' })],
          ['Charge', fmtMoney(row.charge)],
        ])),
      conversationCard(row, conversation),
      chargesCard(raw),
      rawCard(raw, 'Raw message log JSON'),
    ),
  );
}

/* ---------- Wiring ---------- */

function debounce(fn, ms) {
  let t;
  return (...args) => { clearTimeout(t); t = setTimeout(() => fn(...args), ms); };
}

function switchView(view) {
  if (view === shared.view || config.kinds?.[view]?.error) return;
  closeDrawer();
  shared.view = view;
  lastRows = null;
  lastSummary = null;
  renderShell();
  startSync();
}

function bind() {
  $('#tabs').addEventListener('click', (e) => {
    const view = e.target.closest('button')?.dataset.view;
    if (view) switchView(view);
  });

  $('#ranges').addEventListener('click', (e) => {
    const range = e.target.closest('button')?.dataset.range;
    if (!range) return;
    if (range === 'custom') {
      if (shared.range !== 'custom') {
        shared.range = 'custom';
        renderControls();
        $('#from').focus();
      }
      return;
    }
    shared.range = range;
    F().page = 0;
    startSync();
  });

  $('#custom-range').addEventListener('submit', (e) => {
    e.preventDefault();
    const start = fromInputValue($('#from').value);
    const end = fromInputValue($('#to').value);
    if (!(end > start)) return showBanner('The end of the range must be after the start.');
    shared.start = start;
    shared.end = end;
    F().page = 0;
    startSync();
  });

  $('#tz-toggle').addEventListener('click', (e) => {
    const tz = e.target.closest('button')?.dataset.tz;
    if (!tz || tz === shared.tz) return;
    shared.tz = tz;
    load();
    if (selectedId) openDrawer(selectedId);
  });

  $('#refresh').addEventListener('click', (e) => startSync(e.shiftKey));

  const onQuery = debounce(() => setFilter({ q: $('#q').value.trim() }), 300);
  $('#q').addEventListener('input', onQuery);

  const onDur = debounce(() => setFilter({ minDur: $('#minDur').value, maxDur: $('#maxDur').value }), 400);
  $('#minDur').addEventListener('input', onDur);
  $('#maxDur').addEventListener('input', onDur);
  $('#charged').addEventListener('change', (e) => setFilter({ charged: e.target.checked }));
  $('#group').addEventListener('change', (e) => setFilter({ group: e.target.checked }));

  $('#clear').addEventListener('click', () => {
    const defaults = viewDefaults(shared.view);
    const reset = { q: '', charged: false };
    for (const key of [...listKeys(), 'minDur', 'maxDur']) if (key in defaults) reset[key] = defaults[key];
    setFilter(reset);
  });

  $('.logs thead').addEventListener('click', (e) => {
    const sort = e.target.closest('th')?.dataset.sort;
    if (!sort) return;
    const f = F();
    f.order = f.sort === sort && f.order === 'desc' ? 'asc' : 'desc';
    f.sort = sort;
    f.page = 0;
    load({ summary: false });
  });

  // Close filter menus on outside click.
  document.addEventListener('click', (e) => {
    for (const dd of $$('.dd[open]')) if (!dd.contains(e.target)) dd.open = false;
  });

  $('#scrim').addEventListener('click', closeDrawer);
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if ($$('.dd[open]').length) for (const dd of $$('.dd[open]')) dd.open = false;
      else if (selectedId) closeDrawer();
    }
    if (e.key === '/' && !['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName)) {
      e.preventDefault();
      $('#q').focus();
    }
  });

  new ResizeObserver(() => lastSummary && renderChart(lastSummary.buckets)).observe($('#chart'));
  window.addEventListener('hashchange', () => {
    const before = `${shared.view}|${shared.range}|${shared.start}|${shared.end}`;
    readHash();
    renderShell();
    if (`${shared.view}|${shared.range}|${shared.start}|${shared.end}` !== before) startSync();
    else load();
  });
}

async function init() {
  const open = readHash();
  bind();
  try {
    config = await api('/api/config');
    $('#space').textContent = config.space;
  } catch (err) {
    showBanner(`Could not reach the local server: ${err.message}`);
    return;
  }
  // Fall back to whichever tab the token can read.
  if (config.kinds[shared.view]?.error) {
    const usable = Object.keys(VIEWS).find((v) => !config.kinds[v]?.error);
    if (usable) shared.view = usable;
  }
  renderShell();
  renderControls();
  startSync();
  if (open) openDrawer(open);
}

init();
