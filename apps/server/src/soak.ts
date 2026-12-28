import { BotDirector } from '@dp3/bots';
import { MatchWorld, SIM_TICK_RATE } from '@dp3/sim';
import { MapRepository } from './mapRepo.js';

const maps = new MapRepository();
const testMaps = maps.listCatalog().slice(0, 4).map((m) => m.name);

console.log(`[Soak] Running 64Hz 8-bot CTF soak across: ${testMaps.join(', ')}`);

for (const mapName of testMaps) {
  const map = maps.getMap(mapName);
  const world = new MatchWorld(`soak_${mapName}`, mapName, map, 'ctf');
  const bots = new BotDirector(world);
  for (let i = 0; i < 8; i++) {
    world.addPlayer(`bot_${i}`, bots.nextBotCallsign(), true);
  }

  let totalSplats = 0;
  const start = performance.now();
  const totalTicks = SIM_TICK_RATE * 20; // 20 simulated seconds per map
  for (let t = 0; t < totalTicks; t++) {
    bots.updateBots();
    const { tickSplats } = world.step();
    totalSplats += tickSplats.length;
  }
  const elapsedMs = performance.now() - start;
  const totalKills = [...world.players.values()].reduce((s, p) => s + p.kills, 0);
  console.log(
    `[Soak] ${mapName.padEnd(18)} | ${totalTicks} ticks in ${elapsedMs.toFixed(1)}ms (${(elapsedMs / totalTicks).toFixed(3)}ms/tick) | splats=${totalSplats} kills=${totalKills} score=${world.scores[1]}-${world.scores[2]}`,
  );
}
