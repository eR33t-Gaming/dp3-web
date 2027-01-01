import { getTeamColor, type TeamColor } from '@dp3/bsp';
import type { WorldSnapshot } from '@dp3/sim';
import { formatMatchClock } from '../../ui/dp2HudWidgets.js';
import { canvas, surfaceTexture } from './geometry.js';

const colors: Record<TeamColor, string> = {
  red: '#d3223c',
  blue: '#0066cf',
  yellow: '#dca814',
  purple: '#7737bb',
};
export type ScreenInput = Pick<
  WorldSnapshot,
  'mapName' | 'scores' | 'teamColors' | 'activeTeamCount' | 'matchTimeRemainingMs' | 'matchOver'
>;

// Both sidelines use one texture. No camera, video element, render target,
// extra network state or redraws on frames with an unchanged score and clock.
export function createEventScreen() {
  const ctx = canvas(768, 256);
  const texture = surfaceTexture(ctx);
  const ink = '#0b141c',
    lime = '#d8ff40',
    white = '#f8f9ee';
  let active = false,
    a = 0,
    b = 0,
    seconds = 0,
    over = false;
  let left: TeamColor = 'red',
    right: TeamColor = 'blue';
  function type(text: string, x: number, y: number, size: number, tint: string, maxWidth: number) {
    ctx.fillStyle = tint;
    ctx.font = '1000 ' + size + 'px "Arial Black", Arial, sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText(text, x, y, maxWidth);
  }
  function stripes(x: number, w: number, count: number, tint: string) {
    ctx.fillStyle = tint;
    for (let j = 0; j < count; j++) ctx.fillRect(x + j * w * 1.55, 0, w, 256);
  }
  function team(x: number, team: TeamColor, score: number) {
    ctx.save();
    ctx.translate(x, 0);
    ctx.fillStyle = colors[team];
    ctx.fillRect(0, 0, 202, 256);
    stripes(4, 14, 9, '#ffffff12');
    ctx.fillStyle = '#00000066';
    ctx.fillRect(0, 0, 202, 57);
    type(team.toUpperCase(), 100, 43, 38, white, 178);
    type(String(score), 101, 220, 168, white, 186);
    ctx.restore();
  }
  function paint() {
    ctx.fillStyle = ink;
    ctx.fillRect(0, 0, 768, 256);
    ctx.save();
    ctx.transform(1, 0, -0.16, 1, 19, 0);
    stripes(-18, 46, 12, '#121f28');
    if (active) {
      team(-12, left, a);
      team(580, right, b);
      type('BLITZ', 384, 81, 68, white, 310);
      type(over ? 'FINAL' : seconds < 0 ? 'OPEN' : formatMatchClock(seconds * 1000), 384, 194, 112, lime, 328);
      ctx.fillStyle = lime;
      ctx.fillRect(257, 219, 251, 7);
    } else {
      type('BLITZ', 383, 155, 142, white, 533);
      type('O  P  E  N', 383, 214, 45, lime, 343);
      for (const u of [-12, 712]) stripes(u, 17, 3, lime);
    }
    ctx.restore();
    ctx.fillStyle = '#00000021';
    for (let y = 0; y < 256; y += 3) ctx.fillRect(0, y, 768, 0.66);
    texture.needsUpdate = true;
  }
  paint();
  const update = (s: ScreenInput | null) => {
    if (!s || s.mapName !== 'blitz' || s.activeTeamCount === 4) {
      if (active) {
        active = false;
        paint();
      }
      return;
    }
    const t = s.matchTimeRemainingMs;
    const next = typeof t === 'number' && Number.isFinite(t) ? Math.max(0, Math.ceil(t / 1000)) : -1;
    const one = getTeamColor(s.teamColors, 1),
      two = getTeamColor(s.teamColors, 2);
    if (
      active &&
      a === s.scores[1] &&
      b === s.scores[2] &&
      left === one &&
      right === two &&
      over === !!s.matchOver &&
      seconds === next
    )
      return;
    a = s.scores[1];
    b = s.scores[2];
    left = one;
    right = two;
    active = true;
    seconds = next;
    over = !!s.matchOver;
    paint();
  };
  return { texture, update };
}
