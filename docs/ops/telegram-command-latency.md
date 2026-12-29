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
| storageMs | History and counter work, omitted on early dispatch |
| chart | Optional delivery outcome of `sent`, `fallback` or `failed` |
| completed | Handler returned normally, including handled errors and ignored commands |

These events cover dispatch of slash-prefixed text, including unrecognized commands grouped as `unknown`.
They exclude callbacks, ordinary messages, message text, arguments, URLs and IDs.
The standard handler runs in waitUntil, so the HTTP response can finish first.
Telegram client delivery and detached work fall outside this measurement.

## Investigating Slow Requests

- High setupMs warrants checking KV, D1 round trips, DayBlockManager and CountersDO.
  Preserve fresh privacy checks and the ordering of activity observations before counters.
- High handlerMs warrants comparing the outbound host timing panel, broken down by
  Telegram and AI providers. Background analysis can be slow independently of replies.
- D1 Insights reports SQL execution time. Check count and rows read separately.
  Large result sets with a read-to-return ratio near one usually require reducing the
  requested data, even when the query already uses an index.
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
