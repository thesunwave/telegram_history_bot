/**
 * Client script of the Wrapped stories page. Kept free of backticks and dollar-brace
 * so it can live in a raw template string; it builds every slide from /admin/api/wrapped.
 */
export const WRAPPED_SCRIPT = String.raw`
(function () {
  var LANG = document.documentElement.lang === 'en' ? 'en' : 'ru';
  var LOCALE = LANG === 'ru' ? 'ru-RU' : 'en-US';
  var INK = '#160F2A';
  var DURATION = 7000;
  var params = new URLSearchParams(location.search);
  var chatId = params.get('chatId') || '';
  var year = params.get('year') || '';

  function esc(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function n(value) { return Math.round(value || 0).toLocaleString(LOCALE); }
  function d1(value) { return (Math.round((value || 0) * 10) / 10).toLocaleString(LOCALE); }
  function pct(value) { return Math.round((value || 0) * 100) + '%'; }
  function plural(count, forms) {
    if (LANG === 'en') return Math.abs(count) === 1 ? forms[0] : forms[1];
    var a = Math.abs(Math.round(count)) % 100, b = a % 10;
    if (a > 10 && a < 20) return forms[2];
    if (b > 1 && b < 5) return forms[1];
    if (b === 1) return forms[0];
    return forms[2];
  }
  function nf(count, forms) { return n(count) + ' ' + plural(count, forms); }
  function date(day, withYear) {
    var opts = { day: 'numeric', month: 'long', timeZone: 'UTC' };
    if (withYear) opts.year = 'numeric';
    return new Date(day + 'T00:00:00Z').toLocaleDateString(LOCALE, opts);
  }
  function hh(hour) { return String(hour).padStart(2, '0') + ':00'; }
  function who(p) { return p && p.name ? p.name : T.someone; }

  var RU = {
    someone: 'Кто-то', loading: 'Считаем ваш год…', close: 'Закрыть',
    errorTitle: 'Не получилось', errorText: 'Wrapped пока не открылся. Попробуй ещё раз чуть позже.',
    retry: 'Повторить', emptyTitle: 'Тут было тихо', emptyText: 'В этом году в чате почти не писали. Wrapped появится, когда будет что вспомнить.',
    back: 'Вернуться в админку',
    msgs: ['сообщение', 'сообщения', 'сообщений'], words: ['слово', 'слова', 'слов'],
    days: ['день', 'дня', 'дней'], mins: ['минута', 'минуты', 'минут'], hours: ['час', 'часа', 'часов'],
    pages: ['страница', 'страницы', 'страниц'], eps: ['эпизод', 'эпизода', 'эпизодов'],
    years: ['год', 'года', 'лет'], circles: ['кружочек', 'кружочка', 'кружочков'],
    reposts: ['репост', 'репоста', 'репостов'], swears: ['матерное слово', 'матерных слова', 'матерных слов'],
    people: ['новое лицо', 'новых лица', 'новых лиц'],
    months: ['Я', 'Ф', 'М', 'А', 'М', 'И', 'И', 'А', 'С', 'О', 'Н', 'Д'],
    monthNames: ['январь', 'февраль', 'март', 'апрель', 'май', 'июнь', 'июль', 'август', 'сентябрь', 'октябрь', 'ноябрь', 'декабрь'],
    tap: 'Нажми, чтобы начать',
    coverText: 'Мы посчитали всё, что чат понаписал за год. А потом отдельно тебя. Читать будет неловко.',
    coverTextChat: 'Мы посчитали всё, что чат понаписал за год. Читать будет неловко.',
    range: function (a, b) { return a + ' — ' + b; },
    notReadyTitle: 'Ещё собираем', notReadyText: 'Wrapped для этого чата пока не готов. Мы собираем его раз в день, и только для чатов, где за год набралось достаточно сообщений.',
    youWrote: 'Весь чат за год написал', andWords: function (w) { return 'сообщений. И ' + w + '.'; },
    booksLabel: 'В переводе на книги',
    books: function (p) { return '<b>' + p + '.</b> Толстая книга, которую ни одно издательство не взяло бы.'; },
    lifeLabel: 'В переводе на жизнь',
    lifeDays: function (t) { return 'Если печатать без перерыва — <b>' + t + '</b>. Без сна, еды и работы. А, ну вы так и делали.'; },
    hotLabel: 'Самый жаркий день года',
    hotText: function (c, x) { return '<b>' + c + '</b> за сутки. ' + (x >= 2 ? 'В ' + d1(x) + ' раза больше обычного дня.' : 'Обычный день, только громче.'); },
    hotMonth: function (m, c) { return 'Самый громкий месяц — ' + m + ': ' + c + '.'; },
    hotJoke: 'Что там случилось? Через неделю мы всё забываем. А вы-то помните. И нам за вас стыдно.',
    alive: 'Чат оживает в', aliveText: 'Пока нормальные люди спят, вы обсуждаете всё подряд.',
    aliveDay: 'Самое людное время в чате. Начальство, отвернитесь.',
    owlLabel: 'Сова года',
    owl: function (c, f, t) { return '<b>' + c + '</b> с ' + f + ' до ' + t + '. Спать — для слабых. Работать, видимо, тоже.'; },
    flooderLabel: 'Флудер года',
    flooder: function (c, s) { return '<b>' + c + '.</b> ' + s + ' всех сообщений чата. Работа, видимо, подождёт до следующего года.'; },
    writerLabel: 'Писатель года', writer: function (w) { return '<b>' + w + '</b> на сообщение. Пишет так, будто платят за знаки. Никто не дочитал ни одного.'; },
    laconicLabel: 'Лаконик года', laconic: function (w) { return '<b>' + w + '</b> на сообщение. «ок». «да». «+». Хемингуэй бы прослезился.'; },
    voiceTalked: 'Весь чат наговорил', voiceText: function (m) { return 'голосовых. Это ' + m + ', которые кто-то честно слушал на 2×.'; },
    podcasterLabel: 'Подкастер-террорист года', podcaster: function (m, s) { return '<b>' + m + '</b> голосовых. ' + s + ' всего, что звучало в чате.'; },
    longestLabel: 'Самое длинное голосовое', longest: 'Это не голосовое. Это подкаст без подписчиков.',
    circlesYear: 'за год', circlesKing: 'Король кружочков',
    circlesJoke: function () { return 'Лицо короля кружочков вы в этом году видели чаще, чем своё.'; },
    swearLabel: 'Сапожник года',
    swear: function (c) { return '<b>' + c + '.</b> Это уже не лексикон, это диагноз. Мама плачет.'; },
    swearChat: function (t, k) { return 'Весь чат: <b>' + t + '</b>.' + (k ? ' Каждое ' + k + '-е слово тут — непечатное.' : ''); },
    swearWords: 'Слова года',
    protocol: function (title, y) { return 'ПРОТОКОЛ № ' + y + ' · ' + title.toUpperCase(); },
    villainLabel: 'Особо опасный года',
    villain: function (c, y, life) {
      return '<b>' + c + '</b>' + (life ? ', <b>пожизненное</b>' : (y ? ', в сумме <b>' + y + '</b>' : '')) + '. Следователь уже здоровается по имени.';
    },
    guilty: 'ВИНОВЕН', articleLabel: 'Статья года',
    article: function (a, t, c) { return '<b>Ст. ' + a + ' УК РФ' + (t ? ', «' + t + '»' : '') + '.</b> ' + c + ' на весь чат.'; },
    repostsText: function (s) { return 'Чат на ' + s + ' состоит из чужого контента.'; },
    channelLabel: 'Главный поставщик', channel: function (c) { return c + ' из одного канала. Можно было просто подписаться.'; },
    postmanLabel: 'Почтальон года', postman: function (c) { return '<b>' + c + '.</b> Своих мыслей, видимо, не завезли.'; },
    loyalLabel: 'Ни дня без строчки', loyal: function (a, t) { return 'В чате <b>' + a + ' из ' + t + '</b>. Отпуск? Не слышали.'; },
    missingLabel: 'Пропал без вести', missing: function (d) { return 'Последнее сообщение — <b>' + d + '</b>. Мы скучаем. Нет.'; },
    newcomers: function (c) { return '<b>' + c + '</b> за год. Добро пожаловать, назад дороги нет.'; },
    youLabel: 'Твои сообщения',
    scopeChat: 'Весь чат', scopeMe: 'Только ты',
    partLabel: function (i) { return 'Часть ' + i + ' из 2'; },
    partChat: 'Весь<br>чат', partChatText: function (t) { return 'Сначала общее: что все участники «' + t + '» натворили вместе. Тут не только про тебя.'; },
    partMe: 'Теперь<br>ты', partMeText: 'Дальше только твоя статистика. У остальных своя.',
    summaryChat: 'Весь чат',
    youText: function (r, m) { return 'за год. Это <b>' + r + '-е место</b> из ' + m + '.'; },
    yourShare: 'Твоя доля чата',
    shareJoke: function (s) { return 'Без тебя в чате было бы на ' + s + ' тише. Не факт, что хуже.'; },
    yourWords: function (w, x, more) { return '<b>' + w + '</b>, по ' + x + ' на сообщение. ' + (more ? 'Чуть болтливее среднего по чату.' : 'Чуть скромнее среднего по чату.'); },
    rhythmLabel: 'Твой ритм', yourTime: 'Твоё время суток —',
    buckets: { night: 'ночь', morning: 'утро', noon: 'день', evening: 'вечер' },
    bucketText: function (s, f, t) { return s + ' твоих сообщений — с ' + f + ' до ' + t + '.'; },
    inChat: 'В чате', ofDays: function (t) { return 'из ' + t; }, streakLabel: 'Серия', streakText: 'подряд без пропусков',
    loudLabel: 'Твой самый громкий день', loud: function (c) { return '<b>' + c + '</b> за сутки. Что-то тебя тогда сильно задело.'; },
    dossierHead: 'ЛИЧНОЕ ДЕЛО · СОВЕРШЕННО СЕКРЕТНО', dossier: 'Твоё<br>досье',
    dSwear: 'Мат', dSwearText: function (c, r) { return c ? plural(c, ['матерное слово', 'матерных слова', 'матерных слов']) + '. ' + r + '-е место в чате.' : 'Ни одного. Святой.'; },
    dCrime: 'Статьи УК РФ',
    dCrimeText: function (c, y, life) {
      if (!c) return 'Чист. Пока что.';
      return 'Столько раз бот нашёл статью в твоих сообщениях. ' + (life ? 'Если сложить сроки, выходит пожизненное.' : (y ? 'Если сложить сроки, выходит ' + y + '.' : 'Адвоката уже вызвали.'));
    },
    dVoice: 'Голосовые', voices: ['голосовое', 'голосовых', 'голосовых'],
    dVoiceText: function (c, m) { return c ? (m ? m + '. Кто-то это слушал.' : 'Меньше минуты. Коротко и по делу.') : 'Ни одного. Бережёшь уши чата.'; }, dCircles: 'Кружочки', dCirclesText: function (c) { return c ? plural(c, ['кружочек', 'кружочка', 'кружочков']) + '. Лицо примелькалось.' : 'Ни одного. Лицо под защитой.'; },
    dReposts: 'Репосты', dRepostsText: function (k) { return k ? 'Каждое ' + k + '-е твоё сообщение — пересланное.' : 'Ни одной пересылки. Только своё.'; },
    dArticle: 'Любимая статья',
    titleLabel: 'Твой титул года', runnerUp: 'Почётное второе место',
    summaryLabel: function (t) { return t + ' · итоги'; },
    sMessages: 'Сообщений', sFlooder: 'Флудер', sOwl: 'Сова', sSwear: 'Сапожник', sVoice: 'Голосовых', sHot: 'Жаркий день',
    sWriter: 'Писатель', sMembers: 'Участников', yourTitle: 'Твой титул',
    download: 'Скачать картинку для чата', again: 'Смотреть заново', saved: 'Картинка сохранена',
    titles: {
      night: ['Ночной философ', function (v) { return pct(v) + ' твоих сообщений — ночью. Пока все спят, ты пишешь.'; }],
      evening: ['Вечерний философ', function (v) { return pct(v) + ' твоих сообщений — вечером. Когда все уже устали, ты только начинаешь.'; }],
      morning: ['Жаворонок', function (v) { return pct(v) + ' твоих сообщений — утром. Кто-то должен будить этот чат.'; }],
      office: ['Офисный планктон', function (v) { return pct(v) + ' твоих сообщений — днём в будни. Начальник, если вы это читаете: это не он.'; }],
      flooder: ['Флудер', function (v) { return pct(v) + ' всего чата — это ты. Работа подождёт.'; }],
      veteran: ['Ветеран', function (v) { return 'В чате ' + pct(v) + ' дней года. Отпуск? Не слышали.'; }],
      marathon: ['Марафонец', function (v) { return nf(v, RU.days) + ' подряд без пропусков. Чат — это дом.'; }],
      prodigal: ['Блудный сын', function (v) { return 'Пропадал на ' + nf(v, RU.days) + ', а потом вернулся. Мы даже не заметили. Шутка. Заметили.'; }],
      burst: ['Взрывной', function (v) { return pct(v) + ' твоих годовых сообщений — за один день. Что это было?'; }],
      shadow: ['Тень чата', function () { return 'Меньше 1% сообщений. Вроде есть, а вроде нет.'; }],
      writer: ['Писатель', function (v) { return d1(v) + ' слова на сообщение. Пишешь романами, читают по диагонали.'; }],
      laconic: ['Лаконик', function (v) { return d1(v) + ' слова на сообщение. «ок». «+». Хемингуэй бы прослезился.'; }],
      podcaster: ['Подкастер', function (v) { return pct(v) + ' всех голосовых чата — твои. Это уже не голосовые, это шоу.'; }],
      circles: ['Звезда кружочков', function (v) { return pct(v) + ' всех кружочков чата — твои. Лицо примелькалось.'; }],
      postman: ['Почтальон', function (v) { return 'Каждое ' + Math.max(1, Math.round(1 / v)) + '-е твоё сообщение — чужой репост.'; }],
      shoemaker: ['Сапожник-любитель', function (v) { return 'Мат в ' + d1(v) + ' раза чаще, чем в среднем по чату. Мама в курсе.'; }],
      intellectual: ['Последний интеллигент', function (v) { return nf(v, RU.words) + ' и ни одного матерного. Как ты вообще тут выжил?'; }],
      recidivist: ['Рецидивист', function (v) { return nf(v, RU.eps) + ' по УК. Следователь уже здоровается по имени.'; }],
      lawful: ['Законопослушный гражданин', function (v) { return 'В чате ' + nf(v, RU.eps) + ' по УК, а у тебя ни одного. Подозрительно.'; }],
      soul: ['Душа компании', function () { return 'Ни в чём не перебарщиваешь. Чат держится на таких, как ты.'; }]
    }
  };

  var EN = {
    someone: 'Someone', loading: 'Counting your year…', close: 'Close',
    errorTitle: 'Something broke', errorText: 'Wrapped did not open. Try again a bit later.',
    retry: 'Try again', emptyTitle: 'Pretty quiet here', emptyText: 'Hardly anyone wrote this year. Wrapped shows up once there is something to remember.',
    back: 'Back to the dashboard',
    msgs: ['message', 'messages'], words: ['word', 'words'], days: ['day', 'days'], mins: ['minute', 'minutes'],
    hours: ['hour', 'hours'], pages: ['page', 'pages'], eps: ['offence', 'offences'], years: ['year', 'years'],
    circles: ['video note', 'video notes'], reposts: ['forward', 'forwards'], swears: ['swear word', 'swear words'],
    people: ['new face', 'new faces'],
    months: ['J', 'F', 'M', 'A', 'M', 'J', 'J', 'A', 'S', 'O', 'N', 'D'],
    monthNames: ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'],
    tap: 'Tap to start',
    coverText: 'We counted everything this chat wrote this year, and then you on your own. This will be awkward.',
    coverTextChat: 'We counted everything this chat wrote this year. This will be awkward.',
    range: function (a, b) { return a + ' — ' + b; },
    notReadyTitle: 'Still cooking', notReadyText: 'Wrapped for this chat is not ready yet. We build it once a day, and only for chats with enough messages this year.',
    youWrote: 'Together, the chat wrote', andWords: function (w) { return 'messages. And ' + w + '.'; },
    booksLabel: 'In books', books: function (p) { return '<b>' + p + '.</b> A fat book no publisher would ever touch.'; },
    lifeLabel: 'In real life', lifeDays: function (t) { return 'Typing non-stop, that is <b>' + t + '</b>. No sleep, no food, no work. Oh wait, you did exactly that.'; },
    hotLabel: 'Hottest day of the year',
    hotText: function (c, x) { return '<b>' + c + '</b> in a day. ' + (x >= 2 ? d1(x) + '× a normal day.' : 'A normal day, just louder.'); },
    hotMonth: function (m, c) { return 'Loudest month: ' + m + ', ' + c + '.'; },
    hotJoke: 'What happened? We forget everything after a week. You remember though. And we are embarrassed for you.',
    alive: 'The chat wakes up at', aliveText: 'While normal people sleep, you discuss everything.',
    aliveDay: 'Rush hour in the chat. Bosses, look away.',
    owlLabel: 'Night owl of the year',
    owl: function (c, f, t) { return '<b>' + c + '</b> between ' + f + ' and ' + t + '. Sleep is for the weak. So is work, apparently.'; },
    flooderLabel: 'Spammer of the year',
    flooder: function (c, s) { return '<b>' + c + '.</b> ' + s + ' of the whole chat. Work can wait until next year.'; },
    writerLabel: 'Novelist of the year', writer: function (w) { return '<b>' + w + '</b> per message. Writes like it pays per letter. Nobody finished a single one.'; },
    laconicLabel: 'Minimalist of the year', laconic: function (w) { return '<b>' + w + '</b> per message. "ok". "yes". "+". Hemingway would cry.'; },
    voiceTalked: 'The whole chat talked for', voiceText: function (m) { return 'of voice messages. ' + m + ' that someone dutifully played at 2×.'; },
    podcasterLabel: 'Podcast menace of the year', podcaster: function (m, s) { return '<b>' + m + '</b> of voice. ' + s + ' of everything said out loud.'; },
    longestLabel: 'Longest voice message', longest: 'That is not a voice message. That is a podcast with zero subscribers.',
    circlesYear: 'this year', circlesKing: 'Video note royalty',
    circlesJoke: function (name) { return 'You saw ' + name + '’s face more often than your own.'; },
    swearLabel: 'Potty mouth of the year',
    swear: function (c) { return '<b>' + c + '.</b> That is not vocabulary, that is a diagnosis.'; },
    swearChat: function (t, k) { return 'Whole chat: <b>' + t + '</b>.' + (k ? ' One in every ' + k + ' words is unprintable.' : ''); },
    swearWords: 'Words of the year',
    protocol: function (title, y) { return 'CASE FILE № ' + y + ' · ' + title.toUpperCase(); },
    villainLabel: 'Most wanted of the year',
    villain: function (c, y, life) { return '<b>' + c + '</b>' + (life ? ', <b>a life sentence</b>' : (y ? ', <b>' + y + '</b> in total' : '')) + '. The investigator knows them by name.'; },
    guilty: 'GUILTY', articleLabel: 'Article of the year',
    article: function (a, t, c) { return '<b>Art. ' + a + ' of the Russian Criminal Code' + (t ? ', "' + t + '"' : '') + '.</b> ' + c + ' across the chat.'; },
    repostsText: function (s) { return s + ' of the chat is other people’s content.'; },
    channelLabel: 'Main supplier', channel: function (c) { return c + ' from one channel. You could have just subscribed.'; },
    postmanLabel: 'Postman of the year', postman: function (c) { return '<b>' + c + '.</b> Own thoughts not included.'; },
    loyalLabel: 'Never missed a day', loyal: function (a, t) { return 'Here <b>' + a + ' out of ' + t + '</b>. Holidays? Never heard of them.'; },
    missingLabel: 'Missing in action', missing: function (d) { return 'Last message: <b>' + d + '</b>. We miss them. Not.'; },
    newcomers: function (c) { return '<b>' + c + '</b> this year. Welcome, there is no way back.'; },
    youLabel: 'Your messages',
    scopeChat: 'Whole chat', scopeMe: 'Just you',
    partLabel: function (i) { return 'Part ' + i + ' of 2'; },
    partChat: 'The whole<br>chat', partChatText: function (t) { return 'First, the group: what everyone in "' + t + '" did together. Not only about you.'; },
    partMe: 'Now,<br>you', partMeText: 'From here on it is only your stats. Everyone else gets their own.',
    summaryChat: 'Whole chat',
    youText: function (r, m) { return 'this year. That is <b>#' + r + '</b> of ' + m + '.'; },
    yourShare: 'Your share of the chat',
    shareJoke: function (s) { return 'Without you the chat would be ' + s + ' quieter. Not necessarily worse.'; },
    yourWords: function (w, x, more) { return '<b>' + w + '</b>, ' + x + ' per message. ' + (more ? 'A bit chattier than the chat average.' : 'A bit quieter than the chat average.'); },
    rhythmLabel: 'Your rhythm', yourTime: 'Your time of day is',
    buckets: { night: 'night', morning: 'morning', noon: 'afternoon', evening: 'evening' },
    bucketText: function (s, f, t) { return s + ' of your messages land between ' + f + ' and ' + t + '.'; },
    inChat: 'In the chat', ofDays: function (t) { return 'out of ' + t; }, streakLabel: 'Streak', streakText: 'in a row',
    loudLabel: 'Your loudest day', loud: function (c) { return '<b>' + c + '</b> in one day. Something really got to you.'; },
    dossierHead: 'PERSONAL FILE · TOP SECRET', dossier: 'Your<br>file',
    dSwear: 'Swearing', dSwearText: function (c, r) { return c ? plural(c, ['swear word', 'swear words']) + '. #' + r + ' in the chat.' : 'None. A saint.'; },
    dCrime: 'Criminal code',
    dCrimeText: function (c, y, life) {
      if (!c) return 'Clean. For now.';
      return 'Times the bot found an article in your messages. ' + (life ? 'Add up the sentences and it is life.' : (y ? 'Add up the sentences and it is ' + y + '.' : 'Lawyer is on the way.'));
    },
    dVoice: 'Voice', voices: ['voice message', 'voice messages'],
    dVoiceText: function (c, m) { return c ? (m ? m + '. Someone listened to this.' : 'Under a minute. Short and sweet.') : 'Not one. Saving the chat’s ears.'; }, dCircles: 'Video notes', dCirclesText: function (c) { return c ? plural(c, ['video note', 'video notes']) + '. Familiar face.' : 'Not one. Face kept private.'; },
    dReposts: 'Forwards', dRepostsText: function (k) { return k ? 'One in ' + k + ' of your messages is a forward.' : 'No forwards. All your own.'; },
    dArticle: 'Favorite article',
    titleLabel: 'Your title of the year', runnerUp: 'Honorable runner-up',
    summaryLabel: function (t) { return t + ' · recap'; },
    sMessages: 'Messages', sFlooder: 'Spammer', sOwl: 'Night owl', sSwear: 'Potty mouth', sVoice: 'Voice', sHot: 'Hottest day',
    sWriter: 'Novelist', sMembers: 'Members', yourTitle: 'Your title',
    download: 'Download the picture', again: 'Watch again', saved: 'Picture saved',
    titles: {
      night: ['Night philosopher', function (v) { return pct(v) + ' of your messages are at night. Everyone sleeps, you type.'; }],
      evening: ['Evening philosopher', function (v) { return pct(v) + ' of your messages are in the evening. Everyone is tired, you are just starting.'; }],
      morning: ['Early bird', function (v) { return pct(v) + ' of your messages are in the morning. Someone has to wake this chat up.'; }],
      office: ['Office plankton', function (v) { return pct(v) + ' of your messages are on weekday afternoons. Boss, if you read this: it was not them.'; }],
      flooder: ['Spammer', function (v) { return pct(v) + ' of the whole chat is you. Work can wait.'; }],
      veteran: ['Veteran', function (v) { return 'Here on ' + pct(v) + ' of the days. Holidays? Never heard of them.'; }],
      marathon: ['Marathoner', function (v) { return nf(v, EN.days) + ' in a row. The chat is home.'; }],
      prodigal: ['Prodigal child', function (v) { return 'Vanished for ' + nf(v, EN.days) + ', then came back. We did not even notice. Kidding. We did.'; }],
      burst: ['Firecracker', function (v) { return pct(v) + ' of your yearly messages in a single day. What was that?'; }],
      shadow: ['Shadow of the chat', function () { return 'Under 1% of messages. Here, but not really.'; }],
      writer: ['Novelist', function (v) { return d1(v) + ' words per message. You write novels, people skim.'; }],
      laconic: ['Minimalist', function (v) { return d1(v) + ' words per message. "ok". "+". Hemingway would cry.'; }],
      podcaster: ['Podcaster', function (v) { return pct(v) + ' of all voice in the chat is yours. That is a show now.'; }],
      circles: ['Video note star', function (v) { return pct(v) + ' of all video notes are yours. Familiar face.'; }],
      postman: ['Postman', function (v) { return 'One in ' + Math.max(1, Math.round(1 / v)) + ' of your messages is a forward.'; }],
      shoemaker: ['Amateur potty mouth', function (v) { return 'You swear ' + d1(v) + '× more than the chat average.'; }],
      intellectual: ['Last intellectual', function (v) { return nf(v, EN.words) + ' and not one swear word. How did you survive here?'; }],
      recidivist: ['Repeat offender', function (v) { return nf(v, EN.eps) + ' under the criminal code. The investigator knows you by name.'; }],
      lawful: ['Law-abiding citizen', function (v) { return 'The chat has ' + nf(v, EN.eps) + ', you have none. Suspicious.'; }],
      soul: ['Life of the party', function () { return 'Nothing too much. Chats survive on people like you.'; }]
    }
  };
  var T = LANG === 'en' ? EN : RU;

  // ---- slide building blocks
  function big(text, size, color) {
    return '<div class="big" style="font-size:' + size + 'px' + (color ? ';color:' + color : '') + '">' + text + '</div>';
  }
  function p(html, size, weight) {
    return '<p style="font-size:' + (size || 17) + 'px' + (weight ? ';font-weight:' + weight : '') + '">' + html + '</p>';
  }
  function lab(text) { return '<div class="lab">' + esc(text) + '</div>'; }
  function card(inner, bg, fg) { return '<div class="card" style="background:' + bg + (fg ? ';color:' + fg : '') + '">' + inner + '</div>'; }
  function count(value, text) { return '<span data-count="' + Math.round(value) + '">' + esc(text) + '</span>'; }
  var spacer = '<div class="grow"></div>';
  function fit(name, max) {
    var len = String(name).split(/\s+/).reduce(function (m, w) { return Math.max(m, Array.from(w).length); }, 0);
    return Math.max(26, Math.min(max, Math.floor(max * 7 / Math.max(7, len))));
  }

  function slidesFor(data, chatTitle) {
    var s = [];
    var tot = data.totals;
    var LIME = '#C6F432', PINK = '#FF4FA3', VIOLET = '#A99BFF', RED = '#FF3B30', MINT = '#7CF5B8';

    s.push({ id: 'cover', bg: '#E8461F', fg: INK, html:
      '<div class="center">' + lab(T.range(date(data.firstDay && data.firstDay > data.from ? data.firstDay : data.from), date(data.to))) +
      '<div class="big cover" style="font-size:80px">WRAP<br>PED</div>' + big(String(data.year), 84, '#FFFFFF') +
      p(esc(data.me ? T.coverText : T.coverTextChat), 19, 600) + '</div>' +
      '<div class="row"><b>' + esc(T.tap) + '</b><span class="big" style="font-size:22px">→</span></div>' });

    // With a personal part, two divider slides make it plain which numbers are whose.
    if (data.me) {
      s.push({ id: 'part-chat', bg: '#FFFFFF', fg: INK, html:
        '<div class="center">' + lab(T.partLabel(1)) + big(T.partChat, 64) + p(esc(T.partChatText(chatTitle)), 19, 600) + '</div>' });
    }

    var pages = Math.max(1, Math.round(tot.words / 250));
    var hoursTyping = tot.words / 40 / 60;
    var life = hoursTyping >= 24 ? nf(Math.round(hoursTyping / 24), T.days) : nf(Math.max(1, Math.round(hoursTyping)), T.hours);
    s.push({ id: 'volume', bg: '#1E1B4B', fg: '#F4F1FF', html:
      '<div class="stack top">' + p(esc(T.youWrote), 20, 600) + big(count(tot.messages, n(tot.messages)), fit(n(tot.messages), 76), LIME) +
      p(esc(T.andWords(nf(tot.words, T.words))), 20, 600) + '</div>' + spacer +
      card(lab(T.booksLabel) + p(T.books(nf(pages, T.pages)), 16), '#2E2A6B') +
      card(lab(T.lifeLabel) + p(T.lifeDays(life), 16), '#2E2A6B') });

    if (data.hotDay) {
      var maxMonth = Math.max.apply(null, data.months.concat([1]));
      var bars = data.months.map(function (v, i) {
        var h = Math.max(3, Math.round(v / maxMonth * 100));
        var hot = data.hotMonth && data.hotMonth.month === i + 1;
        return '<div class="mcol"><div class="bar" style="height:' + h + '%;background:' + (hot ? INK : 'rgba(22,15,42,.22)') + '"></div><span>' + T.months[i] + '</span></div>';
      }).join('');
      s.push({ id: 'hot', bg: LIME, fg: INK, html:
        '<div class="stack top">' + lab(T.hotLabel) + big(esc(date(data.hotDay.day)), 60) +
        p(T.hotText(nf(data.hotDay.count, T.msgs), data.hotDay.times), 19) + '</div>' +
        '<div class="months">' + bars + '</div>' +
        (data.hotMonth ? p(esc(T.hotMonth(T.monthNames[data.hotMonth.month - 1], nf(data.hotMonth.count, T.msgs))), 15, 600) : '') +
        spacer + card(p(esc(T.hotJoke), 16, 600), INK, LIME) });
    }

    if (data.peakHour !== null) {
      var maxHour = Math.max.apply(null, data.hours.concat([1]));
      var hbars = data.hours.map(function (v, i) {
        return '<div class="bar" style="flex:1;height:' + Math.max(3, Math.round(v / maxHour * 100)) + '%;background:' + (i === data.peakHour ? VIOLET : 'rgba(169,155,255,.35)') + '"></div>';
      }).join('');
      var late = data.peakHour >= 21 || data.peakHour <= 4;
      s.push({ id: 'hours', bg: '#0E0B1F', fg: '#F4F1FF', html:
        '<div class="stack top">' + p(esc(T.alive), 20, 600) + big(hh(data.peakHour), 80, VIOLET) +
        p(esc(late ? T.aliveText : T.aliveDay), 18) + '</div>' +
        '<div class="hours">' + hbars + '</div><div class="row small"><span>00</span><span>06</span><span>12</span><span>18</span><span>23</span></div>' +
        spacer + (data.nightOwl ? card(lab(T.owlLabel) + big(esc(who(data.nightOwl)), fit(who(data.nightOwl), 34), VIOLET) +
          p(T.owl(nf(data.nightOwl.count, T.msgs), hh(data.nightOwl.from), hh(data.nightOwl.to)), 16), '#1E1940') : '') });
    }

    if (data.top.length) {
      var lead = data.top[0];
      var rows = data.top.map(function (u, i) {
        return '<div class="rank"><span class="big">' + (i + 1) + '</span><span class="name">' + esc(who(u)) + '</span><span>' + n(u.count) + '</span></div>';
      }).join('');
      s.push({ id: 'flooder', bg: PINK, fg: INK, html:
        '<div class="stack top">' + lab(T.flooderLabel) +
        '<div class="avatar" style="background:' + INK + ';color:' + PINK + '">' + esc(Array.from(who(lead))[0].toUpperCase()) + '</div>' +
        big(esc(who(lead)), fit(who(lead), 60)) + p(T.flooder(nf(lead.count, T.msgs), pct(data.flooderShare)), 18) + '</div>' +
        spacer + '<div class="card" style="background:rgba(22,15,42,.1)">' + rows + '</div>' });
    }

    if (data.writer || data.laconic) {
      var half = function (label, person, text) {
        return '<div class="half">' + lab(label) + big(esc(who(person)), fit(who(person), 52)) + p(text, 17) + '</div>';
      };
      s.push({ id: 'style', bg: '#F4EEDF', fg: INK, html:
        (data.writer ? half(T.writerLabel, data.writer, T.writer(d1(data.writer.wordsPerMessage) + ' ' + plural(data.writer.wordsPerMessage, T.words))) : '') +
        (data.writer && data.laconic ? '<div class="vs"><span></span><b class="big">VS</b><span></span></div>' : '') +
        (data.laconic ? half(T.laconicLabel, data.laconic, T.laconic(d1(data.laconic.wordsPerMessage) + ' ' + plural(data.laconic.wordsPerMessage, T.words))) : '') });
    }

    if (data.voice) {
      var vm = data.voice.minutes;
      var bigVoice = vm >= 120 ? nf(Math.round(vm / 60), T.hours) : nf(vm, T.mins);
      var len = data.voice.longest ? Math.floor(data.voice.longest.seconds / 60) + ':' + String(data.voice.longest.seconds % 60).padStart(2, '0') : '';
      s.push({ id: 'voice', bg: '#2D5BFF', fg: '#FFFFFF', html:
        '<div class="stack top">' + p(esc(T.voiceTalked), 20, 600) + big(esc(bigVoice).replace(' ', '<br>'), 72) +
        p(esc(T.voiceText(nf(vm, T.mins))), 18) + '</div>' + spacer +
        (data.voice.leader ? card(lab(T.podcasterLabel) + big(esc(who(data.voice.leader)), fit(who(data.voice.leader), 36)) +
          p(T.podcaster(nf(data.voice.leader.minutes, T.mins), pct(data.voice.leader.share)), 16), '#1B3FD1') : '') +
        (data.voice.longest ? card(lab(T.longestLabel) + big(len, 36) + p(esc(T.longest), 16), '#1B3FD1') : '') });
    }

    if (data.circles && data.circles.leader) {
      s.push({ id: 'circles', bg: '#FFC83D', fg: INK, html:
        '<div class="stack top">' + big(count(data.circles.count, n(data.circles.count)), 96) +
        p(esc(plural(data.circles.count, T.circles) + ' ' + T.circlesYear), 22, 800) + '</div>' +
        '<div class="grow center"><div class="ring">' + lab(T.circlesKing) +
        big(esc(who(data.circles.leader)), fit(who(data.circles.leader), 44)) + '<b>' + esc(nf(data.circles.leader.count, T.circles)) + '</b></div></div>' +
        p(esc(T.circlesJoke(who(data.circles.leader))), 18, 600) });
    }

    if (data.profanity && data.profanity.leader) {
      var wordRows = data.profanity.words.map(function (w) {
        return '<div class="wrow"><span class="big">' + esc(w.word) + '</span><span>' + n(w.count) + '</span></div>';
      }).join('');
      s.push({ id: 'swear', bg: '#111111', fg: '#FFFFFF', html:
        '<div class="stack top">' + lab(T.swearLabel) + big(esc(who(data.profanity.leader)), fit(who(data.profanity.leader), 60), RED) +
        p(T.swear(nf(data.profanity.leader.count, T.swears)), 18) + '</div>' +
        card(p(T.swearChat(n(data.profanity.total), data.profanity.everyNthWord), 16), '#1F1F1F') + spacer +
        (wordRows ? lab(T.swearWords) + '<div>' + wordRows + '</div>' : '') });
    }

    if (data.criminal && data.criminal.leader) {
      var c = data.criminal;
      s.push({ id: 'crime', bg: '#F2EFE6', fg: INK, html:
        '<div class="protocol">' + esc(T.protocol(chatTitle, data.year)) + '</div>' +
        '<div class="stack">' + lab(T.villainLabel) + big(esc(who(c.leader)), fit(who(c.leader), 58)) +
        p(T.villain(nf(c.leader.count, T.eps), c.leader.years ? nf(c.leader.years, T.years) : '', c.leader.life), 18) + '</div>' +
        '<div class="grow center"><div class="stamp big">' + esc(T.guilty) + '</div></div>' +
        (c.article ? card(lab(T.articleLabel) + p(T.article(esc(c.article.article), esc(c.article.title || ''), nf(c.article.count, T.eps)), 16), '#E4DFD1') : '') });
    }

    if (data.forwards) {
      var f = data.forwards;
      s.push({ id: 'forwards', bg: '#2DD4BF', fg: INK, html:
        '<div class="stack top">' + big(count(f.total, n(f.total)), 88) +
        p(esc(plural(f.total, T.reposts) + '. ' + T.repostsText(pct(f.share))), 19, 600) + '</div>' + spacer +
        (f.channel ? card(lab(T.channelLabel) + big(esc(f.channel.title), fit(f.channel.title, 26)) + p(esc(T.channel(nf(f.channel.count, T.reposts))), 16), 'rgba(22,15,42,.1)') : '') +
        (f.postman ? card(lab(T.postmanLabel) + big(esc(who(f.postman)), fit(who(f.postman), 30)) + p(T.postman(nf(f.postman.count, T.reposts)), 16), 'rgba(22,15,42,.1)') : '') });
    }

    if (data.loyal || data.missing) {
      s.push({ id: 'loyal', bg: '#6D28D9', fg: '#FFFFFF', html:
        (data.loyal ? '<div class="half">' + lab(T.loyalLabel) + big(esc(who(data.loyal)), fit(who(data.loyal), 48)) +
          p(T.loyal(nf(data.loyal.activeDays, T.days), n(data.totals.days)), 18) + '</div>' : '') +
        (data.loyal && data.missing ? '<div class="rule"></div>' : '') +
        (data.missing ? '<div class="half">' + lab(T.missingLabel) + big(esc(who(data.missing)), fit(who(data.missing), 48)) +
          p(T.missing(esc(date(data.missing.lastDay))), 18) + '</div>' : '') +
        (data.newcomers ? card(p(T.newcomers(nf(data.newcomers, T.people)), 16), '#5B21B6') : '') });
    }

    var me = data.me;
    if (me) {
      s.push({ id: 'part-me', scope: 'me', bg: INK, fg: MINT, html:
        '<div class="center">' + lab(T.partLabel(2)) + big(T.partMe, 72) + p(esc(T.partMeText), 19, 600) + '</div>' });
      var moreWords = me.wordsPerMessage >= me.chatWordsPerMessage;
      s.push({ id: 'you', bg: MINT, fg: INK, html:
        '<div class="stack top">' + lab(T.youLabel) + big(count(me.messages, n(me.messages)), fit(n(me.messages), 88)) +
        p(esc(plural(me.messages, T.msgs)) + ' ' + T.youText(me.rank, me.members), 20, 600) + '</div>' +
        '<div class="stack"><div class="row"><b>' + esc(T.yourShare) + '</b><b>' + pct(me.share) + '</b></div>' +
        '<div class="track"><div class="fill" style="width:' + Math.max(2, Math.round(me.share * 100)) + '%"></div></div></div>' +
        spacer + card(p(esc(T.shareJoke(pct(me.share))), 17, 600), INK, MINT) +
        card(p(T.yourWords(nf(me.words, T.words), d1(me.wordsPerMessage), moreWords), 16), 'rgba(22,15,42,.1)') });

      var rhythm = '<div class="grid2">' +
        card(lab(T.inChat) + big(n(me.activeDays), 34, MINT) + p(esc(T.ofDays(nf(data.totals.days, T.days))), 15), '#11513D') +
        card(lab(T.streakLabel) + big(esc(nf(me.streak, T.days)), 28, MINT) + p(esc(T.streakText), 15), '#11513D') + '</div>';
      s.push({ id: 'rhythm', bg: '#0B3D2E', fg: '#EFFFF6', html:
        '<div class="stack top">' + lab(T.rhythmLabel) +
        (me.bucket ? p(esc(T.yourTime), 20, 600) + big(esc(T.buckets[me.bucket.id]), 72, MINT) +
          p(esc(T.bucketText(pct(me.bucket.share), hh(me.bucket.from), hh(me.bucket.to))), 17) : '') + '</div>' +
        spacer + rhythm +
        (me.loudDay ? card(lab(T.loudLabel) + big(esc(date(me.loudDay.day)), 30, MINT) + p(T.loud(nf(me.loudDay.count, T.msgs)), 16), '#11513D') : '') });

      var cells = [];
      if (me.profanity) cells.push(card(lab(T.dSwear) + big(n(me.profanity.count), 30) + p(esc(T.dSwearText(me.profanity.count, me.profanity.rank)), 14), '#E4DFD1'));
      // The big number is the episode count, so it carries its unit; sentences go in the text.
      if (me.criminal) cells.push(card(lab(T.dCrime) + big(esc(nf(me.criminal.count, T.eps)), 24) +
        p(esc(T.dCrimeText(me.criminal.count, me.criminal.years ? nf(me.criminal.years, T.years) : '', me.criminal.life)), 14), '#E4DFD1'));
      // Snapshots built before voiceCount existed only know the minutes.
      var voices = me.voiceCount !== undefined ? me.voiceCount : (me.voiceMinutes ? null : 0);
      cells.push(card(lab(T.dVoice) + big(voices === null ? esc(nf(me.voiceMinutes, T.mins)) : n(voices), voices === null ? 26 : 30) +
        p(esc(voices === null ? T.dVoiceText(1, nf(me.voiceMinutes, T.mins)) :
          (voices ? plural(voices, T.voices) + '. ' : '') + T.dVoiceText(voices, me.voiceMinutes ? nf(me.voiceMinutes, T.mins) : '')), 14), '#E4DFD1'));
      cells.push(card(lab(T.dCircles) + big(n(me.circles), 30) + p(esc(T.dCirclesText(me.circles)), 14), '#E4DFD1'));
      cells.push(card(lab(T.dReposts) + big(n(me.forwards), 30) + p(esc(T.dRepostsText(me.forwards ? Math.max(1, Math.round((me.messages + me.forwards) / me.forwards)) : 0)), 14), '#E4DFD1'));
      if (me.criminal && me.criminal.article) cells.push(card(lab(T.dArticle) + big((LANG === 'ru' ? 'ст. ' : 'art. ') + esc(me.criminal.article), 24) +
        p(me.criminal.title ? '«' + esc(me.criminal.title) + '»' : '', 14), '#E4DFD1'));
      s.push({ id: 'dossier', bg: '#F2EFE6', fg: INK, html:
        '<div class="protocol">' + esc(T.dossierHead) + '</div>' + big(T.dossier, 52) +
        '<div class="grid2">' + cells.join('') + '</div>' + spacer });

      var title = T.titles[me.title.id] || T.titles.soul;
      var second = me.runnerUp ? T.titles[me.runnerUp.id] : null;
      s.push({ id: 'title', bg: '#E8461F', fg: INK, html:
        '<div class="center">' + lab(T.titleLabel) + big(esc(title[0]), fit(title[0], 48), '#FFFFFF') +
        p(esc(title[1](me.title.value)), 18, 600) + '</div>' +
        (second ? card(lab(T.runnerUp) + p('<b>' + esc(second[0]) + '.</b> ' + esc(second[1](me.runnerUp.value)), 15), 'rgba(22,15,42,.14)') : '') });
    }

    s.push(summarySlide(data, chatTitle));
    var personal = { 'part-me': 1, you: 1, rhythm: 1, dossier: 1, title: 1 };
    s.forEach(function (slide) {
      if (slide.id !== 'cover' && slide.id !== 'summary') slide.scope = personal[slide.id] ? 'me' : 'chat';
    });
    return s;
  }

  function summaryCells(data) {
    var cells = [[T.sMessages, n(data.totals.messages), '#C6F432']];
    if (data.top[0]) cells.push([T.sFlooder, who(data.top[0]), '#FF4FA3']);
    if (data.nightOwl) cells.push([T.sOwl, who(data.nightOwl), '#A99BFF']);
    if (data.profanity && data.profanity.leader) cells.push([T.sSwear, who(data.profanity.leader), '#FF3B30']);
    if (data.voice) cells.push([T.sVoice, data.voice.minutes >= 120 ? Math.round(data.voice.minutes / 60) + (LANG === 'ru' ? ' ч' : ' h') : data.voice.minutes + (LANG === 'ru' ? ' мин' : ' min'), '#7FA0FF']);
    if (data.hotDay) cells.push([T.sHot, data.hotDay.day.slice(8, 10) + '.' + data.hotDay.day.slice(5, 7), '#FFC83D']);
    if (cells.length < 6 && data.writer) cells.push([T.sWriter, who(data.writer), '#F4EEDF']);
    if (cells.length < 6) cells.push([T.sMembers, n(data.totals.members), '#7CF5B8']);
    return cells.slice(0, 6);
  }

  function summarySlide(data, chatTitle) {
    var grid = summaryCells(data).map(function (c) {
      return '<div class="scell"><span class="lab">' + esc(c[0]) + '</span><span class="big" style="font-size:' + fit(c[1], 24) + 'px;color:' + c[2] + '">' + esc(c[1]) + '</span></div>';
    }).join('');
    var me = data.me;
    var title = me ? (T.titles[me.title.id] || T.titles.soul)[0] : '';
    return { id: 'summary', bg: INK, fg: '#F4F1FF', final: true, html:
      '<div class="stack">' + lab(T.summaryLabel(chatTitle)) + big(LANG === 'ru' ? data.year + '<br>в одной<br>картинке' : data.year + '<br>in one<br>picture', 40, '#FF5A36') + '</div>' +
      (me ? lab(T.summaryChat) : '') + '<div class="grid2">' + grid + '</div>' +
      (me ? '<div class="mytitle"><span class="lab">' + esc(T.yourTitle) + '</span><span class="big">' + esc(title) + '</span></div>' : '') +
      spacer + '<div class="stack"><button type="button" class="btn primary" data-action="download">' + esc(T.download) + '</button>' +
      '<button type="button" class="btn ghost" data-action="again">' + esc(T.again) + '</button></div>' };
  }

  // ---- share picture
  function wrapText(ctx, text, maxWidth) {
    var words = String(text).split(' '), lines = [], line = '';
    words.forEach(function (w) {
      var test = line ? line + ' ' + w : w;
      if (ctx.measureText(test).width > maxWidth && line) { lines.push(line); line = w; } else { line = test; }
    });
    if (line) lines.push(line);
    return lines;
  }
  function fitFont(ctx, text, weight, family, size, maxWidth) {
    var s = size;
    do { ctx.font = weight + ' ' + s + 'px ' + family; s -= 2; } while (ctx.measureText(text).width > maxWidth && s > 12);
  }
  function roundRect(ctx, x, y, w, h, r) {
    ctx.beginPath(); ctx.moveTo(x + r, y); ctx.arcTo(x + w, y, x + w, y + h, r); ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r); ctx.arcTo(x, y, x + w, y, r); ctx.closePath(); ctx.fill();
  }
  function drawShare(data, chatTitle) {
    var W = 1080, H = 1920, canvas = document.createElement('canvas');
    canvas.width = W; canvas.height = H;
    var ctx = canvas.getContext('2d');
    var D = "'Unbounded', sans-serif", B = "'Manrope', sans-serif";
    ctx.fillStyle = INK; ctx.fillRect(0, 0, W, H);
    ctx.fillStyle = 'rgba(244,241,255,.75)'; ctx.font = '800 34px ' + B;
    ctx.fillText(String(T.summaryLabel(chatTitle)).toUpperCase().slice(0, 48), 90, 200);
    ctx.fillStyle = '#FF5A36';
    var heading = LANG === 'ru' ? [String(data.year), 'в одной', 'картинке'] : [String(data.year), 'in one', 'picture'];
    ctx.font = '900 132px ' + D;
    heading.forEach(function (line, i) { ctx.fillText(line, 84, 360 + i * 140); });
    var cells = summaryCells(data);
    if (data.me) {
      ctx.fillStyle = 'rgba(244,241,255,.75)'; ctx.font = '800 30px ' + B;
      ctx.fillText(String(T.summaryChat).toUpperCase(), 90, 735);
    }
    var gx = 90, gy = 760, cw = (W - 180 - 30) / 2, ch = 230;
    cells.forEach(function (c, i) {
      var x = gx + (i % 2) * (cw + 30), y = gy + Math.floor(i / 2) * (ch + 30);
      ctx.fillStyle = '#231B3D'; roundRect(ctx, x, y, cw, ch, 44);
      ctx.fillStyle = 'rgba(244,241,255,.7)'; ctx.font = '800 30px ' + B; ctx.fillText(String(c[0]).toUpperCase(), x + 44, y + 76);
      ctx.fillStyle = c[2]; fitFont(ctx, c[1], '900', D, 64, cw - 88); ctx.fillText(c[1], x + 44, y + 170, cw - 88);
    });
    var y = gy + Math.ceil(cells.length / 2) * (ch + 30) + 10;
    if (data.me) {
      var title = (T.titles[data.me.title.id] || T.titles.soul)[0];
      ctx.fillStyle = '#FF5A36'; roundRect(ctx, 90, y, W - 180, 200, 44);
      ctx.fillStyle = INK; ctx.font = '800 30px ' + B; ctx.fillText(String(T.yourTitle).toUpperCase(), 134, y + 74);
      fitFont(ctx, title, '900', D, 60, W - 268); ctx.fillText(title, 134, y + 156, W - 268);
    }
    ctx.fillStyle = 'rgba(244,241,255,.6)'; ctx.font = '600 30px ' + B;
    ctx.fillText('Wrapped ' + data.year, 90, H - 110);
    return canvas;
  }
  // The picture is drawn when the summary slide opens, so the tap can share it at once:
  // a share started after awaiting fonts and toBlob would lose the tap's user activation.
  var prepared = null;
  function prepareShare(data, chatTitle) {
    if (prepared) return prepared;
    var ready = document.fonts && document.fonts.load
      ? Promise.all([document.fonts.load("900 64px 'Unbounded'"), document.fonts.load("800 30px 'Manrope'")]).catch(function () {})
      : Promise.resolve();
    prepared = { file: null };
    prepared.promise = ready.then(function () {
      return new Promise(function (resolve) {
        drawShare(data, chatTitle).toBlob(function (blob) {
          if (blob) prepared.file = new File([blob], 'wrapped-' + data.year + '.png', { type: 'image/png' });
          resolve(prepared.file);
        }, 'image/png');
      });
    });
    return prepared;
  }
  function saveFile(file, button) {
    var a = document.createElement('a');
    a.href = URL.createObjectURL(file); a.download = file.name;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(function () { URL.revokeObjectURL(a.href); }, 2000);
    if (button) { button.textContent = T.saved; }
  }
  function download(data, chatTitle, button) {
    var job = prepareShare(data, chatTitle);
    var file = job.file;
    if (file && navigator.canShare && navigator.canShare({ files: [file] }) && /Mobi|Android|iPhone/i.test(navigator.userAgent)) {
      navigator.share({ files: [file] }).catch(function (error) {
        // A dismissed sheet is a choice; anything else falls back to a plain download.
        if (!error || error.name !== 'AbortError') saveFile(file, button);
      });
      return;
    }
    if (file) { saveFile(file, button); return; }
    job.promise.then(function (ready) { if (ready) saveFile(ready, button); });
  }

  // ---- player
  var stage = document.getElementById('stage');
  var prev = document.getElementById('prev');
  var next = document.getElementById('next');

  // Measure unbroken words with the loaded font. Character counts miss wide digits and Cyrillic.
  function fitHeadings(body) {
    var headings = body.querySelectorAll('div.big, .scell .big');
    body.classList.add('measuring');
    headings.forEach(function (el) {
      if (el.dataset.size === undefined) el.dataset.size = el.style.fontSize;
      el.style.fontSize = el.dataset.size;
      var counter = el.querySelector('[data-count]');
      var current = counter && counter.textContent;
      if (counter) counter.textContent = n(Number(counter.dataset.count)).replace(/[0-9]/g, '8');
      var style = getComputedStyle(el);
      var padding = parseFloat(style.paddingLeft) + parseFloat(style.paddingRight);
      var width = el.clientWidth - padding;
      var needed = el.scrollWidth - padding;
      if (width > 0 && needed > width) {
        var size = Math.floor(parseFloat(style.fontSize) * (width - 2) / needed);
        el.style.fontSize = Math.max(14, size) + 'px';
      }
      if (counter) counter.textContent = current;
    });
    body.classList.remove('measuring');
  }

  function fitContent() {
    var body = stage.querySelector('.body');
    if (!body) return;
    // Layout offsets ignore the temporary translation during the entrance animation.
    var last = body.lastElementChild;
    function overflow() { return last.offsetTop + last.offsetHeight > body.clientHeight + 1; }
    body.style.zoom = '';
    body.classList.remove('compact');
    fitHeadings(body);
    if (!overflow()) return;
    body.classList.add('compact');
    for (var percent = 95; percent >= 50 && overflow(); percent -= 5) {
      body.style.zoom = percent + '%';
    }
  }

  function fitStage() {
    document.documentElement.style.setProperty('--stage-zoom', String(Math.min(1, Math.max(.3, (window.innerHeight - 24) / 844))));
    fitContent();
  }
  fitStage();
  window.addEventListener('resize', fitStage);
  if (window.ResizeObserver) new ResizeObserver(fitContent).observe(stage);
  if (document.fonts && document.fonts.addEventListener) {
    document.fonts.addEventListener('loadingdone', fitContent);
  }
  var story = { slides: [], index: 0, started: 0, elapsed: 0, paused: false, timer: null };

  var receipt = '', seen = new Set(), viewTimer = null;
  var source = params.get('utm_source') === 'telegram' && params.get('utm_medium') === 'bot' &&
    params.get('utm_campaign') === 'wrapped_' + year ? 'telegram' : params.get('via');
  if (['telegram', 'banner', 'sidebar'].indexOf(source) < 0) source = 'direct';

  function track(event) {
    if (!receipt || !story.year) return;
    var query = new URLSearchParams({ chatId: chatId, year: story.year, source: source, event: event });
    fetch('/admin/api/wrapped/event?' + query, {
      method: 'POST', headers: { 'X-Wrapped': receipt }, keepalive: true
    }).catch(function () { /* Analytics must never interrupt playback. */ });
  }

  function measureView() {
    clearTimeout(viewTimer);
    var slide = story.slides[story.index];
    if (!slide || document.hidden) return;
    viewTimer = setTimeout(function () {
      if (document.hidden || slide !== story.slides[story.index]) return;
      track(slide.id);
      if (seen.has(slide.id)) return;
      seen.add(slide.id);
      if (seen.size === story.slides.length) track('complete');
    }, 1000);
  }

  function navigate(delta) {
    if (story.index + delta < 0 || story.index + delta >= story.slides.length) return;
    track(delta > 0 ? 'next' : 'back');
    go(story.index + delta);
  }

  function renderSlide() {
    var slide = story.slides[story.index];
    var bars = story.slides.map(function (_s, i) {
      return '<span class="seg"><i style="background:' + slide.fg + ';width:' + (i < story.index ? 100 : 0) + '%"' + (i === story.index ? ' id="active"' : '') + '></i></span>';
    }).join('');
    stage.style.background = slide.bg;
    stage.style.color = slide.fg;
    stage.innerHTML = '<div class="bars" style="--track:' + slide.fg + '">' + bars + '</div>' +
      '<div class="head">' + (slide.scope ? '<b class="scope scope-' + slide.scope + '"' +
        (slide.scope === 'me' ? ' style="background:' + slide.fg + ';color:' + slide.bg + ';border-color:' + slide.fg + '"' : '') + '>' +
        esc(slide.scope === 'me' ? T.scopeMe : T.scopeChat) + '</b>' : '') +
      '<span>' + esc(story.title) + ' · Wrapped ' + story.year + '</span>' +
      '<a class="close" href="/admin" aria-label="' + esc(T.close) + '" style="color:' + slide.fg + '">' +
      '<svg aria-hidden="true" width="22" height="22" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2.25" stroke-linecap="round">' +
      '<path d="M5 5L19 19M19 5L5 19"/></svg></a></div>' +
      '<div class="body enter">' + slide.html + '</div>';
    prev.disabled = story.index === 0;
    next.disabled = story.index === story.slides.length - 1;
    fitContent();
    if (document.fonts && document.fonts.ready && document.fonts.status === 'loading') document.fonts.ready.then(fitContent);
    measureView();
    announce(slide);
    animateCounts();
    story.started = performance.now();
    story.elapsed = 0;
    if (slide.final) {
      prepareShare(story.data, story.title);
      stage.querySelector('[data-action=download]').addEventListener('click', function (e) { e.stopPropagation(); track('share_click'); download(story.data, story.title, e.currentTarget); });
      stage.querySelector('[data-action=again]').addEventListener('click', function (e) { e.stopPropagation(); track('again'); seen.clear(); go(0); });
    }
  }
  // Screen readers hear one stable line per slide, with final numbers instead of the count-up.
  function announce() {
    var live = document.getElementById('announce');
    if (!live) return;
    var body = stage.querySelector('.body').cloneNode(true);
    body.querySelectorAll('[data-count]').forEach(function (el) { el.textContent = n(Number(el.getAttribute('data-count')) || 0); });
    body.querySelectorAll('*').forEach(function (el) { el.append(' '); });
    live.textContent = (story.index + 1) + ' / ' + story.slides.length + '. ' + body.textContent.replace(/\s+/g, ' ').trim();
  }
  function animateCounts() {
    stage.querySelectorAll('[data-count]').forEach(function (el) {
      var target = Number(el.getAttribute('data-count')) || 0, t0 = performance.now();
      function step(now) {
        var k = Math.min(1, (now - t0) / 900), eased = 1 - Math.pow(1 - k, 3);
        el.textContent = n(target * eased);
        if (k < 1) requestAnimationFrame(step);
      }
      requestAnimationFrame(step);
    });
  }
  function go(index) {
    story.index = Math.max(0, Math.min(story.slides.length - 1, index));
    renderSlide();
  }
  function tick(now) {
    var slide = story.slides[story.index];
    if (slide && !story.paused && !slide.final) {
      var progress = (story.elapsed + (now - story.started)) / DURATION;
      var bar = document.getElementById('active');
      if (bar) bar.style.width = Math.min(100, progress * 100) + '%';
      if (progress >= 1) go(story.index + 1);
    }
    requestAnimationFrame(tick);
  }
  function pause() { if (!story.paused) { story.paused = true; story.elapsed += performance.now() - story.started; } }
  function resume() { if (story.paused) { story.paused = false; story.started = performance.now(); } }

  function bindControls() {
    prev.addEventListener('click', function () { navigate(-1); });
    next.addEventListener('click', function () { navigate(1); });
    stage.addEventListener('click', function (e) {
      if (e.target.closest('.close')) track('close');
    });
    var downAt = 0;
    stage.addEventListener('pointerdown', function (e) {
      if (e.target.closest('button, a')) return;
      downAt = performance.now(); pause();
    });
    stage.addEventListener('pointerup', function (e) {
      if (e.target.closest('button, a')) return;
      var held = performance.now() - downAt > 350;
      resume();
      if (held) return;
      var rect = stage.getBoundingClientRect();
      navigate(e.clientX - rect.left < rect.width * 0.3 ? -1 : 1);
    });
    stage.addEventListener('pointercancel', resume);
    document.addEventListener('keydown', function (e) {
      // Space and Enter on a focused button or link activate it, not the story.
      if ((e.key === ' ' || e.key === 'Enter') && e.target && e.target.closest && e.target.closest('button, a')) return;
      if (e.key === 'ArrowRight' || e.key === ' ') { e.preventDefault(); navigate(1); }
      if (e.key === 'ArrowLeft') navigate(-1);
      if (e.key === 'Escape') { track('close'); location.href = '/admin'; }
    });
    document.addEventListener('visibilitychange', function () { measureView(); if (document.hidden) pause(); else resume(); });
  }

  function message(title, text, retry) {
    stage.style.background = INK; stage.style.color = '#F4F1FF';
    stage.innerHTML = '<div class="body center"><div class="big" style="font-size:40px">' + esc(title) + '</div><p style="font-size:18px">' + esc(text) + '</p>' +
      (retry ? '<button type="button" class="btn primary" id="retry">' + esc(T.retry) + '</button>' : '') +
      '<a class="btn ghost" href="/admin">' + esc(T.back) + '</a></div>';
    var button = document.getElementById('retry');
    if (button) button.addEventListener('click', load);
  }

  function load() {
    message(T.loading, '', false);
    var query = 'chatId=' + encodeURIComponent(chatId) + (year ? '&year=' + encodeURIComponent(year) : '');
    fetch('/admin/api/wrapped?' + query + '&via=' + source, { credentials: 'same-origin' }).then(function (r) {
      if (r.status === 404) return null;
      if (r.status === 401) { location.href = '/admin'; return null; }
      if (!r.ok) throw new Error(String(r.status));
      receipt = r.headers.get('X-Wrapped') || '';
      return r.json();
    }).then(function (data) {
      if (!data) { message(T.notReadyTitle, T.notReadyText, false); return; }
      story.title = data.chatTitle || 'Wrapped';
      story.year = data.year;
      story.data = data;
      if (!data.totals.messages) { message(T.emptyTitle, T.emptyText, false); return; }
      story.slides = slidesFor(data, story.title);
      go(0);
      track('open');
    }).catch(function () { message(T.errorTitle, T.errorText, true); });
  }

  bindControls();
  requestAnimationFrame(tick);
  load();
})();
`;
