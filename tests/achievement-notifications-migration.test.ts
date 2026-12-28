import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';

describe('achievement notification migration', () => {
  it('keeps the previous title and quest choices for existing chats and defaults new rows to on', () => {
    const sqlite = new Database(':memory:');
    const dir = fileURLToPath(new URL('../migrations/', import.meta.url).href);
    const files = readdirSync(dir).filter(file => file.endsWith('.sql')).sort();
    for (const file of files.filter(file => file < '0035_')) {
      sqlite.exec(readFileSync(join(dir, file), 'utf8'));
    }
    const insert = sqlite.prepare(`INSERT INTO achievement_groups
      (chat_id,enabled,start_day,generation,award_cards) VALUES (?,?,?,?,?)`);
    insert.run(-1, 1, '2026-01-05', 'g1', 1);
    insert.run(-2, 1, '2026-01-05', 'g2', 0);
    for (const file of files.filter(file => file >= '0035_')) {
      sqlite.exec(readFileSync(join(dir, file), 'utf8'));
    }

    expect(sqlite.prepare(`SELECT chat_id,weekly_report,title_posts,quest_posts
      FROM achievement_groups ORDER BY chat_id`).all()).toEqual([
      { chat_id: -2, weekly_report: 1, title_posts: 0, quest_posts: 0 },
      { chat_id: -1, weekly_report: 1, title_posts: 1, quest_posts: 1 },
    ]);
    sqlite.prepare(`INSERT INTO achievement_groups(chat_id,enabled,start_day,generation)
      VALUES (-3,1,'2026-01-05','g3')`).run();
    expect(sqlite.prepare(`SELECT weekly_report,title_posts,quest_posts
      FROM achievement_groups WHERE chat_id=-3`).get())
      .toEqual({ weekly_report: 1, title_posts: 1, quest_posts: 1 });
    sqlite.close();
  });
});
