import { afterEach, describe, expect, it, vi } from 'vitest';
import { runInNewContext } from 'node:vm';
import type { Env } from '../src/core/env';
import { getTelegramChatRole } from '../src/api/admin-chats';
import { renderAdminHtml } from '../src/api/admin-html';
import { renderInstallationsHtml } from '../src/api/admin-installations-html';

const env = { TOKEN: '123:unit-test' } as Env;
const userId = 42;
const groupId = -100123;
const memberError = (status = 400) => Response.json({ ok: false }, { status });
const administrator = (id: number, status = 'administrator') => ({ user: { id }, status });
const roster = (...members: unknown[]) => Response.json({ ok: true, result: members });
afterEach(() => vi.restoreAllMocks());

const chatInfo = (type = 'supergroup', id = groupId) =>
  Response.json({ ok: true, result: { id, type } });

function mockLookup(member: () => Response, admins: () => Response | Promise<Response>,
  chat: () => Response | Promise<Response> = chatInfo) {
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = String(input);
    if (url.endsWith('/getChatMember')) return member();
    if (url.endsWith('/getChat')) {
      expect(JSON.parse(String(init?.body))).toEqual({ chat_id: groupId });
      return chat();
    }
    if (url.endsWith('/getChatAdministrators')) {
      expect(JSON.parse(String(init?.body))).toEqual({ chat_id: groupId });
      return admins();
    }
    throw new Error('unexpected Telegram method');
  });
}

describe('live administrator membership fallback', () => {
  it.each([
    ['group', 'administrator'], ['supergroup', 'administrator'],
    ['group', 'creator'], ['supergroup', 'creator'],
  ])('accepts a positively verified %s %s after Bad Request', async (type, status) => {
    const lookup = mockLookup(memberError,
      () => roster(administrator(17), administrator(userId, status)), () => chatInfo(type));
    expect(await getTelegramChatRole(env, groupId, userId)).toBe('admin');
    expect(lookup).toHaveBeenCalledTimes(3);
  });

  it.each([
    ['different user', () => roster(administrator(17))],
    ['member status', () => roster(administrator(userId, 'member'))],
    ['malformed roster', () => Response.json({ ok: true, result: { user: { id: userId }, status: 'administrator' } })],
    ['Telegram error', () => memberError(403)],
    ['roster network failure', () => Promise.reject(new TypeError('network failure'))],
  ])('does not grant access on %s', async (_name, admins) => {
    const lookup = mockLookup(memberError, admins);
    await expect(getTelegramChatRole(env, groupId, userId)).rejects.toThrow('getChatMember HTTP 400');
    expect(lookup).toHaveBeenCalledTimes(3);
  });

  it.each([
    ['channel', () => chatInfo('channel')],
    ['unknown type', () => chatInfo('unknown')],
    ['different chat ID', () => chatInfo('group', -777)],
    ['malformed response', () => Response.json({ ok: true, result: {} })],
    ['HTTP error', () => memberError(429)],
    ['chat lookup network failure', () => Promise.reject(new TypeError('network failure'))],
  ])('does not consult the roster when getChat returns %s', async (_name, chat) => {
    const admins = vi.fn(() => roster(administrator(userId)));
    const lookup = mockLookup(memberError, admins, chat);
    await expect(getTelegramChatRole(env, groupId, userId)).rejects.toThrow('getChatMember HTTP 400');
    expect(lookup).toHaveBeenCalledTimes(2);
    expect(admins).not.toHaveBeenCalled();
  });

  it('does not treat a definitive non-member response as an error', async () => {
    const lookup = mockLookup(() => Response.json({ ok: true, result: { status: 'left' } }), () => roster(administrator(userId)));
    expect(await getTelegramChatRole(env, groupId, userId)).toBe('none');
    expect(lookup).toHaveBeenCalledTimes(1);
  });

  it('does not require administrator status when ordinary membership is verified', async () => {
    const lookup = mockLookup(() => Response.json({ ok: true, result: { status: 'member' } }), () => roster());
    expect(await getTelegramChatRole(env, groupId, userId)).toBe('member');
    expect(lookup).toHaveBeenCalledTimes(1);
  });

  it.each([429, 500, 403])('does not amplify Telegram HTTP %s with an additional API call', async status => {
    const lookup = mockLookup(() => memberError(status), () => roster(administrator(userId)));
    await expect(getTelegramChatRole(env, groupId, userId)).rejects.toThrow('getChatMember HTTP ' + status);
    expect(lookup).toHaveBeenCalledTimes(1);
  });

  it('does not use group administrator lookup for private dialogs', async () => {
    const lookup = mockLookup(memberError, () => roster(administrator(userId)));
    expect(await getTelegramChatRole(env, 99, userId)).toBe('none');
    expect(lookup).not.toHaveBeenCalled();
    await expect(getTelegramChatRole(env, userId, userId)).rejects.toThrow('getChatMember HTTP 400');
    expect(lookup).toHaveBeenCalledTimes(1);
  });
});

describe('membership guidance', () => {
  it.each([
    ['ru', 'Не нашли нужный чат?', 'не от количества ваших сообщений'],
    ['en', 'Missing a chat?', 'not how many messages you sent'],
  ] as const)('shows localized help even when there are visible groups (%s)', (language, title, copy) => {
    const html = renderAdminHtml({ language, principal: { type: 'telegram', username: 'test', telegramId: userId } });
    expect(html).toContain('<details class="chatAccessHelp">');
    expect(html).toContain(title);
    expect(html).toContain(copy);
  });

  it('warns only when the bot is an active ordinary member of a group', () => {
    const script = renderInstallationsHtml().split('function botStatusCell(row)')[1].split('function lastSeenCell')[0];
    const make = (_tag: string, _className?: string, value?: string) => ({
      value, dataset: {} as Record<string, string>, children: [] as { value?: string }[],
      append(...children: { value?: string }[]) { this.children.push(...children); },
    });
    const render = runInNewContext('function botStatusCell(row)' + script + '\n botStatusCell', {
      el: make, statusLabels: { member: 'Участник', administrator: 'Администратор' },
      chatKind: (row: { chatId: number; type?: string }) => row.chatId >= 0 ? 'private' : row.type === 'channel' ? 'channel' : 'group',
      formatDateTime: () => 'now',
    });
    const warning = (row: unknown) => render(row).children.some((child: { value?: string }) => child.value?.includes('Бот не администратор'));
    expect(warning({ chatId: groupId, membership: { active: true, status: 'member' } })).toBe(true);
    expect(warning({ chatId: groupId, membership: { active: true, status: 'administrator' } })).toBe(false);
    expect(warning({ chatId: groupId, membership: { active: false, status: 'left' } })).toBe(false);
    expect(warning({ chatId: userId, membership: { active: true, status: 'member' } })).toBe(false);
    expect(warning({ chatId: groupId, type: 'channel', membership: { active: true, status: 'member' } })).toBe(false);
    expect(warning({ chatId: groupId })).toBe(false);
  });
});
