/** Installation list accessible through the bot owner's Telegram session. */
export function renderInstallationsHtml(): string {
  return `<!doctype html>
<html lang="ru">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Установки бота</title>
  <style>
    :root {
      color-scheme: light dark;
      --bg: light-dark(#f2f5f8, #12151b);
      --panel: light-dark(#ffffff, #1d232d);
      --panel2: light-dark(#f6f8fb, #252c37);
      --text: light-dark(#172033, #e8edf5);
      --muted: light-dark(#5d6a7c, #94a3b8);
      --line: light-dark(#dce3eb, #334155);
      --accent: light-dark(#1f5da8, #8ab8ff);
      --good: light-dark(#147a4a, #6ddba1);
      --goodBg: light-dark(#e8f6ef, #123326);
      --bad: light-dark(#b83b1b, #ffa082);
      --badBg: light-dark(#fcefe9, #3a1d15);
      --unknown: light-dark(#5d6a7c, #a3b0c2);
      --unknownBg: light-dark(#eef1f5, #2b3441);
      --rowHover: light-dark(#f7faff, #232b37);
    }
    * { box-sizing: border-box; }
    [hidden] { display: none !important; }
    body { margin: 0; font: 15px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif; background: var(--bg); color: var(--text); }
    main { max-width: 1320px; margin: 0 auto; padding: 22px 24px 64px; }
    a { color: var(--accent); }
    h1 { font-size: clamp(28px, 4vw, 36px); line-height: 1.1; letter-spacing: -.02em; margin: 2px 0 8px; }
    h2 { font-size: 21px; margin: 0; }
    code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; }
    :focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
    .topbar { display: flex; justify-content: space-between; align-items: center; gap: 16px; margin-bottom: 24px; }
    .backLink { text-decoration: none; font-weight: 550; }
    .backLink:hover { text-decoration: underline; }
    .eyebrow { margin: 0; color: var(--muted); font-size: 12px; text-transform: uppercase; letter-spacing: .08em; }
    .lede { margin: 0; color: var(--muted); max-width: 720px; }
    .button { font: inherit; padding: 9px 15px; border: 1px solid var(--line); border-radius: 10px; background: var(--panel); color: var(--text); cursor: pointer; white-space: nowrap; }
    .button:hover:not(:disabled) { border-color: var(--accent); }
    .button:disabled { opacity: .55; cursor: progress; }
    .buttonSmall { padding: 5px 11px; font-size: 13px; border-radius: 8px; }
    .statGrid { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 10px; margin: 18px 0 20px; }
    .stat { background: var(--panel); border: 1px solid var(--line); border-radius: 14px; padding: 13px 16px; }
    .statValue { display: block; font-size: 28px; font-weight: 650; line-height: 1.15; font-variant-numeric: tabular-nums; }
    .statLabel { display: block; margin-top: 2px; color: var(--muted); font-size: 13px; }
    .panel { background: var(--panel); border: 1px solid var(--line); border-radius: 18px; padding: 20px; margin-bottom: 18px; }
    .panelHead { display: flex; justify-content: space-between; align-items: flex-start; gap: 20px; flex-wrap: wrap; }
    .panelSub { margin: 4px 0 0; color: var(--muted); font-size: 13px; }
    .about { max-width: 560px; color: var(--muted); font-size: 13px; }
    .about summary { cursor: pointer; color: var(--text); font-weight: 550; }
    .about p { margin: 8px 0 0; }
    .hint { margin: 14px 0 0; color: var(--muted); font-size: 12px; }
    .controls { display: flex; align-items: flex-end; flex-wrap: wrap; gap: 12px 16px; margin: 16px 0 14px; }
    .control, .searchControl { display: flex; flex-direction: column; gap: 4px; }
    .controlLabel { color: var(--muted); font-size: 12px; }
    input[type="search"], select { font: inherit; color: var(--text); background: var(--panel2); border: 1px solid var(--line); border-radius: 10px; padding: 8px 10px; }
    input[type="search"] { width: min(320px, 80vw); }
    .segmented { display: inline-flex; gap: 2px; padding: 3px; border: 1px solid var(--line); border-radius: 10px; background: var(--panel2); }
    .segmented button { font: inherit; padding: 5px 11px; border: 1px solid transparent; border-radius: 8px; background: transparent; color: var(--muted); cursor: pointer; }
    .segmented button[aria-pressed="true"] { background: var(--panel); border-color: var(--line); color: var(--text); font-weight: 600; }
    .tableScroll { overflow-x: auto; margin-top: 12px; border: 1px solid var(--line); border-radius: 12px; }
    table { border-collapse: collapse; width: 100%; min-width: 1000px; }
    th, td { padding: 12px 14px; text-align: left; vertical-align: top; border-bottom: 1px solid var(--line); overflow-wrap: anywhere; }
    thead th { background: var(--panel2); color: var(--muted); font-size: 12px; font-weight: 600; letter-spacing: .03em; text-transform: uppercase; white-space: nowrap; }
    tbody tr:last-child td { border-bottom: 0; }
    tbody tr:hover { background: var(--rowHover); }
    .chatTitle { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; font-weight: 650; }
    .chatTitle a { text-decoration: none; }
    .chatTitle a:hover { text-decoration: underline; }
    .chatSub { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; margin-top: 5px; color: var(--muted); font-size: 12px; }
    .typeBadge { display: inline-block; padding: 1px 8px; border: 1px solid var(--line); border-radius: 999px; color: var(--muted); font-size: 11px; white-space: nowrap; }
    .chatId { white-space: nowrap; }
    .copyButton { font: inherit; padding: 0; border: 0; background: transparent; color: var(--accent); text-decoration: underline; cursor: pointer; font-size: 12px; }
    .badge { display: inline-block; padding: 2px 9px; border-radius: 999px; font-size: 12px; font-weight: 600; }
    .badge.ok { color: var(--good); background: var(--goodBg); }
    .badge.bad { color: var(--bad); background: var(--badBg); }
    .badge.unknown { color: var(--unknown); background: var(--unknownBg); }
    .mutedText { color: var(--muted); }
    .cellSub { margin-top: 3px; color: var(--muted); font-size: 12px; }
    .activityTop { font-weight: 650; font-variant-numeric: tabular-nums; }
    .activityWriters { color: var(--muted); font-size: 12px; }
    .spark { display: flex; align-items: flex-end; gap: 2px; width: 86px; height: 28px; margin: 6px 0 4px; }
    .sparkBar { display: block; width: 5px; border-radius: 3px 3px 0 0; background: var(--accent); opacity: .82; }
    .sparkBar.empty { background: var(--line); opacity: 1; }
    .sourceCode { display: inline-block; padding: 1px 5px; border-radius: 5px; background: var(--panel2); }
    .emptyRow { color: var(--muted); text-align: center !important; padding: 28px 14px !important; }
    .footnote { margin: 12px 0 0; color: var(--muted); font-size: 12px; }
    .muted { color: var(--muted); }
    .telemetry > summary { cursor: pointer; font-weight: 650; font-size: 17px; }
    .telemetryHint { color: var(--muted); font-weight: 400; font-size: 13px; }
    .telemetry[open] .telemetryHint { display: none; }
    .numeric { font-variant-numeric: tabular-nums; text-align: right; }
    #startSourceSummary { margin: 12px 0 0; font-size: 13px; }
    @media (max-width: 640px) {
      main { padding: 14px 12px 48px; }
      .panel { padding: 14px; border-radius: 14px; }
      .topbar { margin-bottom: 16px; }
      .controls { align-items: stretch; }
      .control, .searchControl { width: 100%; }
      input[type="search"] { width: 100%; }
      .segmented { flex-wrap: wrap; }
    }
  </style>
</head>
<body><main>
  <div class="topbar">
    <a class="backLink" href="/admin">← Админка</a>
    <button type="button" class="button" id="refreshInstallations">Обновить данные</button>
  </div>
  <header>
    <p class="eyebrow">Владелец бота</p>
    <h1>Установки бота</h1>
    <p class="lede">Где установлен бот, что это за чаты и есть ли в них активность.</p>
  </header>

  <div class="statGrid" aria-label="Сводка по установкам">
    <div class="stat"><span class="statValue" id="statTotal">—</span><span class="statLabel">всего чатов</span></div>
    <div class="stat"><span class="statValue" id="statGroups">—</span><span class="statLabel">групп</span></div>
    <div class="stat"><span class="statValue" id="statActive7d">—</span><span class="statLabel">групп с сообщениями за 7 дней</span></div>
    <div class="stat"><span class="statValue" id="statRemoved">—</span><span class="statLabel">бот удалён или заблокирован</span></div>
    <div class="stat"><span class="statValue" id="statUnknown">—</span><span class="statLabel">статус неизвестен</span></div>
  </div>

  <section class="panel" id="installationsPanel" aria-labelledby="chatsHeading">
    <div class="panelHead">
      <div>
        <h2 id="chatsHeading">Чаты</h2>
        <p class="panelSub" id="installationsSummary" aria-live="polite">Загрузка установок…</p>
      </div>
      <details class="about">
        <summary>Что здесь видно владельцу</summary>
        <p>Это служебный обзор экземпляра: названия чатов, статус бота, даты и <strong>общие</strong> счётчики активности групп. Текстов сообщений и данных по отдельным участникам здесь нет.</p>
        <p>Подробная статистика чата по-прежнему доступна только после проверки вашего членства в нём через Telegram. Telegram гарантирует проверку других участников только для ботов-администраторов; обычный бот может собирать сообщения, но не всегда может подтвердить членство зрителя. Активность личных диалогов в этот обзор не попадает.</p>
      </details>
    </div>
    <p class="hint">Активность считается по учтённым сообщениям в D1. «Нет данных» значит, что статистика не собиралась или сообщений не было, а не что группа точно молчит.</p>
    <div class="controls">
      <label class="searchControl">
        <span class="controlLabel">Поиск</span>
        <input type="search" id="chatSearch" placeholder="Название, @username или ID" autocomplete="off" spellcheck="false">
      </label>
      <div class="control">
        <span class="controlLabel">Тип</span>
        <div class="segmented" id="typeFilter" role="group" aria-label="Тип чата">
          <button type="button" data-kind="all" aria-pressed="true">Все</button>
          <button type="button" data-kind="group" aria-pressed="false">Группы</button>
          <button type="button" data-kind="private" aria-pressed="false">Личные</button>
          <button type="button" data-kind="channel" aria-pressed="false">Каналы</button>
        </div>
      </div>
      <label class="control">
        <span class="controlLabel">Статус бота</span>
        <select id="statusFilter">
          <option value="all">Любой</option>
          <option value="active">Активен</option>
          <option value="inactive">Удалён или заблокирован</option>
          <option value="unknown">Неизвестен</option>
        </select>
      </label>
      <label class="control">
        <span class="controlLabel">Сортировка</span>
        <select id="sortOrder">
          <option value="activity">Сначала активные за 7 дней</option>
          <option value="recent">Недавно писали</option>
          <option value="installed">Недавно добавлены</option>
          <option value="title">По названию</option>
        </select>
      </label>
    </div>
    <div class="tableScroll">
      <table aria-label="Установки бота">
        <thead><tr>
          <th scope="col">Чат</th>
          <th scope="col">Активность за 7 дней</th>
          <th scope="col">Достижения</th>
          <th scope="col">Бот в чате</th>
          <th scope="col">Последнее сообщение</th>
          <th scope="col">Источник /start</th>
        </tr></thead>
        <tbody id="installationRows">
          <tr><td colspan="6" class="emptyRow">Загрузка установок…</td></tr>
        </tbody>
      </table>
    </div>
    <p class="muted" id="startSourceSummary"></p>
    <p class="footnote">Статусы бота фиксируются по событиям Telegram. Для старых чатов без событий статус проверяется через Telegram при загрузке (кэш 5 минут), а дата добавления остаётся неизвестной. «direct» — /start без метки.</p>
  </section>

  <details class="panel telemetry" id="selfHostedPanel" hidden>
    <summary>Анонимная телеметрия <span class="telemetryHint">— нажмите, чтобы раскрыть</span></summary>
    <p id="selfHostedSummary" aria-live="polite"></p>
    <p class="muted">Считаются анонимные ID с активностью чатов за 7 дней или сигналами в разные дни. Разовые сигналы без активности скрыты, поскольку среди них есть тестовые. По этим данным нельзя установить число реальных пользователей. Показаны до 200 ID, даты в UTC.</p>
    <div class="tableScroll"><table aria-label="Анонимная телеметрия">
      <thead><tr><th scope="col">Анонимный ID</th><th scope="col">Первый сигнал</th><th scope="col">Последний сигнал</th><th scope="col">Дней с сигналами</th><th scope="col">Чатов за 7 дней</th><th scope="col">Групп за 7 дней</th></tr></thead>
      <tbody id="selfHostedRows"></tbody>
    </table></div>
  </details>
</main><script>
  (function () {
    'use strict';

    const state = { rows: [], query: '', kind: 'all', status: 'all', sort: 'activity' };
    const numberFormat = new Intl.NumberFormat('ru-RU');
    const pluralRules = new Intl.PluralRules('ru-RU');
    const typeLabels = { private: 'Личный чат', group: 'Группа', supergroup: 'Супергруппа', channel: 'Канал' };
    const statusLabels = { creator: 'Владелец', administrator: 'Администратор', member: 'Участник',
      restricted: 'Ограничен', left: 'Удалён / вышел', kicked: 'Заблокирован' };

    function el(tag, className, text) {
      const node = document.createElement(tag);
      if (className) node.className = className;
      if (text !== undefined) node.textContent = text;
      return node;
    }

    function plural(n, one, few, many) {
      const rule = pluralRules.select(n);
      return rule === 'one' ? one : rule === 'few' ? few : many;
    }

    function formatNumber(value) {
      return numberFormat.format(Math.max(0, Number(value) || 0));
    }

    function messageSummary(value) {
      const n = Math.max(0, Number(value) || 0);
      return formatNumber(n) + ' ' + plural(n, 'сообщение', 'сообщения', 'сообщений');
    }

    function participantSummary(value) {
      const n = Math.max(0, Number(value) || 0);
      return formatNumber(n) + ' ' + plural(n, 'участник', 'участника', 'участников');
    }

    function validDate(ts) {
      const value = Number(ts);
      if (!Number.isFinite(value) || value <= 0) return null;
      const date = new Date(value * 1000);
      return Number.isNaN(date.getTime()) ? null : date;
    }

    function formatDateTime(ts) {
      const date = validDate(ts);
      if (!date) return 'неизвестно';
      return date.toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', year: 'numeric',
        hour: '2-digit', minute: '2-digit' });
    }

    function relativeTime(ts) {
      const date = validDate(ts);
      if (!date) return '';
      const seconds = Math.max(0, Math.round((Date.now() - date.getTime()) / 1000));
      if (seconds < 60) return 'только что';
      const minutes = Math.floor(seconds / 60);
      if (minutes < 60) return minutes + ' мин назад';
      const hours = Math.floor(minutes / 60);
      if (hours < 24) return hours + ' ч назад';
      const days = Math.floor(hours / 24);
      if (days < 31) return days + ' дн назад';
      const months = Math.floor(days / 30);
      if (months < 12) return months + ' мес назад';
      return Math.floor(days / 365) + ' г назад';
    }

    function chatKind(row) {
      if (row.chatId >= 0) return 'private';
      if (row.type === 'channel') return 'channel';
      return 'group';
    }

    function createSparkline(values) {
      const chart = el('div', 'spark');
      const numbers = (Array.isArray(values) ? values : []).map(value => Math.max(0, Number(value) || 0));
      const max = Math.max(1, ...numbers);
      chart.setAttribute('role', 'img');
      chart.setAttribute('aria-label', 'Сообщения по дням за 14 дней, от старых к новым: ' + numbers.join(', '));
      numbers.forEach((value, index) => {
        const bar = el('span', 'sparkBar' + (value ? '' : ' empty'));
        bar.style.height = (value ? Math.max(3, Math.round(28 * value / max)) : 1) + 'px';
        const daysAgo = numbers.length - 1 - index;
        bar.title = (daysAgo === 0 ? 'Сегодня' : daysAgo + ' дн. назад') + ': ' + messageSummary(value);
        bar.setAttribute('aria-hidden', 'true');
        chart.append(bar);
      });
      return chart;
    }

    function chatCell(row) {
      const td = el('td');
      td.dataset.label = 'Чат';
      const username = typeof row.username === 'string' ? row.username.trim() : '';
      const publicChat = chatKind(row) !== 'private' && /^[A-Za-z0-9_]{1,64}$/.test(username);
      const title = el(publicChat ? 'a' : 'strong');
      title.textContent = row.title || 'Без названия';
      if (publicChat) {
        title.href = 'https://t.me/' + encodeURIComponent(username);
        title.target = '_blank';
        title.rel = 'noopener noreferrer';
        title.title = 'Открыть в Telegram';
        title.setAttribute('aria-label', (row.title || username) + ' — открыть в Telegram (новая вкладка)');
      }
      const titleLine = el('div', 'chatTitle');
      titleLine.append(title);
      td.append(titleLine);

      const sub = el('div', 'chatSub');
      const kind = chatKind(row);
      sub.append(el('span', 'typeBadge', typeLabels[row.type] || (kind === 'private' ? 'Личный чат' : 'Тип неизвестен')));
      if (username) sub.append(el('span', '', '@' + username));
      sub.append(el('code', 'chatId', 'ID ' + row.chatId));
      const copy = el('button', 'copyButton', 'копировать');
      copy.type = 'button';
      copy.setAttribute('aria-label', 'Скопировать ID чата ' + (row.title || row.chatId));
      copy.addEventListener('click', async () => {
        try {
          await navigator.clipboard.writeText(String(row.chatId));
          copy.textContent = 'скопировано';
        } catch (_error) {
          copy.textContent = 'не удалось';
        }
        window.setTimeout(() => { copy.textContent = 'копировать'; }, 1500);
      });
      sub.append(copy);
      td.append(sub);
      return td;
    }

    function activityCell(row) {
      const td = el('td');
      td.dataset.label = 'Активность за 7 дней';
      const kind = chatKind(row);
      if (kind === 'private') {
        td.append(el('span', 'mutedText', 'Не показывается'));
        td.append(el('div', 'cellSub', 'Личные диалоги в обзор не входят'));
        return td;
      }
      if (kind === 'channel') {
        td.append(el('span', 'mutedText', '—'));
        return td;
      }
      const activity = row.activity;
      if (!activity || !Array.isArray(activity.chart)) {
        td.append(el('span', 'mutedText', 'Нет данных за 30 дней'));
        td.append(el('div', 'cellSub', 'статистика не собиралась или сообщений не было'));
        return td;
      }
      td.append(el('div', 'activityTop', messageSummary(activity.messages7d)));
      td.append(el('div', 'activityWriters', 'Писали: ' + participantSummary(activity.writers7d)));
      td.append(createSparkline(activity.chart));
      td.append(el('div', 'cellSub', 'За 30 дней: ' + messageSummary(activity.messages30d) + ' · ' +
        participantSummary(activity.writers30d)));
      return td;
    }

    function achievementsCell(row) {
      const td = el('td');
      td.dataset.label = 'Достижения';
      if (row.achievementsEnabled === true) {
        td.append(el('span', 'badge ok', 'Включены'));
        return td;
      }
      if (row.achievementsEnabled !== false) {
        td.append(el('span', 'mutedText', '—'));
        return td;
      }
      const button = el('button', 'button buttonSmall', 'Включить');
      button.type = 'button';
      button.setAttribute('aria-label', 'Включить достижения в чате «' + row.title + '»');
      const status = el('div', 'cellSub');
      status.setAttribute('role', 'status');
      td.append(button, status);
      button.addEventListener('click', async () => {
        button.disabled = true;
        status.textContent = 'Включаем…';
        try {
          const res = await fetch('/admin/api/installations/achievements?chatId=' +
            encodeURIComponent(row.chatId), { method: 'POST' });
          const body = await res.json();
          if (!res.ok || body.ok !== true) {
            status.textContent = res.status === 401 ? 'Войдите в админку ещё раз.'
              : body.error || 'Не удалось включить достижения. Попробуйте ещё раз.';
            return;
          }
          row.achievementsEnabled = true;
          button.hidden = true;
          status.textContent = 'Включены';
        } catch (_error) {
          status.textContent = 'Не удалось включить достижения. Попробуйте ещё раз.';
        } finally {
          button.disabled = false;
        }
      });
      return td;
    }

    function botStatusCell(row) {
      const td = el('td');
      td.dataset.label = 'Бот в чате';
      const membership = row.membership;
      if (!membership) {
        td.append(el('span', 'badge unknown', 'Неизвестно'));
        td.append(el('div', 'cellSub', 'Статус ещё не подтверждён'));
        return td;
      }
      const label = (statusLabels[membership.status] || membership.status) +
        (membership.active ? ' · активен' : ' · неактивен');
      td.append(el('span', 'badge ' + (membership.active ? 'ok' : 'bad'), label));
      if (chatKind(row) === 'group' && membership.active &&
          !['administrator', 'creator'].includes(membership.status)) {
        td.append(el('div', 'cellSub', 'Бот не администратор: проверка членства и доступность дашборда могут быть ограничены.'));
      }
      if (membership.source === 'live') {
        td.append(el('div', 'cellSub', 'Проверено: ' + formatDateTime(membership.checkedAt)));
        td.append(el('div', 'cellSub', 'Добавлен: неизвестно'));
        return td;
      }
      td.append(el('div', 'cellSub', 'Добавлен: ' +
        (membership.installedAt ? formatDateTime(membership.installedAt) : 'неизвестно')));
      td.append(el('div', 'cellSub', 'Статус изменён: ' + formatDateTime(membership.statusChangedAt)));
      return td;
    }

    function lastSeenCell(row) {
      const td = el('td');
      td.dataset.label = 'Последнее сообщение';
      if (!validDate(row.lastSeenAt)) {
        td.append(el('span', 'mutedText', 'Нет данных'));
        return td;
      }
      td.append(el('div', '', formatDateTime(row.lastSeenAt)));
      td.append(el('div', 'cellSub', relativeTime(row.lastSeenAt)));
      return td;
    }

    function sourceCell(row) {
      const td = el('td');
      td.dataset.label = 'Источник /start';
      const source = row.startSource;
      if (!source) {
        td.append(el('span', 'mutedText', '—'));
        return td;
      }
      const first = source.first || 'direct';
      const wrapper = el('div');
      wrapper.append(el('code', 'sourceCode', first));
      if (source.last && source.last !== first) {
        wrapper.append(document.createTextNode(' → '));
        wrapper.append(el('code', 'sourceCode', source.last));
      }
      const firstAt = validDate(source.firstAt);
      const lastAt = validDate(source.lastAt);
      if (firstAt || lastAt) {
        wrapper.title = (firstAt ? 'Первый: ' + formatDateTime(source.firstAt) : '') +
          (lastAt ? '; последний: ' + formatDateTime(source.lastAt) : '');
      }
      td.append(wrapper);
      return td;
    }

    function installationRow(row) {
      const tr = document.createElement('tr');
      tr.id = 'installation-' + row.chatId;
      tr.append(chatCell(row), activityCell(row), achievementsCell(row), botStatusCell(row),
        lastSeenCell(row), sourceCell(row));
      return tr;
    }

    function matchesFilters(row) {
      if (state.kind !== 'all' && chatKind(row) !== state.kind) return false;
      if (state.status === 'active' && row.membership?.active !== true) return false;
      if (state.status === 'inactive' && row.membership?.active !== false) return false;
      if (state.status === 'unknown' && row.membership) return false;
      const query = state.query.trim().toLowerCase().replace(/^@/, '');
      if (!query) return true;
      const haystack = ((row.title || '') + ' ' + (row.username || '') + ' ' + row.chatId).toLowerCase();
      return haystack.includes(query);
    }

    function sortRows(rows) {
      const sorted = rows.slice();
      const byTitle = (a, b) => String(a.title || '').localeCompare(String(b.title || ''), 'ru');
      if (state.sort === 'title') return sorted.sort(byTitle);
      if (state.sort === 'recent') {
        return sorted.sort((a, b) => (Number(b.lastSeenAt) || 0) - (Number(a.lastSeenAt) || 0) || byTitle(a, b));
      }
      if (state.sort === 'installed') {
        return sorted.sort((a, b) => (Number(b.membership?.installedAt) || 0) -
          (Number(a.membership?.installedAt) || 0) || (Number(b.lastSeenAt) || 0) -
          (Number(a.lastSeenAt) || 0) || byTitle(a, b));
      }
      return sorted.sort((a, b) => {
        const left = a.activity ? Number(a.activity.messages7d) || 0 : -1;
        const right = b.activity ? Number(b.activity.messages7d) || 0 : -1;
        return right - left || (Number(b.lastSeenAt) || 0) - (Number(a.lastSeenAt) || 0) || byTitle(a, b);
      });
    }

    function renderRows() {
      const tbody = document.getElementById('installationRows');
      const rows = sortRows(state.rows.filter(matchesFilters));
      const fragment = document.createDocumentFragment();
      for (const row of rows) fragment.append(installationRow(row));
      if (!rows.length) {
        const tr = document.createElement('tr');
        const td = el('td', 'emptyRow', state.rows.length
          ? 'По выбранным фильтрам ничего не найдено.' : 'Известных установок пока нет.');
        td.colSpan = 6;
        tr.append(td);
        fragment.append(tr);
      }
      tbody.replaceChildren(fragment);
      document.getElementById('installationsSummary').textContent = state.rows.length
        ? 'Показано: ' + rows.length + ' из ' + state.rows.length : '';
      const target = document.getElementById(location.hash.slice(1));
      if (target && target.parentElement === tbody) target.scrollIntoView({ block: 'center' });
    }

    function updateOverview() {
      const rows = state.rows;
      const groups = rows.filter(row => chatKind(row) === 'group');
      const active = groups.filter(row => row.activity && Number(row.activity.messages7d) > 0).length;
      document.getElementById('statTotal').textContent = formatNumber(rows.length);
      document.getElementById('statGroups').textContent = formatNumber(groups.length);
      document.getElementById('statActive7d').textContent = formatNumber(active);
      document.getElementById('statRemoved').textContent = formatNumber(
        rows.filter(row => row.membership && row.membership.active === false).length);
      document.getElementById('statUnknown').textContent = formatNumber(rows.filter(row => !row.membership).length);
    }

    function updateSourceSummary() {
      const counts = Object.create(null);
      for (const row of state.rows) {
        if (row.startSource) counts[row.startSource.first] = (counts[row.startSource.first] || 0) + 1;
      }
      const list = Object.entries(counts).sort((a, b) => b[1] - a[1]);
      document.getElementById('startSourceSummary').textContent = list.length
        ? 'Первый /start по источникам: ' + list.map(([name, count]) => name + ' — ' + count).join(', ')
        : '';
    }

    function renderSelfHosted(hosted) {
      const panel = document.getElementById('selfHostedPanel');
      panel.hidden = !hosted;
      if (!hosted) return;
      document.getElementById('selfHostedSummary').textContent =
        'Анонимных ID после фильтра: ' + hosted.total + ' · из них с сигналом за 7 дней: ' + hosted.active7d;
      const target = document.getElementById('selfHostedRows');
      const fragment = document.createDocumentFragment();
      for (const install of hosted.rows || []) {
        const tr = document.createElement('tr');
        const idCell = document.createElement('td');
        idCell.append(el('code', '', String(install.install_id)));
        tr.append(idCell);
        const values = [install.first_seen, install.last_seen, install.ping_days,
          install.active_chats_7d, install.active_groups_7d];
        for (const value of values) {
          const td = el('td', '', String(value));
          if (typeof value === 'number') td.classList.add('numeric');
          tr.append(td);
        }
        fragment.append(tr);
      }
      if (!(hosted.rows || []).length) {
        const tr = document.createElement('tr');
        const td = el('td', 'emptyRow', 'Пока нет сигналов, прошедших фильтр');
        td.colSpan = 6;
        tr.append(td);
        fragment.append(tr);
      }
      target.replaceChildren(fragment);
    }

    async function loadInstallations() {
      const button = document.getElementById('refreshInstallations');
      const summary = document.getElementById('installationsSummary');
      button.disabled = true;
      button.textContent = 'Обновляем…';
      summary.textContent = 'Загрузка установок…';
      try {
        const res = await fetch('/admin/api/installations', { headers: { Accept: 'application/json' } });
        if (res.status === 401) {
          summary.textContent = 'Сессия истекла. Войдите в админку заново.';
          return;
        }
        if (!res.ok) throw new Error('installations unavailable');
        const body = await res.json();
        state.rows = Array.isArray(body.installations) ? body.installations : [];
        renderSelfHosted(body.selfHosted);
        updateOverview();
        updateSourceSummary();
        renderRows();
      } catch (_error) {
        summary.textContent = 'Не удалось обновить установки. Попробуйте ещё раз.';
      } finally {
        button.disabled = false;
        button.textContent = 'Обновить данные';
      }
    }

    document.getElementById('refreshInstallations').addEventListener('click', loadInstallations);
    document.getElementById('chatSearch').addEventListener('input', (event) => {
      state.query = event.target.value;
      renderRows();
    });
    for (const button of document.querySelectorAll('#typeFilter button')) {
      button.addEventListener('click', () => {
        state.kind = button.dataset.kind;
        for (const other of document.querySelectorAll('#typeFilter button')) {
          other.setAttribute('aria-pressed', other === button ? 'true' : 'false');
        }
        renderRows();
      });
    }
    document.getElementById('statusFilter').addEventListener('change', (event) => {
      state.status = event.target.value;
      renderRows();
    });
    document.getElementById('sortOrder').addEventListener('change', (event) => {
      state.sort = event.target.value;
      renderRows();
    });

    loadInstallations();
  })();
</script></body></html>`;
}
