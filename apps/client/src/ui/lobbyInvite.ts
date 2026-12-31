import { parseScrimDeepLink } from './scrimPanel.js';
import { parseSpectateDeepLink } from './spectatorBroadcastHud.js';

export function publicLobbyPath(pathname: string): string {
  return /^\/scrim(?:\/|%2f|$)/i.test(pathname) ? '/' : pathname;
}

export function parseScrimDeepLinkIntent(search: string, pathname: string) {
  // Explicit ?scrim wins over a stale path. A bad query never falls back to that path.
  const params = new URLSearchParams(search);
  const scrim = parseScrimDeepLink(search, pathname);
  const hasPrivateTarget = params.has('scrim') || publicLobbyPath(pathname) !== pathname ||
    /^scrim-/i.test(params.get('room')?.trim() ?? '');
  return new LobbyInvite(scrim?.slug, hasPrivateTarget && !scrim, parseSpectateDeepLink(search));
}

export function roomHistoryPath(
  url: URL, roomId: string, mapName: string, mode: string, slug?: string, spectate?: boolean,
): string {
  if (slug) {
    url.search = '';
    url.searchParams.set('scrim', slug);
  } else {
    url.searchParams.delete('scrim');
    url.searchParams.set('room', roomId);
  }
  url.searchParams.set('map', mapName);
  if (mode !== 'ctf') url.searchParams.set('mode', mode);
  else url.searchParams.delete('mode');
  if (spectate) url.searchParams.set('spectate', '1');
  else url.searchParams.delete('spectate');
  return publicLobbyPath(url.pathname) + url.search;
}

export class LobbyInvite {
  rejection: string | null = null;

  constructor(
    readonly scrimSlug?: string,
    readonly invalid = false,
    public autoSpectate = false,
  ) {}

  // Private room IDs are never valid inputs to the server's public room assignment.
  allowsPublicJoin(roomId?: string): boolean {
    return !this.invalid && !this.scrimSlug && !/^scrim-/i.test(roomId ?? '');
  }

  // Manual actions can run while startup is still fetching lobby metadata.
  takeJoin(action: 'auto' | 'spectate' | 'play', roomId: string | null) {
    if (action === 'auto' && !this.autoSpectate) return null;
    this.autoSpectate = false;
    if (this.invalid) return null;
    this.rejection = null;
    return {
      roomId: this.scrimSlug ? undefined : roomId ?? undefined,
      scrimSlug: this.scrimSlug,
      spectate: action !== 'play',
    };
  }
}
