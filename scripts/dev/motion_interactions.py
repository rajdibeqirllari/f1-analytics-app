"""Interaction checks for the 3D Broadcast motion layer on the Replay page (page clock) and the Live page (engine clock).

  .venv\\Scripts\\python.exe scripts\\dev\\motion_interactions.py --base http://localhost:8003

Per frame, in the page: the drawn distance of every car (engine.motion state, unwrapped) and the displayed instant.
Steps: play 1x -> switch driver -> switch camera -> fullscreen on/off -> 5x -> 1x -> pause (must freeze within one
frame) -> resume -> deliberate backward seek of 8 s (must jump at once) -> play. Reports backward steps outside seeks,
the freeze latency, the seek latency, and the motion step's own cost per frame (FieldMotion.frame).
"""
import argparse
import asyncio
import json
import sys
from pathlib import Path

sys.stdout.reconfigure(encoding='utf-8')
sys.path.insert(0, str(Path(__file__).resolve().parent))
from cdp import CDP  # noqa: E402
from capture_fullscreen import HELP  # noqa: E402

HOOK = r"""
(()=>{const e=window.__rhxBroadcast;const H=window.__mh={rows:[],cost:[],marks:[]};
 const f=e.motion.frame.bind(e.motion);e.motion.frame=(...a)=>{const t=performance.now();const r=f(...a);H.cost.push(performance.now()-t);return r};
 const tick=()=>{requestAnimationFrame(tick);const r={w:performance.now(),D:e.lastD,s:{}};for(const [n,m] of e.motion.states)r.s[n]=+m.s.toFixed(3);H.rows.push(r)};
 requestAnimationFrame(tick);H.mark=(k)=>{H.marks.push([k,performance.now(),e.lastD])};return true})()
"""


def analyse(rows, marks, cost):
    out = {}
    seeks = [m[1] for m in marks if m[0].startswith('seek')]
    back, worst = 0, 0.0
    for i in range(1, len(rows)):
        a, b = rows[i - 1], rows[i]
        if any(t <= b['w'] <= t + 300 for t in seeks):   # the seek lands within a few frames of the click
            continue
        for n, s in b['s'].items():
            if n in a['s'] and s - a['s'][n] < -1e-4 and abs(s - a['s'][n]) < 500:
                back += 1
                worst = min(worst, s - a['s'][n])
    out['backward_steps_outside_seeks'] = back
    out['worst_backward_m'] = worst
    # pause: frames until the displayed instant stops changing
    for k, t, D in marks:
        if k in ('pause', 'seek_back'):
            after = [r for r in rows if r['w'] >= t]
            lat = None
            for i in range(1, len(after)):
                if k == 'pause' and after[i]['D'] == after[i - 1]['D']:
                    lat = after[i - 1]['w'] - t
                    break
                if k == 'seek_back' and after[i]['D'] < D - 5:
                    lat = after[i]['w'] - t
                    break
            out[f'{k}_latency_ms'] = None if lat is None else round(lat, 1)
    c = sorted(cost)
    out['motion_frame_ms'] = dict(median=round(c[len(c) // 2], 3), p99=round(c[int(len(c) * .99)], 3), max=round(c[-1], 3)) if c else None
    return out


async def run(a):
    c = CDP(1920, 1080, port=9342)
    await c.connect()
    rep = {}
    try:
        url = f"{a.base}/hype/replay?year=2026&event=Las+Vegas+Grand+Prix&session=R"
        await c.goto(url)
        await c.eval("localStorage.setItem('rhx-replay-view','3d');localStorage.setItem('rhx-b3d-camera','pod');localStorage.setItem('rhx-b3d-motion','smooth');true")
        await c.goto(url)
        await c.eval(HELP + 'true')
        await c.eval("(async()=>{for(let i=0;i<60&&!__btn('load replay');i++)await new Promise(r=>setTimeout(r,250));__btn('load replay')?.click();return true})()")
        await c.eval("(async()=>{for(let i=0;i<300&&!(window.__rhxBroadcast?.info?.ok);i++)await new Promise(r=>setTimeout(r,1000));return 1})()", timeout=330)
        await c.eval("__driver('VER');__cam('TV Pod');__seek(205);true")
        await asyncio.sleep(5)
        await c.eval(HOOK)
        mark = lambda k: c.eval(f"__mh.mark('{k}');true")
        await c.eval("__btn('^Play$')?.click();true")
        await asyncio.sleep(3)
        await c.eval("__driver('RUS');true"); await mark('driver'); await asyncio.sleep(2)
        await c.eval("__cam('Cockpit');true"); await mark('camera'); await asyncio.sleep(2)
        await c.eval("__cam('Broadcast');true"); await asyncio.sleep(2)
        await c.eval("document.querySelector('.rhx-b3d-fsbtn').click();true"); await mark('fullscreen'); await asyncio.sleep(2)
        await c.eval("(document.querySelector('.rhx-b3d-fsexit')||__btn('Exit fullscreen'))?.click();true"); await asyncio.sleep(1.5)
        await c.eval("__cam('TV Pod');__btn('^5×$')?.click();true"); await mark('speed5'); await asyncio.sleep(3)
        await c.eval("__btn('^1×$')?.click();true"); await mark('speed1'); await asyncio.sleep(2)
        await c.eval("__btn('^Pause$')?.click();true"); await mark('pause'); await asyncio.sleep(1.5)
        await c.eval("__btn('^Play$')?.click();true"); await mark('resume'); await asyncio.sleep(2)
        T = await c.eval("Number(document.querySelector('input[aria-label=\"Replay position\"]').value)")
        await mark('seek_back'); await c.eval(f"__seek({T - 8});true"); await asyncio.sleep(3)
        rows = await c.eval("__mh.rows")
        marks = await c.eval("__mh.marks")
        cost = await c.eval("__mh.cost")
        rep['replay'] = analyse(rows, marks, cost)
        rep['replay']['engine'] = await c.eval("window.__rhxBroadcast.motionStats()")
        await c.eval("__btn('^Pause$')?.click();true")
    finally:
        c.close()
    Path('outputs/motion/interactions.json').write_text(json.dumps(rep, indent=1), encoding='utf-8')
    print(json.dumps(rep, indent=1))


if __name__ == '__main__':
    ap = argparse.ArgumentParser()
    ap.add_argument('--base', default='http://localhost:8003')
    asyncio.run(run(ap.parse_args()))
