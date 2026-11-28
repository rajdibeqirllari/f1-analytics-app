/** Pit-visit regression tests (run with the motion tests: `npm run test:motion` in frontend/). Synthetic circuit: a
 * circle (r = 600 m, anticlockwise) with a pit lane 15 m outside it (to the right of travel) over ~1 km. Pure functions. */
import {TrackCurve,type SceneTrack} from './data';
import {PIT,PitLane,PitMotion,VisitPlan,type PitVisit} from './pit';

let failed=0,passed=0;const fails:string[]=[];
function check(name:string,ok:boolean,detail=''){if(ok)passed++;else{failed++;fails.push(`${name} ${detail}`)}}

const R=600;
function circle():TrackCurve{const n=940,x:number[]=[],y:number[]=[],z:number[]=[],sp:number[]=[];
 for(let i=0;i<n;i++){const a=i/n*Math.PI*2-Math.PI/2;x.push(R*Math.cos(a));y.push(R*Math.sin(a));z.push(0);sp.push(1)}
 return new TrackCurve({x,y,z,length:2*Math.PI*R,source:'test',pit:null,pit_frac:null,speed:sp} as SceneTrack)}
/** Pit lane from lap metres s0 to s1: diverges / merges over 60 m, 15 m outside (right of travel). */
function lanePts(tr:TrackCurve,s0:number,s1:number){const pts:{x:number;y:number}[]=[];
 for(let s=s0;s<=s1;s+=4){const p=tr.at(s);const u=Math.min(1,(s-s0)/60,(s1-s)/60);const off=15*u*u*(3-2*u);const nx=-Math.sin(p.h),ny=Math.cos(p.h);pts.push({x:p.x-nx*off,y:p.y-ny*off})}
 return pts}

const tr=circle();const L=tr.length;
const lane=new PitLane(tr,lanePts(tr,3000,4000),{loops:{entry:120,line:300,exit:880},speed_kmh:80});
const v=lane.v;const T_FREE=(lane.aOut-lane.aIn)/v;
const drivers={'1':{team:'Alpha',number:'1'},'2':{team:'Alpha',number:'2'},'3':{team:'Beta',number:'3'}};
const slots=lane.assign(drivers,(x,y)=>({x,y}),0);
const S0=10*L;      // cumulative metres of the lap the visit happens in (server metres = curve metres here)
// own crossings: 2 before the split (lap metres 2500, 2700), 2 after the merge (4150, 4400) at ~60 m/s
const visit=(t_in:number|null,t_out:number|null,extra:Partial<PitVisit>={}):PitVisit=>({t_in,t_line:null,t_out,src:'loop',t_free:null,
 pre:t_in==null?[]:[[t_in-14,S0+2500],[t_in-10.7,S0+2700]],post:t_out==null?[]:[[t_out+5,S0+4150],[t_out+9,S0+4400]],...extra});

function series(plan:VisitPlan,t0:number,t1:number,fps=60){const out:{t:number;p:number;x:number;y:number;h:number;w:number;phase:string}[]=[];
 for(let t=t0;t<=t1;t+=1/fps){const g=plan.target(t);const q=plan.at(g.p);out.push({t,p:g.p,x:q.x,y:q.y,h:q.h,w:q.w,phase:g.phase})}return out}

function testStop(){
 const tIn=100,tOut=tIn+T_FREE+12;const plan=new VisitPlan('a',lane,tr,visit(tIn,tOut),slots.get('1')!,1,1e12);
 const ser=series(plan,plan.t0,plan.t1);let back=0,maxStep=0;for(let i=1;i<ser.length;i++){const d=ser[i].p-ser[i-1].p;if(d<-1e-9)back++;maxStep=Math.max(maxStep,Math.hypot(ser[i].x-ser[i-1].x,ser[i].y-ser[i-1].y))}
 check('stop: never backwards along the route',back===0,`back=${back}`);
 check('stop: no jump between frames',maxStep<95/60+0.05,`maxStep=${maxStep.toFixed(3)}`);
 check('stop: at the entry loop at t_in',Math.abs(plan.target(tIn).p-plan.rIn)<0.05);
 check('stop: at the exit loop at t_out',Math.abs(plan.target(tOut).p-plan.rOut)<0.05);
 const still=ser.filter(q=>q.phase==='stopped');check('stop: shows a stop',still.length>60*5,`frames=${still.length}`);
 const x0=still[0],x1=still[still.length-1];check('stop: wheels still while parked',Math.hypot(x1.x-x0.x,x1.y-x0.y)<1e-9);
 const sl=slots.get('1')!;check('stop: parked on its slot',Math.hypot(x0.x-sl.x,x0.y-sl.y)<0.3&&Math.abs(Math.atan2(Math.sin(x0.h-sl.h),Math.cos(x0.h-sl.h)))<0.01,`d=${Math.hypot(x0.x-sl.x,x0.y-sl.y).toFixed(2)} dh=${(x0.h-sl.h).toFixed(4)}`);
 check('stop: stop length = surplus minus braking/pull-away',Math.abs(plan.stopS-(12-(PIT.dIn+PIT.dOut)/v))<0.6,`stop=${plan.stopS.toFixed(2)}`);
 const mid=ser.find(q=>q.t>tIn+2)!;check('stop: off the circuit in the lane',mid.w>0.99);
 check('stop: starts and ends on the racing line',ser[0].w<0.01&&ser[ser.length-1].w<0.01);
 let maxTurn=0,mt='';for(let i=1;i<ser.length;i++){let dh=ser[i].h-ser[i-1].h;dh=Math.atan2(Math.sin(dh),Math.cos(dh));if(Math.abs(dh)>maxTurn){maxTurn=Math.abs(dh);mt=`t=${(ser[i].t-tIn).toFixed(2)} p=${ser[i].p.toFixed(1)} rIn=${plan.rIn.toFixed(0)} w=${ser[i].w.toFixed(2)} ${ser[i].phase}`}}
 check('stop: heading continuous',maxTurn<0.05,`maxTurn=${maxTurn.toFixed(3)} ${mt}`)}

function testDriveThrough(){
 const tIn=100,tOut=tIn+T_FREE+1.5;const plan=new VisitPlan('b',lane,tr,visit(tIn,tOut),slots.get('1')!,1,1e12);
 const ser=series(plan,tIn,tOut);check('drive-through: no stop without evidence',!ser.some(q=>q.phase==='stopped')&&plan.rBox==null);
 const vmin=Math.min(...ser.slice(1).map((q,i)=>(q.p-ser[i].p)*60));check('drive-through: keeps rolling',vmin>0.8*v,`vmin=${vmin.toFixed(1)}`)}

function testOpenVisit(){
 const plan=new VisitPlan('c',lane,tr,visit(100,null),slots.get('3')!,1,200);
 const a=plan.target(100+T_FREE+30),b=plan.target(100000);check('open visit: parked at the box',a.phase==='stopped'&&a.p===b.p&&plan.t1===Infinity)}

function testAlreadyInPits(){
 const tOut=50;const plan=new VisitPlan('d',lane,tr,visit(null,tOut),slots.get('2')!,1,1e12);
 check('already in: parked from the start',plan.target(-1e6).phase==='stopped'&&plan.target(0).phase==='stopped');
 check('already in: reaches the exit loop at PitOut',Math.abs(plan.target(tOut).p-plan.rOut)<0.05);
 const ser=series(plan,0,plan.t1);let back=0;for(let i=1;i<ser.length;i++)if(ser[i].p<ser[i-1].p-1e-9)back++;check('already in: never backwards',back===0)}

function testTeammates(){
 const a=slots.get('1')!,b=slots.get('2')!;check('teammates: own slots',Math.hypot(a.x-b.x,a.y-b.y)>lane.slotLen+0.5,`d=${Math.hypot(a.x-b.x,a.y-b.y).toFixed(1)}`);
 check('teammates: same team box',a.team===b.team)}

/** Drives PitMotion frame by frame (as FieldMotion does) and returns drawn route distances. */
function drive(pm:PitMotion,visits:(D:number)=>PitVisit[],D0:number,D1:number,fps=60){const out:{D:number;x:number;y:number;s:number;v:number}[]=[];let last=NaN;
 for(let D=D0;D<=D1+1e-9;D+=1/fps){const dD=Number.isFinite(last)?D-last:0;last=D;const r=pm.frame('1',visits(D),D,dD,tr,1,D,null);if(r)out.push({D,x:r.pose.x,y:r.pose.y,s:r.pose.s,v:r.speed})}
 return out}

function testDeterminism(){
 const tIn=100,tOut=tIn+T_FREE+20;const vis=[visit(tIn,tOut)];
 const pm=new PitMotion();pm.setLane(lane,slots);const play=drive(pm,()=>vis,tIn-12,tIn+30);
 const pm2=new PitMotion();pm2.setLane(lane,slots);const r=pm2.frame('1',vis,tIn+30,0,tr,1,1e12,null)!;
 const last=play[play.length-1];check('seek into the stop = playing through',Math.hypot(last.x-r.pose.x,last.y-r.pose.y)<0.01,`d=${Math.hypot(last.x-r.pose.x,last.y-r.pose.y).toFixed(4)}`);
 // pause (dD = 0) keeps the pose; resume continues
 const p1=pm.frame('1',vis,tIn+30,0,tr,1,1e12,null)!;check('pause keeps the pose',Math.hypot(p1.pose.x-last.x,p1.pose.y-last.y)<1e-9)}

function testLateExit(){
 // live: the visit is open until the PitOut message arrives; then the car must leave without jumping or reversing
 const tIn=100,tOut=tIn+T_FREE+10;const open=visit(tIn,null),closed=visit(tIn,tOut);
 const known=tOut-5;    // LIVE_DELAY: the display is 5 s behind the newest data
 const pm=new PitMotion();pm.setLane(lane,slots);const ser=drive(pm,D=>[D<known?open:closed],tIn-12,tOut+12);
 let back=0,maxStep=0,where="";for(let i=1;i<ser.length;i++){if(ser[i].s<ser[i-1].s-0.9/60-1e-6){back++;where+=`D=${(ser[i].D-tIn).toFixed(2)} ds=${(ser[i].s-ser[i-1].s).toFixed(3)} known=${(known-tIn).toFixed(2)};`}maxStep=Math.max(maxStep,Math.hypot(ser[i].x-ser[i-1].x,ser[i].y-ser[i-1].y))}
 check("late exit: no reversing",back===0,`back=${back} ${where}`);check('late exit: no jump',maxStep<2.2,`maxStep=${maxStep.toFixed(2)}`)}

function testLateEntry(){
 // live: the InPit message arrives while the car is still drawn on the racing line, already 10 s into the approach
 const tIn=100;const vis=visit(tIn,null);const pm=new PitMotion();pm.setLane(lane,slots);
 const D0=tIn-3;const plan=pm.plan('1',[vis],D0,tr,1,1e12)!;const sTrack=S0+3070;const line=tr.atLine(sTrack);
 const prev={num:'1',x:line.x,y:line.y,z:0,h:line.h,d:3070,s:sTrack,lapFrac:0,offTrack:false,flag:'ok' as const,speed:45,lateral:'source' as const,uncertain:false,grid:false,offset:0};
 let last=pm.frame('1',[vis],D0,1/60,tr,1,1e12,prev)!.pose;check('late entry: first frame continues from where the car was drawn',Math.hypot(last.x-prev.x,last.y-prev.y)<45/60+0.1,`d=${Math.hypot(last.x-prev.x,last.y-prev.y).toFixed(3)}`);
 let maxStep=0,back=0;for(let D=D0+1/60;D<tIn+8;D+=1/60){const r=pm.frame('1',[vis],D,1/60,tr,1,1e12,last)!.pose;maxStep=Math.max(maxStep,Math.hypot(r.x-last.x,r.y-last.y));if(r.s<last.s-1e-6)back++;last=r}
 check('late entry: no jump while it joins the plan',maxStep<1.6,`maxStep=${maxStep.toFixed(2)}`);check('late entry: never backwards',back===0);
 for(let D=tIn+8;D<tIn+T_FREE+40;D+=1/60){last=pm.frame('1',[vis],D,1/60,tr,1,1e12,last)!.pose}
 const g=plan.target(tIn+T_FREE+40);check('late entry: on the plan once stopped',Math.hypot(last.x-plan.at(g.p).x,last.y-plan.at(g.p).y)<0.05&&g.phase==='stopped')}

function testLateEntryFarAhead(){
 // live with late batches (FP2 fake_live run): the track estimate had carried the car 270 m past the plan, into the lane
 const tIn=100;const vis=visit(tIn,null);const pm=new PitMotion();pm.setLane(lane,slots);const D0=tIn+1;
 const plan=pm.plan('1',[vis],D0,tr,1,1e12)!;const sTrack=S0+lane.ps[0]+plan.target(D0).p-plan.rIn+120+270;const line=tr.atLine(sTrack);
 const prev={num:'1',x:line.x,y:line.y,z:0,h:line.h,d:0,s:sTrack,lapFrac:0,offTrack:false,flag:'ok' as const,speed:60,lateral:'source' as const,uncertain:false,grid:false,offset:0};
 let last=pm.frame('1',[vis],D0,1/60,tr,1,1e12,prev)!.pose;let back=0,maxStep=0;
 let wb='';for(let D=D0+1/60;D<tIn+T_FREE+60;D+=1/60){const r=pm.frame('1',[vis],D,1/60,tr,1,1e12,last)!.pose;if(r.s<last.s-1e-6){back++;if(back<4)wb+=`${(D-tIn).toFixed(2)} ${(r.s-last.s).toFixed(3)} ${r.pit?.phase} lead=${pm.state.get('1')!.lead.toFixed(2)};`}maxStep=Math.max(maxStep,Math.hypot(r.x-last.x,r.y-last.y));last=r}
 check('late entry far ahead: never backwards',back===0,`back=${back} ${wb}`);check('late entry far ahead: no jump',maxStep<1.6,`maxStep=${maxStep.toFixed(2)}`);
 const sl=slots.get('1')!;check('late entry far ahead: ends parked at its box',Math.hypot(last.x-sl.x,last.y-sl.y)<0.3&&last.pit?.phase==='stopped')}

function testCrossingBeforePathEnd(){
 // Lusail: the first crossing after PitOut (mini-sector 0.2, 573 m) lies before the end of the pit path (596 m)
 const tIn=100,tOut=tIn+T_FREE+8;const vis=visit(tIn,tOut,{post:[[tOut+4,S0+3990],[tOut+9,S0+4300]]});
 const plan=new VisitPlan('e',lane,tr,vis,slots.get('1')!,1,1e12);const ser=series(plan,tOut,plan.t1);
 const vmax=Math.max(...ser.slice(1).map((q,i)=>(q.p-ser[i].p)*60));check('crossing before path end: no lap-long lead-out',vmax<95&&plan.t1-tOut<15,`vmax=${vmax.toFixed(0)} t1=${(plan.t1-tOut).toFixed(1)}`)}

function testQuietOutLap(){
 // Qatar FP3 VER (seek to 576 s): already in the pits, PitOut at 485 s, then no crossing for a whole out-lap; the first
 // one is 1.6 km past the merge (lap-wrapped). A crossing a lap later lies just past the merge and used to be the
 // anchor: the lead-out was stretched over 105 s and the car crawled at 2-4 m/s until it, whatever the seek.
 const tOut=50;const pathEnd=4000+PIT.join+PIT.exitBlend;
 const first:[number,number]=[tOut+40,S0+L+2000],late:[number,number]=[tOut+105,S0+2*L+pathEnd-L+170];
 const plan=new VisitPlan('q',lane,tr,visit(null,tOut,{post:[first,late]}),slots.get('2')!,1,1e12);
 check('quiet out-lap: anchored on the first plausible crossing',Math.abs(plan.t1-first[0])<1e-6,`t1=${(plan.t1-tOut).toFixed(1)}`);
 const ser=series(plan,tOut+1,plan.t1,20);const vmin=Math.min(...ser.slice(1).map((q,i)=>(q.p-ser[i].p)*20));
 check('quiet out-lap: no crawl after the exit',vmin>15,`vmin=${vmin.toFixed(1)}`);
 // seek (dD > 3) into the out-lap, as FieldMotion does after snapAll: drawn speed is the plan's at once
 const pm=new PitMotion();pm.setLane(lane,slots);const r=pm.frame('2',[visit(null,tOut,{post:[first,late]})],tOut+30,0,tr,1,1e12,null);
 check('quiet out-lap: seek gives full speed',!!r&&r.speed>15,`v=${r?.speed.toFixed(1)}`);
 // only the implausible crossing: the visit ends with its own extrapolation (no hold at the route end)
 const p2=new VisitPlan('q2',lane,tr,visit(null,tOut,{post:[late]}),slots.get('2')!,1,1e12);
 check('quiet out-lap: implausible anchor ignored, visit ends',Number.isFinite(p2.t1)&&p2.t1<tOut+40,`t1=${(p2.t1-tOut).toFixed(1)}`);
 const s2=series(p2,tOut+1,p2.t1,20);check('quiet out-lap: extrapolated lead-out keeps moving',Math.min(...s2.slice(1).map((q,i)=>(q.p-s2[i].p)*20))>15)}

export async function runPit(){
 const tests:[string,()=>void][]=[['stop',testStop],['drive-through',testDriveThrough],['open',testOpenVisit],['already in',testAlreadyInPits],['teammates',testTeammates],
  ['determinism',testDeterminism],['late exit',testLateExit],['late entry',testLateEntry],['late entry far ahead',testLateEntryFarAhead],['crossing before path end',testCrossingBeforePathEnd],['quiet out-lap',testQuietOutLap]];
 for(const [name,fn] of tests){try{fn()}catch(e){failed++;fails.push(`${name}: threw ${(e as Error).stack}`)}}
 for(const f of fails)console.log("FAIL pit:",f);
 console.log(`pit: ${passed} passed, ${failed} failed`);
 return failed}
void L;
