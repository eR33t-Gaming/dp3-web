import type { TeamColor } from '@dp3/bsp';

// HUD contrast is independent of the paint and model palettes in the world.
export const HUD_TEAM_COLORS: Readonly<Record<TeamColor, string>> = Object.freeze({
  red: '#ff747e',
  blue: '#66c0ff',
  purple: '#c694ff',
  yellow: '#ffd24c',
});

/** Private room IDs contain the invite itself. Keep it off the match overlay. */
export function displayRoomName(roomId: string): string {
  return /^scrim-/i.test(roomId.trim()) ? 'Private scrim' : roomId;
}

/** Only shorten the generated prefix when the server has identified a bot. */
export function displayPlayerName(name: string, isBot?: boolean): string {
  return isBot ? name.replace(/^\[BOT\]\s+/i, '') || name : name;
}

/** A kill record contains names and team numbers, but no bot bit or player id. */
export function feedPlayerName(
  name: string,
  team: number,
  players: readonly { name: string; team: number; isBot: boolean }[],
): string {
  let bot = false;
  for (const player of players) {
    if (player.team !== team || player.name !== name) continue;
    if (!player.isBot) return name;
    bot = true;
  }
  return displayPlayerName(name, bot);
}

export function updateText(el: HTMLElement | null, value: string): void {
  if (el && el.textContent !== value) el.textContent = value;
}
