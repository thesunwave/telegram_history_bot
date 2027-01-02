import { createAdminTranslator, type AdminLanguage } from './admin-i18n';
import { WRAPPED_SCRIPT } from './admin-wrapped-script';

/** Full-screen stories page for the yearly Wrapped; data comes from /admin/api/wrapped. */
export function renderWrappedHtml(language: AdminLanguage): string {
  const { h } = createAdminTranslator(language);
  return `<!doctype html>
<html lang="${language}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
  <meta name="robots" content="noindex">
  <title>Wrapped</title>
  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
  <link href="https://fonts.googleapis.com/css2?family=Unbounded:wght@500;700;900&family=Manrope:wght@400;600;800&display=swap" rel="stylesheet">
  <style>
    * { box-sizing: border-box; }
    html, body { margin: 0; height: 100%; background: #0b0816; }
    body { display: flex; align-items: center; justify-content: center; font-family: 'Manrope', system-ui, sans-serif;
      -webkit-font-smoothing: antialiased; overscroll-behavior: none; }
    #stage { position: relative; width: 390px; zoom: var(--stage-zoom, 1);
      height: 844px; border-radius: 22px; overflow: hidden; padding: 18px 24px 28px;
      display: flex; flex-direction: column; gap: 16px; user-select: none; -webkit-user-select: none;
      touch-action: manipulation; transition: background-color .35s ease, color .35s ease; cursor: pointer; }
    @media (max-width: 520px) {
      #stage { zoom: 1; width: 100vw; height: 100dvh; border-radius: 0; padding-top: max(14px, env(safe-area-inset-top));
        padding-bottom: max(24px, env(safe-area-inset-bottom)); }
    }
    /* Landscape phones: keep the portrait story and scale it down whole instead of squeezing the type. */
    @media (orientation: landscape) and (max-height: 600px) {
      #stage { width: 390px; height: 844px; zoom: var(--stage-zoom, .42); border-radius: 22px; }
    }
    .sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
    .bars { display: flex; gap: 4px; }
    .seg { flex: 1; height: 3px; border-radius: 2px; overflow: hidden; position: relative; }
    .seg::before { content: ''; position: absolute; inset: 0; background: var(--track); opacity: .28; }
    .seg i { position: absolute; inset: 0 auto 0 0; display: block; }
    .head { display: flex; justify-content: space-between; align-items: center; font-size: 12px; font-weight: 600; opacity: .85; }
    .head span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .head span { flex: 1; min-width: 0; }
    .scope { flex: 0 0 auto; margin-right: 8px; padding: 4px 9px; border-radius: 999px; font-size: 11px; font-weight: 800;
      letter-spacing: .06em; text-transform: uppercase; border: 1.5px solid currentColor; }

    .close { display: grid; place-items: center; flex: 0 0 44px; height: 44px; margin: -4px -10px -4px 0;
      border-radius: 50%; -webkit-tap-highlight-color: transparent; transition: opacity .12s ease; }
    .close:active { opacity: .65; }
    .nav { display: none; }
    @media (min-width: 521px) {
      .nav { display: grid; place-items: center; width: 44px; height: 44px; margin: 0 10px;
        border: 0; border-radius: 50%; background: #ffffff24; color: white; cursor: pointer; }
      .nav:hover { background: #ffffff40; }
      .nav:disabled { visibility: hidden; }
      .nav::before { content: ''; width: 10px; height: 10px; border: solid currentColor;
        border-width: 2px 2px 0 0; transform: translateX(-2px) rotate(45deg); }
      #prev::before { transform: translateX(2px) rotate(-135deg); }
    }
    .body.compact { gap: 10px; }
    .compact .grid2 .card, .compact .scell, .compact .mytitle { padding: 10px; gap: 4px; }
    .compact .protocol { margin-top: 0; padding-bottom: 6px; }
    .compact .btn { padding: 11px; }
    .body { position: relative; flex: 1; min-height: 0; display: flex; flex-direction: column; gap: 18px; }
    .enter > * { animation: rise .55s cubic-bezier(.2, .8, .2, 1) both; }
    .enter > *:nth-child(2) { animation-delay: .08s; } .enter > *:nth-child(3) { animation-delay: .16s; }
    .enter > *:nth-child(4) { animation-delay: .24s; } .enter > *:nth-child(5) { animation-delay: .32s; }
    .enter > *:nth-child(n+6) { animation-delay: .4s; }
    @keyframes rise { from { opacity: 0; transform: translateY(18px); } to { opacity: 1; transform: none; } }
    .enter .bar { animation: grow .9s .2s cubic-bezier(.2, .8, .2, 1) both; transform-origin: bottom; }
    @keyframes grow { from { transform: scaleY(0); } to { transform: scaleY(1); } }
    .enter .stamp { animation: stamp .45s .6s cubic-bezier(.3, 1.6, .5, 1) both; }
    @keyframes stamp { from { opacity: 0; transform: rotate(-12deg) scale(2.2); } to { opacity: 1; transform: rotate(-12deg) scale(1); } }
    @media (prefers-reduced-motion: reduce) { .enter > *, .enter .bar, .enter .stamp { animation: none; } }
    .big { font-family: 'Unbounded', system-ui, sans-serif; font-weight: 900; line-height: .98; letter-spacing: -.02em;
      overflow-wrap: anywhere; }
    .body.measuring .big { white-space: nowrap; text-align: left; min-width: 0; }
    .big.cover { letter-spacing: .01em; font-kerning: none; white-space: nowrap; overflow-wrap: normal; }
    p { margin: 0; line-height: 1.35; }
    .lab { font-size: 12px; font-weight: 800; letter-spacing: .08em; text-transform: uppercase; opacity: .75; }
    .card { border-radius: 18px; padding: 16px 18px; display: flex; flex-direction: column; gap: 6px; }
    .stack { display: flex; flex-direction: column; gap: 10px; }
    .top { margin-top: 12px; }
    .grow { flex: 1; min-height: 0; }
    .center { flex: 1; display: flex; flex-direction: column; justify-content: center; gap: 18px; }
    .grow.center { align-items: center; min-height: min-content; }
    .row { display: flex; justify-content: space-between; align-items: center; font-size: 15px; gap: 12px; }
    .row.small { font-size: 11px; font-weight: 800; opacity: .7; }
    .months { height: 24%; min-height: 120px; display: flex; gap: 6px; align-items: flex-end; }
    .mcol { flex: 1; height: 100%; display: flex; flex-direction: column; justify-content: flex-end; align-items: center; gap: 6px; }
    .mcol span { font-size: 11px; font-weight: 800; }
    .bar { width: 100%; border-radius: 6px 6px 2px 2px; }
    .hours { height: 16%; min-height: 90px; display: flex; gap: 3px; align-items: flex-end; }
    .hours .bar { border-radius: 3px; }
    .avatar { width: 112px; height: 112px; border-radius: 50%; display: flex; align-items: center; justify-content: center;
      font-family: 'Unbounded', sans-serif; font-weight: 900; font-size: 52px; }
    .rank { display: flex; align-items: center; gap: 12px; font-weight: 800; font-size: 16px; }
    .rank .big { width: 22px; font-size: 16px; }
    .rank .name { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .half { flex: 1; display: flex; flex-direction: column; justify-content: center; gap: 10px; }
    .vs { display: flex; align-items: center; gap: 12px; } .vs span { flex: 1; height: 2px; background: currentColor; }
    .vs b { color: #C93A12; font-size: 28px; }
    .rule { height: 2px; background: currentColor; opacity: .3; }
    .ring { min-width: 0; flex-shrink: 0; width: min(250px, 62vw); aspect-ratio: 1; border-radius: 50%; border: 10px solid currentColor; display: flex;
      flex-direction: column; align-items: center; justify-content: center; gap: 6px; text-align: center; padding: 18px; }
    .wrow { display: flex; justify-content: space-between; align-items: center; padding: 10px 0;
      border-bottom: 1px solid rgba(255, 255, 255, .15); font-weight: 800; font-size: 15px; }
    .wrow .big { font-size: 18px; }
    .protocol { font-family: 'Courier New', monospace; font-size: 13px; font-weight: 700; letter-spacing: .06em;
      border-bottom: 2px solid currentColor; padding-bottom: 10px; margin-top: 6px; }
    .ring .big { width: 100%; }
    .stamp { width: 92%; white-space: nowrap; text-align: center; margin: 32px 0; border: 5px solid #C8102E; color: #C8102E; border-radius: 10px; padding: 10px 22px; transform: rotate(-12deg);
      font-size: 40px; letter-spacing: .04em; }
    .track { height: 14px; border-radius: 7px; background: rgba(22, 15, 42, .15); overflow: hidden; }
    .fill { height: 100%; background: #160F2A; }
    .grid2 { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; }
    .grid2 .card { padding: 14px; }
    .scell { background: #231B3D; border-radius: 16px; padding: 14px; display: flex; flex-direction: column; gap: 6px; min-width: 0; }
    .scell .big { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .mytitle { background: #FF5A36; color: #160F2A; border-radius: 16px; padding: 14px; display: flex;
      justify-content: space-between; align-items: center; gap: 12px; }
    .mytitle .big { font-size: 18px; text-align: right; }
    .btn { display: block; width: 100%; border-radius: 999px; padding: 15px; text-align: center; font: 800 16px 'Manrope', sans-serif;
      cursor: pointer; text-decoration: none; border: 0; min-height: 48px; }
    .btn.primary { background: #FF5A36; color: #160F2A; }
    .btn.ghost { background: transparent; color: inherit; border: 2px solid rgba(244, 241, 255, .4); }
    .btn:focus-visible, .close:focus-visible { outline: 3px solid #C6F432; outline-offset: 2px; }
  </style>
</head>
<body>
  <button class="nav" id="prev" disabled aria-label="${h('common.previous')}"></button>
  <main id="stage"></main>
  <button class="nav" id="next" disabled aria-label="${h('common.next')}"></button>
  <div id="announce" class="sr" aria-live="polite"></div>
  <script>${WRAPPED_SCRIPT}</script>
</body>
</html>`;
}
