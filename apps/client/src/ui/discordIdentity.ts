import { careerSlug } from '@dp3/sim';
import { generateDefaultCallsign } from '../core/settingsStore.js';

type Profile =
  | { enabled: false }
  | { enabled: true; linked: false }
  | { enabled: true; linked: true; name: string; aliases: string[] };

async function request(path = '', body?: Record<string, string>) {
  const res = await fetch('/api/identity' + path, {
    cache: 'no-store', credentials: 'same-origin', redirect: 'error',
    signal: AbortSignal.timeout(8000),
    ...(body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(typeof data?.error === 'string' ? data.error : 'Please try again.');
  return data;
}

export function mountDiscordIdentity(
  callsign: HTMLInputElement,
  updateName: (value: string) => void,
  refreshConnection: () => void,
  available: () => boolean,
) {
  const dialog = document.querySelector<HTMLDialogElement>('#identity')!;
  const open = document.querySelector<HTMLButtonElement>('#identity-open')!;
  const career = document.querySelector<HTMLAnchorElement>('#career-link')!;
  const form = dialog.querySelector('form')!;
  const save = dialog.querySelector<HTMLButtonElement>('#identity-save')!;
  const logout = dialog.querySelector<HTMLButtonElement>('#identity-logout')!;
  const close = dialog.querySelector<HTMLButtonElement>('.id-close')!;
  const name = dialog.querySelector<HTMLInputElement>('#identity-name')!;
  const code = dialog.querySelector<HTMLInputElement>('#identity-code')!;
  const alias = dialog.querySelector<HTMLSelectElement>('#identity-alias')!;
  const feedback = dialog.querySelector<HTMLElement>('#identity-feedback')!;
  let profile: Profile = { enabled: false };
  let working = false;
  let revision = 0;

  function report(text: string, invalid = false) {
    feedback.textContent = text;
    feedback.classList.toggle('invalid', invalid);
  }

  function apply(next: Profile) {
    const wasLinked = profile.enabled && profile.linked;
    profile = next;
    const linked = next.enabled && next.linked;
    open.hidden = !next.enabled;
    career.hidden = !linked;
    if (next.enabled && next.linked) {
      career.href = '/player/' + careerSlug(next.aliases.at(-1) ?? next.name);
    } else career.removeAttribute('href');
    open.classList.toggle('linked', linked);
    open.querySelector('span')!.textContent = linked ? 'Discord linked' : 'Link Discord';
    callsign.readOnly = linked;
    dialog.querySelector<HTMLElement>('#identity-connect')!.hidden = linked;
    dialog.querySelector<HTMLElement>('#identity-linked')!.hidden = !linked;
    dialog.querySelector('h2')!.textContent = linked ? 'Discord linked' : 'Protect your callsign';
    save.textContent = linked ? 'Done' : 'Link Discord';
    logout.hidden = !linked;
    code.disabled = name.disabled = linked;
    if (next.enabled && next.linked) {
      alias.replaceChildren(...next.aliases.map(s => new Option(s, s)));
      alias.value = next.aliases.includes(callsign.value) ? callsign.value : next.name;
      alias.disabled = next.aliases.length < 2;
      updateName(alias.value);
    } else if (wasLinked) {
      updateName(generateDefaultCallsign());
    }
  }

  async function refresh() {
    if (working || !available()) return;
    const id = ++revision;
    try {
      const next: Profile = await request();
      if (id !== revision || working || !available()) return;
      const before = profile;
      apply(next);
      if (before.enabled && next.enabled && (before.linked !== next.linked ||
          (before.linked && next.linked && before.name !== next.name))) refreshConnection();
    } catch {
      // Standalone previews may lack the optional endpoint. Never block guest play.
    }
  }

  async function change(signOut: boolean) {
    if (working || !available()) return;
    revision++;
    working = true;
    save.disabled = logout.disabled = close.disabled = true;
    report(signOut ? 'Signing out…' : 'Checking the code…');
    try {
      if (signOut) await request('/logout', {});
      else await request('/link', { code: code.value.trim(), name: name.value.trim() });
      code.value = '';
      const next: Profile = await request();
      if (!next.enabled || next.linked === signOut) {
        throw new Error('Allow cookies for play.er33t.com, then request another code.');
      }
      apply(next);
      refreshConnection();
      dialog.close();
    } catch (err) {
      report(err instanceof Error && err.name === 'Error' ? err.message : 'Could not reach DP3. Please try again.', true);
    } finally {
      working = false;
      save.disabled = logout.disabled = close.disabled = false;
    }
  }

  open.addEventListener('click', () => {
    if (!available()) return;
    report('');
    name.value = callsign.value;
    alias.value = callsign.value;
    dialog.showModal();
    if (name.disabled) save.focus();
    else code.focus();
  });
  dialog.addEventListener('cancel', e => { if (working) e.preventDefault(); });
  dialog.addEventListener('close', () => { code.value = ''; report(''); });
  dialog.addEventListener('keydown', e => e.stopPropagation());
  close.addEventListener('click', () => dialog.close());
  logout.addEventListener('click', () => void change(true));
  form.addEventListener('submit', e => {
    e.preventDefault();
    if (working) return;
    if (profile.enabled && profile.linked) {
      updateName(alias.value || profile.name);
      dialog.close();
    } else void change(false);
  });
  dialog.querySelector('#identity-copy')!.addEventListener('click', async () => {
    try { await navigator.clipboard.writeText('!dp3 link'); report('Command copied. Paste it in #paintball.'); }
    catch { report('Type !dp3 link in #paintball.'); }
  });
  window.addEventListener('focus', () => void refresh());
  void refresh();
  return {
    rejected(message: string) {
      void refresh();
      if (open.hidden) return;
      callsign.setAttribute('aria-invalid', 'true');
      callsign.addEventListener('input', () => callsign.removeAttribute('aria-invalid'), { once: true });
      if (!dialog.open && !callsign.readOnly && message.includes('protected')) {
        open.click();
        report(message, true);
      }
    },
  };
}
