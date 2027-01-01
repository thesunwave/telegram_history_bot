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
  range has no tracked day, or when migration dates cannot be read.
- `classifiedMedia` is the sum of valid kind rows on days that are both
  tracked (`day >= mediaTrackedFrom`) and at or after `breakdownFrom`; unknown
  kind names are ignored. This keeps classified media inside the total even
  when a fresh installation applies both migrations mid-day and kind rows
  exist on the partial install day that the total excludes.
  `unclassifiedMedia = totalMedia - classifiedMedia` (never negative).
- `coveragePercent` is `Math.round(classifiedMedia / totalMedia * 100)`, capped
  at 100, and `null` when total media is unknown or zero.
- `kinds` contains only non-zero valid kinds, sorted by count descending then
  name. Rows are scoped to the selected chat and range.
- `untrackedDays` counts range days before `mediaTrackedFrom`. No historical
  backfill is attempted, and no absent data is rendered as zero activity.

Baseline dates come from `d1_migrations` (`name`, `applied_at`). `applied_at`
is parsed as UTC for SQLite's `YYYY-MM-DD HH:MM:SS` format and for ISO
timestamps with a zone. If the registry is absent, or a row is missing or
unparsable, the corresponding date is `null`; coverage is then treated as
unknown instead of guessing. The registry query runs before the aggregate
batch and supplies the lower day bound for the kind query; migration
timestamps are immutable, so this ordering does not affect snapshot
consistency.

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

The query plan adds one aggregate statement against `stats_daily_media_kind`
and one `SUM(media_count)` in the existing daily statement. No per-day or
per-user queries are added on the read path.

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

- range has no tracked day: `totalMedia: null`, an explanation of when media and
  kinds started, and a note that voice messages and video notes below still
  come from the old counters;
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
  registry, midnight apply, and the provisional live path.
- `tests/admin-html.test.ts`: view order, labels, colors, dates-only copy, and
  client script syntax.
- `tests/admin-html-media-kinds.test.ts`: executes the real renderer against a
  small DOM stub for the main, 7-day, known-total-without-kinds, pre-tracking
  and real-zero states.
- `tests/admin-i18n.test.ts`: English dashboard contains no untranslated copy.

Design previews live in `docs/mockups/media-breakdown.html` with PNG variants
next to it.
