# Telegram Command Latency

In Workers Logs, filter the production Worker by message `telegram_command_timing`.
Group by version and route (`standard` or `achievements`). Compare count, median,
p90 and p99 for each duration over equivalent traffic windows. Check incomplete
handlers separately. For small samples, inspect individual slow events before
drawing conclusions from p99.

| Field | Interval |
| --- | --- |
| setupMs | Worker fetch entry through dispatch, including settings, authentication and any pre-dispatch storage |
| handlerMs | Command handler entry through settlement, including awaited Telegram calls |
| totalMs | Fetch entry through handler settlement |
| command | Allowlisted name without arguments or bot suffix, or `unknown` |
| ingressMs | Fetch entry through runtime settings, authentication and parsing |
| directoryMs | Member directory processing |
| observationMs | Pre-dispatch observations, when applicable |
| storageMs | History and counter work awaited before the webhook response; recorded for `/start`, omitted for `help` and `dashboard` |
| historyMs | Raw-history write (KV or DayBlockManager) from start to settlement; recorded for `/start` and commands dispatched after storage |
| countersDoMs | CountersDO `/inc` round trip, including its D1 work |
| d1Ms | D1 time inside CountersDO for this increment (cache seed reads and aggregate batch), reported by the DO; absent on legacy plain-text responses |
| telegramMs | Outbound Telegram API fetch time while the command handler is active, summed across calls; excludes client delivery and background work holding the request environment, even when it overlaps the handler |
| chart | Optional delivery outcome of `sent`, `fallback` or `failed` |
| completed | Handler returned normally, including handled errors and ignored commands |

These events cover dispatch of slash-prefixed text, including unrecognized commands grouped as `unknown`.
They exclude callbacks, ordinary messages, message text, arguments, URLs and IDs.
The standard handler runs in waitUntil, so the HTTP response can finish first.
Telegram client delivery and detached work fall outside this measurement.

Ordinary `/start` is dispatched alongside its storage writes, like `help` and `dashboard`.
Its addressee check still runs inside `handleUpdate`, and history and counter writes are
still awaited before the webhook returns `200`. The `/start` timing event waits for those
writes to settle so `storageMs`, `historyMs`, `countersDoMs` and `d1Ms` are complete;
`help` and `dashboard` keep their pre-dispatch timing without storage fields.

`historyMs` and `countersDoMs` can overlap: commands start the raw-history write before
asking CountersDO, then join both. Their sum may therefore exceed `storageMs`. `d1Ms` is a
subset of `countersDoMs`; it does not include separate D1 reads or writes made elsewhere.
`telegramMs` covers instrumented outbound calls made by the active handler, which receives
a scoped copy of the request environment sharing the same bindings and metrics. Background
work that keeps the original environment is not counted even if its Telegram send overlaps
the handler. Use `telegramMs` to separate Telegram waits from local formatting and D1 work.

## Investigating Slow Requests

- High setupMs warrants checking directory and observation D1 work, settings reads and
  pre-dispatch storage. Preserve fresh privacy checks and the ordering of activity
  observations before counters.
- High storageMs warrants comparing historyMs, countersDoMs and d1Ms. A high countersDoMs
  with a small d1Ms points at DO storage or queueing rather than the D1 batch.
- High handlerMs warrants comparing telegramMs with the outbound host timing panel, broken
  down by Telegram and AI providers. Background analysis can be slow independently of
  replies.
- D1 Insights reports SQL execution time. Check count and rows read separately.
  Large result sets with a read-to-return ratio near one usually require reducing the
  requested data, even when the query already uses an index.
- Message senders counted by CountersDO (including commands) are profiled by its `/inc`
  batch, so the directory writer skips its second profile upsert when `/inc` confirms
  `profileWritten`. It falls back to the directory when the increment fails or the
  response does not confirm the profile write. The base profile upsert also has a change
  guard, so retries and older or equal timestamps do not rewrite an unchanged row.
- For the installation overview, run the constant-query test in
  `tests/admin-installations.test.ts`. Its 25-group fixture counts prepared SQL
  statements, including both statements in the activity batch. KV and Telegram
  membership checks are separate from that count.

## Chart Delivery

Look for `chart_sent` with `renderMs` and `uploadMs`, or `chart_failed` with a
sanitized reason. A completed handler may have used a text fallback. Zero handler
time alone does not establish that Telegram delivered an answer.

Charts use a 704 × 400 indexed canvas capped at 24 data points (up to 12 rows in two columns). The upload has a six-second
timeout. User text and owner diagnostics each have a three-second timeout. Profanity
reports already send text first. Alerts go to ADMIN_USER_ID or the paired owner and
repeat at most once per five minutes per error, chart kind and outcome within one
isolate. Check `chart_owner_alert_failed` if Telegram also rejects the alert.
Without an owner only the logs are available. An upload timeout may leave both
an image and text if Telegram accepted the image before the timeout.
