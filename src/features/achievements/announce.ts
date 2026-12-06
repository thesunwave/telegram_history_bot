import { DAY, type Env } from '../../core/env';
import { LATER_HOLDER, routeToDigest } from './digest';
import { badgeEmoji } from './emoji';
import { unlockLiveWeekly } from './evaluate';
import { readRarity, rarityText } from './rarity';
import { CONVERSATION_BADGES } from './social-score';
import { GROUP_BADGES, PERSONAL_BADGES } from './rules';
import { sendText } from './settings';

const SHORT_LEASE = 5 * 60;
const GROUPS_PER_RUN = 3;
const ANNOUNCEMENTS_PER_RUN = 5;
const nowSeconds = () => Math.floor(Date.now() / 1000);

interface PendingAnnouncement {
  chat_id: number;
  user_id: number;
  badge_id: string;
  earned_day: string;
  result: string;
  live_at: number;
  announce_at: number;
  cards_revision: number;
  generation: string;
}

/** Check a bounded set of groups for badges already proven inside the open week. */
export async function liveWeeklyStep(env: Env, time: Date) {
  const now = Math.floor(time.getTime() / 1000);
  const due = await env.DB.prepare(`UPDATE achievement_groups SET next_live_check=?
    WHERE chat_id IN (SELECT chat_id FROM achievement_groups WHERE enabled=1 AND next_live_check<=?
      ORDER BY next_live_check,chat_id LIMIT ?) RETURNING chat_id`)
    .bind(now + SHORT_LEASE, now, GROUPS_PER_RUN).all<{ chat_id: number }>();
  for (const { chat_id: chat } of due.results) {
    try {
      await unlockLiveWeekly(env, chat, time);
    } catch {
      console.warn('Live group achievements deferred');
    }
  }
}

const groupGuard = `EXISTS (SELECT 1 FROM achievement_groups g
  WHERE g.chat_id=achievement_awards.chat_id AND g.enabled=1 AND g.award_cards=1 AND g.cards_revision=? AND g.generation=?)`;

/** Clear each pending announcement before dispatch so an ambiguous send is never replayed. */
export async function announceBadges(env: Env, now: number, chat?: number) {
  // Only a chat's first finder gets the instant one-line announcement. Everyone else waits for the evening digest.
  await routeToDigest(env.DB, now, chat);
  const chatFilter = chat === undefined ? '' : 'AND chat_id=?';
  const { results } = await env.DB.prepare(`SELECT chat_id,user_id,badge_id,earned_day,result,
    live_at,announce_at,cards_revision,generation FROM achievement_awards JOIN achievement_groups USING(chat_id)
    WHERE announce_at<=? AND enabled=1 AND award_cards=1 ${chatFilter} ORDER BY announce_at LIMIT ?`)
    .bind(now, ...(chat === undefined ? [] : [chat]), ANNOUNCEMENTS_PER_RUN).all<PendingAnnouncement>();
  for (const award of results) {
    const key = [award.chat_id, award.user_id, award.badge_id];
    const revision = [award.cards_revision, award.generation];
    const claim = await env.DB.prepare(`UPDATE achievement_awards SET announce_at=NULL
      WHERE chat_id=? AND user_id=? AND badge_id=? AND announce_at=? AND ${groupGuard}
        AND (user_id=0 OR NOT ${LATER_HOLDER})`)
      .bind(...key, award.announce_at, ...revision).run();
    if (!claim.meta.changes) continue;
    const group = award.user_id === 0;
    const catalog = group ? GROUP_BADGES : [...PERSONAL_BADGES, ...CONVERSATION_BADGES];
    const badge = catalog.find(b => b.id === award.badge_id);
    if (!badge) continue;
    const requeue = async (delay: number) => {
      const next = Math.max(now, nowSeconds()) + Math.max(SHORT_LEASE, Math.ceil(delay));
      if (next < award.live_at + DAY) await env.DB.prepare(`UPDATE achievement_awards SET announce_at=?
        WHERE chat_id=? AND user_id=? AND badge_id=? AND announce_at IS NULL AND ${groupGuard}`)
        .bind(next, ...key, ...revision).run();
    };
    let context: { name: string; total: number | null } | null;
    let rarity = '';
    try {
      context = await env.DB.prepare(`SELECT COALESCE(NULLIF(p.username,''),'Участник') AS name,
        CASE WHEN a.user_id=0 THEN (SELECT count(*) FROM achievement_awards
          WHERE chat_id=a.chat_id AND user_id=0) END AS total
        FROM achievement_awards a JOIN achievement_groups g USING(chat_id)
        LEFT JOIN stats_chat_user_profile p USING(chat_id,user_id)
        WHERE a.chat_id=? AND a.user_id=? AND a.badge_id=? AND g.enabled=1 AND g.award_cards=1
          AND g.cards_revision=? AND g.generation=?`)
        .bind(...key, ...revision).first<{ name: string; total: number | null }>();
      if (!group) rarity = rarityText(await readRarity(env.DB, award.chat_id), award.badge_id);
    } catch {
      // No Telegram request has started, so preparation can be retried safely.
      console.warn('Group badge announcement preparation failed');
      await requeue(SHORT_LEASE);
      continue;
    }
    // The group can be disabled while the announcement is prepared. Its pause cannot see a claimed row.
    if (!context) continue;
    // One compact, silent text line with the badge emoji, so the chat feed stays readable.
    const emoji = badgeEmoji(badge.id);
    const entities: unknown[] = [];
    let text: string;
    if (group) {
      text = emoji + ' Чат открыл бейдж «' + badge.title + '»';
    } else {
      const name = Array.from(context.name).slice(0, 64).join('');
      text = emoji + ' «' + badge.title + '» первым в чате открыл(а) ';
      entities.push({ type: 'text_link', offset: text.length, length: name.length, url: 'tg://user?id=' + award.user_id });
      text += name + (rarity ? ' · ' + rarity.replace(/^Есть/, 'есть') : '');
    }
    const extra = group ? { reply_markup: { inline_keyboard: [[{
      text: 'Коллекция чата · ' + context.total + ' из ' + GROUP_BADGES.length,
      callback_data: 'ach:group:' + award.chat_id,
    }]] } } : {};
    const delivery = await sendText(env, award.chat_id, text, entities, extra);
    if (delivery.status === 'retry') await requeue(delivery.retryAfter);
    if (delivery.status !== 'sent') console.warn({ event: 'badge_announcement', status: delivery.status });
  }
}
