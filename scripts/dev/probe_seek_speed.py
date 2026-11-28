"""Seek probe for the 3D Broadcast: does the selected car's drawn speed follow the estimate right after a seek?

Bug (2026-11-28): after some seeks the selected car crawled at ~3 m/s for many seconds while the estimated samples moved
it at 46-85 m/s (pit.ts anchored a visit's lead-out on a crossing a lap later). Run against an ISOLATED engine (never
8000), headless Chrome via cdp.py:

  python -m scripts.dev.probe_seek_speed --base http://127.0.0.1:8006 --tag before
  python -m scripts.dev.probe_seek_speed --base http://127.0.0.1:8007 --tag after

Per 250 ms: display time, drawn speed, the track estimate's own speed (null where it has none: pit lane / quiet out-lap)
and the pose source (pit plan / track / hidden). Writes outputs/motion_seekfix/<tag>.json + prints a summary.
"""
from __future__ import annotations

import argparse
import asyncio
import json
import sys
import urllib.request
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from cdp import CDP  # noqa: E402

FILE = 'live_2026-11-28_154050.txt'
OUT = Path(__file__).resolve().parents[2] / 'outputs' / 'motion_seekfix'

PROBE = r"""
(async()=>{const T0=1795876855.825;const e=window.__rhxBroadcast;const post=(u,b)=>fetch(u,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(b)}).then(r=>r.json());
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const sample=(num)=>{const D=e.lastD;const p=e.lastAll.get(num);const g=e.motion.raw([e.buf,e.prev],e.track,num,D);
 return {t:+(D-T0).toFixed(2),drawn:p?+p.speed.toFixed(1):null,est:g?+(g.r.v).toFixed(1):null,src:p?(p.steer!=null?'pit':'track'):'hidden'}};
const run=async(name,num,steps)=>{const rows=[];e.focus=num;for(const s of steps){if(s.ctl)await post('/api/live/control',s.ctl);
 const n=Math.round((s.ms||0)/250);for(let i=0;i<n;i++){await sleep(250);if(s.rec)rows.push({...sample(num),step:s.label||''})}}return {name,num,rows}};
const out=[];
out.push(await run('VER seek paused 576 s, play','3',[{ctl:{seek:576,paused:true},ms:4000},{ctl:{paused:false,speed:1},ms:20000,rec:true,label:'play'}]));
out.push(await run('HAM paused 625 s, play, seek 630 s while playing','44',[{ctl:{seek:625,paused:true},ms:4000},{ctl:{paused:false,speed:1},ms:1500,rec:true,label:'play'},{ctl:{seek:630},ms:12000,rec:true,label:'after seek'}]));
out.push(await run('VER seek paused 520 s (quiet out-lap), play','3',[{ctl:{seek:520,paused:true},ms:4000},{ctl:{paused:false,speed:1},ms:40000,rec:true,label:'play'}]));
out.push(await run('HAM seek paused 560 s (quiet out-lap), play','44',[{ctl:{seek:560,paused:true},ms:4000},{ctl:{paused:false,speed:1},ms:25000,rec:true,label:'play'}]));
await post('/api/live/control',{paused:true});return out})()
"""


def api(base, path, body):
    req = urllib.request.Request(base + path, data=json.dumps(body).encode(), method='POST',
                                 headers={'Content-Type': 'application/json', 'Origin': base})
    return json.loads(urllib.request.urlopen(req, timeout=60).read())


def summarise(clips):
    """Worst gap between drawn and estimated speed more than 1 s after the seek / play, and the slowest drawn speed
    while the estimate says the car is at speed (> 30 m/s)."""
    out = []
    for c in clips:
        rows = [r for r in c['rows'] if r['drawn'] is not None]
        t_start = {}
        for r in c['rows']:
            t_start.setdefault(r['step'], r['t'])
        late = [r for r in rows if r['est'] is not None and r['t'] - t_start[r['step']] > 1.0]
        gap = max((abs(r['drawn'] - r['est']) for r in late), default=None)
        fast = [r['drawn'] for r in late if r['est'] > 30]
        crawl = sum(1 for r in rows if r['drawn'] < 8 and r['src'] != 'hidden')
        out.append(dict(name=c['name'], rows=len(c['rows']), worst_gap_after_1s=gap, min_drawn_when_est_fast=min(fast, default=None),
                        crawl_samples_under_8ms=crawl, hidden=sum(1 for r in c['rows'] if r['src'] == 'hidden')))
    return out


async def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--base', required=True)
    ap.add_argument('--tag', required=True)
    ap.add_argument('--port', type=int, default=9341)
    a = ap.parse_args()
    if a.base.rstrip('/').endswith(':8000'):
        raise SystemExit('Use an isolated engine, not production 8000')
    OUT.mkdir(parents=True, exist_ok=True)
    api(a.base, '/api/live/open', {'folder': 'live', 'name': FILE, 'mode': 'replay', 'speed': 1})
    api(a.base, '/api/live/control', {'seek': 576, 'paused': True})
    c = CDP(1280, 720, port=a.port)
    await c.connect()
    try:
        url = f'{a.base}/hype/live'
        await c.goto(url)
        await c.eval("localStorage.setItem('rhx-live-view','3d');localStorage.setItem('rhx-b3d-source','estimated');"
                     "localStorage.setItem('rhx-b3d-camera','pod');localStorage.setItem('rhx-comm-radio-mode','safe');true")
        await c.goto(url)
        e = 'window.__rhxBroadcast'
        await c.eval(f"(async()=>{{for(let i=0;i<240&&!({e}?.info?.ok&&{e}?.buf&&{e}?.lastAll?.size);i++)await new Promise(r=>setTimeout(r,500));return 1}})()", timeout=150)
        clips = await c.eval(PROBE, timeout=300)
    finally:
        c.close()
    summary = summarise(clips)
    (OUT / f'{a.tag}.json').write_text(json.dumps(dict(tag=a.tag, base=a.base, file=FILE, summary=summary, clips=clips), indent=1))
    print(json.dumps(summary, indent=1))


if __name__ == '__main__':
    asyncio.run(main())
