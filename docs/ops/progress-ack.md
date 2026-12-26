# Progress Acknowledgements

Webhook and analyzer outcomes use two immediate attempts on fresh CountersDO stubs.
Transport errors, HTTP 408, 429 and 5xx qualify for retry. If both attempts fail,
the per-chat CriminalCodeAnalyzerDO persists the terminal outcome and its alarm
in one transaction. Entries contain the chat and message IDs, day, sequence,
category, generation, outcome and retry timing. They never include text or usernames.
A marker keyed by generation, day, category and sequence coalesces duplicates
in the same transaction. The first outcome and its backoff survive repeated deferrals.

The first retry is due after one minute. Subsequent delays double up to one hour.
Each alarm handles at most eight entries, in due order. The alarm is shared with
analysis and an earlier wake-up takes precedence. Retries only call
`/ack-replay`. CountersDO checks both the chat generation and the original
message-to-sequence mapping inside the same lock as completion. The first
increment after erasure creates a fresh generation even if the message ID and
sequence are reused. Positive profanity and violation results carry the same
generation and are checked under the counter write lock.

Pre-upgrade analyzer tasks carrying a sequence use a legacy marker. Tasks without
a sequence cannot acknowledge progress. Missing message IDs or missing mappings
prevent replay permanently. CountersDO
accepts those retries only for matching messages allocated before the first
generation-aware increment of that UTC day. Erasure clears the mapping and the
next allocation starts a new range at sequence one. Repeated successful
acknowledgements are harmless.
A permanent rejection ends retries, including HTTP 409 for a stale mapping.
Chat erasure clears the queue and alarm. An analyzer alarm captures the local
erasure generation before processing and checks it inside the enqueue transaction.

Positive `/criminal-result` deliveries have their own durable retry queue in the
same analyzer DO. A transport error or HTTP 408, 429 or 5xx stores the exact
result payload and schedules a replay without running the AI analysis again.
The first replay is due after one minute; later delays double up to one hour.
Each alarm handles at most eight due results before the analysis queue. Success
completes the criminal acknowledgement and sends the admin report once. A
non-retryable response such as 400 or a stale 409 ends retries and acknowledges
the outcome as failed. If analysis consent is revoked before a replay, the result
is dropped and acknowledged as skipped. If the result payload cannot be queued,
the analyzer falls back to the existing failed acknowledgement.

Result retry entries contain the exact `/criminal-result` body, including
violation quotes and evidence, username and any configured text preview. They
do not contain the original message field, but violation quotes and configured
previews may contain message text. Chat erasure clears result retries together
with the rest of the analyzer DO storage.

## Diagnostics

In Workers Logs, filter structured events by the following `op` values.

| Event | Interpretation |
| --- | --- |
| `ackQueued` | Both immediate attempts failed and storage accepted the fallback. |
| `ackQueue` | Due count and oldest entry age in a sample of up to nine entries per alarm. |
| `ackRetry` | Outcome of a replay, retry number, age and next delay in milliseconds. |
| `ackQueueFailed` | Fallback could not be confirmed. Check DO availability and storage errors. |
| `resultDelivery` | A `/criminal-result` attempt failed temporarily; the payload will be queued or retried. |
| `resultQueued` | The exact positive result payload was persisted for a later replay. |
| `resultQueue` | Due positive-result count and oldest entry age in a sample per alarm. |
| `resultRetry` | Outcome of a positive-result replay, retry number, age and next delay. |
| `resultRejected` | CountersDO permanently rejected a positive result; no further replay is scheduled. |
| `resultQueueFailed` | The positive result could not be persisted; the outcome falls back to failed. |
| `resultPostDelivery` | The replay committed but its post-delivery admin report hook failed. |

A sustained increase in age or repeated rejections warrants investigation. Check
the past seven UTC dates with the read-only [progress query](../../scripts/debug/progress-ack.sql).
Pending counts can reflect ordinary analysis in flight. Failed outcomes are terminal.
Compare multiple samples before diagnosing a stalled queue.

Durable redelivery begins once the enqueue transaction commits. A crash before
that point or an unavailable fallback can leave a gap. Previously missing outcomes
cannot be reconstructed from aggregate counts. Never reset pending counts or
clear integrity markers to compensate for a failed write.
