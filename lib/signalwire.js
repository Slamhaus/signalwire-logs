export class ApiError extends Error {
  constructor(message, status, code) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const backoff = (attempt) => Math.min(30_000, 500 * 2 ** attempt) + Math.random() * 250;

export class SignalWireClient {
  constructor({ space, projectId, token }) {
    this.origin = `https://${space}`;
    this.auth = 'Basic ' + Buffer.from(`${projectId}:${token}`).toString('base64');
  }

  // GET a path or a full URL (pagination links). Retries rate limits, server errors and network
  // failures with exponential backoff; everything else is surfaced as an ApiError.
  async get(pathOrUrl, { retries = 5 } = {}) {
    const url = new URL(pathOrUrl, this.origin);
    // Never send credentials anywhere but the configured space, even if a link points elsewhere.
    if (url.origin !== this.origin) throw new ApiError(`Refusing to follow link to ${url.origin}`, 0);

    for (let attempt = 0; ; attempt++) {
      let res;
      try {
        res = await fetch(url, {
          headers: { Authorization: this.auth, Accept: 'application/json' },
          signal: AbortSignal.timeout(60_000),
        });
      } catch (err) {
        if (attempt >= retries) throw new ApiError(`Network error talking to SignalWire: ${err.message}`, 0);
        await sleep(backoff(attempt));
        continue;
      }

      if (res.ok) return res.json();

      if ((res.status === 429 || res.status >= 500) && attempt < retries) {
        const retryAfter = Number(res.headers.get('retry-after'));
        await sleep(retryAfter > 0 ? retryAfter * 1000 : backoff(attempt));
        continue;
      }

      throw await toApiError(res);
    }
  }

  getLog(id) {
    return this.get(`/api/voice/logs/${encodeURIComponent(id)}`);
  }

  getMessage(id) {
    return this.get(`/api/messaging/logs/${encodeURIComponent(id)}`);
  }

  async listAllEvents(id) {
    const events = [];
    let next = `/api/voice/logs/${encodeURIComponent(id)}/events?page_size=1000`;
    while (next) {
      const page = await this.get(next);
      events.push(...page.data);
      next = page.links?.next;
    }
    return events;
  }
}

async function toApiError(res) {
  let message = `SignalWire API returned HTTP ${res.status}`;
  let code;
  try {
    const body = await res.json();
    const first = body.errors?.[0];
    if (first) {
      message = first.message || message;
      code = first.code;
    } else if (body.error) {
      message = `${message}: ${body.error}`;
    }
  } catch {
    // Non-JSON error body; keep the generic message.
  }
  if (res.status === 401) message = 'SignalWire rejected the credentials (401). Check SIGNALWIRE_PROJECT_ID and SIGNALWIRE_API_TOKEN.';
  if (res.status === 403) message = 'The API token is not allowed to read these logs (403). Check its scopes in the Dashboard.';
  return new ApiError(message, res.status, code);
}
