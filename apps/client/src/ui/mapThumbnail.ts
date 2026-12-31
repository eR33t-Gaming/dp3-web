// Lobby-only artwork. Unrecognized arenas use the CSS fallback, never a different map.
export function mapThumbnail(name: string, backdrop = false): HTMLElement {
  const frame = document.createElement('span');
  frame.className = 'map-thumbnail';
  frame.setAttribute('aria-hidden', 'true');
  if (!/^[a-z0-9_-]{1,64}$/.test(name)) return frame;
  const image = document.createElement('img');
  image.alt = '';
  image.loading = backdrop ? 'eager' : 'lazy';
  image.decoding = 'async';
  image.fetchPriority = backdrop ? 'high' : 'low';
  image.addEventListener('error', () => image.remove(), { once: true });
  image.src = '/arenas/' + (backdrop ? 'wide/' : '') + name + '.webp';
  frame.appendChild(image);
  return frame;
}

/** Keep the existing map select as the single source of truth for Play and Practice. */
export function mountArenaPicker(
  select: HTMLSelectElement,
  label: (map: string) => string,
  onPick: (map: string) => void,
) {
  const stage = document.getElementById('arena-stage')!;
  const caption = document.getElementById('arena-name')!;
  const rail = document.getElementById('arena-rail')!;
  let current = '';
  let railKey = '';
  return (force = false) => {
    const name = select.value;
    if (!name || (name === current && !force)) return;
    if (name !== current) {
      current = name;
      stage.replaceChildren(mapThumbnail(name, true));
      caption.textContent = label(name);
    }
    const maps = Array.from(select.options, (o) => o.value);
    const choices = ['pbcup', 'castle1', 'airtime', 'blitz'].filter((m) => maps.includes(m));
    if (!choices.includes(name)) choices.splice(3, 1, name);
    const key = choices.join('|');
    if (key !== railKey) {
      railKey = key;
      rail.replaceChildren();
      for (const map of choices) {
        const button = document.createElement('button');
        button.type = 'button';
        button.dataset.arena = map;
        button.setAttribute('aria-label', 'Select ' + label(map));
        button.append(mapThumbnail(map), label(map));
        button.addEventListener('click', () => {
          if (select.value !== map) onPick(map);
        });
        rail.appendChild(button);
      }
    }
    for (const button of rail.querySelectorAll('button')) {
      button.setAttribute('aria-pressed', String(button.dataset.arena === name));
    }
  };
}
