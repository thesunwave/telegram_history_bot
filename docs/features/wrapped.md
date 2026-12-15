# Wrapped (year in review)

A stories-style recap of a group's year in the dashboard: `/admin/wrapped?chatId=…`.

## How it is built

- A background step in the 5-minute cron (`runWrappedSnapshots`) builds snapshots in
  December (current year) and January (the year just closed).
- Each snapshot covers January 1 up to yesterday (UTC) and never past December 31.
  A group is rebuilt at most once a day; a snapshot through December 31 is final.
- Only groups with enough activity get one: at least 1000 messages, 3 members and
  30 active days in the year (`WRAPPED_MIN`).
- Everything comes from the daily D1 aggregates (`stats_daily_*`, `stats_forwards`,
  `criminal_violations`). Message text is never read.
- The group part is stored in `wrapped_snapshots`; every member with 20+ messages gets a
  personal block in `wrapped_member_snapshots`. A stats reset or `/forget_chat` drops both.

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
