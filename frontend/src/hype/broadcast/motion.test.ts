/** Motion regression tests (run: `npm run test:motion` in frontend/). Pure functions only: no three.js, no DOM. */
import {Clock,TrackCurve,type FeedInfo,type SceneTrack} from './data';
import {CarSamples,TUNING,stepMotion,type MotionState,type RawCar} from './motion';

let failed=0,passed=0;const fails:string[]=[];
function check(name:string,ok:boolean,detail=''){if(ok)passed++;else{failed++;fails.push(`${name} ${detail}`)}}
const near=(a:number,b:number,tol:number)=>Math.abs(a-b)<=tol;

/** A raw target with only along-track information (reconciler tests). */
const raw=(s:number,v:number,flag:RawCar['flag']='ok'):RawCar=>({s,v,n:0,dn:0,x:0,y:0,z:0,vx:0,vy:0,flag,age:0,off:0});

type Sample={D:number;s:number;v:number;e:number;snapped:boolean};
/** Drives a strategy frame by frame. target(D) gives the source's current answer (which may change at "buffer swaps"). */
function drive(target:(D:number)=>RawCar,D0:number,D1:number,fps:number,L=1e9,strategy:'smooth'|'raw'|'clamp'='smooth'):Sample[]{
 const out:Sample[]=[];let m:MotionState|null=null;let lastD=NaN;let clampS=NaN;
 const nF=Math.round((D1-D0)*fps);for(let i=0;i<=nF;i++){const D=D0+i/fps;const r=target(D);const dD=Number.isFinite(lastD)?D-lastD:0;lastD=D;
  if(strategy==='clamp'){clampS=Number.isFinite(clampS)?Math.max(clampS,r.s):r.s;out.push({D,s:clampS,v:r.v,e:r.s-clampS,snapped:false});continue}
  const st=stepMotion(m,r,dD,L,strategy==='raw'?'raw':'smooth');m=st.m;out.push({D,s:m.s,v:m.v,e:st.e,snapped:st.snapped})}
 return out}

/** Faults a viewer sees: backward steps, freezes (moves < 25 % of the pace in a frame while the car is driving),
 * surges (faster than 125 % of the source's top pace in the window). */
function faults(ser:Sample[],pace:(D:number)=>number){let back=0,worst=0,freeze=0,surge=0,maxAcc=0;
 for(let i=1;i<ser.length;i++){const a=ser[i-1],b=ser[i];if(b.snapped)continue;const dD=b.D-a.D,ds=b.s-a.s,p=pace(b.D);
  if(ds<-1e-6){back++;worst=Math.min(worst,ds)}
  if(p>4&&ds<0.25*p*dD)freeze++;
  if(p>4&&ds>1.25*p*dD)surge++;
  if(i>1){const c=ser[i-2];const v1=(a.s-c.s)/(a.D-c.D),v2=ds/dD;maxAcc=Math.max(maxAcc,Math.abs(v2-v1)/dD)}}
 return {back,worst,freeze,surge,maxAcc}}

// ---------------------------------------------------------------- reconciler
function testBackwardCorrection(){
 // 70 m/s; at D=5 a late update says the car was 8 m further back than the previous answer
 const V=70;const tgt=(D:number)=>raw(V*D-(D>=5?8:0),V);
 const ser=drive(tgt,0,14,60);const f=faults(ser,()=>V);
 check('backward correction: never reverses',f.back===0,`back=${f.back} worst=${f.worst}`);
 check('backward correction: no freeze',f.freeze===0,`freeze=${f.freeze}`);
 check('backward correction: no surge',f.surge===0,`surge=${f.surge}`);
 const minV=Math.min(...ser.filter(s=>s.D>5).map(s=>s.v));
 check('backward correction: eases off only slightly',minV>0.8*V&&minV<V-1,`minV=${minV.toFixed(2)}`);
 const end=ser[ser.length-1];check('backward correction: catches up',Math.abs(end.e)<0.3,`e=${end.e.toFixed(3)}`);
 check('backward correction: bounded acceleration',f.maxAcc<TUNING.corrAccel*1.5+1,`maxAcc=${f.maxAcc.toFixed(1)}`);
 // the detector itself: the old behaviours are caught
 const rawF=faults(drive(tgt,0,14,60,1e9,'raw'),()=>V);check('detector flags raw backward jump',rawF.back>0&&rawF.worst<-6,`worst=${rawF.worst}`);
 const clampF=faults(drive(tgt,0,14,60,1e9,'clamp'),()=>V);check('detector flags the max(prev,new) freeze',clampF.freeze>0,`freeze=${clampF.freeze}`);
 // freeze-then-surge from a clamp after an over-extrapolation (target falls back, then the corrected data runs faster)
 const over=(D:number)=>raw(D<5?V*D*1.1:V*5*1.1-10+V*(D-5)*1.25,D<5?V*1.1:V*1.25);
 const cF=faults(drive(over,0,8,60,1e9,'clamp'),()=>V);check('detector flags freeze-then-surge',cF.freeze>0&&cF.surge>0,`freeze=${cF.freeze} surge=${cF.surge}`);
}
function testConsecutiveCorrections(){
 // three revisions in 1 s, the second arriving before the first is absorbed, then an ahead revision
 const V=62;const off=(D:number)=>(D>=4?-8:0)+(D>=4.4?-6:0)+(D>=5?+10:0)+(D>=7?-4:0);
 const ser=drive(D=>raw(V*D+off(D),V),0,16,60);const f=faults(ser,()=>V);
 check('consecutive corrections: monotonic',f.back===0,`back=${f.back}`);
 check('consecutive corrections: no freeze/surge',f.freeze===0&&f.surge===0,`freeze=${f.freeze} surge=${f.surge}`);
 check('consecutive corrections: converges',Math.abs(ser[ser.length-1].e)<0.3,`e=${ser[ser.length-1].e}`);
 check('consecutive corrections: no snap',!ser.slice(1).some(s=>s.snapped));
}
function testAheadCatchUp(){
 const V=55;const ser=drive(D=>raw(V*D+(D>=3?12:0),V),0,12,60);const f=faults(ser,()=>V);
 const maxV=Math.max(...ser.map(s=>s.v));
 check('ahead: catches up smoothly',f.back===0&&f.freeze===0&&maxV<V*1.3&&maxV>V+1,`maxV=${maxV.toFixed(1)}`);
 check('ahead: converges',Math.abs(ser[ser.length-1].e)<0.3);
}
function testBraking(){
 // genuine braking 85 -> 25 m/s at 45 m/s² and back up at 12 m/s²: the drawn car follows, no smoothing-out of the stop
 const prof=(D:number)=>{if(D<2)return 85;if(D<2+60/45)return 85-45*(D-2);const t2=D-(2+60/45);return Math.min(85,25+12*t2)};
 const S:number[]=[0];const step=0.001;for(let i=1;i<=12000;i++)S.push(S[i-1]+prof(i*step)*step);
 const sAt=(D:number)=>S[Math.max(0,Math.min(S.length-1,Math.round(D/step)))];
 const ser=drive(D=>raw(sAt(D),prof(D)),0,11,60);
 const maxE=Math.max(...ser.map(s=>Math.abs(s.e)));check('braking: tracks a real braking zone',maxE<0.5,`maxE=${maxE.toFixed(3)}`);
 const vmin=Math.min(...ser.map(s=>s.v));check('braking: keeps the slow apex',near(vmin,25,1.5),`vmin=${vmin.toFixed(2)}`);
}
function testStandstill(){
 // grid: stopped car; a revision 1.5 m behind must not roll it backwards; one ahead lets it creep forward
 let ser=drive(D=>raw(100-(D>=1?1.5:0),0),0,6,60);
 check('standstill: no backward roll',faults(ser,()=>0).back===0&&ser.every(s=>s.v>=0));
 ser=drive(D=>raw(100+(D>=1?1.2:0),0),0,6,60);
 check('standstill: creeps to a target ahead',near(ser[ser.length-1].s,101.2,0.2)&&Math.max(...ser.map(s=>s.v))<=3.01,`s=${ser[ser.length-1].s}`);
 // standing start: 0 -> 12 m/s² launch is followed closely
 ser=drive(D=>D<1?raw(0,0):raw(6*(D-1)**2,12*(D-1)),0,6,60);
 check('standing start: follows launch',Math.max(...ser.map(s=>Math.abs(s.e)))<0.6&&faults(ser,D=>D<1.3?0:12*(D-1)).back===0);
}
function testPauseAndSeek(){
 const V=70;let st=stepMotion(null,raw(0,V),0,1e9);let m=st.m;
 for(let i=1;i<=60;i++){st=stepMotion(m,raw(V*i/60,V),1/60,1e9);m=st.m}
 const s0=m.s;st=stepMotion(m,raw(V,V),0,1e9);check('pause: frozen',st.m.s===s0&&!st.snapped);
 st=stepMotion(m,raw(V*0.2,V),-0.8,1e9);check('backward seek: immediate',st.snapped&&near(st.m.s,V*0.2,1e-9));
 st=stepMotion(m,raw(V*30,V),29,1e9);check('forward seek: immediate',st.snapped&&near(st.m.s,V*30,1e-9));
 // seeking straight into a moment gives the same pose as playing into it
 const tgt=(D:number)=>raw(V*D+3*Math.sin(D)+(D>=12?-6:0),V+3*Math.cos(D));
 const play=drive(tgt,0,30,60);const seek=drive(tgt,29.5,30,60);
 check('seek == play into the same instant',near(play[play.length-1].s,seek[seek.length-1].s,0.5),`${play[play.length-1].s} vs ${seek[seek.length-1].s}`);
}
function testFrameRate(){
 const V=70;const tgt=(D:number)=>raw(V*D-(D>=2?8:0)+(D>=2.5?-5:0),V);
 const a=drive(tgt,0,6,30),b=drive(tgt,0,6,144);
 const sa=a[a.length-1].s,sb=b[b.length-1].s;check('frame-rate independent',near(sa,sb,0.25),`30fps ${sa.toFixed(3)} vs 144fps ${sb.toFixed(3)}`);
 // a 400 ms render stall integrates through without a jump or reversal
 const ser:Sample[]=[];let m:MotionState|null=null,last=NaN;
 for(let D=0;D<6;D+=(D>3&&D<3.02?0.4:1/60)){const st=stepMotion(m,tgt(D),Number.isFinite(last)?D-last:0,1e9);m=st.m;last=D;ser.push({D,s:m.s,v:m.v,e:st.e,snapped:st.snapped})}
 check('render stall: no reversal/snap',faults(ser,()=>V).back===0&&!ser.slice(1).some(s=>s.snapped));
}
function testStaleSettle(){
 // data stops (stale hold): the car settles within the stale braking limit, it does not stop dead
 const V=70;const tgt=(D:number)=>D<3?raw(V*D,V):raw(V*3,0,'stale');
 const ser=drive(tgt,0,10,60);const f=faults(ser,D=>D<3?V:0);
 const dv=ser.slice(1).map((s,i)=>(ser[i].v-s.v)*60);check('stale: graceful settle',Math.max(...dv)<=TUNING.staleBrake+0.5&&f.back===0,`maxDecel=${Math.max(...dv).toFixed(1)}`);
 check('stale: comes to rest',ser[ser.length-1].v<0.01);
}

// ---------------------------------------------------------------- raw target from samples
function circle(R:number):SceneTrack{const n=720;const x:number[]=[],y:number[]=[],z:number[]=[],sp:number[]=[];
 for(let i=0;i<n;i++){const a=i/n*2*Math.PI;x.push(R*Math.cos(a));y.push(R*Math.sin(a));z.push(0);sp.push(60)}
 return {x,y,z,length:2*Math.PI*R,source:'test',pit:null,pit_frac:null,speed:sp}}
function rng(seed:number){return ()=>{seed=(seed*1664525+1013904223)>>>0;return seed/4294967296}}
function testRecordedJitter(){
 const tr=new TrackCurve(circle(640));const L=tr.length,R=640;
 // true motion with a braking zone; positions exact, sampled every 0.17-0.38 s with ±0.09 s timestamp jitter (the
 // spread measured on OpenF1 location for São Paulo 2026: 13.6-30 m steps at a steady 80 m/s, stamped 0.16-0.44 s apart)
 const prof=(t:number)=>{const c=((t%20)+20)%20;return c<8?82:c<9.5?82-38*(c-8):c<14?25+57*(c-9.5)/4.5:82};
 const S:number[]=[0];const dt=0.001;for(let i=1;i<=40000;i++)S.push(S[i-1]+prof(i*dt)*dt);
 const sTrue=(t:number)=>S[Math.max(0,Math.min(S.length-1,Math.round(t/dt)))];
 const r=rng(7);const T:number[]=[],X:number[]=[],Y:number[]=[],Z:number[]=[];
 for(let t=0.2;t<39;t+=0.17+r()*0.21){const ts=t+(r()-0.5)*0.18;const a=(sTrue(t)-1500)/R;T.push(ts);X.push(R*Math.cos(a));Y.push(R*Math.sin(a));Z.push(0)}
 const order=T.map((_,i)=>i).sort((a,b)=>T[a]-T[b]);
 const cs=CarSamples.recorded(tr,order.map(i=>T[i]),order.map(i=>X[i]),order.map(i=>Y[i]),order.map(i=>Z[i]));
 const k=L/(2*Math.PI*R);   // curve metres per true metre
 // raw target speed stays physical (exact interpolation through these samples hits ~2x the true speed)
 let worstV=0,worstRawV=0;for(let D=2;D<37;D+=0.05){const q=cs.at(D)!;worstV=Math.max(worstV,Math.abs(q.v/k-prof(D)))}
 for(let i=1;i<cs.t.length;i++){const v=(cs.s[i]-cs.s[i-1])/(cs.t[i]-cs.t[i-1])/k;const tm=(cs.t[i]+cs.t[i-1])/2;worstRawV=Math.max(worstRawV,Math.abs(v-prof(tm)))}
 check('recorded jitter: fitted speed physical',worstV<12,`worst speed error ${worstV.toFixed(1)} m/s (sample-to-sample ${worstRawV.toFixed(1)})`);
 const ser=drive(D=>cs.at(D)!,2,37,60,L);
 // pace for the freeze/surge check: the slowest / fastest true speed within ±1 s (fits smooth over about that much)
 const lo=(D:number)=>Math.min(prof(D-1),prof(D),prof(D+1)),hi=(D:number)=>Math.max(prof(D-1),prof(D-0.5),prof(D),prof(D+0.5),prof(D+1));
 const f=faults(ser,D=>lo(D)*k),fs=faults(ser,D=>hi(D)*k);
 check('recorded jitter: drawn car monotonic',f.back===0,`back=${f.back}`);
 check('recorded jitter: no freeze/surge',f.freeze===0&&fs.surge===0,`freeze=${f.freeze} surge=${fs.surge}`);
 let maxErr=0;for(const s of ser){if(s.D<4)continue;const want=(sTrue(s.D)-1500)*k;maxErr=Math.max(maxErr,Math.abs(((s.s-want)%L+L*1.5)%L-L/2))}
 check('recorded jitter: drawn position within a car length of the truth',maxErr<6,`max ${maxErr.toFixed(2)} m`);
 // lap crossing: drawn distance keeps increasing through the start/finish line (several laps in 37 s? no: ~1 lap)
 const crossed=ser.some((s,i)=>i>0&&((ser[i-1].s%L)+L)%L>L-60&&((s.s%L)+L)%L<60);check('recorded: crosses the line continuously',crossed&&f.back===0);
}
function testGapsAndEnd(){
 const tr=new TrackCurve(circle(640));const R=640;const T:number[]=[],X:number[]=[],Y:number[]=[];
 for(let t=0;t<=20;t+=0.25){if(t>6&&t<10)continue;if(t>14&&t<18)continue;const a=60*t/R;T.push(t);X.push(R*Math.cos(a));Y.push(R*Math.sin(a))}
 T.push(30);X.push(R);Y.push(0);   // a far-away sample after a long gap
 const z=T.map(()=>0);const cs=CarSamples.recorded(tr,T,X,Y,z);const k=tr.length/(2*Math.PI*R);
 const g=cs.at(8)!;check('4 s gap bridged along the track',g.flag==='extrapolated'&&near(g.v/k,60,1)&&near(g.s/k,480,3),`v=${g.v} s=${g.s/k}`);
 const end=cs.at(20.5)!;check('unbridgeable gap: brief extrapolation first',end.flag==='extrapolated'&&near(end.v/k,60,3),`${end.flag} v=${end.v/k}`);
 const held=cs.at(25)!;check('long gap held as stale',held.flag==='stale'&&held.v===0);
 // recovery after the second gap (14->18 s, bridged): no snap needed
 const ser=drive(D=>cs.at(D)!,2,20,60,tr.length);check('gap + recovery without reversal',faults(ser,()=>60*k).back===0&&!ser.slice(1).some(s=>s.snapped));
}
function testEstimatedGrid(){
 const tr=new TrackCurve(circle(640));const step=0.25;const s:number[]=[],f:number[]=[];
 for(let i=0;i<80;i++){const t=i*step;s.push(i>=40&&i<48?NaN:55*t);f.push(i>70?1:0)}
 const cs=CarSamples.estimated(tr,100,step,s,f);const k=tr.length/tr.serverLength;
 const a=cs.at(105)!;check('estimated: fitted on the grid',near(a.s,55*5*k,0.5)&&near(a.v,55*k,0.5),`s=${a.s} v=${a.v}`);
 check('estimated: pit (NaN) hidden',cs.at(110.6)===null);
 check('estimated: extrapolated flag kept',cs.at(118)!.flag==='extrapolated');
}

// ---------------------------------------------------------------- clock
function feed(clock:number,o:Partial<FeedInfo>={}):FeedInfo{return {mode:'replay',file:'f',speed:1,paused:false,clock,start:0,end:1e5,...o}}
function testClockPoll(){
 // Live page: server clock polled once a second with 0–160 ms latency jitter; the display must stay monotonic
 const c=new Clock();const r=rng(3);let prev=-Infinity,back=0,minRate=9,maxRate=0,lastD=NaN,seeks=0;
 c.update(feed(1000),0);
 for(let w=16;w<60000;w+=16){if(w%1000<16){const lat=r()*160;if(c.update(feed(1000+(w-lat)/1000),w)!=='ok')seeks++}
  const D=c.now(w);if(D<prev-1e-9)back++;if(Number.isFinite(lastD)&&w>2000){const rate=(D-lastD)/0.016;minRate=Math.min(minRate,rate);maxRate=Math.max(maxRate,rate)}lastD=D;prev=D}
 check('clock poll: never backwards',back===0&&seeks===0,`back=${back} seeks=${seeks}`);
 check('clock poll: rate stays within ±6 %',minRate>0.94&&maxRate<1.06,`rate ${minRate.toFixed(3)}..${maxRate.toFixed(3)}`);
 const err=Math.abs(c.now(60000)-(1000+60-0.08));check('clock poll: follows the server',err<0.1,`err=${err.toFixed(3)}`);
}
function testClockResumeLag(){
 // Live page: Play reaches the 3D view with the next poll, ~0.9 s after the server started: caught up in a few seconds,
 // never backwards, never more than 15 % fast
 const c=new Clock();c.update(feed(2000,{paused:true,seq:1}),0);let prev=-Infinity,back=0,maxRate=0,lastD=NaN;
 for(let w=16;w<20000;w+=16){if(w%1000<16&&w>=1000)c.update(feed(2000+(w-100)/1000,{seq:1}),w);const D=c.now(w);if(D<prev)back++;
  if(Number.isFinite(lastD))maxRate=Math.max(maxRate,(D-lastD)/0.016);lastD=D;prev=D}
 const lag=(2000+(20000-100)/1000)-c.now(20000);
 check('clock resume: catches up without stepping',back===0&&maxRate<1.16&&Math.abs(lag)<0.12,`lag=${lag.toFixed(3)} maxRate=${maxRate.toFixed(3)}`);
}
function testClockFollowStep(){
 // follow mode: the stream clock jumps back 0.8 s (a late batch) — slewed, not stepped
 const c=new Clock();c.update(feed(5000,{mode:'follow'}),0);let prev=-Infinity,back=0,minRate=9,lastD=NaN;
 for(let w=16;w<40000;w+=16){if(w%1000<16)c.update(feed(5000+w/1000-(w>5000?0.8:0),{mode:'follow'}),w);const D=c.now(w);if(D<prev)back++;if(Number.isFinite(lastD))minRate=Math.min(minRate,(D-lastD)/0.016);lastD=D;prev=D}
 check('clock follow: late batch slewed, not stepped, ≤ 8 % slower',back===0&&minRate>0.915,`minRate=${minRate.toFixed(3)}`);
 check('clock follow: converged',Math.abs(c.now(40000)-(5000+40-0.8-5))<0.12,`${(c.now(40000)-(5000+40-0.8-5)).toFixed(3)}`);
}
function testClockFollowFrozenStamp(){
 // after a session ends the recorder writes heartbeats with a frozen stamp: the feed clock saw-tooths back 15 s every
 // 15 s. The display holds instead of jumping back, and resumes once the feed is ahead again.
 const c=new Clock();c.update(feed(9000,{mode:'follow'}),0);let prev=-Infinity,back=0;
 for(let w=16;w<60000;w+=16){if(w%1000<16){const tgt=w<10000?9000+w/1000:9010+((w-10000)/1000)%15;c.update(feed(tgt,{mode:'follow'}),w)}const D=c.now(w);if(D<prev-1e-9)back++;prev=D}
 check('clock follow: frozen-stamp saw-tooth never steps back',back===0,`back=${back}`);
 // a new session (file) is still a reset
 check('clock follow: new file resets',c.update(feed(100,{mode:'follow',file:'new'}),60000)==='reset');
}
function testClockExact(){
 // Replay page: the page clock arrives every frame, sometimes a frame late; explicit seeks are numbered
 const c=new Clock();let T=100,prev=-Infinity,back=0;c.update(feed(T,{exact:true,seq:0}),0);
 for(let w=16;w<10000;w+=16){T+=0.016;const late=(w/16)%7===0?0.016:0;c.update(feed(T-late,{exact:true,seq:0}),w);const D=c.now(w);if(D<prev)back++;prev=D}
 check('clock exact: monotonic with late frames',back===0);
 let r=c.update(feed(T-0.4,{exact:true,seq:1}),10016);check('clock exact: small explicit backward seek jumps',r==='seek'&&near(c.now(10016),T-0.4,1e-9));
 // pause: frozen at once, a scrub while paused jumps, resume continues from the frozen instant
 const D0=c.now(10500);r=c.update(feed(T,{exact:true,seq:1,paused:true}),10500);check('clock: pause freezes at once',r==='ok'&&c.now(12000)===D0);
 r=c.update(feed(T-3,{exact:true,seq:1,paused:true}),12000);check('clock: scrub while paused jumps',r==='seek'&&c.now(13000)===T-3);
 r=c.update(feed(T-3,{exact:true,seq:1,paused:false}),13000);check('clock: resume from paused instant',r==='ok'&&c.now(13000)===T-3&&near(c.now(14000),T-2,0.05));
 // speed change mid-play keeps the displayed instant continuous
 const before=c.now(14000);r=c.update(feed(T-2,{exact:true,seq:1,speed:5}),14000);check('clock: speed change continuous',r==='ok'&&near(c.now(14000),before,1e-9)&&near(c.now(15000)-c.now(14000),5,0.3));
 // a new file resets
 check('clock: new file resets',c.update(feed(10,{file:'g',exact:true,seq:0}),15000)==='reset');
}

export async function run(){
 const tests:[string,()=>void][]=[['backward correction',testBackwardCorrection],['consecutive corrections',testConsecutiveCorrections],['ahead',testAheadCatchUp],
  ['braking',testBraking],['standstill',testStandstill],['pause/seek',testPauseAndSeek],['frame rate',testFrameRate],['stale',testStaleSettle],
  ['recorded jitter',testRecordedJitter],['gaps',testGapsAndEnd],['estimated grid',testEstimatedGrid],
  ['clock poll',testClockPoll],['clock resume',testClockResumeLag],['clock follow',testClockFollowStep],['clock frozen stamp',testClockFollowFrozenStamp],['clock exact',testClockExact]];
 for(const [name,fn] of tests){try{fn()}catch(e){failed++;fails.push(`${name}: threw ${(e as Error).stack}`)}}
 for(const f of fails)console.log('FAIL',f);
 console.log(`${passed} passed, ${failed} failed`);
 return failed}
