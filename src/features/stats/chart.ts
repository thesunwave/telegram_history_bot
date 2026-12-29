import { CardCanvas, color } from '../achievements/cards-raster';

export interface StatsChart {
  kind: 'users' | 'hours' | 'profanity' | 'rate';
  title: string;
  labels: string[];
  values: number[];
}

const headings = {
  users: 'Сообщения по участникам',
  hours: 'Среднее число сообщений по часам',
  profanity: 'Матерная лексика',
  rate: 'Доля мата в процентах',
};

/** Bounded 704 × 400 indexed PNG. Full names and the period remain in the caption. */
export function renderChart(chart: StatsChart) {
  const { labels, values, kind } = chart;
  if (!labels.length || labels.length > 24 || labels.length !== values.length ||
      values.some(value => !Number.isFinite(value) || value < 0)) throw new Error('Invalid chart');
  const c = new CardCanvas();
  c.rect(0, 0, 704, 56, color.ink);
  c.text(headings[kind], 22, 17, 3, color.white);
  const max = Math.max(...values);
  const columns = labels.length > 12 ? 2 : 1;
  const rows = Math.ceil(labels.length / columns);
  const step = Math.min(42, Math.floor(320 / rows));
  const width = 680 / columns;
  const labelWidth = kind === 'hours' ? 42 : columns === 2 ? 132 : 264;
  const barWidth = width - labelWidth - 114;
  labels.forEach((label, i) => {
    const x = 22 + Math.floor(i / rows) * width;
    const y = 68 + (i % rows) * step + Math.floor((step - 14) / 2);
    const chars = Math.floor(labelWidth / 12) - 1;
    c.text(label.length > chars ? label.slice(0, chars - 5) + '..' + label.slice(-3) : label, x, y, 2);
    c.rect(x + labelWidth, y, barWidth, 14, color.white);
    const value = values[i];
    if (value) c.rect(x + labelWidth, y, barWidth * value / max, 14,
      value === max ? color.peach : color.teal);
    c.text(String(value) + (kind === 'rate' ? '%' : ''), x + labelWidth + barWidth + 10, y, 2);
  });
  return c.png();
}

/** Plain text for Telegram, with no markup or remote chart URL. */
export function chartText(chart: StatsChart): string {
  const title = chart.kind === 'hours' ? chart.title + ' (среднее за день)' : chart.title;
  return [title, ...chart.labels.map((label, i) =>
    label + ' — ' + chart.values[i] + (chart.kind === 'rate' ? '%' : ''))].join('\n');
}
