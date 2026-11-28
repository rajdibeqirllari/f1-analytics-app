/** Lusail pit-wall regression (run with `npm run test:motion`): the reconstructed pit route and a car on the racing line
 * must never touch a wall or fence of the venue model.
 *
 * Real data: the Lusail manifest (walls / fences as built by scripts/qatar/build_lusail_blend.py, pit path, pit_lane
 * loops / wall tips / team boxes) and the scene track the engine serves for the 2026 Qatar GP (fixture). The car's
 * footprint (5.6 x 2.0 m: front wing to rear wheels) is swept along the route, including the band swept between two
 * samples, against every wall / fence segment. Qatar FP2 2026 showed cars driving through the pit wall at the entry and
 * exit; this test fails on that layout. */
import {TrackCurve,type SceneTrack} from './data';
import {PitLane,VisitPlan,type PitLaneCfg,type PitVisit} from './pit';
import manifest from '../../../public/venues/lusail/manifest.json';
import fixture from './fixtures/lusail_scene_track.json';

let failed=0,passed=0;const fails:string[]=[];
function check(name:string,ok:boolean,detail=''){if(ok)passed++;else{failed++;fails.push(`${name} ${detail}`)}}

type M={origin:[number,number];pit:{x:number[];y:number[]};pit_lane:PitLaneCfg;walls?:{kind:string;side:number;pts:number[][]}[]};
const man=manifest as unknown as M;const tk=(fixture as unknown as {track:SceneTrack}).track;
const frame=tk.frame as number[];
const dx=man.origin[0]-frame[0],dy=man.origin[1]-frame[1];   // venue.place exact mode: asset -> scene
const toScene=(x:number,y:number)=>({x:x+dx,y:y+dy});
const tr=new TrackCurve(tk);const L=tr.length;

type Seg={ax:number;ay:number;bx:number;by:number;kind:string};
const segs:Seg[]=[];for(const w of man.walls||[]){const p=w.pts.map(q=>toScene(q[0],q[1]));for(let i=0;i+1<p.length;i++)segs.push({ax:p[i].x,ay:p[i].y,bx:p[i+1].x,by:p[i+1].y,kind:w.kind})}
// spatial hash (20 m cells) for the segments
const cell=20,grid=new Map<string,Seg[]>();
for(const s of segs){const x0=Math.floor(Math.min(s.ax,s.bx)/cell),x1=Math.floor(Math.max(s.ax,s.bx)/cell),y0=Math.floor(Math.min(s.ay,s.by)/cell),y1=Math.floor(Math.max(s.ay,s.by)/cell);
 for(let i=x0;i<=x1;i++)for(let j=y0;j<=y1;j++){const k=i+','+j;let l=grid.get(k);if(!l){l=[];grid.set(k,l)}l.push(s)}}
const near=(x:number,y:number)=>{const out=new Set<Seg>();const i=Math.floor(x/cell),j=Math.floor(y/cell);for(let a=-1;a<=1;a++)for(let b=-1;b<=1;b++)for(const s of grid.get((i+a)+','+(j+b))||[])out.add(s);return out};
const orient=(ax:number,ay:number,bx:number,by:number,cx:number,cy:number)=>(bx-ax)*(cy-ay)-(by-ay)*(cx-ax);
const cross=(p:number[],q:number[],s:Seg)=>{const d1=orient(s.ax,s.ay,s.bx,s.by,p[0],p[1]),d2=orient(s.ax,s.ay,s.bx,s.by,q[0],q[1]),d3=orient(p[0],p[1],q[0],q[1],s.ax,s.ay),d4=orient(p[0],p[1],q[0],q[1],s.bx,s.by);return d1*d2<0&&d3*d4<0};
/** Car footprint corners (model origin ~ mid-car: front wing 3.3 m ahead, rear wheels 2.3 m behind, 1.0 m half width). */
const foot=(x:number,y:number,h:number)=>{const c=Math.cos(h),s=Math.sin(h);return [[3.3,1],[3.3,-1],[-2.3,-1],[-2.3,1]].map(([a,b])=>[x+c*a-s*b,y+s*a+c*b])};
/** Sweeps poses; returns the first hits (pose index, segment kind). */
function sweep(poses:{x:number;y:number;h:number}[]){const hits:string[]=[];let prev:number[][]|null=null;
 for(let i=0;i<poses.length;i++){const p=poses[i];const f=foot(p.x,p.y,p.h);const edges:[number[],number[]][]=[[f[0],f[1]],[f[1],f[2]],[f[2],f[3]],[f[3],f[0]]];
  if(prev)for(let k=0;k<4;k++)edges.push([prev[k],f[k]]);
  for(const s of near(p.x,p.y))if(edges.some(([a,b])=>cross(a,b,s))){hits.push(`#${i} ${s.kind} at (${p.x.toFixed(1)}, ${p.y.toFixed(1)})`);break}
  prev=f;if(hits.length>5)break}
 return hits}

const lane=new PitLane(tr,man.pit.x.map((x,i)=>toScene(x,man.pit.y[i])),man.pit_lane);
const teams=(man.pit_lane.boxes||[]).map(b=>b.team);
const drivers:Record<string,{team:string;number:string}>={};teams.forEach((t,i)=>{drivers[String(100+2*i)]={team:t,number:String(100+2*i)};drivers[String(101+2*i)]={team:t,number:String(101+2*i)}});
const slots=lane.assign(drivers,toScene,0);
const T_FREE=(lane.aOut-lane.aIn)/lane.v;const S0=26*L;
// the car's own crossings around a visit, as in Qatar FP2 (NOR, lap 25): mini-sectors 2.3 / 2.4 / 2.6 before, 0.2 / 0.3 / 0.4 after
const visit=(tIn:number|null,tOut:number|null):PitVisit=>({t_in:tIn,t_line:null,t_out:tOut,src:'loop',t_free:null,
 pre:tIn==null?[]:[[tIn-16.3,S0+4604],[tIn-11.1,S0+4921],[tIn-6.6,S0+5123]],
 post:tOut==null?[]:[[tOut+6,S0+L+573],[tOut+12,S0+L+906],[tOut+17.5,S0+L+1202]]});
function posesOf(plan:VisitPlan,t0:number,t1:number,dt=1/120){const out:{x:number;y:number;h:number}[]=[];for(let t=t0;t<=t1;t+=dt){const g=plan.target(t);const q=plan.at(g.p);out.push({x:q.x,y:q.y,h:q.h})}return out}

function testWallsPresent(){
 check('lusail: manifest has walls and pit-wall tips',segs.length>1000&&!!man.pit_lane.wall,`segs=${segs.length} tips=${JSON.stringify(man.pit_lane.wall)}`);
 check('lusail: entry tip before the entry loop, exit tip near the exit loop',lane.wallIn<lane.aIn&&lane.wallOut>lane.aOut-60,`wall ${lane.wallIn}..${lane.wallOut} loops ${lane.aIn}..${lane.aOut}`)}

function testRacingLineClear(){
 const poses:{x:number;y:number;h:number}[]=[];for(let s=0;s<L;s+=0.5){const p=tr.atLine(s);poses.push({x:p.x,y:p.y,h:p.h})}
 const hits=sweep(poses);check('lusail: a car on the racing line never touches a wall or fence',hits.length===0,hits.join('; '))}

function testPitRoutesClear(){
 let n=0;const bad:string[]=[];
 for(const [num,slot] of slots){
  for(const [label,tIn,tOut] of [['stop',100,100+T_FREE+12],['drive-through',100,100+T_FREE+1],['already in',null,60]] as [string,number|null,number][]){
   const plan=new VisitPlan(`${num}|${label}`,lane,tr,visit(tIn,tOut),slot,1,1e12);
   const t0=Number.isFinite(plan.t0)?plan.t0:tOut-40;const hits=sweep(posesOf(plan,t0,plan.t1));n++;
   if(hits.length)bad.push(`${slot.team} #${num} ${label}: ${hits.slice(0,2).join(', ')}`)}}
 check('lusail: every team box, stop / drive-through / already in: the footprint never crosses a wall or fence',bad.length===0,`${bad.length}/${n}: ${bad.slice(0,4).join(' | ')}`)}

function testEntryOnLaneBeforeTip(){
 // the car is fully on the lane (not still blending) by the time its nose reaches the pit wall's entry tip
 const slot=[...slots.values()][0];const plan=new VisitPlan('tip',lane,tr,visit(100,100+T_FREE+12),slot,1,1e12);
 const tip=lane.at(lane.wallIn);let worst=1;for(let i=0;i<plan.rr.length;i++){if(Math.hypot(plan.rx[i]-tip.x,plan.ry[i]-tip.y)<6)worst=Math.min(worst,plan.rw[i])}
 check('lusail: on the lane at the entry tip',worst>0.999,`route weight near the tip ${worst.toFixed(3)}`)}

export async function runLusail(){
 const tests:[string,()=>void][]=[['walls',testWallsPresent],['racing line',testRacingLineClear],['pit routes',testPitRoutesClear],['entry tip',testEntryOnLaneBeforeTip]];
 for(const [name,fn] of tests){try{fn()}catch(e){failed++;fails.push(`${name}: threw ${(e as Error).stack}`)}}
 for(const f of fails)console.log('FAIL lusail:',f);
 console.log(`lusail: ${passed} passed, ${failed} failed`);
 return failed}
