import { MEDALS, type MedalId } from '@dp3/sim/medals';

const NS = 'http://www.w3.org/2000/svg';
const sheet = new URL('./medals.svg', import.meta.url).href;
const enamel: Record<MedalId, string> = {
  double: '#98dfff', triple: '#6cb7ff', overkill: '#c799ff', mega: '#ffcb58',
  spree: '#59d9ff', rampage: '#ff9158', unstoppable: '#ffd966',
  perfect: '#ffdd80', marksman: '#65ffd3', reversal: '#ac9bff', shutdown: '#ff8175',
  interception: '#56eaff', breakthrough: '#b594ff', last_stand: '#ffb946',
};

export function medalColor(id: MedalId): string {
  return enamel[id];
}

export function medalArt(id: MedalId, doc = document): SVGSVGElement {
  const icon = doc.createElementNS(NS, 'svg');
  icon.setAttribute('aria-hidden', 'true');
  icon.setAttribute('viewBox', '0 0 120 112');
  icon.setAttribute('class', 'field-medal');
  icon.style.color = medalColor(id);
  for (const key of [MEDALS[id].group, id]) {
    const layer = doc.createElementNS(NS, 'use');
    layer.setAttribute('href', sheet + '#' + key);
    icon.appendChild(layer);
  }
  return icon;
}
