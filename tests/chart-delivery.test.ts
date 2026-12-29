import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { sendPhoto } from '../src/core/telegram';
import { beginCommand } from '../src/core/command-metrics';
import { readAnalysisPolicy } from '../src/core/chat-settings';
import type { Env } from '../src/core/env';
import { createRealD1 } from './helpers/real-d1';
import type { StatsChart } from '../src/features/stats/chart';

const users: StatsChart = { kind: 'users', title: 'За неделю', labels: ['sample_user'], values: [17] };
const env = { TOKEN: 'mock', ADMIN_USER_ID: '99' } as Env;

function telegram() {
  const post = vi.fn(async (_url: string, _init: RequestInit) => Response.json({ ok: true }));
  vi.stubGlobal('fetch', post);
  return post;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('recognizes the standard and achievement dispatchers in command timings', () => {
  const standard = readFileSync('src/api/update.ts', 'utf8');
  const achievements = readFileSync('src/features/achievements/telegram.ts', 'utf8');
  const commands = Array.from(standard.matchAll(/command\.name === ['"]\/(\w+)['"]/g), m => m[1]);
  const aliases = achievements.match(/const match = .*?\((\w+(?:\|\w+)+)\)/)?.[1].split('|') ?? [];
  expect(commands).toContain('dashboard');
  expect(aliases).toContain('achievements');
  for (const name of [...commands, ...aliases]) {
    expect(beginCommand(env, '/' + name.toUpperCase() + '@bot arg', Date.now()).command).toBe(name);
  }
});

describe('local charts', () => {
  it('uploads all 24 hours as a bounded PNG without an external chart service', async () => {
    const post = telegram();
    const metrics = beginCommand(env, '/activity_hours@bot private', Date.now());
    const values = Array.from({ length: 24 }, (_, i) => i);
    await sendPhoto(env, 42, { kind: 'hours', title: 'Часы', labels: values.map(String), values });
    expect(post).toHaveBeenCalledTimes(1);
    const [url, init] = post.mock.calls[0];
    expect(url).toBe('https://api.telegram.org/botmock/sendPhoto');
    expect(init.signal).toBeDefined();
    const form = init.body as FormData;
    const image = new DataView(await (form.get('photo') as Blob).arrayBuffer());
    expect(image.getUint32(0)).toBe(0x89504e47);
    expect([image.getUint32(16), image.getUint32(20)]).toEqual([704, 400]);
    expect(metrics).toMatchObject({ command: 'activity_hours', chart: 'sent' });
    expect(beginCommand(env, '/private_data', Date.now()).command).toBe('unknown');
  });

  it('falls back to text and throttles only the sanitized owner alert', async () => {
    const post = telegram();
    const metrics = beginCommand(env, '/activity users', Date.now());
    for (let i = 0; i < 2; i++) {
      post.mockResolvedValueOnce(Response.json({ ok: false, description: 'private' }, { status: 403 }));
      await sendPhoto(env, -42, users);
    }
    const notices = post.mock.calls.filter(([url]) => url.endsWith('/sendMessage'))
      .map(([, init]) => JSON.parse(String(init.body)));
    expect(notices.map(n => n.chat_id)).toEqual([-42, 99, -42]);
    expect(notices[0].text).toContain('sample_user — 17');
    expect(notices[1].text).toContain('403');
    expect(notices[1].text).not.toMatch(/sample_user|private|-42/);
    expect(metrics.chart).toBe('fallback');
  });

  it('deduplicates in-flight alerts but retries on the next failure after rejection', async () => {
    let finish!: (response: Response) => void;
    const pending = new Promise<Response>(resolve => { finish = resolve; });
    const alert = vi.fn(async () => Response.json({ ok: true })).mockReturnValueOnce(pending);
    telegram().mockImplementation(async url => url.endsWith('/sendPhoto')
      ? Response.json({ ok: false }, { status: 502 })
      : alert());
    const failChart = () => sendPhoto(env, -42, { ...users, kind: 'rate' });
    const first = failChart();
    try {
      await vi.waitFor(() => expect(alert).toHaveBeenCalledTimes(1));
      await failChart();
      expect(alert).toHaveBeenCalledTimes(1);
    } finally {
      finish(Response.json({ ok: false }, { status: 503 }));
      await first;
    }
    await failChart();
    expect(alert).toHaveBeenCalledTimes(2);
    await failChart();
    expect(alert).toHaveBeenCalledTimes(2);
  });

  it('reports a timeout to the paired owner without repeating the already sent text', async () => {
    const db = createRealD1();
    try {
      db.sqlite.prepare('INSERT INTO app_settings(scope,settings_json) VALUES (?,?)')
        .run('telegram_owner', JSON.stringify({ telegramId: '77' }));
      const post = telegram();
      post.mockRejectedValueOnce(new DOMException('secret', 'TimeoutError'));
      await sendPhoto({ ...env, DB: db.db, ADMIN_USER_ID: undefined }, -42, { ...users, kind: 'rate' });
      expect(post).toHaveBeenCalledTimes(2);
      expect(JSON.parse(String(post.mock.calls[1][1].body))).toEqual({
        chat_id: 77, text: expect.stringContaining('таймаут'),
      });
    } finally { db.sqlite.close(); }
  });

  it('reports failed text delivery even if rendering failed before any upload', async () => {
    const post = telegram();
    post.mockResolvedValueOnce(Response.json({ ok: false }, { status: 400 }));
    await expect(sendPhoto(env, -42, { ...users, values: [] })).rejects.toThrow('delivery failed');
    expect(post.mock.calls.every(([url]) => url.endsWith('/sendMessage'))).toBe(true);
    expect(String(post.mock.calls[1][1].body)).toContain('Текст тоже не доставлен');
  });
});

it('reads both consent scopes in one query and immediately observes changes', async () => {
  const db = createRealD1();
  try {
    const insert = db.sqlite.prepare('INSERT OR REPLACE INTO app_settings(scope,settings_json) VALUES (?,?)');
    insert.run('global', '{"version":1,"storageMode":"history"}');
    insert.run('chat:-42', '{"version":1,"criminalEnabled":false}');
    const prepare = vi.spyOn(db.db, 'prepare');
    const local = { ...env, DB: db.db };
    const policy = await readAnalysisPolicy(local, -42);
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(policy.chat.criminalEnabled).toBe(false);
    expect(JSON.parse(policy.owner!).storageMode).toBe('history');
    insert.run('chat:-42', '{"version":1,"profanityEnabled":false}');
    expect((await readAnalysisPolicy(local, -42)).chat.profanityEnabled).toBe(false);
    insert.run('chat:-42', '{');
    expect((await readAnalysisPolicy(local, -42)).chat.criminalEnabled).toBe(false);
  } finally { db.sqlite.close(); }
});
