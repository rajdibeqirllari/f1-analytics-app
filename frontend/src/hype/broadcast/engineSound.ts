/** Engine sound for the 3D Broadcast: local loop ladders (v2) driven by the displayed car, mixed per camera.
 *
 * Inputs per car, at the displayed instant only (so it follows the picture through seeks, pauses, live delay):
 *  - real OpenF1 car_data (rpm, gear, throttle) when the server sent it for this window, it is sync-checked
 *    (services/engine_telemetry.py) and it agrees with the drawn car's speed; else
 *  - a speed-based model (`DriveModel`): gear ratios measured from 2026 car_data, upshift ~11.8k, downshifts that keep
 *    the revs up under braking, lift-off from the drawn car's deceleration, pit limiter, idle when parked.
 * Loops (services/broadcast_loops.py) sit on the mod's own rpm map; each set is a ladder of steady recordings with
 * measured native rpm, blended between the two nearest so no loop is stretched far.
 * Perspectives: TV Pod (exposed onboard + speed wind), Cockpit (closer, helmet-muffled), Broadcast/trackside (exterior
 * near/far recordings, distance, air absorption, exhaust directivity, Doppler, up to three cars).
 * A compressor on the bus keeps several passing cars from clipping; team radio ducks the whole mix. */
import type {PerspectiveCamera} from 'three';
import type {Buffer, DriverMeta, Pose} from './data';
import {radioPlaying} from './audioBus';

const PROFILES = ['ferrari', 'redbull'] as const;
type Team = typeof PROFILES[number];
type SetName = 'int_on' | 'int_off' | 'ext_on' | 'ext_off' | 'far_on';
const SETS: SetName[] = ['int_on', 'int_off', 'ext_on', 'ext_off', 'far_on'];
type LayerInfo = {file: string; rpm: number; sample: string};
type ProfileJson = {version: number; sets: Record<SetName, LayerInfo[]>; idle: {file: string; rpm: number}; wind: {file: string}};
type Layer = {buffer: AudioBuffer; rpm: number};
type Bank = {sets: Record<SetName, Layer[]>; idle: Layer; wind: AudioBuffer};
export type View = 'pod' | 'cockpit' | 'trackside';

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
const smooth = (a: number, b: number, x: number) => { const t = clamp((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };
const BASE = '/api/live/engine-audio';

export function teamProfile(team: string): Team | undefined {
 const key = (team || '').toLowerCase().replace(/[^a-z]/g, '');
 return PROFILES.find(p => key.includes(p));
}

// ------------------------------------------------------------------------------------------------ drive model
/** km/h at 11,800 rpm per gear, median of 2026 Qatar FP3 car_data (HAM, VER). */
export const GEAR_KMH = [0, 105, 132, 161, 190, 225, 260, 298, 336];
const RPM_REF = 11800, UPSHIFT = 11750, REDLINE = 12300, IDLE_RPM = 3600, PIT_KMH = 80;
const rpmIn = (gear: number, kmh: number) => RPM_REF * kmh / GEAR_KMH[Math.max(1, gear)];

export type Drive = {rpm: number; thr: number; gear: number; shift: 'up' | 'down' | null; limiter: boolean; off: boolean; src: 'telemetry' | 'model'};
export type TeleSample = {rpm: number; gear: number; thr: number; brk: boolean; v: number};

/** Full-throttle / coasting longitudinal acceleration (m/s²) at v m/s: power-limited drive vs drag + engine braking. */
const aFull = (v: number) => Math.min(13, 900 / Math.max(v, 8)) - 0.00085 * v * v - 0.3;
const aCoast = (v: number) => -(1.2 + 0.00085 * v * v);

/** Speed-based gear/rpm/throttle model with hysteresis and minimum times between shifts (no hunting). */
export class DriveModel {
 gear = 0; rpm = IDLE_RPM; thr = 0; private v = 0; private a = 0; private lastShift = -1e9; private lastDown = -1e9; private init = false;
 /** Forget the history (seek, new car, data correction): next step starts from the speed alone. */
 snap() { this.init = false; }
 /** Follow real telemetry while it is used, so a hand-over back to the model continues from the same gear and revs. */
 adopt(gear: number, rpm: number, thr: number, t: number) {
  if (gear > 0 && gear !== this.gear) { this.lastShift = t; if (gear < this.gear) this.lastDown = t; }
  if (gear > 0) this.gear = gear;
  this.rpm = rpm; this.thr = thr; this.init = true;
 }
 step(v: number, dt: number, t: number, pitLane: boolean, parked: boolean): Drive {
  const kmh = v * 3.6;
  if (!this.init) {
   this.init = true; this.v = v; this.a = 0;
   this.gear = kmh < 3 ? 0 : Math.max(1, GEAR_KMH.findIndex((g, i) => i > 0 && rpmIn(i, kmh) < 11300));
   if (this.gear < 0) this.gear = 8;
   this.lastShift = t;
  }
  // acceleration from the drawn speed, smoothed (~0.25 s); a jump the car cannot do is a data correction
  const raw = (v - this.v) / Math.max(dt, 1e-3);
  if (Math.abs(raw) > 60) { this.v = v; return this.out(null, pitLane, parked, kmh); }
  this.a += (clamp(raw, -50, 15) - this.a) * (1 - Math.exp(-dt / 0.25));
  this.v = v;
  let shift: Drive['shift'] = null;
  if (parked || kmh < 3) {
   this.gear = 0; this.thr = 0; this.rpm += (IDLE_RPM - this.rpm) * (1 - Math.exp(-dt / 0.35));
   return this.out(null, pitLane, parked, kmh);
  }
  const lo = aCoast(v), hi = aFull(v);
  const thr = clamp((this.a - lo) / Math.max(1, hi - lo), 0, 1);
  this.thr += (thr - this.thr) * (1 - Math.exp(-dt / 0.08));
  if (this.gear < 1) this.gear = 1;
  if (pitLane && kmh < 95) {
   // pit lane: first gear on the limiter (car_data: ~8,850 rpm, gear 1 at 80 km/h)
   if (this.gear !== 1 && t - this.lastShift > 0.25) { shift = this.gear > 1 ? 'down' : 'up'; this.gear = this.gear > 1 ? this.gear - 1 : 1; this.lastShift = t; }
  } else {
   const now = rpmIn(this.gear, kmh);
   const sinceShift = t - this.lastShift;
   if (this.gear < 8 && sinceShift > 0.18 && (now >= UPSHIFT && this.thr > 0.35 || now >= REDLINE) && t - this.lastDown > 0.5) {
    this.gear++; shift = 'up'; this.lastShift = t;
   } else if (this.gear > 1 && sinceShift > 0.15) {
    const below = rpmIn(this.gear - 1, kmh);
    const lifting = this.thr < 0.3;
    if (below < 11400 && (lifting ? now < 10300 : now < 8200)) { this.gear--; shift = 'down'; this.lastShift = this.lastDown = t; }
   }
  }
  const target = clamp(rpmIn(this.gear, kmh), 4200, REDLINE + 200);
  // revs follow the wheels; a shift changes them at once (gearbox), otherwise a short lag
  this.rpm = shift ? target : this.rpm + (target - this.rpm) * (1 - Math.exp(-dt / 0.05));
  return this.out(shift, pitLane, parked, kmh);
 }
 private out(shift: Drive['shift'], pitLane: boolean, parked: boolean, kmh: number): Drive {
  const limiter = pitLane && kmh > PIT_KMH - 8 && kmh < PIT_KMH + 6 && !parked;
  return {rpm: this.rpm, thr: limiter ? Math.max(this.thr, 0.7) : this.thr, gear: this.gear, shift, limiter, off: false, src: 'model'};
 }
}

// ------------------------------------------------------------------------------------------------ telemetry
type TeleCar = {t: Float64Array; rpm: Float32Array; gear: Int8Array; thr: Float32Array; brk: Uint8Array; v: Float32Array};
type TeleRaw = {status?: string; cars?: Record<string, {t: number[]; rpm: number[]; gear: number[]; thr: number[]; brk: number[]; v: number[]}>};
const teleCache = new WeakMap<Buffer, Map<string, TeleCar>>();

export function parseTelemetry(raw: unknown, t0: number): Map<string, TeleCar> {
 const out = new Map<string, TeleCar>();
 const r = raw as TeleRaw | null;
 if (!r || r.status !== 'ready' || !r.cars) return out;
 for (const [num, c] of Object.entries(r.cars)) {
  if (!c.t?.length) continue;
  out.set(num, {t: Float64Array.from(c.t, x => x + t0), rpm: Float32Array.from(c.rpm), gear: Int8Array.from(c.gear),
   thr: Float32Array.from(c.thr), brk: Uint8Array.from(c.brk, x => x ? 1 : 0), v: Float32Array.from(c.v)});
 }
 return out;
}

/** Telemetry at D. car_data comes at ~4 Hz, so a gear change between two samples is put at their midpoint, with each
 * side continuing its own slope (a plain linear blend would smear every shift over a quarter second). */
export function teleAt(c: TeleCar, D: number): TeleSample | null {
 const t = c.t, n = t.length;
 if (n < 2 || D < t[0] - 0.3 || D > t[n - 1] + 0.3) return null;
 let lo = 0, hi = n - 1;
 while (hi - lo > 1) { const m = (lo + hi) >> 1; if (t[m] <= D) lo = m; else hi = m; }
 const i = lo, j = hi;
 if (t[j] - t[i] > 1.2) return null;
 const k = clamp((D - t[i]) / Math.max(1e-3, t[j] - t[i]), 0, 1);
 const slope = (a: number, b: number) => (c.gear[a] === c.gear[b] && t[b] > t[a] ? (c.rpm[b] - c.rpm[a]) / (t[b] - t[a]) : 0);
 let rpm: number, gear: number;
 if (c.gear[i] === c.gear[j]) { rpm = c.rpm[i] + (c.rpm[j] - c.rpm[i]) * k; gear = c.gear[i]; }
 else {
  const mid = (t[i] + t[j]) / 2;
  if (D < mid) { rpm = c.rpm[i] + (i > 0 ? slope(i - 1, i) : 0) * (D - t[i]); gear = c.gear[i]; }
  else { rpm = c.rpm[j] + (j + 1 < n ? slope(j, j + 1) : 0) * (D - t[j]); gear = c.gear[j]; }
  rpm = clamp(rpm, Math.min(c.rpm[i], c.rpm[j]) - 400, Math.max(c.rpm[i], c.rpm[j]) + 400);
 }
 return {rpm, gear, thr: (c.thr[i] + (c.thr[j] - c.thr[i]) * k) / 100, brk: !!(k < 0.5 ? c.brk[i] : c.brk[j]), v: c.v[i] + (c.v[j] - c.v[i]) * k};
}

// ------------------------------------------------------------------------------------------------ mixing helpers
/** Equal-power weights between the two loops nearest to rpm (log-rpm distance); rates for every loop. */
export function ladder(rpms: number[], rpm: number): {w: number[]; rate: number[]} {
 const n = rpms.length, w = new Array(n).fill(0), rate = rpms.map(r => clamp(rpm / r, 0.5, 1.7));
 if (!n) return {w, rate};
 if (rpm <= rpms[0]) { w[0] = 1; return {w, rate}; }
 if (rpm >= rpms[n - 1]) { w[n - 1] = 1; return {w, rate}; }
 let hi = rpms.findIndex(r => r >= rpm); const lo = hi - 1;
 const f = Math.log(rpm / rpms[lo]) / Math.log(rpms[hi] / rpms[lo]);
 w[lo] = Math.cos(f * Math.PI / 2); w[hi] = Math.sin(f * Math.PI / 2);
 return {w, rate};
}

type Loop = {src: AudioBufferSourceNode; gain: GainNode; rpm: number};
type Chain = {input: GainNode; filter: BiquadFilterNode; shelf: BiquadFilterNode; pan: StereoPannerNode; out: GainNode};
type Voice = {
 num: string; team: Team; view: View; chain: Chain;
 on: Loop[]; off: Loop[]; far: Loop[]; idle: Loop | null; wind: {src: AudioBufferSourceNode; gain: GainNode; filter: BiquadFilterNode} | null;
 onBus: GainNode; offBus: GainNode; farBus: GainNode; shift: GainNode; lfo: OscillatorNode; lfoDepth: GainNode;
 model: DriveModel; last: Drive | null; radial: number; snap: boolean; born: number; teleOn: boolean; teleBad: number;
};

export class EngineSound {
 context: AudioContext | null = null;
 master: GainNode | null = null;
 private bus: GainNode | null = null;
 private comp: DynamicsCompressorNode | null = null;
 private banks = new Map<Team, Bank>();
 voices = new Map<string, Voice>();
 private last = -Infinity;
 private lastEye: [number, number, number] | null = null;
 private volume = 0.65;
 private closed = false;
 private loading: Promise<void> | null = null;
 enabled = false;

 /** Call directly from a click so the browser grants audio playback. */
 async enable(): Promise<void> {
  if (this.closed) return;
  if (!this.context) {
   const ctx = this.context = new AudioContext({latencyHint: 'interactive'});
   this.master = ctx.createGain(); this.master.gain.value = 0;
   this.comp = ctx.createDynamicsCompressor();
   this.comp.threshold.value = -12; this.comp.knee.value = 8; this.comp.ratio.value = 6; this.comp.attack.value = 0.004; this.comp.release.value = 0.16;
   this.bus = ctx.createGain(); this.bus.gain.value = 0;
   this.bus.connect(this.comp).connect(this.master).connect(ctx.destination);
  }
  await this.context.resume();
  if (!this.banks.size) {
   this.loading ??= this.loadAll();
   await this.loading;
  }
  this.enabled = !this.closed;
 }

 private async loadAll() {
  const ctx = this.context!;
  const results = await Promise.allSettled(PROFILES.map(async team => [team, await this.loadBank(ctx, team)] as const));
  for (const r of results) if (r.status === 'fulfilled') this.banks.set(...r.value);
  if (!this.banks.size) {
   this.loading = null;
   throw new AggregateError(results.flatMap(r => r.status === 'rejected' ? [r.reason] : []), 'Local Ferrari and Red Bull engine loops could not be loaded.');
  }
 }

 private async loadBank(ctx: AudioContext, team: Team): Promise<Bank> {
  const url = `${BASE}/${team}/v2`;
  const res = await fetch(`${url}/profile.json`);
  if (!res.ok) throw new Error(`Engine loops unavailable for ${team}`);
  const p = await res.json() as ProfileJson;
  if (p.version !== 2) throw new Error(`Unexpected engine profile for ${team}`);
  const decode = async (file: string) => {
   const r = await fetch(`${url}/${file}`);
   if (!r.ok) throw new Error(`Engine loop ${file} unavailable for ${team}`);
   return ctx.decodeAudioData(await r.arrayBuffer());
  };
  const sets = {} as Record<SetName, Layer[]>;
  await Promise.all(SETS.map(async s => { sets[s] = await Promise.all((p.sets[s] || []).map(async l => ({buffer: await decode(l.file), rpm: l.rpm}))); }));
  const [idle, wind] = await Promise.all([decode(p.idle.file), decode(p.wind.file)]);
  return {sets, idle: {buffer: idle, rpm: p.idle.rpm}, wind};
 }

 setVolume(volume: number) { this.volume = clamp(volume, 0, 1); }

 disable() {
  this.enabled = false;
  if (this.context && this.bus) { const now = this.context.currentTime; this.bus.gain.cancelScheduledValues(now); this.bus.gain.setTargetAtTime(0, now, 0.03); }
  for (const num of [...this.voices.keys()]) this.release(num, 0.03);
  this.last = -Infinity;
 }

 /** Seek / new data on the same timeline: keep the loops running, forget each car's history (no glide from the old
  * instant, no acceleration spike from the jump). */
 reset() {
  for (const v of this.voices.values()) { v.model.snap(); v.snap = true; v.last = null; }
  this.lastEye = null;
 }

 dispose() {
  this.closed = true;
  this.disable();
  void this.context?.close().catch(() => {});
  this.banks.clear();
 }

 /** Dev/diagnostics: what the sound model is doing for one car. */
 debug(num: string | null) {
  const v = num ? this.voices.get(num) : undefined;
  return v?.last ? {gear: v.last.gear, rpm: Math.round(v.last.rpm), load: +v.last.thr.toFixed(2), src: v.last.src, view: v.view, limiter: v.last.limiter} : null;
 }

 /** What drives the sound of the car in focus (for the control's label). */
 sourceOf(num: string | null): 'telemetry' | 'model' | null {
  const v = num ? this.voices.get(num) : undefined;
  return v?.last ? v.last.src : null;
 }

 update(nowMs: number, playing: boolean, view: View, selected: string | null, cars: Map<string, Pose>,
  drivers: Record<string, DriverMeta>, camera: PerspectiveCamera, D: number, buf: Buffer | null) {
  const ctx = this.context;
  if (!this.enabled || !ctx || !this.master || !this.bus) return;
  const now = ctx.currentTime;
  if (!playing) {
   // paused / held / ended: fade out, keep the voices for an instant resume
   this.bus.gain.cancelScheduledValues(now); this.bus.gain.setTargetAtTime(0, now, 0.04);
   if (this.voices.size) for (const v of this.voices.values()) { v.model.snap(); v.snap = true; }
   this.last = -Infinity;
   return;
  }
  if (nowMs - this.last < 30) return;
  const dt = clamp((nowMs - this.last) / 1000, 0.03, 0.12);
  this.last = nowMs;
  this.master.gain.setTargetAtTime(this.volume * (radioPlaying() ? 0.22 : 1), now, 0.12);
  // Watchdog: if updates stop (tab hidden, frame loop stalled), the bus fades by itself instead of droning on.
  this.bus.gain.cancelScheduledValues(now);
  this.bus.gain.setTargetAtTime(1, now, 0.05);
  this.bus.gain.setTargetAtTime(0, now + 0.4, 0.06);

  const eye = camera.position;
  const cut = !this.lastEye || Math.hypot(eye.x - this.lastEye[0], eye.y - this.lastEye[1], eye.z - this.lastEye[2]) > 15;
  this.lastEye = [eye.x, eye.y, eye.z];
  camera.updateMatrixWorld();
  const m = camera.matrixWorld.elements;          // camera right vector = (m[0], m[1], m[2])
  let tele = buf ? teleCache.get(buf) : undefined;
  if (buf && !tele) { tele = parseTelemetry(buf.engineRaw, buf.t0); teleCache.set(buf, tele); }

  type Cand = {pose: Pose; team: Team; dist: number; dx: number; dy: number; dz: number};
  const cands: Cand[] = [];
  const trackside = view === 'trackside';
  for (const pose of cars.values()) {
   if (!trackside && pose.num !== selected) continue;
   if (pose.flag === 'stale') continue;
   if (pose.pit?.phase === 'stopped' && pose.pit.long) continue;      // in the garage: engine off
   const team = teamProfile(drivers[pose.num]?.team ?? '');
   if (!team || !this.banks.has(team)) continue;
   const dx = pose.x - eye.x, dy = pose.z - eye.y, dz = -pose.y - eye.z;
   const dist = Math.hypot(dx, dy, dz);
   if (trackside && dist > 320) continue;
   cands.push({pose, team, dist, dx, dy, dz});
  }
  cands.sort((a, b) => a.dist - b.dist);
  const audible = cands.slice(0, trackside ? 3 : 1);
  for (const num of [...this.voices.keys()]) {
   const v = this.voices.get(num)!;
   const keep = audible.find(c => c.pose.num === num);
   // a camera change that switches perspective crossfades to a new voice (clean cut, no filter sweep)
   if (!keep || keep.team !== v.team || (v.view === 'trackside') !== trackside) this.release(num, 0.05);
  }
  for (const c of audible) {
   let v = this.voices.get(c.pose.num);
   if (!v) { v = this.createVoice(c.pose.num, c.team, view, now); this.voices.set(c.pose.num, v); }
   if (v.view !== view) this.setView(v, view, now, cut);
   this.drive(v, c, dt, now, D, tele?.get(c.pose.num), cut, m);
  }
 }

 private drive(v: Voice, c: {pose: Pose; dist: number; dx: number; dy: number; dz: number}, dt: number, now: number, D: number,
  tc: TeleCar | undefined, cut: boolean, m: ArrayLike<number>) {
  const p = c.pose;
  const pitLane = !!p.pit && p.pit.phase !== 'stopped';
  const parked = p.pit?.phase === 'stopped' || p.speed < 0.8;
  let d = v.model.step(p.speed, dt, D, pitLane, parked);
  const ts = tc && Number.isFinite(D) ? teleAt(tc, D) : null;
  // Real telemetry only while it describes the car on screen (estimated positions can run ahead/behind); with
  // hysteresis (in below 35 km/h difference, out above 55 km/h held 0.3 s) so the source does not flicker.
  const diff = ts ? Math.abs(ts.v - p.speed * 3.6) : Infinity;
  if (!ts) v.teleOn = false;
  else if (!v.teleOn && diff < 35) { v.teleOn = true; v.teleBad = 0; }
  else if (v.teleOn) { v.teleBad = diff > 55 ? v.teleBad + dt : 0; if (v.teleBad > 0.3) v.teleOn = false; }
  if (ts && v.teleOn) {
   const prev = v.last;
   const shift = prev && prev.src === 'telemetry' && ts.gear !== prev.gear && ts.gear > 0 && prev.gear > 0 ? (ts.gear > prev.gear ? 'up' : 'down') : null;
   const off = ts.rpm < 1500;                       // engine switched off (car_data rpm 0)
   d = {rpm: off ? 0 : ts.rpm, thr: ts.brk ? 0 : ts.thr, gear: ts.gear, shift, limiter: ts.gear === 1 && ts.v > 72 && ts.v < 85 && ts.thr > 0.1 && !ts.brk,
    off, src: 'telemetry'};
   if (!off) v.model.adopt(ts.gear, ts.rpm, d.thr, D);
  } else if (p.pit?.phase === 'stopped' && !p.pit.long) {
   d = {...d, rpm: IDLE_RPM, thr: 0};
  }
  const snap = v.snap || cut;
  v.snap = false;
  const tau = snap ? 0.005 : d.shift ? 0.008 : 0.035;
  // --- perspective: level, filter, pan, Doppler
  let level = 1, doppler = 1, pan = 0, cutoff = 16000, farW = 0;
  if (v.view === 'trackside') {
   const dist = Math.max(4, c.dist);
   const fx = Math.cos(p.h), fz = -Math.sin(p.h);             // car forward in world (x, z)
   const toEyeX = -c.dx / dist, toEyeZ = -c.dz / dist;
   const ahead = fx * toEyeX + fz * toEyeZ;                      // 1: camera in front of the car, -1: behind
   const approach = p.speed * ahead;                             // m/s towards the camera
   v.radial = snap ? approach : v.radial + (approach - v.radial) * (1 - Math.exp(-dt / 0.06));
   doppler = clamp(343 / (343 - v.radial), 0.75, 1.33);
   const rear = (1 - ahead) / 2;                                 // exhausts face backwards
   level = Math.min(1.6, 14 / dist) * (0.7 + 0.55 * rear);
   farW = smooth(30, 120, dist);
   cutoff = 16000 / (1 + dist / 45);
   pan = clamp((c.dx * m[0] + c.dy * m[1] + c.dz * m[2]) / Math.max(10, dist), -0.85, 0.85);
  } else if (v.view === 'cockpit') { level = 1.05; cutoff = 3600; }
  else { level = 0.9; cutoff = 15000; }
  if (d.off) level = 0;
  // --- engine state -> loop gains/rates
  const rpm = Math.max(d.rpm, 1);
  const idleW = d.off ? 0 : smooth(5600, 4300, rpm);
  const thr = clamp(d.thr, 0, 1);
  const onLevel = Math.sin(thr * Math.PI / 2) * (1 - idleW);
  const offLevel = Math.cos(thr * Math.PI / 2) * (1 - idleW) * 0.55;
  const set = (loops: Loop[], target: number) => {
   const L = ladder(loops.map(l => l.rpm), rpm);
   loops.forEach((l, i) => {
    l.src.playbackRate.setTargetAtTime(L.rate[i] * doppler, now, tau);
    l.gain.gain.setTargetAtTime(L.w[i] * target, now, snap ? 0.005 : 0.04);
   });
  };
  if (v.view === 'trackside') {
   set(v.on, 1); set(v.off, 1); set(v.far, 1);
   v.onBus.gain.setTargetAtTime(onLevel * (1 - farW), now, 0.04);
   v.farBus.gain.setTargetAtTime(onLevel * farW * 0.9, now, 0.04);
   v.offBus.gain.setTargetAtTime(offLevel * (1 - 0.5 * farW), now, 0.04);
  } else {
   set(v.on, 1); set(v.off, 1);
   v.onBus.gain.setTargetAtTime(onLevel, now, 0.04);
   v.offBus.gain.setTargetAtTime(offLevel, now, 0.04);
  }
  if (v.idle) {
   v.idle.src.playbackRate.setTargetAtTime(clamp(rpm / v.idle.rpm, 0.75, 1.6) * doppler, now, tau);
   v.idle.gain.gain.setTargetAtTime(idleW * 0.8, now, 0.06);
  }
  // upshift: ignition cut (short dip); downshift: blip crack on the overrun
  if (d.shift && !snap) {
   const g = v.shift.gain; g.cancelScheduledValues(now);
   if (d.shift === 'up') { g.setTargetAtTime(0.42, now, 0.004); g.setTargetAtTime(1, now + 0.035, 0.03); }
   else { g.setTargetAtTime(1.25, now, 0.006); g.setTargetAtTime(1, now + 0.05, 0.04); }
  }
  v.lfoDepth.gain.setTargetAtTime(d.limiter ? 0.22 : 0, now, 0.05);
  if (v.wind) {
   const kmh = p.speed * 3.6;
   const amount = v.view === 'pod' ? 0.26 : 0.09;
   v.wind.gain.gain.setTargetAtTime(amount * clamp(kmh / 320, 0, 1.1) ** 2, now, 0.15);
   v.wind.src.playbackRate.setTargetAtTime(0.85 + 0.3 * clamp(kmh / 320, 0, 1), now, 0.3);
  }
  const k = snap ? 0.005 : 0.05;
  v.chain.out.gain.setTargetAtTime(level, now, k);
  v.chain.filter.frequency.setTargetAtTime(cutoff, now, k);
  v.chain.pan.pan.setTargetAtTime(pan, now, k);
  v.last = d;
 }

 private setView(v: Voice, view: View, now: number, cut: boolean) {
  // pod <-> cockpit (same onboard loops): move the filters over 60 ms; perspective changes get a new voice instead
  v.view = view;
  const k = cut ? 0.02 : 0.06;
  v.chain.shelf.gain.setTargetAtTime(view === 'cockpit' ? 4.5 : 0, now, k);
  if (v.wind) v.wind.filter.frequency.setTargetAtTime(view === 'cockpit' ? 900 : 3200, now, k);
 }

 private createVoice(num: string, team: Team, view: View, now: number): Voice {
  const ctx = this.context!, bank = this.banks.get(team)!;
  const input = ctx.createGain(), filter = ctx.createBiquadFilter(), shelf = ctx.createBiquadFilter(), pan = ctx.createStereoPanner(), out = ctx.createGain();
  filter.type = 'lowpass'; filter.Q.value = 0.5; filter.frequency.value = view === 'cockpit' ? 3600 : 15000;
  shelf.type = 'lowshelf'; shelf.frequency.value = 220; shelf.gain.value = view === 'cockpit' ? 4.5 : 0;
  out.gain.value = 0;
  input.connect(shelf).connect(filter).connect(pan).connect(out).connect(this.bus!);
  const shift = ctx.createGain();
  // pit limiter: a ~12 Hz on/off cut, as the limiter chops the ignition
  const lfo = ctx.createOscillator(), lfoDepth = ctx.createGain();
  lfo.type = 'square'; lfo.frequency.value = 12; lfoDepth.gain.value = 0;
  lfo.connect(lfoDepth).connect(shift.gain); lfo.start(now);
  shift.connect(input);
  const onBus = ctx.createGain(), offBus = ctx.createGain(), farBus = ctx.createGain();
  onBus.gain.value = offBus.gain.value = farBus.gain.value = 0;
  onBus.connect(shift); farBus.connect(shift); offBus.connect(input);
  const trackside = view === 'trackside';
  const offset = Math.random();      // different start points: two cars of one team never phase
  const mk = (layer: Layer, dest: AudioNode): Loop => {
   const src = ctx.createBufferSource(), gain = ctx.createGain();
   src.buffer = layer.buffer; src.loop = true; gain.gain.value = 0;
   src.connect(gain).connect(dest); src.start(now, offset * layer.buffer.duration);
   return {src, gain, rpm: layer.rpm};
  };
  const on = bank.sets[trackside ? 'ext_on' : 'int_on'].map(l => mk(l, onBus));
  const off = bank.sets[trackside ? 'ext_off' : 'int_off'].map(l => mk(l, offBus));
  const far = trackside ? bank.sets.far_on.map(l => mk(l, farBus)) : [];
  const idle = trackside ? null : mk(bank.idle, input);
  let wind: Voice['wind'] = null;
  if (!trackside) {
   const src = ctx.createBufferSource(), gain = ctx.createGain(), wf = ctx.createBiquadFilter();
   src.buffer = bank.wind; src.loop = true; gain.gain.value = 0;
   wf.type = 'lowpass'; wf.frequency.value = view === 'cockpit' ? 900 : 3200;
   src.connect(wf).connect(gain).connect(pan); src.start(now, offset * bank.wind.duration);
   wind = {src, gain, filter: wf};
  }
  return {num, team, view, chain: {input, filter, shelf, pan, out}, on, off, far, idle, wind, onBus, offBus, farBus, shift, lfo, lfoDepth,
   model: new DriveModel(), last: null, radial: 0, snap: true, born: now, teleOn: false, teleBad: 0};
 }

 private release(num: string, fade: number) {
  const v = this.voices.get(num);
  if (!v || !this.context) return;
  this.voices.delete(num);
  const now = this.context.currentTime;
  v.chain.out.gain.cancelScheduledValues(now);
  v.chain.out.gain.setTargetAtTime(0, now, fade / 3);
  if (v.wind) { v.wind.gain.gain.cancelScheduledValues(now); v.wind.gain.gain.setTargetAtTime(0, now, fade / 3); }
  const stopAt = now + fade * 2 + 0.02;
  const nodes: AudioScheduledSourceNode[] = [...v.on, ...v.off, ...v.far, ...(v.idle ? [v.idle] : [])].map(l => l.src);
  if (v.wind) nodes.push(v.wind.src);
  nodes.push(v.lfo);
  let pending = nodes.length;
  for (const s of nodes) {
   s.onended = () => {
    s.disconnect();
    if (--pending === 0) {
     for (const l of [...v.on, ...v.off, ...v.far, ...(v.idle ? [v.idle] : [])]) l.gain.disconnect();
     v.wind?.gain.disconnect(); v.wind?.filter.disconnect();
     for (const n of [v.onBus, v.offBus, v.farBus, v.shift, v.lfoDepth, v.chain.input, v.chain.shelf, v.chain.filter, v.chain.pan, v.chain.out]) n.disconnect();
    }
   };
   s.stop(stopAt);
  }
 }
}
