import type { Env } from '../../core/env';
import { Logger } from '../../core/logger';
import { sendMessage } from '../../core/telegram';
import { isTelegramUserChatAdmin } from '../../api/admin-chats';
import { eraseChat } from './chat-erasure';

export const FORGET_CHAT_CONFIRM_WORD = 'confirm';

const EXPLANATION = [
  'Команда удалит всё, что бот хранит об этом чате:',
  '• сохранённые сообщения и очередь анализа;',
  '• статистику, счётчики, имена участников и список людей;',
  '• сводки, результаты анализа мата и УК РФ;',
  '• достижения, альбомы и данные об ответах;',
  '• название чата в дашборде;',
  '• настройки и запланированные уведомления.',
  '',
  'Настройки чата (какие анализы выключены, кто видит дашборд) остаются.',
  'Если бот останется в чате, новые сообщения снова начнут учитываться.',
  'Отменить удаление нельзя.',
  '',
  `Чтобы подтвердить, отправьте: /forget_chat ${FORGET_CHAT_CONFIRM_WORD}`,
].join('\n');

/** Chat admins, an anonymous admin posting as the group, or the owner of a private dialog. */
async function mayEraseChat(env: Env, msg: any): Promise<boolean> {
  const chatId = msg.chat?.id;
  const userId = msg.from?.id;
  if (typeof chatId !== 'number') return false;
  if (msg.chat?.type === 'private') return userId === chatId;
  if (msg.sender_chat?.id === chatId) return true;
  if (typeof userId !== 'number') return false;
  try {
    return await isTelegramUserChatAdmin(env, chatId, userId);
  } catch {
    return false;
  }
}

/** `/forget_chat [confirm]`: explains first, erases only after explicit confirmation. */
export async function handleForgetChatCommand(env: Env, msg: any, args: string[]): Promise<void> {
  const chatId = msg.chat.id;
  if (!(await mayEraseChat(env, msg))) {
    await sendMessage(env, chatId, 'Удалить данные чата может только администратор чата');
    return;
  }
  if (args[0]?.toLowerCase() !== FORGET_CHAT_CONFIRM_WORD) {
    await sendMessage(env, chatId, EXPLANATION);
    return;
  }
  let report;
  try {
    report = await eraseChat(env, chatId);
  } catch (error) {
    Logger.error('Chat erasure failed', {
      op: 'chatErasure',
      errorName: error instanceof Error ? error.name : 'UnknownError',
    });
    await sendMessage(env, chatId,
      'Не всё удалилось. Бот попробует дочистить сам; если данные останутся, повторите команду позже.');
    return;
  }
  await sendMessage(env, chatId, report.complete
    ? `Данные чата удалены: ${report.d1Rows} записей в базе, ${report.kvKeys} ключей в хранилище.`
    : `Основные данные удалены: ${report.d1Rows} записей в базе, ${report.kvKeys} ключей в хранилище. ` +
      'Остаток хранилища бот дочистит в фоне в ближайшие минуты.');
}
