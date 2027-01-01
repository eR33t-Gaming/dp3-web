import '../ui/medals.css';
import './style.css';
import { MEDALS, MEDAL_IDS, isMedalId, type MedalId, type MedalGroup } from '@dp3/sim/medals';
import { MedalBook } from '../core/medalBook.js';
import { MedalAnnouncer, SLOT_SECONDS } from '../audio/medalAnnouncer.js';
import { MedalCase } from '../ui/medalCase.js';
import { medalArt, medalColor } from '../ui/medalArt.js';
import { CombatFeedbackHudController } from '../ui/combatFeedbackHud.js';
const $ = (id: string) => document.getElementById(id)!;
const input = (id: string) => $(id) as HTMLInputElement;
// Deliberately disposable. Listening must never unlock medals, change the
// player's settings or open a game connection, even on the same origin.
const SAMPLE = { totals: { mega: 1, interception: 1 }, best: 5, mode: 'highlights', volume: 60 };
const book = new MedalBook({ getItem: () => JSON.stringify(SAMPLE), setItem: () => {} });
const hud = new CombatFeedbackHudController();
hud.mount($('field'));
let ctx: AudioContext | undefined, bus: GainNode | undefined;
function unlock() {
  if (!ctx) {
    ctx = new AudioContext();
    bus = ctx.createGain();
    bus.connect(ctx.destination);
  }
  if (ctx.state !== 'running') void ctx.resume();
}
const voice = new MedalAnnouncer(
  book,
  () => bus,
  () => false,
);
new MedalCase(book, voice, unlock);
$('medal-case').querySelector('.case-note')!.textContent =
  'Sample collection. In a match, only the highest tier of each chain counts.';
const families = { chain: 'Chains', streak: 'Streaks', skill: 'Skill', team: 'Team' };
const labels = { chain: 'Play chain', streak: 'Play streaks', skill: 'Play skill', team: 'Play team' };
const slotMs = SLOT_SECONDS * 1000;
const rows: Record<MedalGroup, MedalId[]> = { chain: [], streak: [], skill: [], team: [] };
let current: MedalId = 'mega',
  family: MedalGroup = 'chain',
  sequence = 0,
  running = false,
  nextTimer: number | undefined,
  callTimer: number | undefined;
let queue: MedalId[] = [],
  position = 0;
const intro = 'Select a medal to hear the call.';
function paint(id: MedalId, example = false) {
  current = id;
  $('field').classList.toggle('example', example);
  for (const frame of document.querySelectorAll<HTMLElement>('[data-still]'))
    frame.hidden = !(example && frame.dataset.still === id);
  for (const button of document.querySelectorAll<HTMLElement>('[data-example]'))
    button.setAttribute('aria-pressed', String(example && button.dataset.example === id));
  const def = MEDALS[id],
    items = rows[family],
    index = items.indexOf(id);
  for (const tile of $('bank').querySelectorAll('button'))
    tile.setAttribute('aria-pressed', String(tile.dataset.award === id));
  $('detail').style.setProperty('--paint', medalColor(id));
  $('hero-art').replaceChildren(medalArt(id));
  $('title').textContent = def.name;
  $('context').textContent = families[family] + '  /  ' + (index + 1) + ' of ' + items.length;
  $('policy').textContent = id === 'double' ? 'Silent in Highlights' : 'Spoken in Highlights';
  $('rule').textContent = def.rule;
  hud.pushEvent(def.name, def.detail, medalColor(id), performance.now(), id);
}
function rest() {
  running = false;
  $('run').classList.remove('active');
  $('runLabel').textContent = 'Play all ' + MEDAL_IDS.length;
  $('group').textContent = labels[family];
  $('group').setAttribute('aria-pressed', 'false');
  $('listen').classList.remove('playing');
  $('status').textContent = intro;
  $('progress').style.width = '0%';
}
function stop() {
  ++sequence;
  clearTimeout(nextTimer);
  clearTimeout(callTimer);
  voice.stop();
  rest();
}
async function speak(id: MedalId, token: number, example = false) {
  paint(id, example);
  if (!book.volume) {
    $('status').textContent = 'Volume is at zero. Raise it to hear the announcer.';
    return false;
  }
  $('listen').classList.add('playing');
  $('status').textContent =
    'Now playing · ' + MEDALS[id].name + (running ? '   /   ' + (position + 1) + ' of ' + queue.length : '');
  $('progress').style.width = (running ? (100 * (position + 1)) / queue.length : 0) + '%';
  const ok = await voice.preview(id);
  if (token !== sequence) return false;
  if (!ok) {
    rest();
    $('status').textContent = 'Audio unavailable. Check your connection and try again.';
    return false;
  }
  callTimer = window.setTimeout(() => {
    if (token === sequence) {
      $('listen').classList.remove('playing');
      if (!running) $('status').textContent = intro;
    }
  }, slotMs);
  return true;
}
function one(id: MedalId, example = false) {
  stop();
  unlock();
  if (family !== MEDALS[id].group) setFamily(MEDALS[id].group);
  void speak(id, sequence, example);
}
for (const b of document.querySelectorAll<HTMLElement>('[data-example]')) {
  b.onclick = () => {
    const id = b.dataset.example;
    if (isMedalId(id)) one(id, true);
    if ($('stage').getBoundingClientRect().top < 0) $('stage').scrollIntoView({ block: 'center' });
  };
}
function group(g: MedalGroup, id?: MedalId) {
  stop();
  setFamily(g);
  rest();
  paint(id || rows[g][0]);
}
function setFamily(g: MedalGroup) {
  family = g;
  const items = rows[g];
  $('bank').style.setProperty('--cols', String(items.length));
  for (const tab of $('categories').querySelectorAll('button'))
    tab.setAttribute('aria-pressed', String(tab.dataset.family === g));
  $('bank').replaceChildren(
    ...items.map((key) => {
      const b = document.createElement('button'),
        s = document.createElement('span');
      b.dataset.award = key;
      b.style.setProperty('--paint', medalColor(key));
      s.textContent = MEDALS[key].name;
      b.append(medalArt(key), s);
      b.onclick = () => one(key);
      return b;
    }),
  );
  $('group').textContent = running ? 'Stop' : labels[g];
}
for (const g of Object.keys(families) as MedalGroup[]) {
  rows[g] = MEDAL_IDS.filter((id) => MEDALS[id].group === g);
  const btn = document.createElement('button');
  btn.textContent = families[g];
  btn.dataset.family = g;
  btn.onclick = () => group(g);
  $('categories').appendChild(btn);
}
function run(all: boolean) {
  if (running) {
    stop();
    return;
  }
  stop();
  unlock();
  if (!book.volume) {
    $('status').textContent = 'Volume is at zero. Raise it to play the calls.';
    return;
  }
  running = true;
  $('run').classList.add('active');
  $('runLabel').textContent = 'Stop';
  $('group').textContent = 'Stop';
  $('group').setAttribute('aria-pressed', 'true');
  const token = sequence;
  queue = all ? MEDAL_IDS : rows[family];
  async function next(i: number) {
    if (token !== sequence) return;
    if (!queue[i]) {
      rest();
      return;
    }
    position = i;
    if (MEDALS[queue[i]].group !== family) setFamily(MEDALS[queue[i]].group);
    if ((await speak(queue[i], token)) && token === sequence)
      nextTimer = window.setTimeout(() => next(i + 1), slotMs + 115);
  }
  void next(0);
}
$('run').onclick = () => run(true);
$('group').onclick = () => run(false);
$('listen').onclick = () => one(current, $('field').classList.contains('example'));
$('medal-case-open').addEventListener('click', stop, { capture: true });
$('medal-case-open').setAttribute('aria-label', 'Open the medal case from this sample match');
function sync() {
  input('gain').value = String(book.volume);
  $('level').textContent = book.volume + '%';
}
$('medal-case').addEventListener('close', sync);
input('gain').oninput = () => {
  input('case-volume').value = input('gain').value;
  input('case-volume').dispatchEvent(new Event('input'));
  sync();
  if (!book.volume) stop();
};
document.addEventListener('visibilitychange', () => {
  if (document.hidden) stop();
});
window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') stop();
});
function showLinkedCall() {
  const key = location.hash.slice(1),
    selected = isMedalId(key) ? key : 'mega';
  group(MEDALS[selected].group, selected);
}
window.addEventListener('hashchange', showLinkedCall);
showLinkedCall();
sync();
