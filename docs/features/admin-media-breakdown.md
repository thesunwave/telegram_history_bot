# Admin Media Breakdown

The admin dashboard's **Media** tab answers two questions in order:

1. How many media messages were sent in the selected chat and period, and how
   are the classified ones distributed by kind?
2. How long are voice messages and video notes, and who leads those rankings?

Both parts use the existing voice/video-note counters. The first also reads the `media_count` column and
`stats_daily_media_kind` table added by migrations 0036 and 0037. A separate
small change adds collector activation metadata in `stats_tracking` (migration
0038), so data availability is no longer inferred from migration timing.

## Coverage semantics

Media and kind data start at different times, so a single total is not enough:

- The collector records activation timestamps in `stats_tracking` once after
  a successful deployment and a schema-readiness check. Rows are keyed by
  feature (`media_count`, `media_kind`) and written with `INSERT OR IGNORE`,
  so the first activation wins; invalid stored timestamps are repaired without
  replacing valid dates.
- `mediaTrackedFrom` is the first full UTC day after the `media_count`
  activation timestamp. Activation exactly at UTC midnight starts that day;
  any later time starts the next day. Production uses the confirmed rollout
  timestamp `2026-12-30T22:59:16Z`, giving 2026-12-31.
- `breakdownFrom` is the UTC day of the `media_kind` activation timestamp.
  That day may be partial, and coverage exposes the missing kinds. Production
  uses `2027-01-01T11:14:50Z`, giving 2027-01-01.
- `totalMedia` is the sum over tracked days in the range. It is `null` when
  the range has no tracked day, when the `media_count` activation marker is
  missing or unparsable, or when the `media_count` column is unavailable.
  Coverage is then unknown, never reported as 0%.
- `classifiedMedia` is the sum of valid kind rows in the queried range,
  restricted to days `>= mediaTrackedFrom` when that date is known. This keeps
  classified media inside the total and excludes the partial install day on a
  fresh install. Kind rows dated before `breakdownFrom` are kept on tracked
  days because delayed updates are stored under the message's original day;
  `breakdownFrom` describes when the table started receiving rows, not a
  lower bound for queries. Unknown kind names are ignored.
  On each tracked day with media, voice and video-note counts are the larger
  of the dedicated counter and the corresponding kind count. This recovers
  recordings before and during rollout without duplicating overlapping rows.
  Even without the kinds table these two counters remain usable.
  If only `mediaTrackedFrom` is unknown, the kind query falls back to
  the requested range; if only the breakdown date is unreadable, available
  kind rows are still counted.
  `unclassifiedMedia = totalMedia - classifiedMedia` (never negative).
- `coveragePercent` is `Math.round(classifiedMedia / totalMedia * 100)`, capped
  at 100, and `null` when total media is unknown or zero.
- `kinds` contains only non-zero valid kinds, sorted by count descending then
  name. Rows are scoped to the selected chat and range.
- `untrackedDays` counts range days before `mediaTrackedFrom`. No historical
  backfill is attempted, and days before the first full tracked day are not
  rendered as zero activity. `stats_tracking` records only first activation,
  not continuous coverage: if collection is later disabled, rolled back or
  interrupted by an ingestion outage, post-activation days can still appear as
  zero or partial. Continuous coverage monitoring is outside this feature.

Timestamps accept SQLite's `YYYY-MM-DD HH:MM:SS` UTC shape and ISO instants
with a zone. Missing or unparsable markers make only their own window unknown.
The tracking query runs before the aggregate batch and supplies the lower day
bound for the kind query; activation rows are immutable after first insert, so
this ordering does not affect snapshot consistency.

## Schema capabilities

The reader probes the actual schema instead of reading migration names:
`hasMediaCountColumn` and `hasMediaKindTable`, shared with the aggregate
writer. A missing column makes the daily query select `0 AS media_count`; a
missing table omits the kind statement. Every other dashboard statistic stays
available, and no migration filename reaches the API.

Schema readiness is independent from activation: an empty `stats_tracking`
table reports unknown coverage even when both schema objects already exist.

## Tracking metadata

`stats_tracking(feature TEXT PRIMARY KEY, activated_at TEXT NOT NULL)` stores
collector activation. Migration 0038 creates only the table. The collector
calls `ensureStatsTrackingActivation` for eligible inbound message updates:
storage must be configured, activity tracking enabled and the command not
invisible. It checks the tracking table and media schema readiness, writes `media_count` and
`media_kind` with `INSERT OR IGNORE` (repairing unparsable rows), and caches readiness per effective D1
binding, not per isolate alone: Cloudflare can reuse a warm isolate after a
binding-only update. A cache miss re-reads existing markers before writing, so
a new binding receives its own activation while a new wrapper for the same
database does not rewrite dates. Readiness, in-flight work and the one-minute
retry cooldown are all binding-scoped. While either schema is pending, probes
and idempotent writes retry at most once per minute per binding. After both
features activate for a binding, repeated calls with that binding perform no
D1 I/O for this metadata.

Existing installations without markers report media coverage as unknown until
the new collector activates; they do not invent a baseline from migration
timestamps. Operators can seed confirmed launch dates manually. Production
markers are filled from the confirmed rollout timestamps listed above
using `scripts/fixes/seed-production-stats-tracking.sql`.

## API

`GET /admin/api/chat` now includes:

```ts
mediaKinds: {
  totalMedia: number | null;
  classifiedMedia: number;
  unclassifiedMedia: number | null;
  coveragePercent: number | null;
  kinds: Array<{ kind: MediaKind; count: number }>;
  mediaTrackedFrom: string | null;
  breakdownFrom: string | null;
  untrackedDays: number;
};
```

When the schema probes succeed, the query plan adds one aggregate statement
against `stats_daily_media_kind` and `SUM(media_count)` in the existing daily
statement. Schema probes and activation metadata are read before the batch;
migration timestamps are not read at all. No per-day or per-user queries are
added on the read path.

## Dashboard

The "Голос" navigation item and view title are now "Медиа". The view order is:

1. **Медиа по видам** (`#mediaKindsBody`): coverage summary (total, classified
   with a coverage pill, without breakdown), a stacked bar whose widths use the
   total (colored kinds plus a hatched unknown segment), the sorted kind list
   with `% от классифицированных (N)` as an explicit header, and a coverage
   note. Only partial date ranges show a day coverage badge. A disclosure
   explains unclassified messages even when all dates are covered.
2. **Голосовые и кружочки**: two cards with totals, averages and longest recordings, the minutes chart and
   the two leaderboards. The global range applies to both sections. When
   recordings predate the first tracked day, a note shows how many are
   included above. Durations use seconds before rounding.

All wording uses dates ("с 1 января 2027", "до 1 января 2027 разбивки нет"),
never migration or release numbers. Empty states distinguish "no tracking yet"
from "no media found":

- total media unknown and no kind rows: `totalMedia: null`, an explanation of
  when media and kinds started when those dates are available, and a note that
  voice messages and video notes below still come from the old counters;
- total media unknown but kind rows are known: the coverage summary shows
  "—" for total and unclassified, the stacked bar is omitted, and the
  classified count plus kind list remain visible with shares calculated from
  classified media;
- total known but `classifiedMedia === 0`: total/unclassified blocks, a full
  hatched bar and a message that this is not zero activity;
- tracked day with zero media: "Медиа за период не найдено".

Voice uses `var(--accent)` in both the breakdown and the duration chart;
video notes use `var(--orange)`. The other ten kinds have dedicated light/dark
tokens. At widths up to 860px the kind list becomes one column; at 560px the
coverage summary becomes two rows so labels stay readable.

## Tests

- `tests/admin-stats-d1.test.ts`: coverage across 31.12/01.01, partial first
  day, untracked range, chat isolation, ignored unknown kinds, missing tracking
  metadata, missing `media_count` marker, unreadable breakdown date, delayed
  updates, missing media schema, same-day fresh activation, midnight
  activation, and the provisional live path.
- `tests/stats-tracking.test.ts`: one-time idempotent activation, caching with
  no repeated D1 I/O, activation of a second D1 binding in the same warm
  module, no rewrite through a new wrapper for the same database, per-feature
  schema gating and retry, missing tracking table, first-full-day and
  breakdown-day mapping, invalid markers.
- `tests/admin-html.test.ts`: view order, labels, colors, dates-only copy, and
  client script syntax.
- `tests/admin-html-media-kinds.test.ts`: executes the real renderer against a
  small DOM stub for the main, 7-day, known-total-without-kinds, pre-tracking
  and real-zero states.
- `tests/admin-i18n.test.ts`: English dashboard contains no untranslated copy.

Design previews live in `docs/mockups/media-breakdown.html` with PNG variants
next to it.
