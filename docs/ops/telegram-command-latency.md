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
| completed | Handler returned normally, including handled errors and ignored commands |

These events cover dispatch of slash-prefixed text, including unrecognized commands.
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
