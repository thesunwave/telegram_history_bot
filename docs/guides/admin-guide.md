# Admin Guide

The admin UI is served by the Worker at `/admin` and uses Telegram Login.

## Setup

Telegram Login requires the bot domain to be configured in BotFather with `/setdomain`.
Use the production admin domain, for example `telegram-history-bot.thesunwave.workers.dev`.

Basic Auth credentials may still exist as an emergency fallback, but chat data APIs require a
verified Telegram session.

Configure fallback credentials before using the page:

```bash
wrangler secret put ADMIN_BASIC_PASSWORD
```

Set `ADMIN_BASIC_USER` as a Worker variable. The password should stay in secrets.

## Usage

1. Open `https://<your-domain>/admin`.
2. Sign in with Telegram Login.
3. Select a chat, then choose `today`, `week`, `month`, or a custom period of up to 90 days.
   Week and month are rolling 7/30-day windows **including today**. Stats are read
   from D1; days with no recorded activity show zero counts. If the stats storage
   is unavailable, the UI shows an unavailable-state message and suggests trying
   again later.
4. Use the dashboard to view activity, profanity, and criminal-code stats.
5. Chat administrators can disable group achievements at any time, or enable them when
   statistics collection is enabled, the chat is a group, and Telegram confirms the bot
   is still in the group, using the switch in the **Достижения** (Achievements) view.
   Only Telegram-confirmed administrators of that chat see the switch. Other members
   with dashboard access see the collection read-only; an administrators-only dashboard
   hides it from them. The bot owner can still enable achievements for a connected group
   in `/admin/installations`.
   The same view (and the group's `/achievements` menu) has separate switches for badge
   cards and announcements, the weekly card, weekly titles, and weekly quests. Turning a
   notification off does not pause achievement scoring, albums, the underlying weekly
   report, or title assignment. Turning off weekly quests also prevents a new quest from
   opening that week; weekly titles are still assigned but their ceremony is not posted.
6. In **"Ритм участников"**, any verified member of the selected chat can compare each
   participant's typical activity by weekday and by **night, morning, day, and evening** (UTC).
   Select a participant to see the same qualitative pattern by date. The view uses only
   **"Нет активности"**, **"Активен"**, and **"Активно общается"**; it never shows message
   text or raw message, word, or activity counts.

Only chats known to the bot are listed. The Worker filters the list with Telegram
`getChatMember`, so the logged-in Telegram user sees chats where Telegram confirms
them as a participant. A confirmed administrator may also be verified via the live
administrator list after an HTTP 400 membership response and a successful live
`getChat` confirmation of a group or supergroup. Channels are not eligible. If neither
check confirms current membership, the chat is hidden and the chat endpoints deny
access. Past messages or a previously observed membership are not authorization.
Chat-scoped endpoints re-check access before serving data.

### Missing a group from the dashboard?

1. Check that the bot is installed. Adding the bot via a `my_chat_member` update
   should register the group before its first message; you do not need to post.
2. Make the bot a group administrator with the minimum permissions Telegram
   allows. The [Bot API](https://core.telegram.org/bots/api#getchatmember) only
   guarantees verification of other members when the bot is an administrator.
   The bot does not need specific moderation permissions for the dashboard.
3. Check that dashboard access is not limited to chat administrators, then
   refresh the page. A regular bot can collect statistics and show dashboards
   to members whom Telegram verifies, but cannot reliably confirm every silent
   member. The live administrator-list fallback confirms only administrators.
4. The bot owner can compare the current membership status in
   `/admin/installations`. If the group is absent there, verify that the
   webhook includes `my_chat_member` (see [Bot Installations](bot-installations.md)).

The instance owner also has `/admin/installations`: search and filters for known chats, bot
membership dates, and aggregate group activity (message and writer totals for the last 7/30 UTC
days plus a 14-day chart from D1). Writer totals count identified users (`user_id > 0`);
anonymous posts stay in message totals only. This overview has no message text or per-user rows
and does not show activity for private dialogs or channels. Detailed chat statistics still
require a successful Telegram membership check, even for the owner. See
[Bot Installations](bot-installations.md) for the exact access and data rules.

## Interface localization

Admin dashboard, setup, and Wrapped navigation (Previous/Next labels) use stable,
namespaced message identifiers, e.g.
`nav.overview`, `settings.lightTheme`, and `media.coverage`. Add or update
translations in `src/api/admin-messages-ru.ts` and `src/api/admin-messages-en.ts`
without changing identifiers just because the wording changes. Both catalogs must
contain the same keys and interpolation placeholders. Use the typed
`createAdminTranslator` helpers (`h` for HTML, `js` for inline JS literals,
`forms` for plural forms). Keep existing whitespace and placeholders when changing
copy used in composed messages.

The stats API's existing Russian bucket labels and stored achievement-result
fragments are compatibility data, not translation identifiers; the adapters in
`admin-i18n.ts` preserve those formats without requiring database changes.
