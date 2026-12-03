import type { D1Database } from '@cloudflare/workers-types';

/** How many album owners in a chat hold each personal badge. */
export interface Rarity { members: number; holders: Record<string, number> }

/**
 * Count holders per personal badge against every album in the chat. An award always belongs
 * to an existing album, so the holder count never exceeds the member count.
 */
export async function readRarity(db: D1Database, chat: number): Promise<Rarity> {
  const [counts, members] = await Promise.all([
    db.prepare(`SELECT badge_id,count(*) AS holders FROM achievement_awards
      WHERE chat_id=? AND user_id>0 GROUP BY badge_id`).bind(chat).all<{ badge_id: string; holders: number }>(),
    db.prepare('SELECT count(*) AS members FROM achievement_enrollments WHERE chat_id=?')
      .bind(chat).first<number>('members'),
  ]);
  const holders: Record<string, number> = {};
  for (const row of counts.results) holders[row.badge_id] = row.holders;
  return { members: members ?? 0, holders };
}

/** Holder and member counts for one badge, or null when nobody holds it yet. */
export function rarityOf(rarity: Rarity, badge: string): { holders: number; members: number } | null {
  const holders = rarity.holders[badge] ?? 0;
  return holders ? { holders, members: Math.max(holders, rarity.members) } : null;
}

/** «Есть у 3 из 15»; empty when nobody holds the badge yet. */
export function rarityText(rarity: Rarity, badge: string): string {
  const counts = rarityOf(rarity, badge);
  return counts ? 'Есть у ' + counts.holders + ' из ' + counts.members : '';
}
