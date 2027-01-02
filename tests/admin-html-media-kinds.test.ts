import { describe, expect, it } from 'vitest';
import { renderAdminHtml } from '../src/api/admin-html';

class FakeText {
  constructor(public text: string) {}
}

class FakeElement {
  children: Array<FakeElement | FakeText> = [];
  style: Record<string, string> = {};
  attrs: Record<string, string> = {};
  hidden = false;
  title = '';
  innerHTML = '';

  constructor(public tag: string, public className = '', text?: string) {
    if (text !== undefined) this.children.push(new FakeText(String(text)));
  }

  setAttribute(name: string, value: string): void {
    this.attrs[name] = value;
  }

  append(...nodes: Array<FakeElement | FakeText>): void {
    this.children.push(...nodes);
  }

  replaceChildren(...nodes: Array<FakeElement | FakeText>): void {
    this.children = [];
    this.append(...nodes);
  }

  get textContent(): string {
    return this.children.map((child) => (child instanceof FakeText ? child.text : child.textContent)).join('');
  }

  set textContent(value: string) {
    this.children = [new FakeText(String(value))];
  }
}

function descendants(root: FakeElement, className: string): FakeElement[] {
  const found: FakeElement[] = [];
  const visit = (node: FakeElement) => {
    if (node.className.split(' ').includes(className)) found.push(node);
    for (const child of node.children) {
      if (child instanceof FakeElement) visit(child);
    }
  };
  visit(root);
  return found;
}

function elementChildren(node: FakeElement): FakeElement[] {
  return node.children.filter((child): child is FakeElement => child instanceof FakeElement);
}

/** Executes the dashboard's real media breakdown renderer against a tiny DOM stub. */
function loadMediaKindsRenderer() {
  const html = renderAdminHtml({
    botUsername: 'stats_bot',
    principal: { type: 'telegram', username: 'admin', telegramId: 123 },
  });
  const start = html.indexOf('    const MEDIA_CALENDAR_SVG =');
  const end = html.indexOf('    function renderMedia(stats) {');
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  const code = html.slice(start, end);

  const elements = new Map<string, FakeElement>([
    ['mediaPeriodNote', new FakeElement('div')],
    ['mediaKindsHint', new FakeElement('span')],
    ['mediaKindsMeta', new FakeElement('div')],
    ['mediaKindsBody', new FakeElement('div')],
  ]);
  const fakeDocument = {
    getElementById: (id: string) => elements.get(id) || null,
    createTextNode: (text: string) => new FakeText(String(text)),
  };
  const el = (tag: string, className = '', text?: string) => new FakeElement(tag, className, text);
  const formatNumber = (value: unknown) => (Number(value) || 0).toLocaleString('ru-RU');
  const fmt = (template: string, values: Record<string, string | number>) =>
    template.replace(/\{(\w+)\}/g, (_match, key: string) => String(values[key]));
  const factory = new Function(
    'document',
    'LOCALE',
    'fmt',
    'el',
    'formatNumber',
    `${code}\nreturn { renderMediaKinds };`,
  );
  const { renderMediaKinds } = factory(fakeDocument, 'ru-RU', fmt, el, formatNumber) as {
    renderMediaKinds: (stats: unknown) => void;
  };
  return { renderMediaKinds, elements };
}

function stats(
  period: string,
  mediaKinds: Record<string, unknown>,
  range?: { from: string; to: string; days: number },
) {
  return { period, mediaKinds, ...(range ? { range } : {}) };
}

describe('renderMediaKinds', () => {
  it('renders coverage, proportions by total and percentages by classified media', () => {
    const { renderMediaKinds, elements } = loadMediaKindsRenderer();
    renderMediaKinds(stats('today', {
      totalMedia: 337,
      classifiedMedia: 256,
      unclassifiedMedia: 81,
      coveragePercent: 76,
      mediaTrackedFrom: '2026-12-31',
      breakdownFrom: '2027-01-01',
      untrackedDays: 0,
      kinds: [
        { kind: 'sticker', count: 153 },
        { kind: 'photo', count: 60 },
        { kind: 'voice', count: 24 },
        { kind: 'video', count: 11 },
        { kind: 'animation', count: 6 },
        { kind: 'audio', count: 2 },
      ],
    }));

    const hint = elements.get('mediaKindsHint')!;
    const meta = elements.get('mediaKindsMeta')!;
    const body = elements.get('mediaKindsBody')!;
    expect(hint.textContent).toBe('распределение медиа-сообщений за сегодня');
    expect(meta.textContent).toBe('');

    const blocks = descendants(body, 'mediaCovBlock');
    expect(blocks.map((block) => elementChildren(block).map((child) => child.textContent))).toEqual([
      ['Всего медиа', '337'],
      ['Классифицировано', '25676%'],
      ['Без разбивки', '81'],
    ]);
    expect(descendants(blocks[1], 'mediaCovPct')[0].textContent).toBe('76%');

    const stack = descendants(body, 'mediaKindsStack')[0];
    const segments = elementChildren(stack);
    expect(segments).toHaveLength(7);
    expect(segments.map((segment) => segment.style.flex)).toEqual([
      '153 1 0',
      '60 1 0',
      '24 1 0',
      '11 1 0',
      '6 1 0',
      '2 1 0',
      '81 1 0',
    ]);
    expect(segments[0].style.background).toBe('var(--media-kind-sticker)');
    // Voice has the same accent colour as the duration chart; circles stay orange.
    expect(segments[2].style.background).toBe('var(--media-kind-voice)');
    expect(segments[6].className).toBe('unknown');
    expect(stack.attrs['aria-label']).toBe('Структура медиа: 256 классифицировано, 81 без разбивки');

    const listHead = descendants(body, 'mediaKindsListHead')[0];
    expect(listHead.textContent).toBe('Виды медиа% от классифицированных (256)');

    const rows = descendants(body, 'mediaKindRow');
    expect(rows).toHaveLength(6);
    expect(elementChildren(rows[0]).map((child) => child.textContent)).toEqual([
      '',
      'Стикеры',
      '',
      '153',
      '59,8%',
    ]);
    expect(elementChildren(rows[1]).map((child) => child.textContent)).toEqual([
      '',
      'Фото',
      '',
      '60',
      '23,4%',
    ]);
    expect(elementChildren(rows[2]).map((child) => child.textContent)).toEqual([
      '',
      'Голосовые',
      '',
      '24',
      '9,4%',
    ]);
    expect(elementChildren(rows[2])[0].style.background).toBe('var(--media-kind-voice)');
    expect(elementChildren(rows[0])[2].children[0]).toBeInstanceOf(FakeElement);
    expect((elementChildren(rows[0])[2].children[0] as FakeElement).style.width).toBe('59.8%');

    const note = descendants(body, 'mediaCoverageNote')[0];
    expect(note.tag).toBe('details');
    expect(elementChildren(note)[0].tag).toBe('summary');
    expect(note.textContent).toContain('Почему часть медиа без разбивки (81)?');
  });

  it('explains the 7-day period where most days predate media tracking', () => {
    const { renderMediaKinds, elements } = loadMediaKindsRenderer();
    const data = {
      totalMedia: 633,
      classifiedMedia: 256,
      unclassifiedMedia: 377,
      coveragePercent: 40,
      mediaTrackedFrom: '2026-12-31',
      breakdownFrom: '2027-01-01',
      untrackedDays: 5,
      kinds: [{ kind: 'sticker', count: 153 }, { kind: 'photo', count: 60 }, { kind: 'voice', count: 24 }],
    };
    renderMediaKinds({
      ...stats('week', data, { from: '2026-12-26', to: '2027-01-01', days: 7 }),
      activity: { totalVoiceCount: 27, totalVideoNoteCount: 2 },
    });

    const body = elements.get('mediaKindsBody')!;
    expect(descendants(body, 'mediaCovPct')[0].textContent).toBe('40%');
    expect(descendants(body, 'mediaKindsStack')[0].attrs['aria-label'])
      .toBe('Структура медиа: 256 классифицировано, 377 без разбивки');
    expect(elements.get('mediaKindsMeta')!.textContent).toContain('31.12.2026 · учтено дней: 2 из 7');
    expect(body.textContent).toContain('Разбивка по всем видам появилась 01.01.2027');
    const note = elements.get('mediaPeriodNote')!;
    expect(note.textContent).toBe('В разбивке выше · Голосовые — 24 из 27 · Кружочки — 0 из 2');
    renderMediaKinds({
      ...stats('week', { ...data, breakdownFrom: null }, {
        from: '2026-12-26', to: '2027-01-01', days: 7,
      }),
      activity: { totalVoiceCount: 27 },
    });
    expect(note.textContent).toBe('В разбивке выше · Голосовые — 24 из 27');
    expect(note.hidden).toBe(false);
    renderMediaKinds(stats('custom', { ...data, untrackedDays: 0 }, {
      from: '2026-12-31', to: '2027-01-01', days: 2,
    }));
    expect(elements.get('mediaKindsMeta')!.textContent).toBe('');
    expect(note.hidden).toBe(true);
    expect(note.textContent).toBe('');
    expect(body.textContent).toContain('без разбивки (377)');
  });

  it('shows a known media total without classifying old days as zero activity', () => {
    const { renderMediaKinds, elements } = loadMediaKindsRenderer();
    renderMediaKinds(stats(
      'custom',
      {
        totalMedia: 296,
        classifiedMedia: 0,
        unclassifiedMedia: 296,
        coveragePercent: 0,
        mediaTrackedFrom: '2026-12-31',
        breakdownFrom: '2027-01-01',
        untrackedDays: 0,
        kinds: [],
      },
      { from: '2026-12-31', to: '2026-12-31', days: 1 },
    ));

    const body = elements.get('mediaKindsBody')!;
    const blocks = descendants(body, 'mediaCovBlock');
    expect(blocks.map((block) => elementChildren(block).map((child) => child.textContent))).toEqual([
      ['Всего медиа', '296'],
      ['Классифицировано', '00%'],
      ['Без разбивки', '296'],
    ]);
    expect(descendants(body, 'mediaCovPct')[0].textContent).toBe('0%');
    const segments = elementChildren(descendants(body, 'mediaKindsStack')[0]);
    expect(segments).toHaveLength(1);
    expect(segments[0].className).toBe('unknown');
    expect(segments[0].style.flex).toBe('1 1 0');
    expect(descendants(body, 'mediaKindsListHead')).toEqual([]);
    expect(descendants(body, 'mediaKindRow')).toEqual([]);
    expect(descendants(body, 'mediaKindsEmpty')[0].textContent).toContain('За выбранный период разбивки ещё нет');
    expect(descendants(body, 'mediaKindsEmpty')[0].textContent).toContain('известно 296 медиа');
    expect(descendants(body, 'mediaKindsEmpty')[0].textContent).toContain(
      'но классификация по видам ведётся с 01.01.2027',
    );
    expect(descendants(body, 'mediaKindsEmpty')[0].textContent).toContain('это не нулевая активность');
  });

  it('does not blame the rollout date for missing kinds in a post-rollout range', () => {
    const { renderMediaKinds, elements } = loadMediaKindsRenderer();
    renderMediaKinds(stats(
      'custom',
      {
        totalMedia: 20,
        classifiedMedia: 0,
        unclassifiedMedia: 20,
        coveragePercent: 0,
        mediaTrackedFrom: '2026-12-31',
        breakdownFrom: '2027-01-01',
        untrackedDays: 0,
        kinds: [],
      },
      { from: '2027-01-02', to: '2027-01-02', days: 1 },
    ));

    const empty = descendants(elements.get('mediaKindsBody')!, 'mediaKindsEmpty')[0].textContent;
    expect(empty).toContain('За этот период известно 20 медиа, но разбивка по видам недоступна.');
    expect(empty).not.toContain('ведётся с');
  });

  it('shows untracked days and the 0% badge when a known total has no classifications', () => {
    const { renderMediaKinds, elements } = loadMediaKindsRenderer();
    renderMediaKinds(stats('custom', {
      totalMedia: 296,
      classifiedMedia: 0,
      unclassifiedMedia: 296,
      coveragePercent: 0,
      mediaTrackedFrom: '2026-12-31',
      breakdownFrom: '2027-01-01',
      untrackedDays: 6,
      kinds: [],
    }));

    const body = elements.get('mediaKindsBody')!;
    expect(descendants(body, 'mediaCovPct')[0].textContent).toBe('0%');
    expect(descendants(body, 'mediaKindsEmpty')[0].textContent).toContain('известно 296 медиа');
    const note = descendants(body, 'mediaCoverageNote')[0];
    expect(note?.textContent).toContain(
      'До 31.12.2026 полный учёт медиа не гарантирован, поэтому эти дни не включены.',
    );
  });

  it('keeps known kinds visible when the overall media total is unknown', () => {
    const { renderMediaKinds, elements } = loadMediaKindsRenderer();
    renderMediaKinds(stats('custom', {
      totalMedia: null,
      classifiedMedia: 4,
      unclassifiedMedia: null,
      coveragePercent: null,
      mediaTrackedFrom: null,
      breakdownFrom: '2027-01-01',
      untrackedDays: 1,
      kinds: [{ kind: 'sticker', count: 4 }],
    }));

    const body = elements.get('mediaKindsBody')!;
    expect(descendants(body, 'mediaKindsStack')).toEqual([]);
    expect(descendants(body, 'mediaKindsEmpty')).toEqual([]);
    const blocks = descendants(body, 'mediaCovBlock');
    expect(blocks.map((block) => elementChildren(block).map((child) => child.textContent))).toEqual([
      ['Всего медиа', '—'],
      ['Классифицировано', '4'],
      ['Без разбивки', '—'],
    ]);
    expect(descendants(body, 'mediaCovPct')).toEqual([]);

    const listHead = descendants(body, 'mediaKindsListHead')[0];
    expect(listHead.textContent).toBe('Виды медиа% от классифицированных (4)');
    const rows = descendants(body, 'mediaKindRow');
    expect(rows).toHaveLength(1);
    expect(elementChildren(rows[0]).map((child) => child.textContent)).toEqual([
      '',
      'Стикеры',
      '',
      '4',
      '100,0%',
    ]);
    expect((elementChildren(rows[0])[2].children[0] as FakeElement).style.width).toBe('100.0%');

    const note = descendants(body, 'mediaCoverageNote')[0].textContent;
    expect(note).toContain('Разбивка по видам ведётся с 01.01.2027.');
    expect(note).toContain(
      'Общее количество медиа за период неизвестно — проценты по видам считаются от 4 классифицированных.',
    );
  });

  it('renders an honest empty state for periods before both counters existed', () => {
    const { renderMediaKinds, elements } = loadMediaKindsRenderer();
    renderMediaKinds(stats('custom', {
      totalMedia: null,
      classifiedMedia: 0,
      unclassifiedMedia: null,
      coveragePercent: null,
      mediaTrackedFrom: '2026-12-31',
      breakdownFrom: '2027-01-01',
      untrackedDays: 5,
      kinds: [],
    }));

    const body = elements.get('mediaKindsBody')!;
    expect(descendants(body, 'mediaCovSummary')).toEqual([]);
    const empty = descendants(body, 'mediaKindsEmpty')[0].textContent;
    expect(empty).toContain('Данных о медиа за этот период нет');
    expect(empty).toContain('До 01.01.2027 разбивки нет');
    expect(empty).toContain('только с 31.12.2026');
    expect(empty).toContain('Голосовые и кружочки ниже по-прежнему доступны из старых счётчиков.');
  });

  it('does not present zero media as missing history when all days are tracked', () => {
    const { renderMediaKinds, elements } = loadMediaKindsRenderer();
    renderMediaKinds(stats('today', {
      totalMedia: 0,
      classifiedMedia: 0,
      unclassifiedMedia: 0,
      coveragePercent: null,
      mediaTrackedFrom: '2026-12-31',
      breakdownFrom: '2027-01-01',
      untrackedDays: 0,
      kinds: [],
    }));

    const body = elements.get('mediaKindsBody')!;
    const empty = descendants(body, 'mediaKindsEmpty')[0].textContent;
    expect(descendants(body, 'mediaKindsStack')).toEqual([]);
    expect(empty).toContain('Медиа за период не найдено');
    expect(empty).toContain('За выбранный период сообщений с медиа нет.');
  });

  it('uses the defined hyphenated colour token for video-note kinds', () => {
    const { renderMediaKinds, elements } = loadMediaKindsRenderer();
    renderMediaKinds(stats('today', {
      totalMedia: 10,
      classifiedMedia: 6,
      unclassifiedMedia: 4,
      coveragePercent: 60,
      mediaTrackedFrom: '2026-12-31',
      breakdownFrom: '2027-01-01',
      untrackedDays: 0,
      kinds: [{ kind: 'video_note', count: 6 }],
    }));

    const body = elements.get('mediaKindsBody')!;
    const segment = elementChildren(descendants(body, 'mediaKindsStack')[0])[0];
    const row = descendants(body, 'mediaKindRow')[0];
    expect(segment.style.background).toBe('var(--media-kind-video-note)');
    expect(elementChildren(row)[0].style.background).toBe('var(--media-kind-video-note)');
    expect(elementChildren(row)[1].textContent).toBe('Кружочки');
    expect((elementChildren(row)[2].children[0] as FakeElement).style.background)
      .toBe('var(--media-kind-video-note)');
  });
});
