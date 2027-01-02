import { createAdminTranslator, type AdminLanguage } from './admin-i18n';

/** Owner-only aggregate product analytics, with no external scripts or tracking cookies. */
export function renderDashboardUsageHtml(language: AdminLanguage): string {
  const { h, js } = createAdminTranslator(language);
  return `<!doctype html>
<html lang="${language}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${h('usage.title')}</title>
  <style>
    :root {
      color-scheme: light dark;
      --bg: light-dark(#f2f5f8, #12151b);
      --panel: light-dark(#fff, #1d232d);
      --text: light-dark(#172033, #e8edf5);
      --muted: light-dark(#556479, #a4b3c6);
      --line: light-dark(#dce3eb, #334155);
      --accent: light-dark(#1f5da8, #8ab8ff);
      --bar: light-dark(#4e87d4, #74a8e7);
    }
    * { box-sizing: border-box; }
    [hidden] { display: none !important; }
    body { margin: 0; font: 15px/1.5 system-ui, sans-serif; background: var(--bg); color: var(--text); }
    main { max-width: 1160px; margin: auto; padding: 22px 24px 64px; }
    a { color: var(--accent); }
    h1 { font-size: clamp(26px, 4vw, 36px); letter-spacing: -.025em; margin: 8px 0; }
    h2 { font-size: 19px; margin: 0 0 12px; }
    p { margin: 6px 0; }
    header, .sectionHead { display: flex; justify-content: space-between; align-items: flex-start; gap: 12px; flex-wrap: wrap; }
    button { font: inherit; background: var(--panel); color: var(--text); border: 1px solid var(--line); padding: 8px 14px; border-radius: 9px; cursor: pointer; }
    button:disabled { opacity: .6; cursor: wait; }
    :focus-visible { outline: 2px solid var(--accent); outline-offset: 3px; }
    .hint { color: var(--muted); font-size: 13px; }
    .cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(155px, 1fr)); gap: 12px; margin: 22px 0 16px; }
    .card, .panel { background: var(--panel); border: 1px solid var(--line); border-radius: 14px; padding: 16px; }
    .card b { display: block; font-size: 30px; font-weight: 650; font-variant-numeric: tabular-nums; }
    .card span { font-size: 13px; color: var(--muted); }
    .panel { margin-bottom: 16px; overflow-x: auto; }
    .columns { display: grid; grid-template-columns: minmax(0, 3fr) minmax(0, 2fr); gap: 16px; }
    table { border-collapse: collapse; width: 100%; font-variant-numeric: tabular-nums; }
    th, td { padding: 8px 6px; border-bottom: 1px solid var(--line); text-align: left; }
    th { font-size: 12px; color: var(--muted); font-weight: 600; }
    td.num, th.num { text-align: right; white-space: nowrap; }
    td.barCell { width: 37%; }
    .barTrack { background: var(--bg); width: 100%; height: 9px; border-radius: 5px; }
    .bar { background: var(--bar); height: 9px; border-radius: 5px; }
    .date { white-space: nowrap; font-size: 13px; }
    #notice { border-left: 3px solid var(--accent); padding-left: 12px; min-height: 22px; margin-top: 16px; }
    @media (max-width: 720px) { main { padding: 16px 12px 40px; } .columns { grid-template-columns: 1fr; gap: 0; } .cards { grid-template-columns: repeat(2, minmax(0, 1fr)); } .panel { padding: 12px; } }
  </style>
</head>
<body><main>
  <header><div><a href="/admin">← ${h('usage.back')}</a><h1>${h('usage.title')}</h1><p>${h('usage.description')}</p>
    <p class="hint">${h('usage.coverage')}</p></div><button id="refresh" type="button">${h('usage.refresh')}</button></header>
  <p id="notice" role="status" aria-live="polite">${h('common.loading')}</p>
  <div id="report" hidden>
    <div class="cards">
      <div class="card"><b id="dau">—</b><span>${h('usage.dau')}</span></div>
      <div class="card"><b id="wau">—</b><span>${h('usage.wau')}</span></div>
      <div class="card"><b id="mau">—</b><span>${h('usage.mau')}</span></div>
      <div class="card"><b id="groups30d">—</b><span>${h('usage.groups')}</span></div>
      <div class="card"><b id="returning30d">—</b><span>${h('usage.returning')}</span></div>
      <div class="card"><b id="views30d">—</b><span>${h('usage.views30d')}</span></div>
    </div>
    <p class="hint">${h('usage.returningHint')}</p>
    <div class="columns">
      <div>
        <section class="panel"><h2>${h('usage.daily')}</h2>
          <table><thead><tr><th scope="col">${h('usage.date')}</th><th aria-hidden="true"></th><th scope="col" class="num">${h('usage.viewers')}</th><th scope="col" class="num">${h('usage.views')}</th></tr></thead><tbody id="dailyRows"></tbody></table>
        </section>
      </div>
      <div>
        <section class="panel"><h2>${h('usage.sections')}</h2><p class="hint">${h('usage.sectionHint')}</p>
          <table><thead><tr><th scope="col">${h('usage.section')}</th><th scope="col" class="num">${h('usage.viewers')}</th><th scope="col" class="num">${h('usage.views')}</th></tr></thead><tbody id="sectionRows"></tbody></table>
        </section>
        <section class="panel"><h2>${h('usage.roles')}</h2><p class="hint">${h('usage.rolesHint')}</p>
          <table><thead><tr><th scope="col">${h('usage.role')}</th><th scope="col" class="num">${h('usage.viewers')}</th><th scope="col" class="num">${h('usage.views')}</th></tr></thead><tbody id="roleRows"></tbody></table>
        </section>
        <section id="hosted" class="panel" hidden><h2>${h('usage.hosted')}</h2><p class="hint">${h('usage.hostedHint')}</p>
          <div class="cards"><div><strong id="reporting">—</strong><p class="hint">${h('usage.hostedReporting')}</p></div><div><strong id="active">—</strong><p class="hint">${h('usage.hostedActive')}</p></div></div>
          <table><thead><tr><th scope="col">${h('usage.hostedBucket')}</th><th scope="col" class="num">${h('usage.hostedInstalls')}</th><th scope="col" class="num">${h('usage.hostedGroupInstalls')}</th></tr></thead><tbody id="bucketRows"></tbody></table>
        </section>
      </div>
    </div>
  </div>
</main><script>
    const $ = id => document.getElementById(id);
    const fmt = new Intl.NumberFormat(${JSON.stringify(language)});
    const sectionNames = {
      overview: ${js('nav.overview')}, people: ${js('nav.people')}, media: ${js('nav.media')}, forwards: ${js('nav.forwards')},
      achievements: ${js('nav.achievements')}, profanity: ${js('nav.profanity')}, criminal: ${js('nav.criminal')}, wrapped: ${js('usage.wrapped')}
    };
    const roleNames = { admin: ${js('usage.roleAdmin')}, member: ${js('usage.roleMember')} };
    function cell(tr, value, numeric = false) {
      const td = document.createElement('td');
      td.textContent = value === null ? '—' : (numeric ? fmt.format(value) : value);
      if (numeric) td.className = 'num';
      tr.appendChild(td);
      return td;
    }
    function table(id, rows, label) {
      $(id).replaceChildren();
      for (const row of rows) {
        const tr = document.createElement('tr');
        cell(tr, label(row)); cell(tr, row.viewers, true); cell(tr, row.views, true);
        $(id).appendChild(tr);
      }
    }
    function dailyChart(data) {
      const rows = new Map(data.daily.map(row => [row.day, row]));
      const max = Math.max(1, ...data.daily.map(row => row.viewers));
      $('dailyRows').replaceChildren();
      for (let ago = 0; ago < 30; ago++) {
        const day = new Date(Date.parse(data.today + 'T00:00:00Z') - ago * 86400000).toISOString().slice(0,10);
        if (!data.firstObserved || day < data.firstObserved) continue;
        const row = rows.get(day) || { viewers: 0, views: 0 };
        const tr = document.createElement('tr');
        cell(tr, day).className = 'date';
        const barCell = document.createElement('td');
        barCell.className = 'barCell'; barCell.setAttribute('aria-hidden', 'true');
        const track = document.createElement('div'); track.className = 'barTrack';
        const bar = document.createElement('div'); bar.className = 'bar'; bar.style.width = (100 * row.viewers / max) + '%';
        track.appendChild(bar); barCell.appendChild(track); tr.appendChild(barCell);
        cell(tr, row.viewers, true); cell(tr, row.views, true);
        $('dailyRows').appendChild(tr);
      }
    }
    function render(data) {
      for (const id of ['dau','wau','mau','groups30d','returning30d','views30d']) {
        $(id).textContent = data.firstObserved ? fmt.format(data[id]) : '—';
      }
      $('notice').textContent = [
        !data.enabled ? ${js('usage.disabled')} : '',
        data.firstObserved ? ${js('usage.firstObserved')} + ' ' + data.firstObserved : ${js('usage.empty')}
      ].filter(Boolean).join(' ');
      dailyChart(data);
      table('sectionRows', data.sections, row => sectionNames[row.section]);
      table('roleRows', data.roles, row => roleNames[row.role]);
      $('hosted').hidden = !data.selfHosted;
      if (data.selfHosted) {
        $('reporting').textContent = fmt.format(data.selfHosted.reporting);
        $('active').textContent = fmt.format(data.selfHosted.active);
        $('bucketRows').replaceChildren();
        for (const row of data.selfHosted.buckets) {
          const tr = document.createElement('tr');
          cell(tr, row.bucket); cell(tr, row.installs, true); cell(tr, row.groupInstalls, true); $('bucketRows').appendChild(tr);
        }
      }
      $('report').hidden = false;
    }
    async function load() {
      $('refresh').disabled = true;
      $('notice').textContent = ${js('common.loading')};
      try {
        const response = await fetch('/admin/api/usage', { credentials: 'same-origin' });
        if (response.status === 401) { location.assign('/admin'); return; }
        if (!response.ok) throw new Error('usage unavailable');
        render(await response.json());
      } catch {
        $('report').hidden = true; $('notice').textContent = ${js('usage.error')};
      } finally { $('refresh').disabled = false; }
    }
    $('refresh').addEventListener('click', load);
    load();
</script></body></html>`;
}
