/** 3D Broadcast data layer: the shared display clock, the short sample buffer and the circuit curve.
 * Nothing here depends on React: the render loop reads it every frame. The poses that are drawn come from motion.ts
 * (raw target from these samples + a per-car reconciler), so every camera and the minimap see the same cars. */
import type {PitCal,PitInfo,PitVisit} from './pit';
import type {OverlayRaw} from './overlay';

/** `exact`: the clock is the page's own playback time, sent every frame (Replay page), not a once-a-second poll. */
export type FeedInfo={mode:'follow'|'replay';file:string;speed:number;paused:boolean;clock:number|null;start:number|null;end:number|null;ended?:boolean;growing?:boolean;exact?:boolean;
 /** Explicit seek counter (Replay page: slider/restart; engine feed: seek/restart). A change means "jump", whatever the size. */
 seq?:number};
export type SceneTrack={x:number[];y:number[];z:number[];length:number;source:string;pit:number[][]|null;pit_frac:{entry:number;exit:number}|null;speed:number[];line?:number[];
 /** The scene is the F1 position frame (metres) minus this offset (dx, dy, dz); venue models use it for exact placement. */
 frame?:number[]|null};
export type DriverMeta={code:string;name:string;team:string;color:string;number?:string};
export type SceneInfo={ok:boolean;error?:string;loading?:boolean;file:string;mode:string;source:'recorded'|'estimated';label:string;detail:string;key:string;
 session:{meeting:string;name:string;year:number|null;type:string;start:string;circuit?:string;circuit_key?:number|null;location?:string};total_laps:number|null;track:SceneTrack;drivers:Record<string,DriverMeta>;
 recorded:{status:string;reason?:string;progress?:number;driver?:string;provider?:string;rate?:number}};
type RawSamples={engine?:unknown;overlay?:OverlayRaw|null;pits?:Record<string,PitVisit[]>|null;pit_cal?:PitCal|null;key:string;t0:number;t1:number;frontier:number;source:'recorded'|'estimated';step:number|null;
 cars:Record<string,{t:number[];x:number[];y:number[];z:number[]}|{s:(number|null)[];f:number[]}>;timing:Record<string,(number|string|null)[][]>;
 /** Reconstructed racing lines (services/racing_lines.py): lateral offset o (m, left +) and flags q (1 adjusted,
  * 2 uncertain, 4 grid) on a regular grid starting at t0 (session seconds, not relative). */
 recon?:{t0:number;step:number;cars:Record<string,{o:number[];q:number[]}>}|null};

/** In follow (live) mode the picture runs this far behind the newest data, so cars move between real crossings. */
export const LIVE_DELAY=5;

/** One display clock for the whole field, in recording seconds. It runs locally at the playback speed and is steered
 * towards the page's clock (Replay: every frame, `exact`) or the engine's feed clock (Live: polled once a second) by a
 * bounded rate change that fades out (poll: ±5 %, up to ±15 % while catching up a real lag; exact: ±15 %), so it never runs
 * backwards and never steps. Only an explicit seek (`seq` changed), a target moved while paused, a new file/mode, or a
 * disagreement far beyond poll jitter jumps it ('seek' / 'reset'). Pause freezes the displayed instant at once. */
export class Clock{
 key='';valid=false;paused=true;speed=1;base=0;at=0;corr=0;slew=1.2;lastTarget=NaN;seq:number|undefined=undefined;
 /** follow mode: the feed clock jumped far back (e.g. heartbeats with a frozen stamp after the session ends): hold here until it catches up */
 hold=false;
 update(f:FeedInfo,now:number):'reset'|'seek'|'ok'{
  if(f.clock==null){this.valid=false;return 'ok'}
  const key=f.file+'|'+f.mode,T=f.clock-(f.mode==='follow'?LIVE_DELAY:0);
  const speed=f.mode==='replay'?f.speed:1,paused=f.mode==='replay'&&f.paused;
  const hard=(r:'reset'|'seek')=>{Object.assign(this,{key,base:T,at:now,speed,paused,corr:0,valid:true,lastTarget:T,seq:f.seq,hold:false});return r};
  if(key!==this.key||!this.valid)return hard('reset');
  const seqJump=f.seq!=null&&this.seq!=null&&f.seq!==this.seq;this.seq=f.seq;
  if(seqJump)return hard('seek');
  const cur=this.now(now),moved=T!==this.lastTarget;this.lastTarget=T;
  if(paused){
   // pausing freezes what is on screen; a target moved while paused is a scrub (jump there)
   if(!this.paused){Object.assign(this,{base:cur,at:now,paused:true,corr:0,speed});return Math.abs(T-cur)>Math.max(1.5,speed)?hard('seek'):'ok'}
   return moved&&Math.abs(T-cur)>1e-6?hard('seek'):'ok'}
  // rebase at the current displayed instant (continuous), then steer towards the target
  this.base=cur;this.at=now;this.paused=false;this.speed=speed;
  const err=T-cur,exact=!!f.exact,signalled=f.seq!=null;
  const fwd=f.mode==='follow'?8:exact?(signalled?Math.max(3,3*speed):Math.max(1,0.75*speed)):(signalled?Math.max(4,2*speed):Math.max(2,1.5*speed));
  const back=f.mode==='follow'?6:exact?(signalled?Math.max(1.5,1.5*speed):Math.max(0.6,0.6*speed)):(signalled?Math.max(2.5,1.5*speed):Math.max(1.2,speed));
  if(f.mode==='follow'&&(err<-back||(this.hold&&err<0))){this.hold=true;this.corr=0;return 'ok'}   // never backwards: wait for the feed
  this.hold=false;
  if(err>fwd||err<-back)return hard('seek');
  // poll jitter (tens of ms) is slewed at ≤ 5 %; a real lag (e.g. the first poll after Play) at up to 15 %
  const big=Math.max(0,Math.min(1,(Math.abs(err)/speed-0.3)/1.2));
  // follow (live): the stream clock itself jitters by tenths of a second and LIVE_DELAY absorbs it, so slew gently (≤ 8 %)
  const follow=f.mode==='follow';
  this.slew=exact?0.35:3;const gain=exact?1:0.6,dead=exact?0.008*speed:follow?0.05:0.02*speed,maxRate=exact?0.15:follow?0.05+0.03*big:0.05+0.1*big;
  const lim=maxRate*speed*this.slew;this.corr=Math.abs(err)<dead?0:Math.max(-lim,Math.min(lim,err*gain));
  return 'ok'}
 now(t:number){if(!this.valid)return NaN;if(this.paused||this.hold)return this.base;const dt=Math.max(0,t-this.at)/1000;
  return this.base+dt*this.speed+this.corr*(1-Math.exp(-dt/this.slew))}
}

/** The circuit as a smooth closed curve at ~2 m spacing (track plane: x east, y north, z elevation). */
export class TrackCurve{
 n:number;x:Float64Array;y:Float64Array;z:Float64Array;s:Float64Array;tx:Float64Array;ty:Float64Array;speed:Float64Array;length:number;serverLength:number;
 /** Typical racing line (estimated cars drive on it): points and unit tangents. Equals the centreline when absent. */
 rx:Float64Array;ry:Float64Array;rtx:Float64Array;rty:Float64Array;
 constructor(t:SceneTrack){
  const m=t.x.length;const P=(i:number)=>{i=((i%m)+m)%m;return [t.x[i],t.y[i],t.z[i]]};
  // Centripetal-ish Catmull-Rom through the server points, then resampled evenly.
  const dense:number[][]=[];const sp:number[]=[];const ln:number[]=[];
  for(let i=0;i<m;i++){const p0=P(i-1),p1=P(i),p2=P(i+1),p3=P(i+2);
   for(let k=0;k<4;k++){const u=k/4,u2=u*u,u3=u2*u;
    dense.push([0,1,2].map(j=>.5*((2*p1[j])+(-p0[j]+p2[j])*u+(2*p0[j]-5*p1[j]+4*p2[j]-p3[j])*u2+(-p0[j]+3*p1[j]-3*p2[j]+p3[j])*u3)));
    sp.push(t.speed[i]+(t.speed[(i+1)%m]-t.speed[i])*u);ln.push(t.line?t.line[i]+(t.line[(i+1)%m]-t.line[i])*u:0)}}
  const cum=[0];for(let i=1;i<=dense.length;i++){const a=dense[i-1],b=dense[i%dense.length];cum.push(cum[i-1]+Math.hypot(b[0]-a[0],b[1]-a[1]))}
  const L=cum[cum.length-1];const n=Math.max(64,Math.round(L/2));
  this.n=n;this.length=L;this.serverLength=t.length;
  this.x=new Float64Array(n);this.y=new Float64Array(n);this.z=new Float64Array(n);this.s=new Float64Array(n);this.speed=new Float64Array(n);const off=new Float64Array(n);
  let j=0;for(let i=0;i<n;i++){const d=i*L/n;while(cum[j+1]<d)j++;const k=(d-cum[j])/Math.max(1e-9,cum[j+1]-cum[j]),a=dense[j],b=dense[(j+1)%dense.length];
   this.x[i]=a[0]+(b[0]-a[0])*k;this.y[i]=a[1]+(b[1]-a[1])*k;this.z[i]=a[2]+(b[2]-a[2])*k;this.s[i]=d;this.speed[i]=sp[j]+(sp[(j+1)%sp.length]-sp[j])*k;off[i]=ln[j]+(ln[(j+1)%ln.length]-ln[j])*k}
  this.tx=new Float64Array(n);this.ty=new Float64Array(n);
  for(let i=0;i<n;i++){const a=(i-3+n)%n,b=(i+3)%n;const dx=this.x[b]-this.x[a],dy=this.y[b]-this.y[a],l=Math.hypot(dx,dy)||1;this.tx[i]=dx/l;this.ty[i]=dy/l}
  this.rx=new Float64Array(n);this.ry=new Float64Array(n);this.rtx=new Float64Array(n);this.rty=new Float64Array(n);
  for(let i=0;i<n;i++){this.rx[i]=this.x[i]-this.ty[i]*off[i];this.ry[i]=this.y[i]+this.tx[i]*off[i]}
  for(let i=0;i<n;i++){const a=(i-3+n)%n,b=(i+3)%n;const dx=this.rx[b]-this.rx[a],dy=this.ry[b]-this.ry[a],l=Math.hypot(dx,dy)||1;this.rtx[i]=dx/l;this.rty[i]=dy/l}
 }
 /** Point and heading on the racing line at centreline distance d. */
 atLine(d:number){const n=this.n,f=(((d/this.length)%1)+1)%1*n,i=Math.floor(f)%n,j=(i+1)%n,k=f-Math.floor(f);
  const tx=this.rtx[i]+(this.rtx[j]-this.rtx[i])*k,ty=this.rty[i]+(this.rty[j]-this.rty[i])*k;
  return {x:this.rx[i]+(this.rx[j]-this.rx[i])*k,y:this.ry[i]+(this.ry[j]-this.ry[i])*k,z:this.z[i]+(this.z[j]-this.z[i])*k,h:Math.atan2(ty,tx)}}
 /** Point, heading and elevation at lap distance d (metres on this curve, wraps). */
 at(d:number){const n=this.n,f=(((d/this.length)%1)+1)%1*n,i=Math.floor(f)%n,j=(i+1)%n,k=f-Math.floor(f);
  const tx=this.tx[i]+(this.tx[j]-this.tx[i])*k,ty=this.ty[i]+(this.ty[j]-this.ty[i])*k;
  return {x:this.x[i]+(this.x[j]-this.x[i])*k,y:this.y[i]+(this.y[j]-this.y[i])*k,z:this.z[i]+(this.z[j]-this.z[i])*k,h:Math.atan2(ty,tx)}}
 /** Nearest centreline point to (x, y): searched around a hint first, the whole lap when that is far off. */
 nearest(x:number,y:number,hint=-1){const n=this.n;let best=-1,bd=Infinity;
  const scan=(a:number,b:number)=>{for(let q=a;q<=b;q++){const i=((q%n)+n)%n,d=(this.x[i]-x)**2+(this.y[i]-y)**2;if(d<bd){bd=d;best=i}}};
  if(hint>=0)scan(hint-90,hint+90);if(hint<0||bd>30*30)scan(0,n-1);
  return {i:best,dist:Math.sqrt(bd),d:this.s[best]}}
}

export type Pose={num:string;x:number;y:number;z:number;h:number;d:number;
 /** pit visit of a timing-only car (pit.ts): phase, team box; always reconstructed */ pit?:PitInfo;
 /** front-wheel steer (rad) where the pose knows it (pit lane); else the engine uses the circuit's curvature */ steer?:number;
 /** drawn distance along the lap, unwrapped (continuous across the start/finish line; wheels, diagnostics) */ s:number;lapFrac:number;offTrack:boolean;flag:'ok'|'extrapolated'|'stale';speed:number;
 /** Lateral placement: 'source' as recorded/estimated, 'recon' shifted by the reconstruction (uncertain/grid flags). */
 lateral:'source'|'recon';uncertain:boolean;grid:boolean;offset:number};
export type LinesMode='recon'|'raw';
export type TimingRow={pos:number|null;laps:number;interval:string|null;gap:string|null;inPit:boolean;retired:boolean;stopped:boolean;out:boolean;
 /** best lap (this qualifying part's in qualifying) and last lap as the feed shows them (Live recordings) */ best?:string|null;last?:string|null};

type RecCar={t:Float64Array;x:Float32Array;y:Float32Array;z:Float32Array};
type EstCar={s:Float64Array;f:Int8Array};

/** The samples around the displayed instant, for every car, from one server answer. */
export class Buffer{
 key:string;t0:number;t1:number;frontier:number;source:'recorded'|'estimated';step:number;
 rec=new Map<string,RecCar>();est=new Map<string,EstCar>();timing=new Map<string,{t:number;row:TimingRow}[]>();
 recon=new Map<string,{o:Float32Array;q:Uint8Array}>();rt0=0;rstep=0.25;
 /** pit visits per car (estimated scenes): absolute session seconds; see pit.ts */ pits=new Map<string,PitVisit[]>();pitCal:PitCal|null=null;
 /** session graphics around this window (overlay.ts) */ overlay:OverlayRaw|null=null;
 /** engine telemetry around this window (engine sound; parsed by engineSound.ts), as the server sent it */ engineRaw:unknown=null;
 constructor(r:RawSamples){
  this.key=r.key;this.t0=r.t0;this.t1=r.t1;this.frontier=r.frontier;this.source=r.source;this.step=r.step||0.25;
  for(const [num,c] of Object.entries(r.cars)){
   if('t' in c)this.rec.set(num,{t:Float64Array.from(c.t,v=>v+r.t0),x:Float32Array.from(c.x),y:Float32Array.from(c.y),z:Float32Array.from(c.z)});
   else this.est.set(num,{s:Float64Array.from(c.s,v=>v==null?NaN:v),f:Int8Array.from(c.f)})}
  if(r.recon){this.rt0=r.recon.t0;this.rstep=r.recon.step||0.25;for(const [num,c] of Object.entries(r.recon.cars))this.recon.set(num,{o:Float32Array.from(c.o),q:Uint8Array.from(c.q)})}
  if(r.pits)for(const [num,v] of Object.entries(r.pits))this.pits.set(num,v);this.pitCal=r.pit_cal||null;this.overlay=r.overlay||null;this.engineRaw=r.engine??null;
  for(const [num,rows] of Object.entries(r.timing))this.timing.set(num,rows.map(q=>({t:(q[0] as number)+r.t0,row:{pos:q[1] as number|null,laps:(q[2] as number)||0,
   interval:(q[3] as string)||null,gap:(q[4] as string)||null,inPit:!!q[5],retired:!!q[6],stopped:!!q[7],out:!!q[8],best:(q[9] as string)||null,last:(q[10] as string)||null}})));
 }
 covers(D:number){return D>=this.t0&&D<=this.t1}
 /** Reconstructed lateral offset at D (linear between grid samples), its rate (m/s) and flags; null where none. */
 reconAt(num:string,D:number):{o:number;v:number;q:number}|null{const c=this.recon.get(num);if(!c)return null;const f=(D-this.rt0)/this.rstep;
  const i=Math.floor(f);if(i<0||i>=c.o.length)return null;const j=Math.min(c.o.length-1,i+1),k=f-i;
  return {o:c.o[i]+(c.o[j]-c.o[i])*k,v:(c.o[j]-c.o[i])/this.rstep,q:k<0.5?c.q[i]:c.q[j]}}
 timingAt(num:string,D:number):TimingRow|null{const rows=this.timing.get(num);if(!rows||!rows.length)return null;let lo=0,hi=rows.length-1,ans=-1;
  while(lo<=hi){const m=(lo+hi)>>1;if(rows[m].t<=D){ans=m;lo=m+1}else hi=m-1}return ans<0?rows[0].row:rows[ans].row}
}

export async function fetchSamples(base:string,t0:number,t1:number,source:string,step:number,signal?:AbortSignal):Promise<Buffer>{
 const r=await fetch(`${base}?t0=${t0.toFixed(3)}&t1=${t1.toFixed(3)}&source=${source}&step=${step}`,{signal});
 if(!r.ok){let d='';try{d=(await r.json()).detail}catch{d=r.statusText}throw new Error(d||'No samples')}
 return new Buffer(await r.json());
}

/** Nearest car physically ahead / behind on the circuit (by where the cars are, not by classification). */
export function neighbours(all:Map<string,Pose>,num:string,L:number){
 const me=all.get(num);if(!me)return {ahead:null as null|{num:string;m:number},behind:null as null|{num:string;m:number}};
 let ahead:null|{num:string;m:number}=null,behind:null|{num:string;m:number}=null;
 for(const p of all.values()){if(p.num===num||p.offTrack)continue;const fwd=((p.lapFrac-me.lapFrac)%1+1)%1*L;const back=L-fwd;
  if(fwd<L/2&&(!ahead||fwd<ahead.m))ahead={num:p.num,m:fwd};if(back<=L/2&&(!behind||back<behind.m))behind={num:p.num,m:back}}
 return {ahead,behind};
}
