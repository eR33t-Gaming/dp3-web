import type { PlayerCareer } from '@dp3/sim';
import { formatMapLabel } from './mapLabel.js';
import './career.css';

document.documentElement.classList.add('career');
document.body.innerHTML = `
  <header class="toolbar">
    <a class="brand" href="/"><img src="/er33t.svg" width="35" height="35" alt="">eR33t Gaming</a>
    <button id="share" hidden>
      <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 15l6-6m-5-2 2-2a5 5 0 1 1 7 7l-2 2m-3 3-2 2a5 5 0 1 1-7-7l2-2"/></svg>
      <span aria-live="polite">Copy link</span>
    </button>
    <a class="play" href="/">Play DP3 <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12h14m-6-6 6 6-6 6"/></svg></a>
  </header>
  <main aria-live="polite"><p class="notice">Loading career…</p></main>`;

const main = document.querySelector('main')!;
const share = document.querySelector<HTMLButtonElement>('#share')!;
const date = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric' });
const clock = new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: '2-digit' });
const number = new Intl.NumberFormat('en-US');

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, text?: string) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text != null) node.textContent = text;
  return node;
}

let reset: number | undefined;
share.addEventListener('click', async () => {
  const label = share.querySelector('span')!;
  try {
    await navigator.clipboard.writeText(location.href);
    label.textContent = 'Copied!';
    window.clearTimeout(reset);
    reset = window.setTimeout(() => { label.textContent = 'Copy link'; }, 2000);
  } catch {
    window.prompt('Copy your career link', location.href);
  }
});

function arena(name: string, wide = false) {
  if (!/^[a-z0-9_-]{1,64}$/.test(name)) return el('span', 'arena');
  const img = el('img', 'arena');
  img.alt = '';
  img.addEventListener('error', () => img.removeAttribute('src'), { once: true });
  img.src = '/arenas/' + (wide ? 'wide/' : '') + name + '.webp';
  return img;
}

function matchRow(m: PlayerCareer['recent'][number]) {
  const row = m.hasRecap ? el('a', 'game') : el('div', 'game');
  if (row instanceof HTMLAnchorElement) row.href = '/?match=' + encodeURIComponent(m.matchId);
  const title = el('div', 'map');
  const label = el('strong', '', formatMapLabel(m.mapName));
  label.title = m.mapTitle;
  title.append(label, el('small', '', m.mode.toUpperCase()));
  const result = m.result > 0 ? 'Win' : m.result < 0 ? 'Loss' : 'Draw';
  const when = el('time', '', date.format(m.endedAtMs));
  when.dateTime = new Date(m.endedAtMs).toISOString();
  when.title = new Date(m.endedAtMs).toLocaleString();
  when.append(el('small', '', clock.format(m.endedAtMs)));
  const score = el('div', 'score', number.format(m.kills));
  score.append(el('span', '', ' / '), document.createTextNode(number.format(m.deaths)));
  const arrow = el('span', 'arrow', m.hasRecap ? '›' : '');
  arrow.setAttribute('aria-hidden', 'true');
  row.append(arena(m.mapName), title, el('span', 'outcome ' + result.toLowerCase(), result),
    score, el('span', 'caps', number.format(m.captures)), when, arrow);
  return row;
}

function render({ name, aliases, slug, stats: s, recent }: PlayerCareer) {
  document.title = name + ' · DP3 Career · eR33t Gaming';
  history.replaceState(null, '', '/player/' + slug);
  main.innerHTML = `
    <section class="hero">
      <div class="field"></div>
      <div class="profile">
        <p class="eyebrow">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m3 5 9-3 9 3v6c0 5-5 9-9 11-4-2-9-6-9-11zM8 12l3 3 5-6"/></svg>
          Discord linked
        </p>
        <h1></h1>
      </div>
    </section>
    <section class="record"><h2>Lifetime <span>· Public matches</span></h2><dl></dl></section>`;
  main.querySelector('.field')!.append(arena(recent[0]?.mapName || 'blitz', true));
  const h1 = main.querySelector('h1')!;
  const tag = name.match(/^\[[^\]]+\](?=.)/)?.[0];
  if (tag) h1.append(el('span', 'tag', tag));
  h1.append(document.createTextNode(name.slice(tag?.length ?? 0)));
  if (name.length > 12) h1.classList.add('long');
  const aka = aliases.filter(a => a !== name);
  if (aka.length) {
    const alt = el('p', 'alias', 'Also plays as ');
    alt.append(el('strong', '', aka.join(', ')));
    h1.after(alt);
  }

  const totals = main.querySelector('dl')!;
  const stat = (label: string, value: string | number) => {
    const group = el('div', '');
    group.append(el('dt', '', label), el('dd', '', typeof value === 'number' ? number.format(value) : value));
    totals.append(group);
  };
  stat('Matches', s.matches);
  stat('Wins', s.wins);
  stat('Kills / deaths', number.format(s.kills) + ' / ' + number.format(s.deaths));
  stat('K/D ratio', s.deaths ? (s.kills / s.deaths).toFixed(2) : '—');
  stat('Captures', s.captures);
  stat('Accuracy', s.shotsFired ? (100 * s.directHits / s.shotsFired).toFixed(1) + '%' : '—');
  if (!s.matches) {
    main.append(el('p', 'notice', 'Finish a public match to put your first score here and share your career.'));
    return;
  }

  share.hidden = false;
  const section = el('section', 'matches');
  section.innerHTML = `
    <div class="heading">
      <h2>Recent matches</h2>
      <p class="bests">
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 3h12v5c0 4-2 7-6 7S6 12 6 8ZM6 5H2q0 7 6 7m10-7h4q0 7-6 7m-4 3v6m-4 0h8"/></svg>
        Best streak <strong></strong><span>·</span> Most kills <strong></strong>
      </p>
    </div>
    <div class="game legend"><span>Arena</span><span>Result</span><span>Kills / deaths</span><span>Caps</span><span>Played</span></div>`;
  const bests = section.querySelectorAll('.bests strong');
  bests[0].textContent = number.format(s.bestStreak);
  bests[1].textContent = number.format(s.bestKills);
  section.append(...recent.map(matchRow));
  main.append(section);
}

async function loadCareer() {
  try {
    const name = location.pathname.split('/')[2];
    const response = await fetch('/api/players/' + encodeURIComponent(decodeURIComponent(name)), {
      cache: 'no-store', signal: AbortSignal.timeout(8000),
    });
    if (response.status === 404) {
      main.replaceChildren(el('p', 'notice', 'No public matches for this callsign yet.'));
      return;
    }
    if (!response.ok) throw new Error();
    render(await response.json());
  } catch {
    const retry = el('button', '', 'Try again');
    retry.onclick = () => location.reload();
    main.replaceChildren(el('p', 'notice', 'Couldn’t load this career. '), retry);
  }
}
void loadCareer();
