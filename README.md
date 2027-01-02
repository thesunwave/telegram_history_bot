# Telegram Group Statistics & Analytics — History Bot

**See who is active in your Telegram group, what people discuss, and when conversation peaks.** History Bot is an MIT-licensed open-source Telegram group analytics bot with activity statistics, message/word counts, top members, voice-note stats and optional summaries.

**Try it without deploying anything:** [Add @stat_history_bot to your group](https://t.me/stat_history_bot?startgroup=github) · [See screenshots and features](https://tghistory.thesunwave.space/) · [Compare with Combot](https://tghistory.thesunwave.space/combot-alternative)

![History Bot admin dashboard: messages, active members, voice and video stats, messages per day and activity by hour](docs/images/admin-overview.jpg)

Per-user and hourly activity charts and profanity charts use locally rendered PNGs.
Aggregate weekly and monthly activity stays in text. If PNG delivery fails, the bot tries
to send text unless already sent and attempts a rate-limited alert to the configured or paired owner. See [command timing and chart delivery](docs/ops/telegram-command-latency.md).
Ordinary `/start` is dispatched alongside its awaited history and counter writes; command
timing events split History, CountersDO, D1 (when reported by the DO) and active-handler
Telegram API time. `/help` and `/dashboard` omit storage fields.

[Progress acknowledgements](docs/ops/progress-ack.md) retry transient delivery failures in a per-chat durable queue without repeating AI analysis or counter increments.

[Wrapped](docs/features/wrapped.md) shows yearly group and personal stories. A daily seasonal job rebuilds unpublished recaps subject to per-run limits and pending-data checks; delivery freezes the group and personal stories.

Once added, use `/help` to see commands and `/top` or `/activity_week` for group statistics. Statistics build up from messages the bot is allowed to receive; it cannot reconstruct messages sent before it joined. Bot privacy settings may affect which group messages Telegram delivers. For reliable dashboard access by all group members, make the bot a group administrator with minimal permissions; see [dashboard access troubleshooting](docs/guides/admin-guide.md#missing-a-group-from-the-dashboard).

**Prefer full control?** [Deploy your own instance to Cloudflare](https://deploy.workers.cloudflare.com/?url=https://github.com/thesunwave/telegram_history_bot). Self-hosting requires your own Telegram bot token and Cloudflare account; the steps are below. History Bot is primarily a *statistics* tool, not a substitute for moderation or anti-spam bots.

The root `wrangler.jsonc` is a portable self-hosting template. The owner's
existing Cloudflare Worker uses the separate `wrangler.production.jsonc` and
is deployed only from a reviewed GitHub release. See the
[release and self-hosting guide](docs/ops/release-and-self-hosting.md).

The public landing is maintained and released independently in
[telegram_history_landing](https://github.com/thesunwave/telegram_history_landing).
The owner's production config retains the `LANDING` service binding, custom
domain, and legacy webhook endpoint. Public installations do not require a
landing Worker or any owner-specific Cloudflare resource IDs.

Public marketing URLs are proxied from the separate landing Worker: `/` is the
canonical English home, `/ru` is Russian, and `/combot-alternative` is an
analytics comparison page. The same binding serves `/robots.txt`, `/sitemap.xml`
and `/landing/*` assets; old `/en` links redirect permanently to `/`. Login,
admin and Telegram webhook routes stay exclusively in this bot Worker.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/thesunwave/telegram_history_bot)

## Install your own bot (Cloudflare)

1. Create a bot with [@BotFather](https://t.me/BotFather) and copy its token.
2. Click **Deploy to Cloudflare**, select your own Cloudflare account, and enter
   the `TOKEN` secret. The source repository is copied into your own GitHub
   repository; it is not linked to the owner's production account.
3. Leave the pre-filled deploy command as **`npm run deploy`** (Cloudflare
   reads it from `package.json`; do not replace it with plain
   `wrangler deploy`). It provisions the KV, D1 and Durable Objects bindings,
   then applies the D1 migrations. Nothing else needs to be configured: no
   extra secrets, AI keys or manual migrations are required for Basic mode.
4. Open your new Worker's URL. It redirects to `/admin/setup`. Sign in with
   the same BotFather token and verify that D1 is ready. **Choose and save your
   storage mode**, then enable any features you want before selecting
   **Connect webhook**. This step registers the public Worker URL with Telegram.
5. Add the bot to your group. To allow it to collect ordinary group messages
   rather than just commands, disable bot privacy using BotFather's
   `/setprivacy` and re-add the bot to the group.

New installations **require an explicit storage decision** before Telegram is connected:
- **Statistics only:** count messages, words, media and activity without saving
  the raw text of chats in the bot's message-history KV/DO storage. Chat/user
  identifiers, group metadata and (when activity tracking is enabled) counts
  still persist. This does not control
  Telegram/Cloudflare platform logs or optional external AI providers.
  AI summaries, contextual criminal analysis, and their history-dependent
  commands are unavailable in this mode.

  Counted messages include text, photos, video, GIFs, stickers, voice and
  video notes, documents, audio, polls, locations, contacts and other
  non-service content (dice, games, stories, invoices, paid media). Captions
  count as words for photos, video, GIFs, documents and audio; stickers, voice
  and video notes, polls, locations and contacts never add words. With message
  history enabled, a caption is stored as message text. Reposts, bot messages
  and service messages are not counted. `media_count` tracks the non-text part
  of the message total (it also includes voice and video notes); rows stored
  before migration 0036 keep `media_count = 0`. Days are keyed by Telegram's
  message date, so delayed updates delivered after the rollout are counted on
  their original day, just like `message_count`. The per-user/day breakdown by
  kind lives in `stats_daily_media_kind` (`photo`, `video`, `animation`,
  `sticker`, `voice`, `video_note`, `document`, `audio`, `poll`, `location`,
  `contact`, `other`); it starts with migration 0037 and covers media counted
  from that release onward. Earlier media (`media_count` recorded before the
  breakdown rollout, including earlier events on the rollout day) has no kind
  rows, so kind sums can be lower than `media_count` for those days. The
  admin dashboard's **Media** tab shows the selected period's total media,
  classification coverage and kind breakdown, with days before tracking shown
  as unknown rather than zero; kind-list percentages use classified media only,
  while the stacked bar shows shares of all media. The breakdown also uses
  dedicated daily voice and video-note counters on tracked days without
  double counting. Recording cards cover the full global date range.
  Coverage starts from
  collector activation recorded in `stats_tracking`, not from migration timing.
- **Message history + statistics:** save raw messages temporarily in your Cloudflare
  Durable Objects/KV (seven-day date-based retention by default) to allow
  AI summaries, context analysis and replay.

The owner can turn activity statistics, profanity analysis, criminal analysis and
AI summaries on/off in `/admin/setup`; AI-dependent features may transmit content
to their configured model provider. All advanced analyses initially start off.
Switching to stats-only stops **new raw message writes**, but does not purge
previously stored messages; they age out under their retention policy. This page
controls the entire self-hosted bot instance, not individual Telegram groups.
On existing installations, the configured `ADMIN_USER_ID` can open `/admin/setup`
with the regular Telegram session. If no owner ID is configured, the Telegram
account may be linked **once** by confirming the BotFather token; the binding is
stored in D1, and future visits use Telegram Login automatically. Group admins
are not owners unless explicitly linked. No Basic Auth is required for settings.
When Telegram Login is enabled, BotFather-token sessions cannot be used to
change settings; the token is accepted only for the one-time owner pairing.
Standalone installations without Telegram Login retain the token bootstrap.
You can enable AI summaries after configuring any required provider key as a
Cloudflare Secret. Never paste an OpenAI/OpenRouter key into the dashboard.

The first-run flow can be rehearsed locally with a dummy token and no
production changes using `npm ci && npm run test:onboarding`. The smoke
test does not register a webhook; its status request may query Telegram's
`getWebhookInfo` with the dummy token.
See [the self-hosting guide](docs/ops/release-and-self-hosting.md) for
upgrades and troubleshooting.

Use [@stat_history_bot](https://t.me/stat_history_bot?startgroup=github) in a Telegram
group, or deploy an independent copy with the button. Cloudflare creates a new
repository and provisions its own KV, D1, Durable Objects and Workers AI.
Provide the `TOKEN` secret from BotFather during setup, then open
`https://YOUR-WORKER.workers.dev/admin/setup` to connect the Telegram webhook.
The deploy command applies D1 migrations automatically.

Cloudflare Worker that stores Telegram chat messages (7 days in KV), generates summaries, and optionally runs profanity/criminal analysis with notifications. Supports Cloudflare AI and OpenAI providers, and includes an **optimized summary system** with parallel processing, context optimization, and automatic fallback.

## Privacy and data

The bot needs to see group messages to count them, so here is exactly what it keeps.
The storage mode is set in `/admin/setup` for the whole instance. It can be changed
later, but switching to statistics-only does not purge existing history; it
expires under the retention policy.

- **Statistics only:** no message text is stored. The bot keeps chat and user
  ids, usernames, the group title and per-day counters (messages, words, media,
  active hours, and profanity words if that analysis is on).
- **Message history + statistics:** in addition, raw message text is kept for
  seven days by default (`RAW_MESSAGE_RETENTION_DAYS`) and then deleted
  automatically. It is needed for AI summaries and context analysis.
- **Summaries and criminal-analysis results** are removed by the daily cleanup
  after 30 days (a failed or skipped cleanup run leaves them longer); analysis results may include short quotes. Both are off by
  default on a new self-hosted install; the hosted @stat_history_bot runs
  criminal analysis.
- Counters and usernames do not expire automatically; `/forget_chat` removes them (see below).
- A group that enables **achievements** keeps its group ID, weekly activity totals
  and earned badges. Members participate automatically when the bot observes
  their activity. A personal album saves the member's Telegram ID for that group,
  badge progress, unlock dates and results. The comeback badge uses the last message
  timestamp. Each group stores its award-card setting. A pending announcement also stores the
  target message and topic IDs. In a private chat, open `/badges`, choose
  the group and confirm **Удалить мой альбом** to erase its progress, awards and reply evidence.
- When a group enables **conversation badges** and a member opts in, D1 records
  the group, message and author IDs and timestamps for that member's new messages.
  A direct reply also records the parent message ID, author ID and timestamp when
  both authors have opted in. Scoring uses a rolling 28-day window. Daily cleanup
  deletes older records. **Прекратить учёт ответов** in the private album removes
  the member's evidence and links to their messages while preserving earned badges.
  Disabling the conversation shelf in the group's `/achievements` menu removes
  the group's reply evidence and consent settings.

**All members.** The People tab lists everyone the bot has observed in the selected
chat, 25 per page. The date filter changes their counters. Someone who joined
without posting, or last posted before the selected dates, appears with zero messages.
Sorting applies to the full directory, including subsequent pages. The directory
keeps historical participants and uses the activity-tracking setting for new observations.
Telegram does not provide a full group roster. The bot can discover new members
through join messages and membership updates. For the latter, make the bot a group
administrator and include `chat_member` in the webhook’s allowed updates. New webhook
registrations from `/admin/setup` include it automatically. For an existing custom
webhook, re-register it with Telegram’s `setWebhook` using its original URL, secret
token and delivery options. Add `chat_member` to the existing `allowed_updates`
list and keep `drop_pending_updates` false. If the webhook uses Telegram’s default
update set, preserve the update types your integration uses, including `message`,
`my_chat_member` and `callback_query`.

**Forwards.** The dashboard’s Forwards tab ranks members and sources by the number
of manual forwards in a group during the selected period. This includes media.
The data starts when the feature is enabled and follows the activity-tracking setting.
The bot keeps the forwarding member and the day, plus the destination message ID
to deduplicate deliveries. For channel sources it keeps the channel ID, title and
username when supplied. Person and other sources are counted by category.
Forwarded content, original message IDs and original user details are discarded.
Forward records follow the same retention as the activity counters and are cleared
by `/reset` and `/forget_chat`.

**Where it lives.** With [@stat_history_bot](https://t.me/stat_history_bot) the
data is in the maintainer's Cloudflare account. With your own instance it is only
in your Cloudflare account (KV, D1, Durable Objects). AI features are off by
default; when you enable one, the text it processes is sent to the provider you
configure (Workers AI, OpenAI, OpenRouter, etc.). Telegram and Cloudflare also
see the data as platforms, and their backups and logs are outside the bot's control.

**Dashboard access.** Chat names, settings and activity counters are listed only
when Telegram confirms your current membership. If neither allowed lookup
confirms membership, the chat is hidden until a later successful check. Chats
configured for administrators-only dashboard access are listed and accessible only
to confirmed chat administrators. A private conversation with the bot is accessible
only to the Telegram user who owns it.

A group can be collecting statistics while some members cannot see it in the
dashboard. Telegram only guarantees that [getChatMember](https://core.telegram.org/bots/api#getchatmember)
can verify other users when the bot is a group administrator. We recommend
promoting the bot with the minimum permissions allowed by Telegram; no deletion,
ban, invitation or other moderation rights are required for dashboard access.
The viewer does not have to post a message for the group to appear. A bot without
administrator status can still serve viewers whom Telegram positively verifies.
If the membership lookup returns HTTP 400, the fallback first uses
[getChat](https://core.telegram.org/bots/api#getchat) to confirm the chat is a group
or supergroup (not a channel). A current administrator or creator can then be
verified by the live [getChatAdministrators](https://core.telegram.org/bots/api#getchatadministrators)
response. That fallback cannot prove ordinary membership. If neither allowed lookup
confirms current membership, the chat remains hidden and inaccessible. A chat
administrator can also restrict the dashboard to administrators in the group settings.

The separate **bot-owner installation directory** lists metadata for all known
chats, including private dialogs: names/usernames, chat IDs, chat type, bot membership
status/dates and the last-message timestamp. This directory is visible only to the
configured or paired bot owner through Telegram sign-in. It does not grant access
to other users' private message content or their chat statistics dashboards.

**Deleting it.** A chat administrator (or the owner of a private dialog with the
bot) can send `/forget_chat`. The bot explains what will go, and
`/forget_chat confirm` then deletes, for that chat:

- saved message text (Durable Object day blocks and their KV copies, single-message
  fallback keys) and the queue of messages waiting for criminal analysis;
- every D1 row keyed by the chat: daily statistics, activity, forwards, coverage and
  pipeline state, the member directory with usernames, summaries, profanity words,
  criminal-analysis results with their quotes, achievements, albums and reply
  evidence;
- the counters Durable Object, legacy `COUNTERS` KV keys (so the statistics backfill
  cannot bring them back), the chat title used by the dashboard, notification
  settings and scheduled notifications, and stored model-comparison samples;
- a member's global username record when that member is not known in any other chat.

The bot replies with how many database records and storage keys it deleted in that
run. If a large chat does not fit into one run, the reply says so and the
five-minute cron finishes the rest without another message.

What stays: the chat's own settings (which analyses are off, who may open the
dashboard), because deleting them would silently re-enable analyses, and the record
of whether the bot is in the chat. Neither contains messages; the settings record
keeps the display name of the administrator who last changed them. Analysis caches keyed
by a hash of a message's text are not tied to a chat and expire on their own
(criminal analysis 24 hours, profanity 4 hours, prefilter verdicts up to 30 days).
If the bot stays in the group, new messages are collected again; remove the bot
afterwards if you want collection to stop. Cloudflare's own backups (D1 Time Travel keeps 7 to 30 days
depending on plan), Workers Logs, Telegram, and any AI provider that already processed a
message are outside what the bot can delete.

`/reset` is narrower: it clears the counters and daily statistics but keeps the member
directory, message history and achievements. `/profanity_reset` and
`/criminal_reset` clear only those analyses.

On your own instance you can also delete anything from the Cloudflare dashboard.

**Logs.** Cloudflare Workers Logs are on in the shipped configuration. Every log
line passes through a redaction filter. In structured fields, message text,
usernames and titles are replaced by their length and chat, user and message IDs by
short hashes. Free-form strings have bot tokens, API keys and any number of seven or
more digits (which covers Telegram IDs) replaced; a bare string passed after the log
message is replaced by its length. Stack traces and secrets are dropped, logged exception
objects keep only their class and message length, and error strings are shortened to 160 characters. The filter cannot recognise message text
written into the log message itself, so it is a safety net, not a guarantee. Logs still show which
operation failed and when. Workers Logs keep entries for a limited period set by
your Cloudflare plan, and anyone with access to the Cloudflare account can read
them; turn `observability` off in `wrangler.jsonc` if you do not want them at all.

**Webhook URL.** New installs register `/telegram/webhook`, authenticated by
Telegram's secret header, with no bot token in the URL. Older installs that still
use `/tg/<token>/webhook` are moved when it is safe: on an authenticated update to
the old path, the bot reads Telegram's current registration and, only if it is
exactly this Worker's old URL, has no custom certificate, and `SECRET` is set
explicitly, re-registers `/telegram/webhook` with the same secret, update types and
connection limit. Otherwise nothing changes. The old path keeps working for updates already in
flight. Set `LEGACY_WEBHOOK_AUTO_MIGRATE=false` to keep the old URL.

The anonymous install ping is described [below](#anonymous-usage-ping).

## Features

- Webhook for receiving Telegram updates.
- Optional message history in Durable Objects/KV, with seven-day default
  retention (daily blocks + fallback single-message storage). Stats Only does
  not write raw messages to those stores.
- Per-user counters via Durable Objects, stored as daily aggregates in D1.
- **🚀 Optimized Summary System** with parallel processing and context management.
- **🛡️ Automatic fallback** to legacy summarization on errors.
- Optional profanity and criminal-code analysis with notification flows.
- D1 storage for violation history and summaries.
- Daily cron job triggers scheduled summaries.
- Admin bot-installation list with chat names, membership status, latest installation,
  status-change and last-message dates. See [installation tracking](docs/guides/bot-installations.md).

## Commands

### Achievement albums

In a group, an administrator opens `/achievements` and enables the shared collection.
Only Telegram-confirmed chat administrators can switch achievements on or off in the
dashboard's **Достижения** (Achievements) view. Other members with dashboard access
see the collection read-only; an administrators-only dashboard hides it from them.
The bot owner can also enable it on the **Установки бота** (Bot installations)
page in the **Достижения** (Achievements) column for a connected group.
Group badges count Monday–Sunday UTC weeks from the first full week after enabling.
The bot announces a group badge in the chat as soon as verified activity in the current
week proves it, usually within a few minutes. **Переходящий кубок** and **Круглый стол**
depend on daily leaders, so they are announced once the deciding UTC day closes. After each
complete week the bot also posts a weekly photo, which features badges that were only
settled when the week closed. The group can earn six badges, including **Choir** when four
different participants send voice notes in the same week. The cards are safe to forward and
contain group totals only.

Chat administrators can control which achievement posts appear in the chat:
badge cards and announcements (including comeback cards), the weekly photo, the Monday
title ceremony, and the weekly quest. Each switch is available in the dashboard's
**Достижения** (Achievements) view and in the group's `/achievements` menu. Turning a
notification off does not pause achievements, albums, weekly reports, or title assignment;
the weekly photo is independent from **Карточки наград**, and with quest posts off no
quest is opened for that week.

Open `/badges` in private or tap **Мои бейджи** in the group to view your personal album.
Members participate automatically when they post in a group with achievements enabled.
The earliest holder of a personal or conversation badge in a group gets an instant
card in the group as its first finder (**первооткрыватель**). Everyone who earns the same
badge later gets it quietly, without a group post; it shows in their album and `/profile`. Cards are on by default. An administrator can toggle **Карточки наград** in the group's
`/achievements` menu. Enabling cards applies to future awards only.
Daily badges count verified days from the next UTC midnight. Activity badges rely on
verified message and media counters even when text analysis is still pending. Personal badges cover
participation, time of day, voice and video notes, manual channel reposts and returning to the chat.
The album owner can open it and choose a badge to share. Pausing keeps unlocks, and
deleting an album removes that person's achievement progress and awards for that group.

Every participant has a **profile** that other members of the group can see. Send
`/profile` in the group to show your earned badges, or reply `/profile` to someone's
message to show theirs. The profile lists earned badges with their dates, results and rarity, such as
«Есть у 3 из 15»: how many albums in the group hold the badge. The personal album and
the dashboard member card show the same rarity.
Only current members have a public profile. Only the album owner sees progress and the secret
«Голландский штурвал» badge. This badge stays private when group award cards are enabled.
The member card on the dashboard's **People** tab follows the same visibility rules.

**Rise from Read-Only** (**Восстание из ридонли**) unlocks as soon as a participant
posts again after at least 30 days in the same group. A qualifying gap starts with
a previous message in the same group, including one already recorded before achievements
were enabled. By default the bot replies to the returning message with a card in the
group when the group's award cards are enabled.
The badge can be earned once per album.
If Telegram explicitly rate-limits the card, the achievement job can retry it
within 24 hours while the group's award cards remain enabled.

Groups and individual participants can separately enable the conversation shelf.
Four badges are visible up front, and a rare paired badge appears when earned.
For example, **Spark** recognizes three different participants replying directly to the
same message within 48 hours. This uses message and parent IDs, author IDs and timestamps
from eligible participants. The evidence window is 28 days, with scheduled expiry.
Albums and cards work in Statistics Only mode.

In the web dashboard, select a group and open **Achievements** (**Достижения**).
The group collection shows which week earned each badge. **My album** shows your
personal unlocks and progress for that group. Use the Telegram commands above to
start or manage a collection.

**Upgrading self-hosted installations.** Run `npm run deploy:upgrade` to apply the
D1 migrations before publishing the Worker. Include the `*/5 * * * *` scheduled
trigger alongside the existing daily trigger. The current
self-hosting template sets `ENABLE_CONVERSATION_ACHIEVEMENTS=true`. For an existing
installation, set this flag to offer conversation badges. Each group and member still
has to opt in before reply tracking starts. If commands work but inline buttons do
not respond, the owner can check the webhook subscription at `/admin/setup`. For a
DNS-based registration on this Worker's webhook with a known secret and no custom
certificate, the repair button adds `callback_query` to the existing update list.
For a manually pinned IP, custom certificate or different endpoint, re-register with
the original URL, webhook secret and delivery options, adding `callback_query`.
Keep pending updates when re-registering. The instance must have
activity tracking enabled and Telegram must deliver ordinary group messages.

To evaluate initial thresholds against an authorized local SQLite copy of D1, run
`node --experimental-strip-types scripts/calibrate-achievements.mjs SNAPSHOT.sqlite FROM TO`
with closed UTC dates in YYYY-MM-DD format. The tool reads the snapshot and emits cohort
counts and unlock rates. Offline results exclude live coverage that requires a matching
Durable Object proof.

### Statistics and settings

- `/summary <days>` – summary for last N days (default 1)
- `/summary_last <n>` – summary of last N messages (default 100, max 1000)
- `/top <n>` – top N active users for today (default 5)
- `/profanity_top [n] [period]` – top N profanity users (today|week|month)
- `/profanity_words [n] [period]` – top N profanity words (today|week|month)
- `/my_profanity [period]` – your profanity stats (today|week|month)
- `/profanity_chart_week` – profanity chart for week
- `/profanity_chart_month` – profanity chart for month
- `/profanity_reset` – reset profanity counters for chat
- `/criminal_stats [period]` – criminal violations stats (today|week|month)
- `/my_criminal [period]` – your criminal stats (today|week|month)
- `/criminal_top [n] [period]` – top N criminal violations
- `/criminal_reset` – reset criminal counters for chat
- `/reset` – reset all counters for the current chat
- `/forget_chat` – chat admins: delete everything the bot stores about the chat (asks for `confirm`)
- `/activity_week` – activity chart for week
- `/activity_month` – activity chart for month
- `/activity_users_week` – per-user activity for week
- `/activity_users_month` – per-user activity for month
- `/help` – show full list

To enable autocomplete, register the commands with **BotFather** via `/setcommands` and provide the list above (one per line).

## 🚀 Optimized Summary System

### Overview

The bot includes an **optimized summary system** that improves performance and quality for large message volumes:

- **Parallel Processing**: Uses Durable Objects to fetch messages concurrently
- **Context Optimization**: High token budgets with configurable limits
- **Hierarchical Processing**: Two-stage summarization for large datasets
- **Automatic Fallback**: Seamlessly falls back to legacy system on errors

### Configuration

The optimized system is **enabled by default** and configured via environment variables:

```bash
# Feature flag (default: true)
SUMMARY_OPT_ENABLED=true

# Parallel processing (default: 5 workers, 50 batch size)
SUMMARY_OPT_MAX_WORKERS=5
SUMMARY_OPT_WORKER_BATCH_SIZE=50

# Context management (default: 120k tokens)
SUMMARY_OPT_MAX_TOKENS_PER_REQUEST=120000
SUMMARY_OPT_TOKEN_ESTIMATION_FACTOR=4

# Hierarchical processing (default: enabled at 80k tokens)
SUMMARY_OPT_HIERARCHICAL_ENABLED=true
SUMMARY_OPT_CHUNK_SIZE_THRESHOLD=80000
```

### Monitoring

Enable detailed monitoring to track performance:

```bash
wrangler tail --format=pretty | grep "Optimized summary"
```

Look for log messages:
- `"Attempting optimized summary"` - System activated
- `"Optimized summary completed successfully"` - Success
- `"Optimized summary failed, falling back to legacy"` - Fallback triggered

### Troubleshooting

**Emergency disable**: Set `SUMMARY_OPT_ENABLED=false` and redeploy.

**Common issues**:
- Configuration validation errors → Reset invalid env vars to defaults
- Frequent fallbacks → Check Workers AI quotas and network stability  
- Performance issues → Reduce `SUMMARY_OPT_MAX_WORKERS` to 3

For detailed documentation, see `docs/README.md`.

## Configuration & Deployment

**Cloudflare (recommended):** click Deploy to Cloudflare above, supply the
BotFather `TOKEN` secret, and complete `/admin/setup` after deployment.
Only the token is required for Basic mode. OpenAI/OpenRouter API keys are
optional Cloudflare Secrets; never place their values in Git or D1.

**Local development:**

```sh
npm ci
cp .dev.vars.example .dev.vars
# Enter your BotFather TOKEN in .dev.vars (ignored by Git)
npm run dev
```

**CLI deployment:** for a new installation, configure `TOKEN` as a Worker Secret,
then run `npm run deploy` to provision the bindings and apply the D1 migrations.
For upgrades, keep the installation's existing bindings and use `npm run deploy:upgrade`.
If Workers Builds deploys your updates automatically, set its deploy command to
`npm run deploy:upgrade` before merging the upgrade.

### Anonymous usage ping

To count how many self-hosted bots are running, each install sends one
anonymous request a day (after the daily summary cron) to
`https://tghistory.thesunwave.space/telemetry/v1/ping`. It contains only:

- a random install id, created on the first daily ping and stored in your D1 `app_settings`;
- how many chats and groups were active in the last 7 days, as a range
  (`0`, `1`, `2-5`, `6-20`, `21-100`, `100+`).

It never contains chat or user ids, messages, usernames, your bot token or
bot name, and the receiver does not store IP addresses. The source is in
`src/features/telemetry/telemetry.ts`. To opt out, set the Worker variable
`TELEMETRY_DISABLED=true` (Cloudflare dashboard → your Worker → Settings →
Variables, or `vars` in `wrangler.jsonc`).

## Development

Run unit tests with:

```bash
npm test
```

Run `npm install` before `npm test` to ensure dev dependencies like Vitest are available.

## Docs

See `docs/README.md` for documentation structure and naming rules.

## License

History Bot is released under the [MIT License](LICENSE). Copyright © 2026 Artur Malev.
