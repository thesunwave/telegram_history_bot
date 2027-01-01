# Admin Media Breakdown

The admin dashboard's **Media** tab answers two questions in order:

1. How many media messages were sent in the selected chat and period, and how
   are the classified ones distributed by kind?
2. How long are voice messages and video notes, and who leads those rankings?

The second part keeps the existing voice/video-note counters and charts. Only
the first part is new in this feature; it reads the `media_count` column and
`stats_daily_media_kind` table added by migrations 0036 and 0037. Neither the
schema nor the event write path changes here.

## Coverage semantics

Media and kind data start at different times, so a single total is not enough:

- `media_count` only counts media events received after migration 0036 was
  applied. Because a mid-day apply leaves that UTC day partial, coverage totals
  only start on the **first full UTC day after** the application timestamp
  (`mediaTrackedFrom`). For production that is 2026-12-31.
- The kind table receives a row for every media event from the moment migration
  0037 is applied, so its first UTC day is `breakdownFrom` (2027-01-01 for
  production). That day is still partial: events earlier that day have no kind
  row. Coverage exposes that gap instead of hiding it.
- `totalMedia` is the sum over tracked days in the range, or `null` when the
  range has no tracked day, or when migration 0036 metadata is unavailable.
- `classifiedMedia` is the sum of valid kind rows in the queried range,
  restricted to days `>= mediaTrackedFrom` when that date is known. This keeps
  classified media inside the total and excludes the partial install day on a
  fresh install. Kind rows dated before `breakdownFrom` are kept on tracked
  days because delayed updates are stored under the message's original day;
  `breakdownFrom` describes when the table started receiving rows, not a
  lower bound for queries. Unknown kind names are ignored. If migration 0037
  is not recorded, kinds are unavailable and `classifiedMedia` is `0`. If only
  `mediaTrackedFrom` is unknown, the kind query falls back to the requested
  range; if only the breakdown date is unreadable, available kind rows are
  still counted.
  `unclassifiedMedia = totalMedia - classifiedMedia` (never negative).
- `coveragePercent` is `Math.round(classifiedMedia / totalMedia * 100)`, capped
  at 100, and `null` when total media is unknown or zero.
- `kinds` contains only non-zero valid kinds, sorted by count descending then
  name. Rows are scoped to the selected chat and range.
- `untrackedDays` counts range days before `mediaTrackedFrom`. No historical
  backfill is attempted, and no absent data is rendered as zero activity.

Baseline dates come from `d1_migrations` (`name`, `applied_at`). `applied_at`
is parsed as UTC for SQLite's `YYYY-MM-DD HH:MM:SS` format and for ISO
timestamps with a zone. If the registry is absent, both dates are `null` and
both migrations are treated as pending. Migration rows are handled
independently: a missing 0036 row makes totals and coverage unknown; a missing
0037 row leaves the media total known but makes the breakdown unavailable; an
unparsable timestamp nulls only its own date while a recorded migration's
schema input is still queried. The registry query runs before the aggregate
batch and supplies the lower day bound for the kind query; migration
timestamps are immutable, so this ordering does not affect snapshot
consistency.

## Pending migrations

The public-install `npm run deploy` publishes the Worker before applying
migrations; self-hosted upgrades should use `npm run deploy:upgrade`, which
applies migrations first. When the plain deploy path is used, the Worker can
briefly run new code on an older schema. The reader uses recorded migration
rows as schema gates instead of issuing unconditional queries:

- without a recorded 0036 row the daily statement selects `0 AS media_count`;
- without a recorded 0037 row the kind statement is omitted and classified
  media is zero.

Every other dashboard statistic stays available. Coverage is reported as
unknown, or as a known total with zero classified media while the breakdown
migration is pending. No extra schema probes are needed.

## Known limitation: writer activation

`mediaTrackedFrom` is derived from the migration application timestamp, not
from collector activation. `npm run deploy:upgrade` and the production release
workflow apply migrations before deploying the Worker. If a migration succeeds
but the Worker deployment fails or is delayed across UTC days, the previous
Worker can still be serving events on days that the baseline already treats as
tracked. Media for those days is then underreported (shown as zero instead of
unknown). Message totals and legacy voice/video-note counters are unaffected.
A complete fix requires persisting a tracking-ready marker at collector
activation and using the later of that time and the migration; that remains a
separate follow-up.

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

When the migrations are recorded, the query plan adds one aggregate statement
against `stats_daily_media_kind` and `SUM(media_count)` in the existing daily
statement. No per-day or per-user queries are added on the read path.

## Dashboard

The "Голос" navigation item and view title are now "Медиа". The view order is:

1. **Медиа по видам** (`#mediaKindsBody`): coverage summary (total, classified
   with a coverage pill, without breakdown), a stacked bar whose widths use the
   total (colored kinds plus a hatched unknown segment), the sorted kind list
   with `% от классифицированных (N)` as an explicit header, and a coverage
   note.
2. **Голосовые и кружочки**: the four existing KPI cards, the minutes chart and
   the two leaderboards.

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
  day, untracked range, chat isolation, ignored unknown kinds, missing migration
  registry, unreadable breakdown date, delayed updates, pending 0036/0037
  schemas, same-day fresh install, midnight apply, and the provisional live
  path.
- `tests/admin-html.test.ts`: view order, labels, colors, dates-only copy, and
  client script syntax.
- `tests/admin-html-media-kinds.test.ts`: executes the real renderer against a
  small DOM stub for the main, 7-day, known-total-without-kinds, pre-tracking
  and real-zero states.
- `tests/admin-i18n.test.ts`: English dashboard contains no untranslated copy.

Design previews live in `docs/mockups/media-breakdown.html` with PNG variants
next to it.
