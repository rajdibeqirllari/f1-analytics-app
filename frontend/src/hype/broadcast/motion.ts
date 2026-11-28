/** 3D Broadcast motion layer: turns the buffered observations into the poses that are drawn.
 *
 * Two stages, both independent of three.js and React (tested by `npm run test:motion`):
 *  1. Raw target (`CarSamples.at`): where the source puts a car at display instant D. Observations become along-track
 *     distance s (unwrapped) + lateral offset n; a tricube-weighted local linear fit over ±0.7 s (recorded) / ±0.5 s
 *     (estimated grid) gives s, n and their rates. Recorded OpenF1 locations have ±0.1-0.2 s timestamp jitter: an
 *     exact interpolation through them made cars surge to 150+ m/s and stall to 50 m/s several times a second.
 *     Short sample gaps are bridged along the track, the end of the data is extrapolated ≤ 1 s, then held (stale).
 *  2. Reconciler (`stepMotion`): the drawn car keeps its own distance and speed and is steered towards the target only
 *     through its forward speed (correction ≤ ~25 % of the pace, changing ≤ 10 m/s² on top of the source's own
 *     braking/acceleration), so a late update that moves the target 8 m back makes the car ease off slightly instead of
 *     stepping back, freezing or surging. It never drives backwards unless the source itself reverses. Seeks, new
 *     sessions and errors beyond what speed can absorb (sample gaps, a car reappearing) snap instead: that is not a
 *     routine update. Steps are in display seconds, so pause freezes, replay speed scales and frame rate doesn't matter.
 */
import type {Buffer,LinesMode,Pose,TrackCurve} from './data';
import type {PitMotion} from './pit';

export type Flag='ok'|'extrapolated'|'stale';
export type MotionMode='smooth'|'raw';

/** Where the source puts a car at one instant (curve metres; s unwrapped within one buffer). */
export type RawCar={s:number;v:number;n:number;dn:number;x:number;y:number;z:number;vx:number;vy:number;flag:Flag;
 /** seconds since the newest observation at or before D (∞ when none) */ age:number;
 /** 0 on the circuit (drawn from s and n) … 1 off it or in the pit lane (drawn from x/y) */ off:number};

export const TUNING={
 /** recorded / estimated fit half-widths (s): position, and the wider one for the speed (timestamp noise hits the
  * speed hardest; the reconciler pulls the position back in anyway) */ hwRec:0.7,hwEst:0.5,hwvRec:1.4,hwvEst:0.9,
 /** gaps longer than this (s) are not fitted across; bridged along the track up to maxBridge */ maxGap:2.5,maxBridge:10,
 /** extrapolation past the newest sample (s), then hold */ extrap:1.0,
 /** reconciler: time constant (s), correction rate limit (m/s²), drawn-speed limits (m/s²) */
 tau:1.25,corrAccel:10,accel:32,brake:70,staleBrake:30,
 /** snap when the error exceeds max(snapMin, snapSec·|v|) metres, or after a gap/stall longer than gapSnap display s */
 snapMin:45,snapSec:1.6,gapSnap:3,
 /** lateral reconstruction offset smoothing (s) and rate limit (m/s) */ latTau:0.25,latRate:6,
};

const wrapErr=(x:number,L:number)=>{x%=L;if(x>L/2)x-=L;else if(x<-L/2)x+=L;return x};
const smooth=(a:number,b:number,x:number)=>{const t=Math.max(0,Math.min(1,(x-a)/(b-a)));return t*t*(3-2*t)};

/** Continuous projection of (x, y) on the centreline: lap distance, signed lateral offset (left +) and grid index. */
export function project(tr:TrackCurve,x:number,y:number,hint:number){const q=tr.nearest(x,y,hint);const n=tr.n;let best={s:q.d,n:0,i:q.i,dist:Infinity};
 for(const [a,b] of [[(q.i-1+n)%n,q.i],[q.i,(q.i+1)%n]]){const ax=tr.x[a],ay=tr.y[a],dx=tr.x[b]-ax,dy=tr.y[b]-ay,l2=dx*dx+dy*dy||1e-9;
  const u=Math.max(0,Math.min(1,((x-ax)*dx+(y-ay)*dy)/l2)),px=ax+dx*u,py=ay+dy*u,dist=Math.hypot(x-px,y-py);
  if(dist<best.dist){const sa=tr.s[a],sb=b===0?tr.length:tr.s[b];best={s:(sa+(sb-sa)*u)%tr.length,n:((x-ax)*-dy+(y-ay)*dx)/Math.sqrt(l2),i:q.i,dist}}}
 return best}

/** One car's observations from one buffer. */
export class CarSamples{
 t:Float64Array;s:Float64Array;n:Float64Array;x:Float64Array;y:Float64Array;z:Float64Array;f:Int8Array;hw:number;hwv:number;kind:'rec'|'est';
 constructor(kind:'rec'|'est',t:Float64Array,s:Float64Array,n:Float64Array,x:Float64Array,y:Float64Array,z:Float64Array,f:Int8Array){
  this.kind=kind;this.t=t;this.s=s;this.n=n;this.x=x;this.y=y;this.z=z;this.f=f;this.hw=kind==='rec'?TUNING.hwRec:TUNING.hwEst;this.hwv=kind==='rec'?TUNING.hwvRec:TUNING.hwvEst}
 /** Recorded coordinates (scene metres) → along-track samples, unwrapped across the start/finish line. */
 static recorded(tr:TrackCurve,t:ArrayLike<number>,x:ArrayLike<number>,y:ArrayLike<number>,z:ArrayLike<number>,hint=-1){const m=t.length,L=tr.length;
  const S=new Float64Array(m),N=new Float64Array(m);let prev=NaN;
  for(let k=0;k<m;k++){const p=project(tr,x[k],y[k],hint);hint=p.i;let s=p.s;if(k){s=prev+wrapErr(p.s-(prev%L+L)%L,L)}S[k]=s;N[k]=p.n;prev=s}
  return new CarSamples('rec',Float64Array.from(t),S,N,Float64Array.from(x),Float64Array.from(y),Float64Array.from(z),new Int8Array(m))}
 /** Estimated cumulative distance on the server's evenly spaced grid (server metres, NaN = not on track). */
 static estimated(tr:TrackCurve,t0:number,step:number,s:ArrayLike<number>,f:ArrayLike<number>){const m=s.length,k=tr.length/tr.serverLength;
  const T=new Float64Array(m),S=new Float64Array(m);for(let i=0;i<m;i++){T[i]=t0+i*step;S[i]=s[i]*k}
  const z=new Float64Array(m);return new CarSamples('est',T,S,z,z,z,z,Int8Array.from(f))}

 /** Raw target at instant D, or null where the source has nothing (before the data, pit lane in estimated mode). */
 at(D:number):RawCar|null{const t=this.t,m=t.length;if(!m)return null;
  let lo=-1,hi=m;while(hi-lo>1){const c=(lo+hi)>>1;if(t[c]<=D)lo=c;else hi=c}
  const ok=(k:number)=>k>=0&&k<m&&this.s[k]===this.s[k];
  if(lo<0){if(t[0]-D>0.5||!ok(0))return null;lo=0}
  if(!ok(lo)){if(ok(lo+1)&&t[lo+1]-D<0.13)lo=lo+1;else return null}
  // the contiguous run of usable samples around lo (no NaN, no gap > maxGap)
  const W=Math.max(this.hw,this.hwv)+1;let a=lo,b=lo;while(a>0&&ok(a-1)&&t[a]-t[a-1]<=TUNING.maxGap&&t[a-1]>=D-W)a--;
  while(b<m-1&&ok(b+1)&&t[b+1]-t[b]<=TUNING.maxGap&&t[b+1]<=D+W)b++;
  const nextOk=lo+1<m&&ok(lo+1);
  // inside a gap: bridge along the track when plausible, else hold
  if(D>t[lo]&&nextOk&&t[lo+1]-t[lo]>TUNING.maxGap){const i=lo,j=lo+1,g=t[j]-t[i],ds=this.s[j]-this.s[i],u=(D-t[i])/g;
   if(g<=TUNING.maxBridge&&ds>=-1&&ds/g<110)return this.mk(this.s[i]+ds*u,ds/g,this.n[i]+(this.n[j]-this.n[i])*u,(this.n[j]-this.n[i])/g,
    this.x[i]+(this.x[j]-this.x[i])*u,this.y[i]+(this.y[j]-this.y[i])*u,this.z[i]+(this.z[j]-this.z[i])*u,(this.x[j]-this.x[i])/g,(this.y[j]-this.y[i])/g,'extrapolated',D-t[i]);
   b=lo}   // not bridgeable: like the end of the data (brief extrapolation, then hold)
  const last=b===m-1||!(ok(b+1)&&t[b+1]-t[b]<=TUNING.maxGap);
  if(last&&D>t[b]){const r=this.fit(t[b],a,b);const age=D-t[b];const dt=Math.min(age,TUNING.extrap);
   const fl:Flag=this.kind==='est'?(this.f[b]===2||age>TUNING.extrap?'stale':'extrapolated'):age>TUNING.extrap?'stale':'extrapolated';
   const mv=fl==='stale'?0:1;
   return this.mk(r.s+r.v*dt,r.v*mv,r.n+r.dn*dt,r.dn*mv,r.x+r.vx*dt,r.y+r.vy*dt,r.z,r.vx*mv,r.vy*mv,fl,age)}
  const r=this.fit(D,a,b);
  let fl:Flag='ok';if(this.kind==='est'){const q=Math.max(this.f[lo],nextOk?this.f[lo+1]:this.f[lo]);fl=q===0?'ok':q===1?'extrapolated':'stale'}
  return this.mk(r.s,fl==='stale'&&this.kind==='est'?Math.min(r.v,0.5):r.v,r.n,r.dn,r.x,r.y,r.z,r.vx,r.vy,fl,D-t[lo])}

 private mk(s:number,v:number,n:number,dn:number,x:number,y:number,z:number,vx:number,vy:number,flag:Flag,age:number):RawCar{
  return {s,v,n,dn,x,y,z,vx,vy,flag,age,off:this.kind==='rec'?smooth(8.5,11.5,Math.abs(n)):0}}

 /** Tricube-weighted local linear fits at D over samples a..b: values of s, n, x, y from the ±hw window, their rates
  * from the wider ±hwv window (z averaged). Falls back to linear between neighbours with < 2 samples in a window. */
 fit(D:number,a:number,b:number){const p=this.lin(D,a,b,this.hw);if(this.hwv===this.hw)return p;const q=this.lin(D,a,b,this.hwv);return {...p,v:q.v,dn:q.dn,vx:q.vx,vy:q.vy}}
 private lin(D:number,a:number,b:number,hw:number){const t=this.t;let S0=0,S1=0,S2=0,s0=0,s1=0,n0=0,n1=0,x0=0,x1=0,y0=0,y1=0,z0=0;
  for(let k=a;k<=b;k++){const d=t[k]-D,u=Math.abs(d)/hw;if(u>=1)continue;const w=(1-u*u*u)**3;
   S0+=w;S1+=w*d;S2+=w*d*d;s0+=w*this.s[k];s1+=w*d*this.s[k];n0+=w*this.n[k];n1+=w*d*this.n[k];x0+=w*this.x[k];x1+=w*d*this.x[k];y0+=w*this.y[k];y1+=w*d*this.y[k];z0+=w*this.z[k]}
  const det=S0*S2-S1*S1;
  if(S0<1e-6||det<1e-9*Math.max(1,S0*S0)){
   let i=a;while(i<b&&t[i+1]<=D)i++;const j=Math.min(b,i+1);const g=t[j]-t[i];const u=g>1e-6?Math.max(0,Math.min(1,(D-t[i])/g)):0;
   const L=(arr:Float64Array)=>arr[i]+(arr[j]-arr[i])*u,R=(arr:Float64Array)=>g>1e-6?(arr[j]-arr[i])/g:0;
   return {s:L(this.s),v:R(this.s),n:L(this.n),dn:R(this.n),x:L(this.x),y:L(this.y),z:L(this.z),vx:R(this.x),vy:R(this.y)}}
  const lin=(c0:number,c1:number)=>{const sl=(S0*c1-S1*c0)/det;return [(c0-sl*S1)/S0,sl]};
  const [s,v]=lin(s0,s1),[n,dn]=lin(n0,n1),[x,vx]=lin(x0,x1),[y,vy]=lin(y0,y1);
  return {s,v,n,dn,x,y,z:z0/S0,vx,vy}}
}

export type MotionState={s:number;v:number;c:number;vr:number;o:number;oInit:boolean;h:number};

/** One reconciler step of dD display seconds towards the raw target. Returns the new state, the remaining error after
 * the step (target − drawn at the new instant, metres along the lap) and whether it snapped. Pure. */
export function stepMotion(m:MotionState|null,raw:RawCar,dD:number,L:number,mode:MotionMode='smooth'):{m:MotionState;e:number;snapped:boolean}{
 const vr=raw.v,v0=Math.max(vr,vr<-0.5?vr:0);
 if(!m){return {m:{s:raw.s,v:v0,c:0,vr,o:0,oInit:false,h:NaN},e:0,snapped:true}}
 const e=wrapErr(raw.s-m.s,L);
 if(mode==='raw'){return {m:{...m,s:m.s+e,v:vr,c:0,vr},e,snapped:false}}
 // beyond what speed can absorb: a jump in time (seek, long stall) or in the data (gap, revision of a lap); a stale
 // hold is a stopping target, not a jump, so the car settles towards it instead
 const tooFar=raw.flag!=='stale'&&Math.abs(e)>Math.max(TUNING.snapMin,TUNING.snapSec*Math.abs(vr));
 if(dD<0||dD>TUNING.gapSnap||tooFar)return {m:{...m,s:m.s+e,v:v0,c:0,vr},e:0,snapped:true};
 if(dD===0)return {m,e,snapped:false};
 let {s,v,c}=m;const n=Math.max(1,Math.ceil(dD/0.05)),h=dD/n;const pace=Math.max(0,vr);
 const brake=raw.flag==='stale'?TUNING.staleBrake:TUNING.brake;
 const vrA=Number.isFinite(m.vr)?m.vr:vr;     // source speed at the previous frame: linear across this one
 for(let k=1;k<=n;k++){const t0=(k-1)*h,vk=vrA+(vr-vrA)*t0/dD,vk1=vrA+(vr-vrA)*(t0+h)/dD;
  // error at the start of this sub-step: the target there is where it ends the frame, minus what it still drives
  const eK=e-(s-m.s)-(dD-t0)*(vk+vr)/2;
  const cmin=-(0.25*pace+(pace>2?1:0)),cmax=0.3*pace+3;
  const cdes=Math.max(cmin,Math.min(cmax,eK/TUNING.tau));
  c+=Math.max(-TUNING.corrAccel*h,Math.min(TUNING.corrAccel*h,cdes-c));
  let vn=Math.max(v-brake*h,Math.min(v+TUNING.accel*h,vk1+c));
  if(vr>-0.5&&vrA>-0.5)vn=Math.max(0,vn);
  s+=(v+vn)/2*h;v=vn}
 return {m:{...m,s,v,c,vr},e:e-(s-m.s),snapped:false}}

/** Pose of a car from its drawn distance and the raw target's lateral/off-track information. */
export function placePose(tr:TrackCurve,num:string,m:MotionState,raw:RawCar,kind:'rec'|'est'):Pose{
 const L=tr.length,d=((m.s%L)+L)%L,off=raw.off;let x:number,y:number,z:number,h:number;
 if(kind==='est'){const p=tr.atLine(d);x=p.x;y=p.y;z=p.z;h=p.h}
 else{const p=tr.at(d);const nx=-Math.sin(p.h),ny=Math.cos(p.h);x=p.x+nx*raw.n;y=p.y+ny*raw.n;z=p.z;
  h=p.h+Math.atan2(raw.dn,Math.max(6,Math.abs(m.v)));
  if(off>0){const sp=Math.hypot(raw.vx,raw.vy);const hx=sp>3?Math.atan2(raw.vy,raw.vx):Number.isFinite(m.h)?m.h:h;
   x+=(raw.x-x)*off;y+=(raw.y-y)*off;z+=(raw.z-z)*off;let dh=hx-h;dh=Math.atan2(Math.sin(dh),Math.cos(dh));h+=dh*off}}
 return {num,x,y,z,h,d,s:m.s,lapFrac:d/L,offTrack:off>0.5,flag:raw.flag,speed:Math.abs(m.v),lateral:'source',uncertain:false,grid:false,offset:0}}

type CarDiag={back:number;worstBack:number;snaps:number;maxE:number;lastS:number};
export type TraceRow={w:number;dw:number;D:number;src:number;num:string;raw:number;s:number;v:number;vr:number;e:number;age:number;lead:number;flag:Flag;snap:boolean;buf:string};

/** Every car's reconciled pose, frame by frame. Keeps per-car state between frames; `snapAll` after a seek. */
export class FieldMotion{
 states=new Map<string,MotionState>();cache=new WeakMap<Buffer,Map<string,CarSamples|null>>();hints=new Map<string,number>();mode:MotionMode='smooth';
 lastD=NaN;missing=new Map<string,number>();diag=new Map<string,CarDiag>();errs:number[]=[];
 trace:TraceRow[]=[];traceOn=false;traceNum:string|null=null;snapsBy={seek:0,error:0,appear:0};frames=0;
 /** Pit visits of timing-only cars (pit.ts): when set, a car inside a visit is drawn from its reconstructed pit route. */
 pits:PitMotion|null=null;lastPoses=new Map<string,Pose>();
 snapAll(){this.states.clear();this.missing.clear();this.lastD=NaN;this.pits?.snapAll();this.lastPoses.clear();for(const d of this.diag.values())d.lastS=NaN}
 clear(){this.snapAll();this.hints.clear()}
 samples(buf:Buffer,tr:TrackCurve,num:string):CarSamples|null{let c=this.cache.get(buf);if(!c){c=new Map();this.cache.set(buf,c)}
  if(c.has(num))return c.get(num)!;let out:CarSamples|null=null;
  const r=buf.rec.get(num);if(r&&r.t.length){out=CarSamples.recorded(tr,r.t,r.x,r.y,r.z,this.hints.get(num)??-1);}
  else{const e=buf.est.get(num);if(e)out=CarSamples.estimated(tr,buf.t0,buf.step,e.s,e.f)}
  c.set(num,out);return out}
 /** Raw target for one car at D from the newest buffer that has it, else the previous one. */
 raw(bufs:(Buffer|null)[],tr:TrackCurve,num:string,D:number):{r:RawCar;kind:'rec'|'est';buf:Buffer}|null{
  for(const b of bufs){if(!b||D<b.t0-0.5||D>b.t1+TUNING.extrap+0.5)continue;const cs=this.samples(b,tr,num);if(!cs)continue;const r=cs.at(D);if(r)return {r,kind:cs.kind,buf:b}}
  return null}
 frame(buf:Buffer|null,prev:Buffer|null,tr:TrackCurve,D:number,lines:LinesMode,info:{w:number;dw:number;src:number}):Map<string,Pose>{
  const out=new Map<string,Pose>();const L=tr.length;const dD=Number.isFinite(this.lastD)?D-this.lastD:0;this.lastD=D;this.frames++;
  const nums=new Set<string>();for(const b of [buf,prev])if(b){for(const k of b.rec.keys())nums.add(k);for(const k of b.est.keys())nums.add(k);for(const k of b.pits.keys())nums.add(k)}
  const pb=buf&&buf.pits.size?buf:prev&&prev.pits.size?prev:null;const kS=tr.length/tr.serverLength;
  for(const num of nums){
   // inside a pit visit (estimated scenes with a venue pit lane): the reconstructed pit route, not the track estimate
   if(this.pits&&pb){const vis=pb.pits.get(num);const pr=vis?this.pits.frame(num,vis,D,dD,tr,kS,pb.frontier,this.lastPoses.get(num)??null):null;
    if(pr){const p=pr.pose;out.set(num,p);this.missing.delete(num);
     // keep the track reconciler's state on the drawn car, so leaving the pit lane continues from here (no step)
     this.states.set(num,{s:p.s,v:pr.speed,c:0,vr:pr.speed,o:0,oInit:true,h:p.h});const dg=this.diag.get(num);if(dg)dg.lastS=NaN;continue}}
   const got=this.raw([buf,prev],tr,num,D);
   // no target (pit lane in estimated mode, no data yet): hidden; after 1.5 display s the car reappears by snapping
   if(!got){const g=this.missing.get(num);if(g==null)this.missing.set(num,D);else if(Math.abs(D-g)>1.5)this.states.delete(num);continue}
   this.missing.delete(num);
   const {r,kind,buf:b}=got;const prevState=this.states.get(num)??null;
   const st=stepMotion(prevState,r,dD,L,this.mode);
   if(st.snapped){if(!prevState)this.snapsBy.appear++;else if(dD<0||dD>TUNING.gapSnap)this.snapsBy.seek++;else this.snapsBy.error++}
   // reconstructed lateral offset: eased so a revised reconstruction (new buffer) never makes a car hop sideways
   let o=0,ov=0,q=0;if(lines==='recon'){const rc=b.reconAt(num,D);if(rc){o=rc.o;ov=rc.v;q=rc.q}}
   const m=st.m;if(!m.oInit||st.snapped){m.o=o;m.oInit=true}else if(dD>0){const k=1-Math.exp(-dD/TUNING.latTau);const lim=TUNING.latRate*dD;m.o+=Math.max(-lim,Math.min(lim,(o-m.o)*k))}
   this.states.set(num,m);
   const p=placePose(tr,num,m,r,kind);
   if(Math.abs(m.o)>0.01||q){const nx=-Math.sin(p.h),ny=Math.cos(p.h);const w=1-r.off;p.x+=nx*m.o*w;p.y+=ny*m.o*w;p.offset=m.o;p.lateral='recon';p.uncertain=!!(q&2);p.grid=!!(q&4);
    if(p.speed>2)p.h+=Math.atan2(ov,Math.max(8,p.speed))*w}
   m.h=p.h;out.set(num,p);
   // diagnostics (cheap): drawn distance must never go backwards between frames without a snap
   let dg=this.diag.get(num);if(!dg){dg={back:0,worstBack:0,snaps:0,maxE:0,lastS:NaN};this.diag.set(num,dg)}
   if(st.snapped){dg.snaps++}else if(Number.isFinite(dg.lastS)&&dD>0){const ds=m.s-dg.lastS;if(ds<-1e-4){dg.back++;dg.worstBack=Math.min(dg.worstBack,ds)}}
   dg.lastS=m.s;if(!st.snapped&&dD>0){dg.maxE=Math.max(dg.maxE,Math.abs(st.e));if(this.errs.length<20000)this.errs.push(Math.abs(st.e))}
   if(this.traceOn&&(this.traceNum==null||this.traceNum===num)){
    this.trace.push({w:info.w,dw:info.dw,D,src:info.src,num,raw:r.s,s:m.s,v:m.v,vr:r.v,e:st.e,age:r.age,lead:b.frontier-D,flag:r.flag,snap:st.snapped,buf:`${b.t0.toFixed(2)}`});
    if(this.trace.length>60000)this.trace.splice(0,10000)}}
  this.lastPoses=out;return out}
 stats(){const e=[...this.errs].sort((a,b)=>a-b);const q=(p:number)=>e.length?e[Math.min(e.length-1,Math.floor(p*e.length))]:null;
  let back=0,worst=0,snaps=0;for(const d of this.diag.values()){back+=d.back;worst=Math.min(worst,d.worstBack);snaps+=d.snaps}
  return {frames:this.frames,backwardSteps:back,worstBackwardM:worst,snaps,snapsBy:{...this.snapsBy},errorM:{p50:q(.5),p95:q(.95),p99:q(.99),max:e.length?e[e.length-1]:null},mode:this.mode}}
 resetStats(){this.errs=[];this.diag.clear();this.snapsBy={seek:0,error:0,appear:0};this.frames=0}
}
