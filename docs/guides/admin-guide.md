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

Only chats known to the bot are listed. The Worker filters the list with Telegram `getChatMember`,
so the logged-in Telegram user sees chats where Telegram confirms them as a participant. Stored chats
with transiently unverifiable membership stay listed, while counter-only fallbacks require positive
verification. Chat-scoped endpoints re-check access before serving data.

The instance owner also has `/admin/installations`: search and filters for known chats, bot
membership dates, and aggregate group activity (message and writer totals for the last 7/30 UTC
days plus a 14-day chart from D1). Writer totals count identified users (`user_id > 0`);
anonymous posts stay in message totals only. This overview has no message text or per-user rows
and does not show activity for private dialogs or channels. Detailed chat statistics still
require a successful Telegram membership check, even for the owner. See
[Bot Installations](bot-installations.md) for the exact access and data rules.

## Product usage analytics (owner only)

The **Usage analytics** link opens `/admin/usage`, not the chat message
statistics. It is accessible only through a Telegram session belonging to
the instance owner. The page shows:

- DAU (today), WAU (7 days) and MAU (30 days), unique across groups and
  sections rather than sums of daily counts;
- distinct groups whose dashboards were viewed in the past 30 days;
- returning visitors: active in the past 30 days with recorded visits on
  at least two distinct UTC dates in the past 90 days;
- 30-day breakdown by section and Telegram membership role at the time
  of the event (a visitor can have both roles in different groups).

A view is a foreground section open after a successful dashboard load,
or a rendered Wrapped story; reloads and deliberate navigation can add
opens, while background fetches and period changes do not. This is measured
browser activity, not a census: blocked/lost requests are not recovered,
historical visits are not backfilled, and the oldest days shown are observed
days. Owner visits, logins, and private dialogs are excluded. Both the
viewer and the chat must pass server-side authentication/access checks;
the group ID is kept locally only to support chat erasure. Viewer keys are
domain-separated HMACs of Telegram IDs using the installation secret;
rotating that secret divides the identity history. Records expire after
90 UTC days. The aggregate UI never exposes identifiers.
Set `DASHBOARD_USAGE_DISABLED=true` to stop collection.

On the hosted receiver, a separate self-hosted panel counts installations
with recent aggregate usage reports. These fields are opt-in using
`DASHBOARD_USAGE_TELEMETRY_ENABLED=true` and respect the existing
`TELEMETRY_DISABLED` opt-out. Older/opted-out deployments are unknown,
not zero visitors. Bucket counts cannot be combined into a global unique
user count.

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
