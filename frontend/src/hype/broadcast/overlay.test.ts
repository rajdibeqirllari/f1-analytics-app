/** Session graphics tests (run with `npm run test:motion`). Values from Qatar FP3 2026 (live_2026-11-28_154050.txt). */
import {clockAt,flagAt,gapText,lapCard,partAt,sessionBest,sessionLabel,towerTimes,turnAt,type OverlayRaw} from './overlay';

let failed=0,passed=0;const fails:string[]=[];
function check(name:string,ok:boolean,detail=''){if(ok)passed++;else{failed++;fails.push(`${name} ${detail}`)}}
const utc=(h:number,m:number,s:number)=>Date.UTC(2026,10,28,h,m,0)/1000+s;
const base:OverlayRaw={clock:[],parts:[],status:[],flags:[],lapcount:[],tyres:{},sectors:{},laps:{},lapstart:{},deleted:[]};

function testClock(){
 // FP3 keyframe: anchor 14:40:51.888 UTC, Remaining 00:49:08, Extrapolating
 const o={...base,clock:[[null,utc(14,40,51.888),2948,true]] as OverlayRaw['clock']};
 const r=clockAt(o,utc(14,45,14));check('clock: counts down from the anchor (FP3 14:45:14 ~ 44:46)',Math.abs(r!-(2948-262.112))<0.01,`r=${r}`);
 check('clock: never negative',clockAt(o,utc(16,0,0))===0);
 // a held clock (Extrapolating false) stays put; a new anchor (next part / restart) takes over
 const o2={...base,clock:[[null,utc(14,0,0),1080,true],[utc(14,10,0),utc(14,10,0),480,false],[utc(14,20,0),utc(14,20,0),720,true]] as OverlayRaw['clock']};
 check('clock: hold',clockAt(o2,utc(14,15,0))===480,`${clockAt(o2,utc(14,15,0))}`);
 check('clock: new anchor counts again',Math.abs(clockAt(o2,utc(14,21,0))!-660)<1e-6);
 check('clock: before data = keyframe',Math.abs(clockAt(o2,utc(14,5,0))!-780)<1e-6)}

function testFlags(){
 // FP3: yellow 14:45:14.193, sectors 10 then 9+10 at .293, clear 14:45:16.891
 const o={...base,flags:[[null,'green',[]],[utc(14,45,14.193),'yellow',[]],[utc(14,45,14.293),'yellow',[[9,false],[10,false]]],[utc(14,45,16.891),'green',[]]] as OverlayRaw['flags']};
 check('flags: green before',flagAt(o,utc(14,45,13)).state==='green');
 const y=flagAt(o,utc(14,45,15));check('flags: yellow sectors 9 and 10',y.state==='yellow'&&y.yellows.map(q=>q.sector).join()==='9,10');
 check('flags: cleared ~3 s later',flagAt(o,utc(14,45,17)).state==='green'&&flagAt(o,utc(14,45,17)).yellows.length===0);
 const red={...base,flags:[[null,'green',[]],[100,'red',[]],[200,'green',[]]] as OverlayRaw['flags']};
 check('flags: red then clear',flagAt(red,150).state==='red'&&flagAt(red,250).state==='green')}

function testSession(){
 check('label FP3',sessionLabel('Practice 3','Practice',null).label==='FP3');
 check('label Q2',sessionLabel('Qualifying','Qualifying',2).label==='Q2');
 check('label SQ1',sessionLabel('Sprint Qualifying','Qualifying',1).label==='SQ1');
 check('label race',sessionLabel('Race','Race',null).kind==='race');
 const o={...base,parts:[[null,1],[300,2],[900,3]] as OverlayRaw['parts']};check('part at D',partAt(o,50)===1&&partAt(o,400)===2&&partAt(o,1000)===3)}

function testTower(){
 // FP3 screenshot: RUS 1:22.983, ANT +0.146, VER +0.594, HAD +0.827; NOR no time; VER in the pits keeps its gap
 const rows={'63':{pos:1,best:'1:22.983',inPit:false,out:false},'12':{pos:2,best:'1:23.129',inPit:false,out:false},
  '3':{pos:3,best:'1:23.577',inPit:true,out:false},'6':{pos:4,best:'1:23.810',inPit:false,out:false},'1':{pos:19,best:null,inPit:true,out:false}};
 const t=towerTimes(rows);
 check('tower: P1 shows its best lap',t['63'].time==='1:22.983'&&t['63'].p1,t['63'].time);
 check('tower: gaps to P1, 3 decimals',t['12'].time==='+0.146'&&t['3'].time==='+0.594'&&t['6'].time==='+0.827',`${t['12'].time} ${t['3'].time} ${t['6'].time}`);
 check('tower: No Time',t['1'].time==='No Time'&&t['1'].noTime);
 check('tower: session best',sessionBest(rows)?.num==='63');
 check('gap text pads to 3 decimals',gapText('+0.1',null,null)==='+0.100')}

function testCard(){
 const o:OverlayRaw={...base,
  lapstart:{'10':[1000,1090],'31':[1005]},
  sectors:{'10':[[1030,0,'30.100',false,false],[1060,1,'27.900',true,false],[1090,2,'24.500',true,true],[1120,0,'29.800',true,true]],'31':[[1040,0,'31.000',false,false]]},
  laps:{'10':[[1090,'1:22.500',true,true]]},tyres:{'10':[[null,'SOFT']]},deleted:[]};
 const a=lapCard(o,'10',1050,false);check('card: running time',a.phase==='running'&&Math.abs(a.running!-50)<1e-6);
 check('card: only this lap\'s sectors',a.sectors[0].value==='30.100'&&a.sectors[0].tone==='yellow'&&a.sectors[1].tone==='pending');
 const b=lapCard(o,'10',1092,false);check('card: official time just after the lap',b.phase==='complete'&&b.official==='1:22.500');
 check('card: completed lap colours',b.sectors[1].tone==='green'&&b.sectors[2].tone==='purple',b.sectors.map(c=>c.tone).join());
 const c=lapCard(o,'10',1100,false);check('card: new lap starts clean',c.phase==='running'&&c.sectors.every(x=>x.tone==='pending'),c.sectors.map(x=>x.tone).join());
 const d=lapCard(o,'31',1050,false);check('card: another driver never shows these sectors',d.sectors[0].value==='31.000'&&d.sectors[1].value===null);
 check('card: pit',lapCard(o,'10',1050,true).phase==='pit');
 const del={...o,deleted:[[1095,'10','1:22.500']] as OverlayRaw['deleted']};check('card: deleted lap',lapCard(del,'10',1095.5,false).deleted);
 check('card: tyre',a.tyre==='SOFT')}

function testTurn(){
 const corners=[{n:1,station:774},{n:2,station:1000},{n:14,station:4200}];const L=5419;
 check('turn: approaching T1',turnAt(corners,L,700,null)===1);
 check('turn: straight = none',turnAt(corners,L,3000,null)===null);
 check('turn: through the corner',turnAt(corners,L,800,1)===1);
 check('turn: next corner takes over after the apex',turnAt(corners,L,950,1)===2);
 check('turn: wraps the lap',turnAt([{n:16,station:5380}],L,10,16)===16)}

export async function runOverlay(){
 const tests:[string,()=>void][]=[['clock',testClock],['flags',testFlags],['session',testSession],['tower',testTower],['card',testCard],['turn',testTurn]];
 for(const [name,fn] of tests){try{fn()}catch(e){failed++;fails.push(`${name}: threw ${(e as Error).stack}`)}}
 for(const f of fails)console.log('FAIL overlay:',f);
 console.log(`overlay: ${passed} passed, ${failed} failed`);
 return failed}
