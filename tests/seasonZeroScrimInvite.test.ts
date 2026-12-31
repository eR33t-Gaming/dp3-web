import { describe, expect, it } from 'vitest';
import { LobbyInvite, parseScrimDeepLinkIntent, roomHistoryPath } from '../apps/client/src/ui/lobbyInvite.js';
import { buildScrimInviteUrl } from '../apps/client/src/ui/scrimPanel.js';

describe('Season Zero lobby invite routing', () => {
  it('auto-spectates the Discord scrim once, ignoring conflicting public room IDs', () => {
    const invite = parseScrimDeepLinkIntent('?scrim=foo&map=pbcup&spectate=1', '/');
    expect(invite.takeJoin('auto', 'room-1')).toEqual({
      scrimSlug: 'foo', roomId: undefined, spectate: true,
    });
    expect(invite.takeJoin('auto', null)).toBeNull();
  });

  it.each(['spectate', 'play'] as const)('keeps an early %s private and cancels startup auto-join', (action) => {
    const invite = parseScrimDeepLinkIntent('?spectate=caster', '/scrim/FOO/');
    expect(invite.takeJoin(action, null)).toEqual({
      scrimSlug: 'foo', roomId: undefined, spectate: action === 'spectate',
    });
    expect(invite.takeJoin('auto', null)).toBeNull();
    expect(invite.takeJoin(action, null)?.scrimSlug).toBe('foo');
  });

  it('keeps ordinary player invites private when the lobby Spectate button is clicked', () => {
    const invite = parseScrimDeepLinkIntent('?scrim=foo', '/');
    expect(invite.takeJoin('auto', null)).toBeNull();
    expect(invite.takeJoin('spectate', null)).toMatchObject({ scrimSlug: 'foo', spectate: true });
  });

  it.each([
    ['?scrim=&spectate=1', '/'],
    ['?scrim=bad%20slug&spectate=1', '/'],
    ['?spectate=1', '/scrim/a/b'],
    ['?spectate=1', '/scrim/'],
    ['?spectate=1', '/scrim%2Ffoo'],
    ['?spectate=1&room=scrim-foo', '/'],
    ['?scrim=&spectate=1', '/scrim/old'],
  ])('blocks invalid private destinations %s %s until cleared', (search, path) => {
    const invite = parseScrimDeepLinkIntent(search, path);
    expect(invite.invalid).toBe(true);
    for (const action of ['auto', 'play', 'spectate'] as const) {
      expect(invite.takeJoin(action, 'room-1')).toBeNull();
    }
    expect(new LobbyInvite().takeJoin('play', null)).toMatchObject({ spectate: false });
  });

  it('keeps a rejected room private and clears the error on retry', () => {
    const invite = parseScrimDeepLinkIntent('?scrim=team&spectate=1', '/');
    expect(invite.takeJoin('auto', null)?.spectate).toBe(true);
    invite.rejection = 'Scrim room is full.';
    expect(invite.allowsPublicJoin('room-1')).toBe(false);
    expect(invite.takeJoin('spectate', 'room-1')).toEqual({
      scrimSlug: 'team', roomId: undefined, spectate: true,
    });
    expect(invite.rejection).toBeNull();
  });

  it('keeps ordinary public rooms and quick play available', () => {
    const invite = parseScrimDeepLinkIntent('?room=room-2&spectate=true', '/');
    expect(invite.takeJoin('auto', 'room-2')).toEqual({
      roomId: 'room-2', scrimSlug: undefined, spectate: true,
    });
    expect(invite.takeJoin('play', null)).toEqual({
      roomId: undefined, scrimSlug: undefined, spectate: false,
    });
  });

  it('prefers an explicit slug and removes previous private paths from copied links', () => {
    expect(parseScrimDeepLinkIntent('?scrim=new', '/scrim/old').scrimSlug).toBe('new');
    expect(buildScrimInviteUrl('new', 'https://play.test/scrim/old/?scrim=old')).toBe(
      'https://play.test/?scrim=new',
    );
    expect(buildScrimInviteUrl('new', '/scrim/old')).toBe('/?scrim=new');
    expect(buildScrimInviteUrl('new', '/game/')).toBe('/game/?scrim=new');
  });

  it('blocks stale public clicks until cleared and always rejects raw private IDs', () => {
    const pending = parseScrimDeepLinkIntent('?scrim=foo', '/');
    expect(pending.allowsPublicJoin('room-1')).toBe(false);
    expect(parseScrimDeepLinkIntent('?scrim=', '/').allowsPublicJoin()).toBe(false);
    const cleared = new LobbyInvite();
    expect(cleared.allowsPublicJoin('scrim-foo')).toBe(false);
    expect(cleared.allowsPublicJoin('room-1')).toBe(true);
    expect(cleared.allowsPublicJoin()).toBe(true);
  });

  it('preserves map, mode and spectator role on refresh, then drops private details on public switch', () => {
    const url = new URL('https://play.test/scrim/old?room=room-1&scrim=old');
    const watching = roomHistoryPath(url, 'scrim-new', 'pbcup', 'elim', 'new', true);
    expect(watching).toBe('/?scrim=new&map=pbcup&mode=elim&spectate=1');
    const playing = roomHistoryPath(new URL(watching, url), 'scrim-new', 'pbcup', 'ctf', 'new', false);
    expect(playing).toBe('/?scrim=new&map=pbcup');
    expect(roomHistoryPath(new URL('https://play.test/scrim/old?scrim=old&spectate=1'), 'room-1', 'pbcup', 'ctf'))
      .toBe('/?room=room-1&map=pbcup');
  });
});
