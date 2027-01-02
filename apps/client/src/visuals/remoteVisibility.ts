import { SURRENDER_MS, type EliminatedPose, type PlayerSnapshot } from '@dp3/sim';

export interface RemoteLife {
  alive: boolean;
  isSpectator: boolean;
  eliminatedPose: EliminatedPose;
  surrenderDeadlineMs: number;
}

interface RemoteModel {
  rig: { root: { visible: boolean } };
}

/** Start the local fallback clock once per elimination, even on a repeated packet. */
export function surrenderDeadline(
  previous: RemoteLife | undefined,
  player: Pick<PlayerSnapshot, 'alive' | 'isSpectator' | 'eliminatedPose'>,
  nowMs: number,
): number {
  if (player.alive || player.isSpectator || !player.eliminatedPose || player.eliminatedPose === 'none') return 0;
  return previous && !previous.alive ? previous.surrenderDeadlineMs : nowMs + SURRENDER_MS;
}

export function showLiveRemote(
  remote: RemoteModel & RemoteLife,
  nowMs: number,
  hidden: boolean,
): boolean {
  const tagged = remote.eliminatedPose !== 'none' && nowMs < remote.surrenderDeadlineMs;
  const show = !hidden && !remote.isSpectator && (remote.alive || tagged);
  remote.rig.root.visible = show;
  return show;
}

/** Live rigs can include a substitute who had not joined at the time of the replay. */
export function syncKillcamVisibility(
  remotes: ReadonlyMap<string, RemoteModel>,
  players: readonly Pick<PlayerSnapshot, 'id' | 'alive' | 'isSpectator'>[],
  focusPlayerId: string | null,
): void {
  for (const remote of remotes.values()) remote.rig.root.visible = false;
  for (const p of players) {
    if (!p.alive || p.isSpectator || p.id === focusPlayerId) continue;
    const remote = remotes.get(p.id);
    if (remote) remote.rig.root.visible = true;
  }
}
