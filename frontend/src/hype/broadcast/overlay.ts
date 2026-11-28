/** Broadcast session graphics, evaluated at the displayed instant D (the same instant as the cars, Live delay included):
 * session clock, session / qualifying phase, flag banners, the practice / qualifying tower times and the followed
 * driver's lap card. Pure functions over the scene samples' `overlay` block (services/scene3d.overlay_payload): no
 * three.js, no DOM (tested in overlay.test.ts). Times are absolute session seconds; `null` = before the data. */

export type OverlayRaw={clock:[number|null,number|null,number|null,boolean][];parts:[number|null,number|null][];status:[number|null,string][];
 flags:[number|null,string,[number,boolean][]][];lapcount:[number|null,number|null,number|null][];tyres:Record<string,[number|null,string][]>;
 sectors:Record<string,[number|null,number,string,boolean,boolean][]>;laps:Record<string,[number|null,string,boolean,boolean][]>;
 lapstart:Record<string,(number|null)[]>;deleted:[number|null,string,string|null][]};
export type SessionKind='practice'|'qualifying'|'race';
export type FlagState={state:'green'|'yellow'|'sc'|'vsc'|'red'|string;yellows:{sector:number;double:boolean}[]};
export type SectorCell={value:string|null;tone:'purple'|'green'|'yellow'|'pending'};
export type LapCard={running:number|null;official:string|null;deleted:boolean;sectors:SectorCell[];tyre:string|null;phase:'running'|'complete'|'pit'|'idle'};

const le=(t:number|null,D:number)=>t==null||t<=D;
/** The last element with t <= D (null t = before the data counts as earliest). */
function lastAt<T extends unknown[]>(ev:T[]|undefined,D:number):T|null{let out:T|null=null;if(!ev)return null;for(const e of ev){if(le(e[0] as number|null,D))out=e;else break}return out}

/** Session clock at D: the newest ExtrapolatedClock anchor counts down from its Utc while Extrapolating, else holds. */
export function clockAt(o:OverlayRaw|null,D:number):number|null{const c=lastAt(o?.clock,D);if(!c||c[2]==null)return null;
 return c[3]&&c[1]!=null?Math.max(0,c[2]-(D-c[1])):c[2]}
export function partAt(o:OverlayRaw|null,D:number):number|null{const p=lastAt(o?.parts,D);return p?p[1]:null}
export function lapCountAt(o:OverlayRaw|null,D:number){const l=lastAt(o?.lapcount,D);return l?{lap:l[1],total:l[2]}:null}
export function statusAt(o:OverlayRaw|null,D:number){const s=lastAt(o?.status,D);return s?s[1]:null}
export function flagAt(o:OverlayRaw|null,D:number):FlagState{const f=lastAt(o?.flags,D);if(!f)return {state:'green',yellows:[]};
 return {state:f[1],yellows:f[2].map(([sector,double])=>({sector,double}))}}
export function tyreAt(o:OverlayRaw|null,num:string,D:number){const t=lastAt(o?.tyres?.[num],D);return t?t[1]:null}

/** Kind and short label of the session: FP1/FP2/FP3, Q1/Q2/Q3 (sprint qualifying SQ1/SQ2/SQ3), races by laps. */
export function sessionLabel(name:string,type:string,part:number|null):{kind:SessionKind;label:string}{const n=(name||'').toLowerCase(),t=(type||'').toLowerCase();
 const fp=n.match(/practice\s*(\d)/);if(fp||t==='practice')return {kind:'practice',label:fp?`FP${fp[1]}`:'FP'};
 const sprintQ=/sprint (qualifying|shootout)/.test(n);
 if(t.startsWith('qual')||sprintQ||/qualifying/.test(n))return {kind:'qualifying',label:`${sprintQ?'SQ':'Q'}${part||''}`};
 return {kind:'race',label:/sprint/.test(n)?'SPRINT':'RACE'}}
export const clockText=(s:number|null)=>{if(s==null||!Number.isFinite(s))return '—';const v=Math.max(0,Math.floor(s));const h=Math.floor(v/3600),m=Math.floor(v%3600/60),x=v%60;
 return h?`${h}:${String(m).padStart(2,'0')}:${String(x).padStart(2,'0')}`:`${m}:${String(x).padStart(2,'0')}`};

/** "1:22.983" -> 82.983 s */
export function lapSeconds(v:string|null|undefined):number|null{if(!v)return null;const m=String(v).trim().match(/^(?:(\d+):)?(\d+(?:\.\d+)?)$/);if(!m)return null;return (m[1]?Number(m[1])*60:0)+Number(m[2])}
export const lapText=(s:number|null)=>{if(s==null||!Number.isFinite(s))return '—';const m=Math.floor(s/60),x=s-m*60;return m?`${m}:${x.toFixed(3).padStart(6,'0')}`:x.toFixed(3)};
export const runText=(s:number|null)=>{if(s==null||!Number.isFinite(s))return '—';const m=Math.floor(s/60),x=s-m*60;return m?`${m}:${x.toFixed(1).padStart(4,'0')}`:x.toFixed(1)};
/** Gap to P1 with three decimals ("+0.146"); the feed may send "+0.1", "+1 LAP" or nothing. */
export function gapText(gap:string|null|undefined,best:number|null,p1:number|null):string|null{
 if(best!=null&&p1!=null)return `+${Math.max(0,best-p1).toFixed(3)}`;
 if(!gap)return null;const g=Number(String(gap).replace('+',''));return Number.isFinite(g)?`+${g.toFixed(3)}`:String(gap)}

type Row={pos:number|null;best:string|null;inPit:boolean;out:boolean};
/** Practice / qualifying timing column: P1 shows its best lap, the others their gap to that lap, "No Time" without one. */
export function towerTimes(rows:Record<string,Row>):Record<string,{time:string;p1:boolean;noTime:boolean}>{
 let p1:number|null=null;for(const r of Object.values(rows)){const b=lapSeconds(r.best);if(b!=null&&(p1==null||b<p1))p1=b}
 const out:Record<string,{time:string;p1:boolean;noTime:boolean}>={};
 for(const [k,r] of Object.entries(rows)){const b=lapSeconds(r.best);
  if(b==null){out[k]={time:'No Time',p1:false,noTime:true};continue}
  const isP1=p1!=null&&Math.abs(b-p1)<1e-6;out[k]={time:isP1?lapText(b):`+${(b-(p1 as number)).toFixed(3)}`,p1:isP1,noTime:false}}
 return out}

/** The session's fastest lap at D (value and driver key), from every driver's best at that instant. */
export function sessionBest(rows:Record<string,{best:string|null}>):{num:string;value:number}|null{let best:{num:string;value:number}|null=null;
 for(const [num,r] of Object.entries(rows)){const b=lapSeconds(r.best);if(b!=null&&(!best||b<best.value))best={num,value:b}}return best}

const HOLD_COMPLETE=6;   // s: a completed lap's official time stays on the card this long before the new lap's clock
const MAX_LAP=360;       // s: no running clock beyond this (garage, red flag)
/** The followed driver's lap card at D: running time since its last timing-line crossing (or the official time just
 * after a lap), and S1/S2/S3 of that lap only (purple = session best, green = personal best, yellow = slower). Nothing
 * from an earlier lap or another driver: everything is selected by this driver's own lap boundaries. */
export function lapCard(o:OverlayRaw|null,num:string,D:number,inPit:boolean):LapCard{
 const empty:SectorCell[]=[0,1,2].map(()=>({value:null,tone:'pending'}));
 if(!o)return {running:null,official:null,deleted:false,sectors:empty,tyre:null,phase:'idle'};
 const starts=(o.lapstart?.[num]||[]).filter(t=>t!=null&&t<=D) as number[];
 const tyre=tyreAt(o,num,D);
 const laps=(o.laps?.[num]||[]).filter(l=>le(l[0],D));const last=laps[laps.length-1]||null;
 const secs=(o.sectors?.[num]||[]);
 const cells=(a:number,b:number)=>{const c=empty.map(x=>({...x}));for(const s of secs){const t=s[0];if(t==null||t<=a||t>b)continue;const [,si,v,pb,ob]=s;
   if(si<3)c[si]={value:v,tone:ob?'purple':pb?'green':'yellow'}}return c};
 const lapStart=starts.length?starts[starts.length-1]:null;
 // a lap just completed: its official time (the feed sends it with the line crossing, or shortly after)
 if(last&&last[0]!=null&&D-last[0]<HOLD_COMPLETE&&lapStart!=null&&Math.abs(last[0]-lapStart)<8){
  const prevStart=starts.length>1?starts[starts.length-2]:last[0]-600;
  const del=(o.deleted||[]).some(([t,n,v])=>n===num&&t!=null&&t<=D&&(v==null?Math.abs(t-last[0]!)<120:v===last[1]));
  return {running:null,official:last[1],deleted:del,sectors:cells(prevStart,last[0]+0.5),tyre,phase:'complete'}}
 if(inPit)return {running:null,official:last?last[1]:null,deleted:false,sectors:empty,tyre,phase:'pit'};
 if(lapStart==null||D-lapStart>MAX_LAP)return {running:null,official:null,deleted:false,sectors:empty,tyre,phase:'idle'};
 return {running:D-lapStart,official:null,deleted:false,sectors:cells(lapStart+0.5,D),tyre,phase:'running'}}

/** Turn label: the corner the followed car is approaching or in, from the venue's verified corner landmarks (lap
 * metres). Shown from `before` m ahead of the apex to `after` m past it; the next corner takes over at the apex of the
 * previous one when they overlap. `prev` keeps it stable (no flicker on the boundary). */
export function turnAt(corners:{n:number;station:number}[],L:number,s:number,prev:number|null,before=90,after=55):number|null{
 let best:{n:number;d:number}|null=null;
 for(const c of corners){let d=c.station-s;d=((d%L)+L*1.5)%L-L/2;   // metres to the apex (+ ahead)
  if(d<=before&&d>=-after){if(!best||(d>=0&&(best.d<0||d<best.d))||(best.d<0&&d<0&&d>best.d))best={n:c.n,d}}}
 if(!best)return null;
 if(prev!=null&&prev!==best.n){const p=corners.find(c=>c.n===prev);if(p){let d=p.station-s;d=((d%L)+L*1.5)%L-L/2;if(d>=-after*0.6&&d<=before&&best.d>0&&d<0)return prev}}
 return best.n}
