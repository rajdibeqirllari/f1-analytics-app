/** 3D Broadcast pit visits for timing-only (estimated) cars: the car follows the venue's pit lane into its team's box,
 * stops when the timing says it must have stopped, and drives back out, instead of vanishing at the pit entry.
 *
 * What the timing feed gives (services/scene3d.py `pit_payload`): per visit the InPit loop time (t_in), the moment the
 * car crossed the control line inside the pit lane (t_line, the lap's sector-3 time), the PitOut loop (t_out), and the
 * car's own track crossings before and after. Nothing says where it stopped or for how long. So:
 *  - the route is reconstructed: racing line → the venue's pit-lane path (blended over 60 m) → the team's box → pit
 *    exit → racing line; it passes the entry loop at t_in and the exit loop at t_out;
 *  - a stop is shown only when the time between the loops is longer than driving the lane at the speed limit plus the
 *    time a stop costs to brake and pull away (otherwise: drive-through at constant speed);
 *  - a visit still open at the newest data (live edge, or the end of the recording) parks the car at its box;
 *  - a car already in the pit lane when the data starts is parked at its box until it has to leave for its PitOut.
 * Every pose here is a pure function of the display instant (seek / pause give the same picture as playing through);
 * only information that arrives late (live) goes through a small reconciler on the distance along the route, which never
 * jumps unless the error is huge. Labelled "reconstructed" in the HUD. No three.js / DOM here (tested in pit.test.ts).
 */
import type {Pose,TrackCurve} from './data';

export type PitVisit={t_in:number|null;t_line:number|null;t_out:number|null;src:'loop'|'inferred'|null;t_free?:number|null;
 /** [session seconds, cumulative server metres] of the car's own track crossings before the entry / after the exit */
 pre?:number[][];post?:number[][]};
export type PitCal={visits:number;transit_min:number|null;line_dt:number|null};
export type PitPhase='entry'|'lane'|'stopped'|'exit';
export type PitInfo={phase:PitPhase;reconstructed:true;box:string|null;team:string|null;long:boolean};
export type PitBoxCfg={team:string;match:string[];slots:{arc:number;x:number;y:number;z?:number;h:number;bay?:number}[]};
export type PitLaneCfg={loops?:{entry:number;line:number;exit:number};wall?:{entry:number;exit:number}|null;speed_kmh?:number;lanes?:{fast_half:number;work_offset:number;slot_len:number;slot_w:number};boxes?:PitBoxCfg[]};
/** A parking slot: arc along the lane where the car is level with its box, the stop point and heading (scene frame). */
export type PitSlot={team:string;box:string;mate:number;arc:number;x:number;y:number;h:number;marked:boolean};

export const PIT={
 /** braking into / pulling out of the box (m along the lane) */ dIn:24,dOut:40,
 /** a stop is shown only when the visit is this much longer than driving through (s) */ stopMargin:1.0,
 /** blend between racing line and pit road (m) */ blend:60,
 /** fully on the lane this far before the pit wall's entry tip / merging only this far after its exit tip (m), and the
  * lengths of those blends along the circuit */ join:10,entryBlend:100,exitBlend:120,
 /** garage stay: a stop at least this long is labelled as a garage stay (s) */ long:60,
 /** reconciler (late live information only): time constant (s), snap distance (m) */ tau:1.2,snap:250,
 /** first crossing after the exit that anchors the lead-out: average speed from the exit loop within [vMin, vMax] m/s,
  * at most maxWrap whole laps further than its lap distance */ vMin:12,vMax:95,maxWrap:1,
};
const smooth01=(u:number)=>{const t=Math.max(0,Math.min(1,u));return t*t*(3-2*t)};
const mod=(a:number,L:number)=>((a%L)+L)%L;
const norm=(s:unknown)=>String(s||'').normalize('NFD').replace(/[̀-ͯ]/g,'').toLowerCase().trim();

/** The venue's pit-lane path in the scene frame, resampled at 1 m, with its projection on the circuit. */
export class PitLane{
 n:number;x:Float64Array;y:Float64Array;tx:Float64Array;ty:Float64Array;ps:Float64Array;pn:Float64Array;su:Float64Array;
 L:number;aIn:number;aLine:number;aOut:number;aDiv:number;aMerge:number;v:number;work:number;slotLen:number;slotW:number;
 /** pit wall tips (arcs): from the venue (Lusail `pit_lane.wall`), else estimated from where the lane leaves / rejoins */ wallIn:number;wallOut:number;
 boxes:PitBoxCfg[]|null;calibrated:boolean;
 constructor(tr:TrackCurve,pts:{x:number;y:number}[],cfg:PitLaneCfg|null){
  const a0=[0];for(let i=1;i<pts.length;i++)a0.push(a0[i-1]+Math.hypot(pts[i].x-pts[i-1].x,pts[i].y-pts[i-1].y));
  const len=a0[a0.length-1];const n=Math.max(2,Math.floor(len)+1);this.n=n;this.L=tr.length;
  this.x=new Float64Array(n);this.y=new Float64Array(n);let j=0;
  for(let i=0;i<n;i++){const a=Math.min(i,len);while(j<a0.length-2&&a0[j+1]<a)j++;const k=(a-a0[j])/Math.max(1e-9,a0[j+1]-a0[j]);
   this.x[i]=pts[j].x+(pts[j+1].x-pts[j].x)*k;this.y[i]=pts[j].y+(pts[j+1].y-pts[j].y)*k}
  // the source path is straight pieces (~4 m): a light ±3 m average keeps the drawn heading from stepping at each vertex
  {const sx=Float64Array.from(this.x),sy=Float64Array.from(this.y);for(let i=3;i<n-3;i++){let ax=0,ay=0;for(let d=-3;d<=3;d++){ax+=sx[i+d];ay+=sy[i+d]}this.x[i]=ax/7;this.y[i]=ay/7}}
  this.tx=new Float64Array(n);this.ty=new Float64Array(n);
  for(let i=0;i<n;i++){const a=Math.max(0,i-3),b=Math.min(n-1,i+3);const dx=this.x[b]-this.x[a],dy=this.y[b]-this.y[a],l=Math.hypot(dx,dy)||1;this.tx[i]=dx/l;this.ty[i]=dy/l}
  this.ps=new Float64Array(n);this.pn=new Float64Array(n);this.su=new Float64Array(n);let hint=-1;
  for(let i=0;i<n;i++){const q=tr.nearest(this.x[i],this.y[i],hint);hint=q.i;const k=q.i;
   const along=(this.x[i]-tr.x[k])*tr.tx[k]+(this.y[i]-tr.y[k])*tr.ty[k];this.ps[i]=mod(tr.s[k]+along,tr.length);
   this.pn[i]=(this.x[i]-tr.x[k])*-tr.ty[k]+(this.y[i]-tr.y[k])*tr.tx[k];
   if(!i)this.su[i]=this.ps[i];else{let d=this.ps[i]-this.ps[i-1];if(d>tr.length/2)d-=tr.length;if(d<-tr.length/2)d+=tr.length;this.su[i]=this.su[i-1]+d}}
  let aDiv=0,aMerge=n-1;for(let i=0;i<n;i++)if(Math.abs(this.pn[i])>6){aDiv=i;break}
  for(let i=n-1;i>=0;i--)if(Math.abs(this.pn[i])>6){aMerge=i;break}
  this.aDiv=aDiv;this.aMerge=aMerge;
  let med=0;{const a=[...this.pn.slice(aDiv,aMerge+1)].sort((p,q)=>p-q);med=a[Math.floor(a.length/2)]||-1}
  this.work=cfg?.lanes?.work_offset??(Math.sign(med)||-1)*5.2;   // garages: the side away from the circuit
  this.slotLen=cfg?.lanes?.slot_len??6.2;this.slotW=cfg?.lanes?.slot_w??2.4;
  this.calibrated=!!cfg?.loops;
  if(cfg?.loops){this.aIn=cfg.loops.entry;this.aLine=cfg.loops.line;this.aOut=cfg.loops.exit}
  else{const span=aMerge-aDiv;this.aIn=aDiv+Math.min(80,span*0.12);this.aOut=aMerge-Math.min(80,span*0.12);
   let al=-1;for(let i=1;i<n;i++)if(Math.abs(this.ps[i]-this.ps[i-1])>tr.length/2){al=i;break}this.aLine=al>=0?al:(this.aIn+this.aOut)/2}
  this.wallIn=cfg?.wall?.entry??aDiv+20;this.wallOut=cfg?.wall?.exit??aMerge-20;
  this.v=(cfg?.speed_kmh??80)/3.6;this.boxes=cfg?.boxes||null}

 /** Point / unit tangent on the lane at arc a (clamped to the path). */
 at(a:number){const n=this.n,f=Math.max(0,Math.min(n-1,a)),i=Math.min(n-2,Math.floor(f)),k=f-i;
  return {x:this.x[i]+(this.x[i+1]-this.x[i])*k,y:this.y[i]+(this.y[i+1]-this.y[i])*k,tx:this.tx[i]+(this.tx[i+1]-this.tx[i])*k,ty:this.ty[i]+(this.ty[i+1]-this.ty[i])*k,
   ps:this.ps[i]+(((this.ps[i+1]-this.ps[i])%this.L+this.L*1.5)%this.L-this.L/2)*k,su:this.su[i]+(this.su[i+1]-this.su[i])*k,pn:this.pn[i]+(this.pn[i+1]-this.pn[i])*k}}
 /** Arc where the lane's projection on the circuit reaches lap distance sLap (first pass along the lane). */
 arcOfLap(sLap:number){const u=this.su[0]+mod(sLap-this.su[0],this.L);const su=this.su;if(u<=su[0])return 0;if(u>=su[this.n-1])return this.n-1;
  let lo=0,hi=this.n-1;while(hi-lo>1){const m=(lo+hi)>>1;if(su[m]<=u)lo=m;else hi=m}return lo+(u-su[lo])/Math.max(1e-9,su[hi]-su[lo])}
 /** Projected span of the lane on the circuit (m). */
 get span(){return this.su[this.n-1]-this.su[0]}
 /** Nearest lane arc to a scene point. */
 nearest(x:number,y:number){let b=0,bd=Infinity;for(let i=0;i<this.n;i+=2){const d=(this.x[i]-x)**2+(this.y[i]-y)**2;if(d<bd){bd=d;b=i}}return {a:b,dist:Math.sqrt(bd)}}

 /** Parking slots per car: the venue's marked team boxes (Lusail) or, without them, evenly spaced unmarked slots on the
  * garage side of the lane. Teammates get their own slot (by car number). */
 assign(drivers:Record<string,{team:string;number?:string}>,toScene:(x:number,y:number)=>{x:number;y:number},rot:number):Map<string,PitSlot>{
  const out=new Map<string,PitSlot>();const byTeam=new Map<string,string[]>();
  for(const [num,d] of Object.entries(drivers)){const t=d.team||'';const l=byTeam.get(t)||[];l.push(num);byTeam.set(t,l)}
  for(const l of byTeam.values())l.sort((a,b)=>(Number(drivers[a].number||a)||99)-(Number(drivers[b].number||b)||99));
  const used=new Set<string>();
  if(this.boxes)for(const [team,nums] of byTeam){const t=norm(team);const box=this.boxes.find(b=>b.match.some(m=>t===m||t.includes(m))||norm(b.team)===t);if(!box)continue;used.add(team);
   nums.forEach((num,i)=>{const s=box.slots[Math.min(i,box.slots.length-1)];const p=toScene(s.x,s.y);
    out.set(num,{team:box.team,box:box.team,mate:i,arc:s.arc+(i>=box.slots.length?-7:0),x:p.x,y:p.y,h:s.h+rot,marked:true})})}
  // the rest: unmarked slots from the exit end of the speed-limited zone backwards, 8 m apart, teams one bay apart
  const rest=[...byTeam.entries()].filter(([t])=>!used.has(t)).sort((a,b)=>a[0].localeCompare(b[0]));
  const total=rest.reduce((n,[,l])=>n+l.length+1,0);const room=Math.max(10,this.aOut-this.aIn-2*PIT.dOut-PIT.dIn);const gap=Math.min(8,room/Math.max(1,total));
  let a=this.aOut-PIT.dOut-10;
  for(const [team,nums] of rest){nums.forEach((num,i)=>{const p=this.at(a);const nx=-p.ty,ny=p.tx;
    out.set(num,{team,box:team||'pit lane',mate:i,arc:a,x:p.x+nx*this.work,y:p.y+ny*this.work,h:Math.atan2(p.ty,p.tx),marked:false});a-=gap});a-=gap}
  return out}
}

type Seg={t0:number;t1:number;p0:number;p1:number;v0:number;v1:number;kind:'herm'|'stop'|'quad';phase:PitPhase};
const hermite=(s:Seg,t:number)=>{const h=s.t1-s.t0;if(h<=1e-9)return {p:s.p1,v:s.v1};const u=(t-s.t0)/h,u2=u*u,u3=u2*u;
 const p=(2*u3-3*u2+1)*s.p0+(u3-2*u2+u)*h*s.v0+(-2*u3+3*u2)*s.p1+(u3-u2)*h*s.v1;
 const v=((6*u2-6*u)*s.p0+(3*u2-4*u+1)*h*s.v0+(-6*u2+6*u)*s.p1+(3*u2-2*u)*h*s.v1)/h;return {p,v}};
/** Monotone segment: end slopes scaled into the Fritsch-Carlson circle (α² + β² ≤ 9, α, β = slope / mean slope), so the
 * car never reverses, even when its track speed is far above the average it needs to reach the next loop on time. */
function herm(t0:number,p0:number,v0:number,t1:number,p1:number,v1:number,phase:PitPhase):Seg{
 const d=(p1-p0)/Math.max(1e-6,t1-t0);if(d<=0)return {t0,t1,p0,p1:p0,v0:0,v1:0,kind:'stop',phase};
 let a=Math.max(0,v0)/d,b=Math.max(0,v1)/d;const r=Math.hypot(a,b);if(r>3){a*=3/r;b*=3/r}
 return {t0,t1,p0,p1,v0:a*d,v1:b*d,kind:'herm',phase}}

/** One visit's reconstructed route (polyline at ~1 m) and its timing p(t). */
export class VisitPlan{
 key:string;rx:number[]=[];ry:number[]=[];rs:number[]=[];rw:number[]=[];rr:number[]=[];segs:Seg[]=[];
 t0:number;t1:number;rIn=0;rOut=0;rBox:number|null=null;stopS=0;open:boolean;slot:PitSlot|null;tStop0=NaN;tStop1=NaN;edge:number;
 constructor(key:string,lane:PitLane,tr:TrackCurve,vis:PitVisit,slot:PitSlot|null,k:number,frontier:number,forceDetour=false){
  this.key=key;this.slot=slot;const L=tr.length,v=lane.v;this.edge=frontier;
  const pre=(vis.pre||[]).map(q=>({t:q[0],s:q[1]*k})),post=(vis.post||[]).map(q=>({t:q[0],s:q[1]*k}));
  const lap0=lane.su[0];const inLane=(s:number)=>mod(s-lap0,L)<=lane.span;
  // Entry / exit geometry around the pit wall (Qatar 2026: cars drove through the separator): the car turns in on the
  // circuit and is fully on the lane PIT.join m before the wall's entry tip, follows the lane, and only starts its
  // merge PIT.join m after the exit tip. The blends run along the circuit (lap metres), never along the OSM pit way's
  // first metres (Lusail's leaves the centreline almost at a right angle).
  const aJ=Math.max(0,Math.min(lane.aIn-5,lane.wallIn-PIT.join));
  const aX=Math.min(lane.n-1,Math.max(lane.aOut-1,lane.wallOut+PIT.join));
  const sJ=lane.ps[Math.round(aJ)],latJ=lane.at(aJ).pn,sX=lane.ps[Math.round(aX)],latX=lane.at(aX).pn;
  // the blends aim at the lane's lateral offset, extrapolated with its slope at the join (heading stays continuous where
  // the lane is still diverging), never across the centreline
  const slope=(a0:number)=>{const p=lane.at(Math.max(0,a0-3)),q=lane.at(Math.min(lane.n-1,a0+3));return (q.pn-p.pn)/Math.max(0.5,q.su-p.su)};
  const kJ=slope(aJ),kX=slope(aX);const side=Math.sign(latJ||latX||-1);
  const tgt=(lat0:number,k0:number,ds:number)=>{const t=(lat0+k0*ds)*side,k=2;return side*(t>=k?t:t<=-k?0:(t+k)*(t+k)/(4*k))};   // max(t, 0) on the pit side, rounded within ±2 m (exact beyond)
  const blendIn=PIT.entryBlend,blendOut=PIT.exitBlend;
  // approach start: the newest own crossing before the entry blend (the car is still on the racing line there)
  let A=-1;for(let i=pre.length-1;i>=0;i--){const d=mod(pre[i].s-(sJ-blendIn),L);if(d>L-1500&&d<L-5){A=i;break}}
  if(A<0&&pre.length)A=pre.length-1;
  const anc=A>=0?pre[A]:null;
  const vAt=(list:{t:number;s:number}[],i:number,fwd:boolean)=>{const j=fwd?i+1:i-1;const o=list[j];if(!o)return 45;return Math.max(15,Math.min(90,Math.abs(o.s-list[i].s)/Math.max(0.2,Math.abs(o.t-list[i].t))))};
  // where the route starts on the lane: after the entry blend, or the box (already in the pit lane)
  const preStart=vis.t_in==null&&!anc;
  const aBox=slot?Math.max(lane.aIn+PIT.dIn+1,Math.min(lane.aOut-PIT.dOut-1,slot.arc)):null;
  const dur=vis.t_in!=null&&vis.t_out!=null?vis.t_out-vis.t_in:null;
  const tLoss=(PIT.dIn+PIT.dOut)/v;
  const stop=aBox!=null&&(vis.t_out==null||dur==null||dur-(lane.aOut-lane.aIn)/v>tLoss+PIT.stopMargin);
  const detour=aBox!=null&&(stop||forceDetour);
  const ancInLane=!!anc&&inLane(anc.s)&&lane.arcOfLap(anc.s)>aJ;
  const aStart=preStart?(aBox??lane.aIn):ancInLane?lane.arcOfLap(anc!.s):aJ;
  // ---- build the route
  const push=(x:number,y:number,s:number,w:number)=>{const m=this.rx.length;if(m){const d=Math.hypot(x-this.rx[m-1],y-this.ry[m-1]);if(d<0.05)return;this.rr.push(this.rr[m-1]+d)}else this.rr.push(0);this.rx.push(x);this.ry.push(y);this.rs.push(s);this.rw.push(w)};
  const at=(sLap:number,lat:number)=>{const c=tr.at(sLap);return {x:c.x-Math.sin(c.h)*lat,y:c.y+Math.cos(c.h)*lat}};
  let sCum=anc?anc.s:(post.length?post[0].s-mod(post[0].s-lane.ps[Math.round(aStart)],L):lane.ps[Math.round(aStart)]);
  // the lane point itself and the circuit-frame point at the same lap distance differ by a few dm: faded in with the blend
  const lj=lane.at(aJ),qj=at(sJ,latJ),cjx=lj.x-qj.x,cjy=lj.y-qj.y,lx=lane.at(aX),qx=at(sX,latX),cxx=lx.x-qx.x,cxy=lx.y-qx.y;
  if(anc&&!ancInLane){const len=mod(sJ-anc.s,L);const s0=anc.s+len-blendIn;   // entry blend: racing line -> lane lateral
   for(let u=0;u<len;u+=1){const s1=anc.s+u;const w=smooth01((s1-s0)/blendIn);const p=tr.atLine(s1);const q=at(s1,tgt(latJ,kJ,u-len));
    push(p.x+(q.x+cjx*w-p.x)*w,p.y+(q.y+cjy*w-p.y)*w,s1,w)}
   sCum=anc.s+len}
  const sBase=sCum-lane.at(aStart).su;   // route track distance on the lane = lane su + this offset
  for(let a=aStart;a<=aX+1e-9;a+=1){const aa=Math.min(a,aX);const p=lane.at(aa);let x=p.x,y=p.y;
   if(detour&&aBox!=null){const F=1.5;const b=aa<aBox-F?smooth01((aa-(aBox-F-PIT.dIn))/PIT.dIn):aa>aBox+F?smooth01((aBox+F+PIT.dOut-aa)/PIT.dOut):1;   // flat over the box: parked square to the lane
    const nx=-p.ty,ny=p.tx;x+=nx*lane.work*b;y+=ny*lane.work*b}
   push(x,y,sBase+p.su,1)}
  const sXc=sBase+lane.at(aX).su;
  for(let u=1;u<=blendOut;u+=1){const w=smooth01(u/blendOut);const sl=sX+u;const p=tr.atLine(sl);const q=at(sl,tgt(latX,kX,u));   // exit blend: lane lateral -> racing line
   const qx2=q.x+cxx*(1-w),qy2=q.y+cxy*(1-w);push(qx2+(p.x-qx2)*w,qy2+(p.y-qy2)*w,sXc+u,1-w)}
  const sExit=sXc+blendOut,pathEnd=sX+blendOut;
  // lead-out on the racing line: to the first own crossing past the exit blend, or 900 m for extrapolation (measured
  // from the blend's end: a crossing just before it would otherwise send the lead-out round a whole lap)
  // The anchor must also be reachable at a plausible average speed from the exit loop. The feed can go quiet for a
  // whole out-lap (Qatar FP3 VER: exit loop 485 s, first crossing 554 s, 3.8 km on): a lap-wrapped "nearest" crossing
  // a lap later then stretched a 150 m lead-out over 105 s and the car crawled at 2-4 m/s.
  const sOutT=sBase+lane.at(lane.aOut).su,toEnd=sExit-sOutT;let B=-1,outD=0;
  if(vis.t_out!=null)for(let i=0;i<post.length&&B<0;i++){const dt=post[i].t-vis.t_out;if(dt<=0.5)continue;const d=mod(post[i].s-pathEnd,L);
   for(let w=0;w<=PIT.maxWrap;w++){const dd=d+w*L;if(dd<=5)continue;const vAvg=(toEnd+dd)/dt;
    if(vAvg>PIT.vMax)continue;if(vAvg>=PIT.vMin){B=i;outD=dd}break}}
  const bAnc=B>=0?post[B]:null;
  const outLen=bAnc?Math.max(5,outD):900;
  for(let u=1;u<=outLen+1;u+=1){const p=tr.atLine(pathEnd+u);push(p.x,p.y,sExit+u,0)}
  // ---- markers (route arcs)
  const rOfA=(a:number)=>this.pOfS(sBase+lane.at(a).su);   // interpolated: a vertex index stopped cars up to 1 m short, on their turn-in
  this.rIn=rOfA(lane.aIn);this.rOut=rOfA(lane.aOut);const rBox=aBox!=null?rOfA(aBox):null;this.rBox=detour?rBox:null;
  const rDin=rBox!=null?rBox-rOfA(aBox!-PIT.dIn):PIT.dIn,rDout=rBox!=null?rOfA(aBox!+PIT.dOut)-rBox:PIT.dOut;
  // ---- timing
  const segs=this.segs;const tOut=vis.t_out;
  let tIn=vis.t_in;
  if(tIn==null&&anc){tIn=anc.t+this.rIn/Math.max(18,(vAt(pre,A,false)+v)/2);if(tOut!=null)tIn=Math.min(tIn,tOut-0.6*(this.rOut-this.rIn)/v)}
  // approach: own crossings → entry loop (monotone through the crossings that lie on the route)
  if(anc&&tIn!=null){const knots:{t:number;p:number}[]=[{t:anc.t,p:0}];
   for(let i=A+1;i<pre.length;i++){const q=pre[i];if(q.t<=anc.t||q.t>=tIn-0.3)continue;const r=this.rr[this.idxOfS(q.s)];const last=knots[knots.length-1];
    const sp=(r-last.p)/(q.t-last.t);if(r>last.p+1&&r<this.rIn-5&&sp>8&&sp<95)knots.push({t:q.t,p:r})}
   knots.push({t:tIn,p:this.rIn});
   const sl=knots.map((q,i)=>{if(i===0)return vAt(pre,A,false);if(i===knots.length-1)return v;const d0=(q.p-knots[i-1].p)/(q.t-knots[i-1].t),d1=(knots[i+1].p-q.p)/(knots[i+1].t-q.t);return d0>0&&d1>0?2/(1/d0+1/d1):0});
   for(let i=0;i<knots.length-1;i++)segs.push(herm(knots[i].t,knots[i].p,sl[i],knots[i+1].t,knots[i+1].p,sl[i+1],'entry'))}
  // lane
  const tA=tIn;   // entry loop time (may be inferred)
  if(preStart){
   if(tOut==null){segs.push({t0:-Infinity,t1:Infinity,p0:rBox??this.rIn,p1:rBox??this.rIn,v0:0,v1:0,kind:'stop',phase:'stopped'});this.tStop0=-Infinity;this.tStop1=Infinity}
   else{const p0=rBox??this.rIn;const tAcc=2*rDout/v,tConst=(this.rOut-(p0+rDout))/v;const tDep=tOut-tConst-tAcc;
    segs.push({t0:-Infinity,t1:tDep,p0,p1:p0,v0:0,v1:0,kind:'stop',phase:'stopped'});this.tStop0=-Infinity;this.tStop1=tDep;
    segs.push({t0:tDep,t1:tDep+tAcc,p0,p1:p0+rDout,v0:0,v1:v,kind:'quad',phase:'exit'});
    segs.push(herm(tDep+tAcc,p0+rDout,v,tOut,this.rOut,v,'exit'))}}
  else if(tA!=null){
   if(this.rBox!=null&&stop){const tDec=2*rDin/v,tAcc=2*rDout/v;const t1=tA+(this.rBox-rDin-this.rIn)/v,t2=t1+tDec;
    segs.push(herm(tA,this.rIn,v,t1,this.rBox-rDin,v,'lane'));segs.push({t0:t1,t1:t2,p0:this.rBox-rDin,p1:this.rBox,v0:v,v1:0,kind:'quad',phase:'lane'});
    if(tOut==null){segs.push({t0:t2,t1:Infinity,p0:this.rBox,p1:this.rBox,v0:0,v1:0,kind:'stop',phase:'stopped'});this.tStop0=t2;this.tStop1=Infinity}
    else{const t4=tOut-(this.rOut-(this.rBox+rDout))/v,t3=t4-tAcc;
     if(t3>=t2){segs.push({t0:t2,t1:t3,p0:this.rBox,p1:this.rBox,v0:0,v1:0,kind:'stop',phase:'stopped'});this.tStop0=t2;this.tStop1=t3;
      segs.push({t0:t3,t1:t4,p0:this.rBox,p1:this.rBox+rDout,v0:0,v1:v,kind:'quad',phase:'exit'});segs.push(herm(t4,this.rBox+rDout,v,tOut,this.rOut,v,'exit'))}
     else{segs.pop();segs.pop();segs.push(herm(tA,this.rIn,v,tOut,this.rOut,v,'lane'))}}}
   else if(tOut!=null)segs.push(herm(tA,this.rIn,v,tOut,this.rOut,v,'lane'));
   else segs.push(herm(tA,this.rIn,v,tA+(this.rr[this.rr.length-1]-this.rIn)/v,this.rr[this.rr.length-1],v,'lane'))}
  this.stopS=Number.isFinite(this.tStop1-this.tStop0)?this.tStop1-this.tStop0:Infinity;
  // exit: exit loop → first own crossing past the merge (or extrapolated: pull away to 40 m/s)
  if(tOut!=null){
   if(bAnc){const rB=this.rr[this.idxOfS(sExit+outLen)];const vb=vAt(post,B,true);segs.push(herm(tOut,this.rOut,v,bAnc.t,rB,vb,'exit'));this.t1=bAnc.t}
   else{const vMax=40,acc=5,   // Lusail FP2: exit loop -> T1 approach averages ~39 m/s; a faster guess ran 130 m ahead of the first crossing
    tA2=(vMax-v)/acc,pA=this.rOut+(v+vMax)/2*tA2;segs.push({t0:tOut,t1:tOut+tA2,p0:this.rOut,p1:pA,v0:v,v1:vMax,kind:'quad',phase:'exit'});
    const rEnd=this.rr[this.rr.length-1],tEnd=tOut+tA2+(rEnd-pA)/vMax;segs.push({t0:tOut+tA2,t1:tEnd,p0:pA,p1:rEnd,v0:vMax,v1:vMax,kind:'herm',phase:'exit'});
    // crossings after the exit exist but none fits: the data went on without this car's lead-out (recording, or live
    // past it), so the visit ends with its extrapolation instead of holding the car at the route's end
    this.t1=post.length?tEnd:Infinity}}
  else this.t1=Infinity;
  this.t0=segs.length?segs[0].t0:Infinity;this.open=tOut==null;
  segs.sort((a,b)=>a.t0-b.t0)}

 /** Route distance at track distance s (unwrapped, same frame as the anchors). */
 pOfS(s:number){const i=this.idxOfS(s),j=Math.min(this.rs.length-1,i+1);const k=this.rs[j]>this.rs[i]?Math.max(0,Math.min(1,(s-this.rs[i])/(this.rs[j]-this.rs[i]))):0;return this.rr[i]+(this.rr[j]-this.rr[i])*k}
 idxOfS(s:number){const rs=this.rs;if(s<=rs[0])return 0;if(s>=rs[rs.length-1])return rs.length-1;let lo=0,hi=rs.length-1;while(hi-lo>1){const m=(lo+hi)>>1;if(rs[m]<=s)lo=m;else hi=m}return lo}
 /** Target distance along the route and speed at instant t (pure). */
 target(t:number):{p:number;v:number;phase:PitPhase}{const s=this.segs;if(!s.length)return {p:0,v:0,phase:'lane'};
  if(t<=s[0].t0)return {p:s[0].p0,v:s[0].v0,phase:s[0].phase};
  for(const g of s){if(t>g.t1)continue;if(g.kind==='stop')return {p:g.p0,v:0,phase:g.phase};
   if(g.kind==='quad'){const h=g.t1-g.t0,u=t-g.t0,a=(g.v1-g.v0)/h;return {p:g.p0+g.v0*u+0.5*a*u*u,v:g.v0+a*u,phase:g.phase}}
   const r=hermite(g,t);return {p:Math.max(g.p0,Math.min(g.p1,r.p)),v:Math.max(0,r.v),phase:g.phase}}
  const g=s[s.length-1];return {p:g.p1,v:g.kind==='stop'?0:g.v1,phase:g.phase}}
 /** Pose on the route at distance p: position, heading, track distance (unwrapped), off-track weight, steering curvature. */
 at(p:number){const r=this.rr,n=r.length;const q=Math.max(0,Math.min(r[n-1],p));let lo=0,hi=n-1;while(hi-lo>1){const m=(lo+hi)>>1;if(r[m]<=q)lo=m;else hi=m}
  const k=(q-r[lo])/Math.max(1e-9,r[hi]-r[lo]);const x=this.rx[lo]+(this.rx[hi]-this.rx[lo])*k,y=this.ry[lo]+(this.ry[hi]-this.ry[lo])*k;
  const a=this.dir(lo),b=this.dir(hi);let dh=b-a;dh=Math.atan2(Math.sin(dh),Math.cos(dh));const h=a+dh*k;
  const c0=this.dir(Math.max(0,lo-4)),c1=this.dir(Math.min(n-1,lo+4));let dc=c1-c0;dc=Math.atan2(Math.sin(dc),Math.cos(dc));const curv=dc/Math.max(1,r[Math.min(n-1,lo+4)]-r[Math.max(0,lo-4)]);
  return {x,y,h,s:this.rs[lo]+(this.rs[hi]-this.rs[lo])*k,w:this.rw[lo]+(this.rw[hi]-this.rw[lo])*k,curv}}
 private dir(i:number){const n=this.rx.length;const a=Math.max(0,i-2),b=Math.min(n-1,i+2);return Math.atan2(this.ry[b]-this.ry[a],this.rx[b]-this.rx[a])}
 /** Nearest route distance to a point, searched around p0 (±r). */
 nearest(x:number,y:number,p0:number,r=80){let best=p0,bd=Infinity;const n=this.rr.length;for(let i=0;i<n;i++){if(Math.abs(this.rr[i]-p0)>r)continue;const d=(this.rx[i]-x)**2+(this.ry[i]-y)**2;if(d<bd){bd=d;best=this.rr[i]}}return {p:best,dist:Math.sqrt(bd)}}
}

type CarPit={visit:string;plan:string;p:number;v:number;px:number;py:number;
 /** seconds the drawn car runs ahead of the plan (live: the InPit message arrived after the track estimate had carried the
  * car past where the plan has it): the plan is played that much early, the lead is burnt off while the car stands still */ lead:number;
 /** the car already ran past this visit's route end (live): drawn by the track reconciler until the visit's window ends */ done?:boolean;
 /** sideways offset of the drawn car from the route at the handover, faded out over ~1 s */ ox:number;oy:number};
export type PitFrame={pose:Pose;speed:number};

/** Per-car pit motion for the field: picks the visit whose window contains D, follows its plan. */
export class PitMotion{
 lane:PitLane|null=null;slots=new Map<string,PitSlot>();plans=new Map<string,VisitPlan>();state=new Map<string,CarPit>();
 setLane(l:PitLane|null,slots:Map<string,PitSlot>){this.lane=l;this.slots=slots;this.plans.clear();this.state.clear()}
 snapAll(){this.state.clear()}
 /** The plan for the visit covering D (none: the car is on the circuit). */
 plan(num:string,visits:PitVisit[]|undefined,D:number,tr:TrackCurve,k:number,frontier:number):VisitPlan|null{
  if(!this.lane||!visits?.length)return null;const slot=this.slots.get(num)||null;
  for(const vis of visits){
   // search window only: the plan's own t0/t1 decide (before the first usable crossing after the exit has arrived, live,
   // the plan extrapolates and must stay in charge)
   const lo=(vis.pre?.length?vis.pre[0][0]:vis.t_in??vis.t_free??-Infinity)-1,hi=vis.t_out==null?Infinity:vis.t_out+150;
   if(D<lo||D>hi)continue;
   const st=this.state.get(num);const vkey=`${num}|${vis.t_in??'x'}|${vis.t_free??'x'}`;
   // live: once a car has been drawn in its box, a later "no stop" answer keeps the detour (no sideways hop)
   const force=!!(st&&st.visit===vkey&&this.plans.get(st.plan)?.rBox!=null);
   const key=`${vkey}|${vis.t_out??'open'}|${vis.t_line??''}|${(vis.pre||[]).length}:${(vis.post||[]).length}|${vis.post?.[vis.post.length-1]?.[0]??''}|${slot?.arc??''}|${force?1:0}`;
   let p=this.plans.get(key);if(!p){p=new VisitPlan(key,this.lane,tr,vis,slot,k,frontier,force);this.plans.set(key,p);if(this.plans.size>400){const first=this.plans.keys().next().value;if(first!==undefined)this.plans.delete(first)}}
   if(D>=p.t0&&D<=p.t1)return p}
  return null}
 /** Drawn pose for one car at D, or null when it is not in a pit visit. `prev`: its pose last frame (handover). */
 frame(num:string,visits:PitVisit[]|undefined,D:number,dD:number,tr:TrackCurve,k:number,frontier:number,prev:Pose|null):PitFrame|null{
  const st0=this.state.get(num);const lead0=st0&&dD>=0&&dD<=3?st0.lead:0;
  const plan=this.plan(num,visits,D+lead0,tr,k,frontier);if(!plan){this.state.delete(num);return null}
  const vkey=plan.key.split('|').slice(0,3).join('|');let st=this.state.get(num);
  if(st&&st.visit===vkey&&st.done)return null;
  const finish=()=>{this.state.set(num,{visit:vkey,plan:plan.key,p:0,v:0,px:0,py:0,ox:0,oy:0,lead:0,done:true});return null};
  // time lead that puts the plan at route distance p (≤ 90 s; null when the plan never gets there)
  const leadFor=(p:number)=>{if(plan.target(D+90).p<p)return null;let a=0,b=90;for(let i=0;i<30;i++){const m=(a+b)/2;if(plan.target(D+m).p<p)a=m;else b=m}return b};
  let tg=plan.target(D+lead0);
  if(!st||st.visit!==vkey){
   // entering a visit while the car is drawn (handover): start at the same distance along the circuit and fade the
   // sideways difference out (live: the InPit message arrives after the car has left the racing line); else on target
   tg=plan.target(D);let p=tg.p,v=tg.v,ox=0,oy=0,lead=0;
   if(prev&&dD>0&&dD<1){const p1=plan.pOfS(prev.s);const h=plan.at(p1);const dx=prev.x-h.x,dy=prev.y-h.y;
    if(p1>=plan.rr[plan.rr.length-1]-0.5&&D>plan.t0+1)return finish();   // handed over after the car already left the route
    const ld=p1>tg.p+0.3?leadFor(p1):0;
    if(Math.hypot(dx,dy)<25&&ld!=null&&(p1>=tg.p||tg.p-p1<PIT.snap)){p=p1;v=prev.speed;ox=dx;oy=dy;lead=ld;if(lead)tg=plan.target(D+lead)}}
   st={visit:vkey,plan:plan.key,p,v,px:0,py:0,ox,oy,lead};this.state.set(num,st)}
  else if(st.plan!==plan.key){   // same visit, newer information (live): carry on from the drawn point on the new route
   const here=plan.at(st.p);st.plan=plan.key;const rEnd=plan.rr[plan.rr.length-1];
   // the new route ends behind the drawn car (live: it ran on past where the first crossing after the exit puts it): the
   // visit is over for this car; the track reconciler continues from the drawn pose (never backwards)
   if(st.p>=rEnd-0.5)return finish()
   if(Math.hypot(here.x-st.px,here.y-st.py)>0.3){const q=plan.nearest(st.px,st.py,st.p,120);st.p=q.dist<8?q.p:tg.p}
   if(st.p>tg.p+0.3){const ld=leadFor(st.p);if(ld!=null){st.lead=ld;tg=plan.target(D+ld)}}}
  if(dD<0||dD>3){st.lead=0;tg=plan.target(D);st.p=tg.p;st.v=tg.v}
  else if(dD>0){
   // ahead of the plan (late live information): follow the plan's own profile from where the car is, not slow down to wait
   const ahead=st.p+st.v*dD;if(ahead>tg.p+0.3&&tg.phase!=='stopped'){const ld=leadFor(ahead);if(ld!=null){st.lead=ld;tg=plan.target(D+ld)}}
   const e=tg.p-(st.p+st.v*dD);const p0=st.p;   // target vs where the drawn car gets to on its own this frame
   if(Math.abs(e)>PIT.snap){st.p=tg.p;st.v=tg.v}
   else if(tg.phase==='stopped'&&tg.p<p0&&tg.p>p0-8){st.v=0;st.p=Math.max(tg.p,p0-0.8*dD)}   // stopped past its mark: pushed back by the crew
   else{
    if(Math.abs(e)<0.3){st.p=tg.p;st.v=tg.v}   // on the plan: the pose is the plan's (pure function of D)
    else{const vmax=tg.v*1.35+5;const want=Math.max(0,Math.min(vmax,tg.v+e/PIT.tau));const acc=12*dD;st.v=Math.max(st.v-acc,Math.min(st.v+acc,want));st.p+=st.v*dD;
     if(tg.phase==='stopped'&&st.p>tg.p&&e>0)st.p=tg.p}
    if(st.p<p0){st.p=p0;st.v=Math.min(st.v,tg.v)}}}   // never backwards (only the crew pushes a car back)
  if(dD>0&&st.lead>0){const still=tg.phase==='stopped'&&st.v<0.01;st.lead=Math.max(0,st.lead-dD*(still?1:0.04));if(st.lead<1e-3)st.lead=0}
  if(dD>0&&(st.ox||st.oy)){const f=Math.exp(-dD/0.7);st.ox*=f;st.oy*=f;if(Math.hypot(st.ox,st.oy)<0.01)st.ox=st.oy=0}
  if(dD<0||dD>3)st.ox=st.oy=0;
  const q0=plan.at(st.p);st.px=q0.x;st.py=q0.y;const q={...q0,x:q0.x+st.ox,y:q0.y+st.oy};const L=tr.length;const d=mod(q.s,L);const z=tr.at(d).z;
  const stopped=tg.phase==='stopped'&&Math.abs(tg.p-st.p)<0.3;
  const phase:PitPhase=stopped?'stopped':tg.phase==='stopped'?'lane':tg.phase;
  const live=plan.open&&D>plan.edge;const slot=plan.slot;
  const pose:Pose={num,x:q.x,y:q.y,z,h:q.h,d,s:q.s,lapFrac:d/L,offTrack:q.w>0.5,flag:live?'extrapolated':'ok',speed:Math.abs(st.v),
   lateral:'source',uncertain:false,grid:false,offset:0,steer:Math.max(-0.35,Math.min(0.35,Math.atan(3.6*q.curv)*1.15)),
   pit:phase==="exit"&&q.w<0.5?undefined:{phase,reconstructed:true,box:slot?.marked?slot.box:null,team:slot?.team??null,long:plan.stopS>=PIT.long}};   // back on the racing line: no pit label
  return {pose,speed:Math.abs(st.v)}}
}
