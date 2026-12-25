# Wrapped (year in review)

A stories-style recap of a group's year in the dashboard: `/admin/wrapped?chatId=…`.

## How it is built

- The 01:00 UTC cron slot runs `runWrappedSnapshots` once a day in
  December (current year) and January (the year just closed).
- Each snapshot covers January 1 up to yesterday (UTC) and never past December 31.
  Once a group announcement is sent, both group and personal snapshots are frozen.
  The same applies during delivery or when delivery is uncertain (`sending`).
  Unpublished snapshots through December 31 are final. Explicitly queued announcements
  are still checked every five minutes, independently of the daily build.
- Only groups with enough activity get one: at least 1000 messages, 3 members and
  30 active days in the year (`WRAPPED_MIN`).
- Up to two groups are built per day. The starting point rotates daily so a
  group that keeps failing or waiting can't hold up the rest. A group waits while any day
  that ended less than two days ago still has pending asynchronous counts
  (`stats_daily_pipeline_progress.pending_count`).
- Data sources (message text is never read):
  - counts: the daily aggregates `stats_daily_user`, `stats_daily_hour`,
    `stats_daily_bucket_user`, `stats_daily_profanity_word` and the `stats_forwards` rows;
  - criminal-code details: the `criminal_violations` rows still within their 30-day
    retention, used only for the article mix and a sentence rate scaled to the yearly
    `criminal_count`;
  - metadata: member names from `stats_chat_user_profile` and the group time zone from
    `achievement_groups`.
- Anonymous admin posts (`user_id = 0`) count toward the group totals (messages, words,
  profanity and criminal counts, the daily and hourly charts) but never as a member, in a
  ranking or in a personal block.
- The group part is stored in `wrapped_snapshots`; every member with 20+ messages gets a
  personal block in `wrapped_member_snapshots`. A stats reset or `/forget_chat` drops both,
  and a build that overlaps one is discarded: the group row's write is conditional on a fingerprint
  of the year's `stats_daily_user`, `stats_forwards` and `stats_daily_profanity_word` rows
  taken before the build, and member rows are written only under that row's `build_id`.
  A build that no longer meets the thresholds (for example after an erasure) stores nothing.

## Serving

- `GET /admin/api/wrapped?chatId=&year=` returns the stored group part plus the signed-in
  member's own block (404 until the snapshot exists). Chat access rules match the rest of
  the dashboard.
- Profanity and criminal-code parts, and the personal titles based on them, are removed at
  read time when the module is off for the chat or the installation.
- The sidebar link appears for groups with a snapshot; the Overview banner only in
  December and January.

## Personal titles

`src/features/wrapped/titles.ts` compares the member with the chat and ranks every title
the member qualifies for; the strongest is the title, the next one the runner-up.
"Душа компании" is the fallback.

## Announcing a recap

With HTTPS PUBLIC_URL configured, an operator can queue a ready group explicitly in D1.
Use bound parameters for the reviewed group ID and year.

```sql
UPDATE wrapped_snapshots SET announcement_state = 'queued'
WHERE chat_id = ? AND chat_id < 0 AND year = ? AND announcement_state IS NULL;
```

The five-minute job claims up to five queued groups per run. Telegram gets a Russian message
and a link to the group stories. After Telegram login, the same chat and year open with the
usual membership check. Daily refreshes preserve the state. Admin-only groups and pending chat erasures are skipped. Check for sent or failed after
delivery. A request with an unknown outcome stays in sending to avoid duplicate posts.
Deleting a snapshot also removes its delivery state. New snapshots start unqueued.

## Measuring reach

Run `npx wrangler d1 execute DB --remote --config wrangler.production.jsonc --command "$(cat scripts/wrapped-report.sql)"`
to read the owner report. Telegram links use utm_source=telegram, utm_medium=bot and
utm_campaign=wrapped_YEAR. The login redirect preserves attribution. Telegram landings are
tagged HTTP requests, including repeats and potentially previews. Login landings are their
signed-out subset. Both counters are per group/year and repeated across source rows.

An open means authorized data rendered. Each visible second on a new slide qualifies as a
view (once per continuous slide display). The all row deduplicates across sources. Author
reach divides distinct viewers who posted in the snapshot period by active authors in the
latest snapshot. Silent readers count as viewers too. Membership and activity can change.
The final slide can be reached without viewing every slide. Complete requires a visible
second on each available slide within one playback. Automatic advances are excluded from
manual navigation. A share click records intent only. These client metrics are best effort.
Telegram group impressions and a true impression-based CTR are unavailable.

D1 holds a keyed pseudonym per chat/year and counters per event and source, without names,
raw viewer IDs or message content. Stats reset and chat erasure remove these metrics.
For the per-slide breakdown group wrapped_engagement by chat_id, year, source and event,
using count(distinct viewer_key) for people and sum(hits) for events.
