# Wrapped (year in review)

A stories-style recap of a group's year in the dashboard: `/admin/wrapped?chatId=…`.

## How it is built

- A background step in the 5-minute cron (`runWrappedSnapshots`) builds snapshots in
  December (current year) and January (the year just closed).
- Each snapshot covers January 1 up to yesterday (UTC) and never past December 31.
  A group is rebuilt at most once a day; a snapshot through December 31 is final.
- Only groups with enough activity get one: at least 1000 messages, 3 members and
  30 active days in the year (`WRAPPED_MIN`).
- Groups are taken from a stalest-first queue whose starting point moves every run, so a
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
