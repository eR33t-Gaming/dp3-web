import { MEDALS, MEDAL_IDS, type MedalGroup, type MedalId } from '@dp3/sim/medals';
import type { MedalAnnouncer } from '../audio/medalAnnouncer.js';
import type { MedalBook } from '../core/medalBook.js';
import { medalArt, medalColor } from './medalArt.js';

const groups = { all: 'All', chain: 'Chains', streak: 'Streaks', skill: 'Skill', team: 'Team' };
const el = (id: string) => document.getElementById(id)!;

export class MedalCase {
  private readonly dialog = el('medal-case') as HTMLDialogElement;
  private readonly end = el('match-medals') as HTMLButtonElement;
  private readonly openButton = el('medal-case-open');
  private readonly cards = new Map<MedalId, HTMLButtonElement>();
  private selected: MedalId = 'mega';
  private lobbyIcon?: MedalId;
  private filter: MedalGroup | 'all' = 'all';
  private preview = 0;

  constructor(
    private readonly book: MedalBook,
    private readonly announcer: MedalAnnouncer,
    unlock: () => void,
  ) {
    this.updateCount();
    this.openButton.onclick = el('pause-medals').onclick = () => this.open();
    this.end.onclick = () => this.open(this.topMatchMedals()[0]);
    el('case-close').onclick = () => this.dialog.close();
    this.dialog.onclose = () => { this.preview++; this.announcer.stop(); };
    this.dialog.addEventListener('keydown', e => e.stopPropagation());
    this.dialog.onclick = e => {
      if (e.target !== this.dialog) return;
      const r = this.dialog.getBoundingClientRect();
      if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) this.dialog.close();
    };
    for (const key of Object.keys(groups) as (keyof typeof groups)[]) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = groups[key];
      btn.dataset.group = key;
      btn.onclick = () => this.filterBy(key);
      el('case-filters').append(btn);
    }
    el('case-listen').onclick = async () => {
      const token = ++this.preview;
      unlock();
      const played = await announcer.preview(this.selected);
      if (token !== this.preview) return;
      el('case-error').hidden = played;
      if (!played) el('case-error').textContent = book.volume ? 'Preview unavailable' : 'Raise the volume to preview';
    };
    el('case-target').onclick = () => {
      this.book.target = this.book.target === this.selected ? undefined : this.selected;
      this.book.save();
      this.select(this.selected);
      this.updateCount();
      if (!this.end.hidden) this.showResult();
    };
    const mode = el('case-mode') as HTMLSelectElement;
    const volume = el('case-volume') as HTMLInputElement;
    mode.value = book.mode;
    volume.value = String(book.volume);
    el('case-level').textContent = book.volume + '%';
    mode.onchange = () => {
      announcer.stop();
      book.mode = mode.value === 'off' || mode.value === 'all' ? mode.value : 'highlights';
      book.save();
    };
    volume.oninput = () => {
      book.volume = volume.valueAsNumber;
      el('case-level').textContent = book.volume + '%';
      announcer.updateVolume();
    };
    volume.onchange = () => book.save();
  }

  updateCount(): void {
    const { unlocked, target } = this.book;
    const count = unlocked + ' / ' + MEDAL_IDS.length;
    el('medal-total').textContent = count;
    if (this.lobbyIcon !== (target ?? 'mega')) {
      this.lobbyIcon = target ?? 'mega';
      this.openButton.querySelector('svg')?.remove();
      this.openButton.prepend(medalArt(this.lobbyIcon));
    }
    const focus = target ? 'Tracking ' + MEDALS[target].name : '';
    el('medal-focus').hidden = !focus;
    el('medal-focus').textContent = focus;
    this.openButton.title = focus || 'See your medals and hear the calls';
    this.openButton.setAttribute('aria-label', 'Medals · ' + count + ' collected ' + focus);
  }

  private open(id?: MedalId): void {
    this.announcer.stop();
    this.selected = id ?? this.book.target ?? this.topMatchMedals()[0] ??
      (this.book.unlocked ? this.book.next : undefined) ?? 'mega';
    el('case-score').textContent = this.book.unlocked + ' / ' + MEDAL_IDS.length;
    el('case-best').textContent = 'Best chain  ' + (this.book.best ? this.book.best + '×' : '—');
    this.filterBy('all');
    this.dialog.showModal();
    this.dialog.scrollTop = 0;
  }

  private filterBy(filter: keyof typeof groups): void {
    this.filter = filter;
    for (const child of el('case-filters').children) {
      child.setAttribute('aria-pressed', String((child as HTMLElement).dataset.group === filter));
    }
    const grid = el('case-grid');
    grid.replaceChildren();
    this.cards.clear();
    for (const id of MEDAL_IDS) {
      const def = MEDALS[id];
      if (this.filter !== 'all' && def.group !== this.filter) continue;
      const btn = document.createElement('button');
      const n = this.book.totals[id] ?? 0;
      btn.type = 'button';
      btn.className = 'case-card' + (n ? ' earned' : '');
      btn.style.setProperty('--paint', medalColor(id));
      btn.setAttribute('aria-label', def.name + (n ? ', earned ' + n + ' times' : ', locked'));
      btn.dataset.medal = id;
      const name = document.createElement('span');
      name.textContent = def.name;
      btn.append(medalArt(id), name);
      if (n) {
        const count = document.createElement('small');
        count.textContent = n > 999 ? '999+' : n + '×';
        btn.append(count);
      }
      btn.onclick = () => this.select(id);
      this.cards.set(id, btn);
      grid.appendChild(btn);
    }
    this.select(this.cards.has(this.selected) ? this.selected : this.cards.keys().next().value!);
  }

  private select(id: MedalId): void {
    this.preview++;
    el('case-error').hidden = true;
    this.selected = id;
    for (const [key, card] of this.cards) {
      card.setAttribute('aria-pressed', String(id === key));
      card.classList.toggle('tracked', this.book.target === key);
    }
    const def = MEDALS[id];
    const times = this.book.totals[id];
    const target = this.book.target === id;
    el('case-detail').style.setProperty('--paint', medalColor(id));
    el('case-art').replaceChildren(medalArt(id));
    el('case-state').textContent = groups[def.group] + ' · ' + (times ? 'Earned ' + times + '×' : 'Locked');
    el('case-name').textContent = def.name;
    el('case-rule').textContent = def.rule;
    el('case-target').textContent = target ? 'Tracking ✓' : 'Track';
    el('case-target').setAttribute('aria-pressed', String(target));
  }

  private topMatchMedals(): MedalId[] {
    const ranked = MEDAL_IDS.filter(id => this.book.match[id])
      .sort((a, b) => MEDALS[b].priority - MEDALS[a].priority);
    // Show only the top rung of a chain or streak, leaving room for other plays.
    return ranked.filter((id, i) => {
      const group = MEDALS[id].group;
      return group === 'skill' || group === 'team' || ranked.findIndex(key => MEDALS[key].group === group) === i;
    });
  }

  showResult(): void {
    const top = this.topMatchMedals();
    this.end.hidden = !top.length;
    if (!top.length) return;
    const lead = top[0];
    const goal = this.book.next;
    const caption = document.createElement('strong');
    caption.textContent = (this.book.newThisMatch.has(lead) ? 'New · ' : '') + MEDALS[lead].name;
    const subtitle = document.createElement('span');
    subtitle.textContent = (this.book.matchBest ? 'Best chain ' + this.book.matchBest + '×  ·  ' : '') +
      (goal ? 'Next up · ' + MEDALS[goal].name : 'All medals collected');
    this.end.replaceChildren(...top.slice(0, 3).map(id => medalArt(id)), caption, subtitle, '›');
  }

  reset(): void {
    if (this.dialog.open) this.dialog.close();
    this.end.hidden = true;
    this.announcer.stop();
    this.book.reset();
  }
}
