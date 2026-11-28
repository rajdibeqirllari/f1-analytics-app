/** Engine-sound model tests (run with the motion tests: `npm run test:motion` in frontend/). Pure functions only:
 * telemetry interpolation across shifts, loop-ladder weights, and the speed-based drive model. */
import {DriveModel, GEAR_KMH, ladder, parseTelemetry, teleAt, teamProfile} from './engineSound';

let failed = 0, passed = 0; const fails: string[] = [];
function check(name: string, ok: boolean, detail = '') { if (ok) passed++; else { failed++; fails.push(`${name} ${detail}`); } }

export function runEngineSound() {
 // --- team mapping (only verified profiles)
 check('team ferrari', teamProfile('Ferrari') === 'ferrari');
 check('team red bull', teamProfile('Red Bull Racing') === 'redbull');
 check('no guessed team', teamProfile('Racing Bulls') === undefined && teamProfile('McLaren') === undefined, String(teamProfile('Racing Bulls')));

 // --- telemetry: a gear change between two 4 Hz samples lands at the midpoint, each side keeps its own slope
 const T0 = 1000;
 const raw = {status: 'ready', cars: {'44': {t: [0, 0.25, 0.5, 0.75, 1.0], rpm: [10000, 10500, 11000, 10300, 10700], gear: [3, 3, 3, 4, 4],
  thr: [100, 100, 100, 100, 100], brk: [0, 0, 0, 0, 0], v: [150, 155, 160, 165, 170]}}};
 const tel = parseTelemetry(raw, T0).get('44')!;
 const a = teleAt(tel, T0 + 0.6)!, b = teleAt(tel, T0 + 0.65)!;
 check('pre-shift keeps rising', a.gear === 3 && a.rpm > 11000, JSON.stringify(a));
 check('post-shift drops at once', b.gear === 4 && b.rpm < 10300, JSON.stringify(b));
 check('no shift smear', a.rpm - b.rpm > 700, `${a.rpm} -> ${b.rpm}`);
 check('throttle 0..1', Math.abs(a.thr - 1) < 1e-6);
 check('outside window', teleAt(tel, T0 + 3) === null && teleAt(tel, T0 - 1) === null);
 const gap = parseTelemetry({status: 'ready', cars: {'1': {t: [0, 2], rpm: [9000, 9000], gear: [4, 4], thr: [0, 0], brk: [0, 0], v: [100, 100]}}}, 0).get('1')!;
 check('gap > 1.2 s = no data', teleAt(gap, 1) === null);
 check('not ready = nothing', parseTelemetry({status: 'loading'}, 0).size === 0);

 // --- ladder: equal power between the two nearest loops, never more than two
 const rpms = [6000, 8000, 10000, 12000];
 for (const r of [5000, 6000, 7000, 9100, 11999, 13000]) {
  const L = ladder(rpms, r);
  const p = L.w.reduce((s, w) => s + w * w, 0), n = L.w.filter(w => w > 1e-6).length;
  check(`ladder power ${r}`, Math.abs(p - 1) < 1e-6, String(p));
  check(`ladder two loops ${r}`, n <= 2, String(n));
 }
 const mid = ladder(rpms, 9000);
 check('ladder rates', Math.abs(mid.rate[1] - 9000 / 8000) < 1e-9 && Math.abs(mid.rate[2] - 0.9) < 1e-9);

 // --- drive model: full-throttle run 100 -> 320 km/h, then braking to 100: ordered shifts, no hunting
 const m = new DriveModel();
 let t = 0, v = 100 / 3.6; const dt = 1 / 30;
 const gears: number[] = [], rpmsSeen: number[] = [];
 for (let it = 0; v < 320 / 3.6 && it < 3000; it++) { const d = m.step(v, dt, t, false, false); gears.push(d.gear); rpmsSeen.push(d.rpm); v += aFullish(v) * dt; t += dt; }
 const ups = gears.filter((g, i) => i && g !== gears[i - 1]);
 check('upshifts only on acceleration', ups.every((g, i) => i === 0 || g > ups[i - 1]), ups.join(','));
 check('reaches 8th', gears[gears.length - 1] === 8, String(gears[gears.length - 1]));
 check('revs stay in band on throttle', Math.max(...rpmsSeen.slice(30)) < 12500 && Math.min(...rpmsSeen.slice(30)) > 9000,
  `${Math.min(...rpmsSeen.slice(30)).toFixed(0)}..${Math.max(...rpmsSeen.slice(30)).toFixed(0)}`);
 const braking: number[] = [];
 for (let k = 0; k < 90; k++) { const d = m.step(v, dt, t, false, false); braking.push(d.gear); check('lift-off on braking', k < 8 || d.thr < 0.15, `k ${k} thr ${d.thr}`); v = Math.max(100 / 3.6, v - 40 * dt); t += dt; }
 const downs = braking.filter((g, i) => i && g !== braking[i - 1]);
 check('downshifts only on braking', downs.every((g, i) => i === 0 || g < downs[i - 1]), downs.join(','));
 check('down to a low gear', braking[braking.length - 1] <= 3, String(braking[braking.length - 1]));
 // hold a speed right at an upshift point with throttle wobble: no A-B-A within 1.2 s
 const h = new DriveModel(); const changes: number[] = []; let prev = -1;
 for (let k = 0; k < 600; k++) {
  const kmh = GEAR_KMH[4] * 11750 / 11800 + Math.sin(k / 7) * 2.5;
  const d = h.step(kmh / 3.6, dt, k * dt, false, false);
  if (prev >= 0 && d.gear !== prev) changes.push(k * dt);
  prev = d.gear;
 }
 const hunting = changes.filter((c, i) => i >= 2 && c - changes[i - 2] < 1.2).length;
 check('no hunting at a shift point', hunting === 0, `${changes.length} changes`);
 // parked: idle revs, no throttle, no revving
 const p = new DriveModel(); let maxThr = 0, last = p.step(0, dt, 0, true, true);
 for (let k = 1; k < 120; k++) { last = p.step(0, dt, k * dt, true, true); maxThr = Math.max(maxThr, last.thr); }
 check('parked idles', last.gear === 0 && Math.abs(last.rpm - 3600) < 150 && maxThr === 0, JSON.stringify(last));
 // pit lane at 80 km/h: first gear on the limiter
 const q = new DriveModel(); let d = q.step(80 / 3.6, dt, 0, true, false);
 for (let k = 1; k < 90; k++) d = q.step(80 / 3.6, dt, k * dt, true, false);
 check('pit limiter', d.gear === 1 && d.limiter && d.rpm > 8000 && d.rpm < 9800, JSON.stringify(d));
 // a data correction (jump of 40 m/s in one frame) is not an acceleration
 const c = new DriveModel(); c.step(50, dt, 0, false, false); c.step(50, dt, dt, false, false);
 const j = c.step(90, dt, 2 * dt, false, false);
 check('correction is not throttle', j.thr < 0.9, JSON.stringify(j));

 console.log(`engine sound: ${passed} passed, ${failed} failed`);
 for (const f of fails) console.log('  FAIL', f);
 return failed;
}

/** rough full-throttle acceleration for the synthetic run (m/s²) */
function aFullish(v: number) { return Math.min(13, 900 / Math.max(v, 8)) - 0.00085 * v * v - 0.3; }
