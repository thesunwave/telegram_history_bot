# Weekly rotating titles

Every Monday at 07:00 UTC (10:00 Moscow) the bot crowns the closed week (Monday to Sunday, UTC days,
which equals 03:00–03:00 Moscow). When the weekly-title switch (`title_posts`) is on and at least one title changes hands or is held,
it posts one ceremony message in the group.

## Titles

| Title | Metric | Minimum |
|---|---|---|
| Сапожник (spicy) | profanity words | 5 |
| Особо опасный (spicy) | criminal-code hits | 1 |
| Флудер | messages | 50 |
| Подкастер-террорист | voice minutes | 5 |
| Призрак | fewest messages, 1–3; a tied holder keeps it, otherwise whoever vanished first (equal times: vacant) | — |
| Пропал без вести | 0 messages after 20+ the week before; departed members excluded | 20 |
| Бессонница | distinct nights (22:00–05:00 UTC) with messages | 3 |
| Полуночник | night messages | 15 |
| Колумнист недели | average words per message (10+ messages, 300+ words) | — |

- A title needs a single leader. A holder tied for the lead keeps it; other ties leave it vacant, except
  «Призрак», which goes to whoever vanished first.
- Only the week just closed is crowned. If its statistics are not verified before the next Monday, that
  week is skipped rather than announced late, and streaks restart.
- Copy never declines names: the previous holder appears only in the nominative or as an address.
- Weeks with fewer than three active authors crown nobody.
- Only members with an active album compete; pausing or deleting the album opts out (deleting erases their titles).
- Streaks count consecutive weeks with the same holder and drive the harsher copy.

## Data and delivery

- `achievement_titles` stores one holder per title per week; `achievement_title_ceremonies` marks a crowned week
  and its delivery state (`ready`, `sending`, `sent`, `muted`, `empty`, `rejected`, `unknown`).
- A week is crowned only after the weekly report proved its statistics (`achievement_reports` row).
- The ceremony obeys the group's weekly-title switch (`title_posts`); badge cards and announcements
  use `award_cards`, and weekly quests use `quest_posts`. Ambiguous sends are never replayed.
- `achievement_groups.spicy_titles` (default on) hides the spicy titles everywhere. Admins toggle it from
  the group's `/achievements` keyboard.
- `/profile` shows current titles with streaks and the all-time number of title-weeks.
