# Weekly chat quest

One shared goal for the whole chat each week. It rides on the Monday title job: once the closed week is
verified, the bot posts the ceremony, settles last week's quest, then posts the new quest as its own message.

## Lifecycle

1. **Start** (Monday, right after the title ceremony; held back while the ceremony is rate limited). The quest is picked from the pool below, never the
   same as last week, with a stable pseudo-random draw per chat and week. Targets come from the chat's last
   four weeks. A chat with fewer than three authors last week gets no quest. Quests start only while the
   chat's weekly-quest posts are enabled.
2. **Live progress.** Every 30 minutes the cron re-reads `stats_daily_user` for the open week and edits the
   quest message when the bar moves. No new messages, just an edit.
3. **Done.** When a progress check sees the target reached, the message gets a ✅ and the bot replies to it once:
   «✅ Квест недели выполнен … 🔥 Квестов подряд: N».
4. **Close** (next Monday, after verification). An unfinished quest is settled from verified totals: done if
   they reach the target (the same reply as above), otherwise failed, and the message says the streak burned. The next quest's
   message opens with last week's outcome.

Streak: `carried` is the streak brought into the week (last week's `streak` if that quest was done in the
same album run), and `streak = carried + 1` when the quest is done. A failed, skipped or unverified week
breaks it.

## Pool

| Quest | Measure | Target |
|---|---|---|
| messages | messages in the week | 4-week average ×1.25, rounded, at least 100 |
| words | words in the week | average ×1.25, at least 1000 |
| voice-minutes | voice minutes | average ×1.5, at least 20 |
| singers | distinct people with a voice message | best week +1, at least 3, at most the chat's authors |
| busy-day | most distinct authors in one day | best week +1, at least 4, at most the chat's authors |
| seven-days | days with at least three authors | 7; offered only if last week had 3+ such days |

Only weeks in which the chat had authors count toward the averages. Days are UTC days, like the rest of
the achievements.

## Data and delivery

- `achievement_quests` (migration 0030): one row per chat and week with the quest, target, progress, state
  (`active`, `done`, `failed`), streaks and the message's `post_state` (`ready`, `sending`, `sent`,
  `rejected`, `unknown`).
- Posting follows the ceremony's rules: claim before sending, never replay an ambiguous send, retry on 429.
- Live progress uses raw D1 totals, so a quest can complete a little before its days are verified.
  Failure is decided only on verified weeks.
- Turning weekly-quest posts off or pausing the group stops new quests and progress edits;
  badge card announcements are independent. `/forget_chat` erases the table.
- A quest whose week never got verified is dropped from polling two weeks later and never settles.
