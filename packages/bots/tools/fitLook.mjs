// From the repo root: node --import tsx packages/bots/tools/fitLook.mjs path/to/first-person.dm2
// Offline only. Print anonymous aggregate parameters; never retain clips, maps or identities.
import { readFileSync } from 'node:fs';
import { parseDm2, DM2_PM_TYPE, DM2_PMF } from '../../../apps/client/src/replay/dm2Parser.ts';
import { SIM_TICK_RATE } from '../../sim/src/index.ts';

const files = process.argv.slice(2);
if (!files.length) throw Error('Expected paths to 10 Hz POV .dm2 demos');
const axes = ['yaw', 'pitch'];
const train = [[], []], holdout = [[], []];
const wrap = (d) => d - 360 * Math.round(d / 360);
const rad = Math.PI / 180;
const quantile = (values, q) => values.sort((a,b) => a-b)[Math.floor((values.length-1)*q)];
for (const file of files) {
  const { frames } = parseDm2(readFileSync(file));
  // Chronological 80/20 split within each recording. Never overlap windows across the cut.
  const cut = Math.floor(frames.length * 0.8);
  let run = 0;
  for (let i = 0; i < frames.length; i++) {
    const f = frames[i], p = f.playerState;
    if (i === cut || !f.valid || p.pmType !== DM2_PM_TYPE.NORMAL || !p.gunIndex ||
        p.pmFlags & DM2_PMF.TIME_TELEPORT) {
      run = 0;
      continue;
    }
    if (run) {
      const prev = frames[i-1], q = prev.playerState;
      if (f.segmentIndex !== prev.segmentIndex || f.serverTimeMs - prev.serverTimeMs !== 100 ||
          Math.hypot(...p.origin.map((v,j) => v-q.origin[j])) > 90 ||
          Math.abs(wrap(p.viewAngles[1]-q.viewAngles[1])) > 120 ||
          Math.abs(wrap(p.viewAngles[0]-q.viewAngles[0])) > 60) run = 0;
    }
    if (++run < 4) continue;
    const rows = i < cut ? train : holdout;
    for (let j = 0; j < axes.length; j++) {
      // At time t, previous 100 ms of motion and a desired heading at t+200 ms
      // predict the next 100 ms of motion. In play, the desired heading comes
      // from current navigation or a visible target, never from a future tick.
      const a = (k) => frames[i-k].playerState.viewAngles[1-j];
      const velocity = wrap(a(2)-a(3)), goal = wrap(a(0)-a(2)), step = wrap(a(1)-a(2));
      rows[j].push({velocity, goal, step});
    }
  }
}

function fit(rows, test) {
  if (rows.length < 500 || test.length < 100) throw Error('Insufficient continuous first-person play');
  // Ordinary least squares, zero intercept for left/right symmetry and a stationary fixed point.
  let gg=0, gv=0, vv=0, gs=0, vs=0;
  for (const {velocity:v, goal:g, step:s} of rows) {
    gg+=g*g; gv+=g*v; vv+=v*v; gs+=g*s; vs+=v*s;
  }
  const det = gg*vv - gv*gv;
  if (!(det > 0)) throw Error('Degenerate training data');
  const pull = (gs*vv - gv*vs)/det, inertia = (vs*gg - gv*gs)/det;
  // Preserve the two decay modes of error and velocity when moving from
  // 10 Hz demos to the game clock. The recurrence has determinant inertia
  // and trace 1 + inertia - pull. Reject an unstable fit.
  const dt = 10 / SIM_TICK_RATE, mid = (1 + inertia - pull) / 2;
  if (!(pull > 0 && inertia > 0 && inertia < 1 && mid > 0)) throw Error('Refit with more active turns');
  const b = inertia ** dt, d = mid*mid - inertia;
  const trace = d < 0 ? 2*Math.sqrt(b)*Math.cos(Math.acos(mid/Math.sqrt(inertia))*dt)
    : (mid+Math.sqrt(d))**dt + (mid-Math.sqrt(d))**dt;
  const a = 1 + b - trace;
  const mae = (gain, decay) => test.reduce((n,r) =>
    n+Math.abs(r.step - gain*r.goal - decay*r.velocity), 0) / test.length;
  const q = (p) => quantile(rows.map(r=>Math.abs(r.step)),p);
  return {
    train:rows.length, heldOut:test.length, pull, inertia,
    heldOutMAE:{ stationary:mae(0,0), momentum:mae(0,1), linear:mae(.5,0), fit:mae(pull,inertia) },
    degreesPer100ms: {p50:q(.5), p95:q(.95), p975:q(.975), p99:q(.99)},
    tick:{ pull:a, inertia:b, cruise:q(.95)*rad*dt, peak:q(.975)*rad*dt,
      acceleration:quantile(rows.map(r=>Math.abs(r.step-r.velocity)),.99)*rad*dt*dt },
  };
}
console.log(JSON.stringify(Object.fromEntries(axes.map((name,i)=>[name, fit(train[i],holdout[i])])),
  (_,x)=>typeof x==='number'?Number(x.toFixed(7)):x, 2));
