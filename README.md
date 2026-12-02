# SignalWire Logs

A faster, more detailed dashboard for your SignalWire **voice and messaging logs**. It runs on your
own computer, talks to your space with your own API credentials, and keeps a local cache so that
filtering and searching are instant, even across hundreds of thousands of calls or messages.

Switch between the **Voice** and **Messaging** tabs at the top. The time range and timezone carry
over between tabs; each tab keeps its own filters.

### Voice

Compared to the default Voice Logs page, you get:

- **Filters** for direction, status, call type, source (cXML or SWML/Relay), audio quality, duration
  and charge, with live counts next to every option.
- **Search** by phone number (any formatting), SIP or WebRTC address, or call ID.
- **Summary stats** for the filtered set: calls, completion rate, failures, talk time, billable time,
  spend, poor-quality calls and inbound/outbound split.
- **A call volume chart** split into completed, failed and other calls. Click a bar to zoom in.
- **Grouped call legs.** A call and the legs it forwarded or dialed show as one row you can expand.
- **More detail in the table:** duration, status, quality and charge for every call, without
  opening it.
- **A call detail panel** with a readable event timeline (webhooks with response codes and bodies,
  state changes, hangup reasons), any errors or warnings pinned at the top, the charge breakdown,
  audio quality metrics, the full call tree and the raw JSON.

### Messaging

- **Filters** for direction, status, SMS or MMS, source, and **error code**. Each error code is
  shown with its message and a count, so the most common failure is obvious.
- **Summary stats:** messages, outbound delivery rate, failures (split inbound and outbound), the
  top error, segments, spend and inbound/outbound split.
- **A message volume chart** split into delivered or received, failed, and sent or pending.
- **Errors in the table**, so you don't have to open each message to see why it failed.
- **A message detail panel** with the error and a link to the error code reference, the charge
  breakdown, the raw JSON, and a **conversation view**: every cached message between the same two
  numbers, in both directions, as a thread you can click through.

### Both tabs

- **Search** by phone number (any formatting) or ID.
- **CSV export** of exactly what you filtered.
- **Shareable views.** The tab, filters and the open call or message are kept in the URL, so you
  can bookmark a view.

## Requirements

- [Node.js](https://nodejs.org) **22.13 or newer**. Run `node -v` to check. There is nothing else
  to install: the app has no npm dependencies.
- A SignalWire API token with the **Voice** scope, the **Messaging** scope, or both. A tab is
  disabled if the token is missing its scope.

## Setup

1. Find your credentials in the SignalWire Dashboard under **API**:
   - your **Space URL** (for example `example.signalwire.com`)
   - your **Project ID**
   - an **API token**. Create one with the Voice and Messaging scopes if you don't have one.

2. Copy the example environment file and fill it in:

   ```sh
   cp .env.example .env
   ```

   ```ini
   SIGNALWIRE_SPACE=example.signalwire.com
   SIGNALWIRE_PROJECT_ID=your-project-id
   SIGNALWIRE_API_TOKEN=your-api-token
   ```

3. Start it:

   ```sh
   npm start
   ```

4. Open **http://127.0.0.1:3000** in your browser.

The server checks your credentials at startup. It stops with a clear message if they are wrong,
and disables the Voice or Messaging tab if the token is missing that scope.

## Using it

- Pick a time range (1 hour to 1 year, or a custom range). The first time you open a range, the
  app downloads those logs from SignalWire. You can browse while it loads; rows stream in as they
  arrive.
- **Refresh** fetches new calls. **Shift+click Refresh** re-downloads the whole selected window.
- Press **/** to jump to the search box, and **Esc** to close the detail panel or a filter menu.
- Click the **Failed**, **Poor quality** or **Top error** tiles to filter to those calls or messages.
- **Local / UTC** switches every time on the page, including the custom range inputs.

## How it handles busy spaces

The SignalWire voice and messaging log APIs list logs newest first, 1,000 at a time, and only filter
by date. Paging through a busy space one page after another would take minutes, and filtering by
anything else would mean downloading everything again.

This app avoids both problems:

- **Parallel sync.** The time window is split into slices that are fetched at the same time. When a
  slice turns out to be busy, the part that's left is split again based on how dense it was, so
  every worker stays busy. In a test with 600,000 calls over 3 days and 4 parallel requests, the
  sync took 57 seconds. Paging one page at a time would have taken about 150 seconds. No calls
  were missed or duplicated.
- **Local cache.** Logs are stored in a SQLite database under `data/`, using the SQLite built into
  Node. A time range you've already loaded is never downloaded again, except for the most recent
  hour, which is always refreshed so calls that were in progress, and messages still waiting on a
  delivery receipt, get their final status.
- **Fast queries.** Filtering, sorting, paging and stats run as database queries over the cache. The
  browser only ever holds one page of rows.

Rate limits and temporary errors from the API are retried automatically with backoff. To fetch
faster, raise `SYNC_CONCURRENCY` in `.env`. Lower it if you see rate-limit errors.

To measure sync and query speed on your machine without touching your account, run the built-in
load test against a simulated API:

```sh
npm run loadtest -- 600000 3 250 4 voice      # logs, days, ms per request, concurrency, kind
npm run loadtest -- 600000 3 250 4 messages
```

## Configuration

All settings go in `.env`.

| Variable | Default | Description |
|---|---|---|
| `SIGNALWIRE_SPACE` | required | Your space, as `example` or `example.signalwire.com` |
| `SIGNALWIRE_PROJECT_ID` | required | Project ID |
| `SIGNALWIRE_API_TOKEN` | required | API token with the Voice and/or Messaging scope |
| `PORT` | `3000` | Port for the local web server |
| `HOST` | `127.0.0.1` | Address to listen on. See the security note below before changing it. |
| `SYNC_CONCURRENCY` | `4` | Parallel API requests while syncing (1 to 16) |

## Good to know

- **One year of history.** SignalWire keeps voice logs for one year, so ranges are limited to that.
- **Deleted logs** are not shown.
- **Message text is not available.** The message logs API returns delivery details (numbers, status,
  segments, errors, charges) but not the message body.
- **Conversations** are built from the logs cached so far. Load a longer time range to see more of
  a thread.
- **Charges:** some logs report a `charge` of 0 while their itemized `charge_details` are not 0.
  When that happens, the table, the Spend tile and the detail panel show both values as the API
  returned them, and the CSV export has both a `charge_usd` and an `itemized_usd` column.
- **Quality grades** come from the metrics SignalWire reports. cXML calls use MOS: Good is 4.0 or
  higher, Fair is 3.6 to 4.0, Poor is below 3.6. SWML/Relay calls use the inbound quality
  percentage: Good is 95% or higher, Fair is 85% to 95%, Poor is below 85%. **No audio** marks a
  completed call of 5 seconds or more that received no inbound audio packets. The API reports a
  perfect score for those calls, which hides one-way audio problems.
- **Event details are cached** once a call has ended, so reopening a call is instant.
- **Switching spaces:** edit `.env` and restart. Each space and project gets its own cache file.
- **Clearing the cache:** stop the server and run `npm run reset-cache`. It rebuilds from the API
  the next time you load a range.

## Security

Your API token stays in `.env` and is only used by the local server. It is never sent to the
browser. The server only listens on `127.0.0.1` by default, so only your computer can reach it. The
dashboard has no login of its own, so if you set `HOST=0.0.0.0`, anyone who can reach that port can
read your logs.

The `data/` folder contains your call and message logs (phone numbers, timestamps, webhook
responses). Treat it
like any other export of customer data. Both `.env` and `data/` are excluded by `.gitignore`.

## Troubleshooting

| Problem | Fix |
|---|---|
| `Missing configuration` at startup | Create `.env` from `.env.example` and fill in all three values. |
| `SignalWire rejected the credentials (401)` | Check the project ID and token, and that the token belongs to that space. |
| A tab is greyed out | The token is missing that scope. Enable Voice or Messaging on the API token in the Dashboard, then restart. |
| `node:sqlite` not found | Upgrade Node to 22.13 or newer. |
| A call or message shows an old status | Open it. Calls still in progress and messages without a final status are refreshed from the API when opened. Or shift+click Refresh. |
