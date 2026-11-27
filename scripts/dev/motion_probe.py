"""Per-frame motion probe for the 3D Broadcast (works on any build: reads only the rendered meshes and the camera).

  .venv\\Scripts\\python.exe scripts\\dev\\motion_probe.py --base http://localhost:8003 --tag before --page live --source estimated
  .venv\\Scripts\\python.exe scripts\\dev\\motion_probe.py --base http://localhost:8003 --tag after  --page replay

What it measures, every animation frame, after the engine has drawn it:
  * each car's mesh position projected continuously onto the circuit -> unwrapped lap progress and lateral offset
  * the displayed instant (engine.lastD) and the wall clock (performance.now)
  * the camera's position and viewing direction (pitch) -> onboard "nods"
Then reports: backward steps (progress going down between frames while the car is moving), freeze-then-surge
events (a frame that moves < 25 % of the local pace followed within 0.5 s by one > 160 %), acceleration spikes,
display-clock steps (dD/dwall), frame durations / stalls, camera pitch jitter. Raw series go to
outputs/motion/<tag>/<run>.json for plotting.

Live page: opens live_2026-11-08_1804.txt as a replay (São Paulo 2026 race) on THIS engine and plays it at --speed.
Replay page: loads the given OpenF1/FastF1 replay (default Las Vegas 2026 race) and plays it with the page's own clock.
Optional --clip records a screencast of the same run (frames + mp4).
"""
from __future__ import annotations

import argparse
import asyncio
import json
import math
import statistics as st
import subprocess
import sys
import urllib.request
from pathlib import Path

sys.stdout.reconfigure(encoding='utf-8')
sys.path.insert(0, str(Path(__file__).resolve().parent))
from cdp import CDP  # noqa: E402
from capture_fullscreen import HELP  # noqa: E402

PROBE = r"""
(()=>{const P=window.__probe={on:false,rows:[],hint:new Map(),unw:new Map()};
 const proj=(tr,x,y,key)=>{const h=P.hint.get(key)??-1;const q=tr.nearest(x,y,h);P.hint.set(key,q.i);const n=tr.n;
  let best=null;for(const [a,b] of [[(q.i-1+n)%n,q.i],[q.i,(q.i+1)%n]]){const ax=tr.x[a],ay=tr.y[a],bx=tr.x[b],by=tr.y[b];const dx=bx-ax,dy=by-ay,l2=dx*dx+dy*dy||1;
   let u=((x-ax)*dx+(y-ay)*dy)/l2;u=Math.max(0,Math.min(1,u));const px=ax+dx*u,py=ay+dy*u,d=Math.hypot(x-px,y-py);
   if(!best||d<best.d){const sa=tr.s[a],sb=b===0?tr.length:tr.s[b];const l=Math.sqrt(l2);best={d,s:sa+(sb-sa)*u,lat:((x-ax)*(-dy)+(y-ay)*dx)/l}}}
  return best};
 const tick=()=>{if(!P.on)return;requestAnimationFrame(tick);const e=window.__rhxBroadcast;if(!e||!e.track)return;const tr=e.track,L=tr.length;
  const row={w:e.lastFrame||performance.now(),D:e.lastD,sel:e.selNum,c:{}};
  for(const [num,car] of e.cars){if(!car.group.visible)continue;const p=car.group.position;const x=p.x,y=-p.z;const q=proj(tr,x,y,num);
   const prev=P.unw.get(num);let s=q.s;if(prev){let d=q.s-prev.lap;if(d>L/2)d-=L;if(d<-L/2)d+=L;s=prev.s+d}P.unw.set(num,{lap:q.s,s});
   row.c[num]=[+s.toFixed(3),+q.lat.toFixed(3),+p.y.toFixed(3),+car.group.rotation.y.toFixed(4),+car.group.rotation.z.toFixed(4)]}
  const cam=e.camera;const dir=cam.getWorldDirection(new cam.position.constructor());
  row.cam=[+cam.position.x.toFixed(3),+cam.position.y.toFixed(3),+cam.position.z.toFixed(3),+Math.asin(Math.max(-1,Math.min(1,dir.y))).toFixed(5),+Math.atan2(dir.x,-dir.z).toFixed(5),+cam.fov.toFixed(3)];
  P.rows.push(row)};
 P.start=()=>{P.rows=[];P.unw.clear();P.on=true;requestAnimationFrame(tick)};P.stop=()=>{P.on=false;return P.rows.length};
 P.take=(a,b)=>P.rows.slice(a,b);return true})()
"""


def api(base, path, body):
    req = urllib.request.Request(base + path, data=json.dumps(body).encode(), headers={'Content-Type': 'application/json', 'Origin': base}, method='POST')
    return urllib.request.urlopen(req).read()


def pct(a, q):
    if not a:
        return None
    a = sorted(a)
    return a[min(len(a) - 1, int(q * len(a)))]


def analyse(rows, focus=None, playing_speed=1.0):
    """Motion metrics from the per-frame rows. Only frames where the display clock advanced count as playback."""
    out = {}
    dw = [rows[i]['w'] - rows[i - 1]['w'] for i in range(1, len(rows))]
    out['frames'] = len(rows)
    out['frame_ms'] = dict(median=pct(dw, .5), p95=pct(dw, .95), p99=pct(dw, .99), max=max(dw) if dw else None, stalls_over_40ms=sum(1 for v in dw if v > 40))
    # display clock
    dD = [(rows[i]['D'] - rows[i - 1]['D'], dw[i - 1]) for i in range(1, len(rows)) if rows[i]['D'] == rows[i]['D'] and rows[i - 1]['D'] == rows[i - 1]['D']]
    rate = [d / (w / 1000) for d, w in dD if w > 0]
    out['clock'] = dict(backward_frames=sum(1 for d, _ in dD if d < -1e-6), worst_step_s=min((d for d, _ in dD), default=0),
                        rate_min=pct(rate, 0) if rate else None, rate_p01=pct(rate, .01), rate_p50=pct(rate, .5), rate_p99=pct(rate, .99), rate_max=pct(rate, 1) if rate else None)
    cars = {}
    nums = set()
    for r in rows:
        nums.update(r['c'].keys())
    for num in nums:
        back, worst, frz, surges, acc = 0, 0.0, 0, 0, []
        series = [(r['w'], r['D'], r['c'][num][0]) for r in rows if num in r['c'] and r['D'] == r['D']]
        v = []
        for i in range(1, len(series)):
            w0, D0, s0 = series[i - 1]
            w1, D1, s1 = series[i]
            dd, ds = D1 - D0, s1 - s0
            if dd <= 1e-6 or abs(ds) > 300:
                v.append(None)
                continue
            v.append((w1, ds / dd, ds, dd))
        # moving cars only: pace = median display speed over +-0.5 display seconds
        vals = [x for x in v if x]
        for k, x in enumerate(vals):
            w, sp, ds, dd = x
            lo, hi = max(0, k - 15), min(len(vals), k + 16)
            pace = st.median(q[1] for q in vals[lo:hi])
            if pace < 4:
                continue
            if ds < -0.005:
                back += 1
                worst = min(worst, ds)
            if sp < 0.25 * pace:
                # freeze: does a surge follow within 0.5 s?
                frz += 1
                for y in vals[k + 1:k + 31]:
                    if y[0] - w > 500:
                        break
                    if y[1] > 1.6 * pace:
                        surges += 1
                        break
            # acceleration from speeds over ~0.1 display-second windows (per-frame speeds are dominated by mm noise)
            j = k
            while j > 0 and vals[k][0] - vals[j - 1][0] < 130:
                j -= 1
            if k - j >= 4:
                m = (j + k) // 2
                d1 = sum(q[3] for q in vals[j:m]); d2 = sum(q[3] for q in vals[m:k + 1])
                if d1 > 0 and d2 > 0:
                    v1 = sum(q[2] for q in vals[j:m]) / d1; v2 = sum(q[2] for q in vals[m:k + 1]) / d2
                    acc.append(abs(v2 - v1) / ((d1 + d2) / 2))
        cars[num] = dict(frames=len(series), backward_frames=back, worst_backward_m=round(worst, 3), freeze_frames=frz, freeze_then_surge=surges,
                         accel_p99=round(pct(acc, .99) or 0, 1), accel_max=round(max(acc) if acc else 0, 1))
    out['cars'] = cars
    agg = dict(backward_frames=sum(c['backward_frames'] for c in cars.values()), worst_backward_m=min((c['worst_backward_m'] for c in cars.values()), default=0),
               freeze_then_surge=sum(c['freeze_then_surge'] for c in cars.values()), freeze_frames=sum(c['freeze_frames'] for c in cars.values()),
               accel_p99_median_car=pct([c['accel_p99'] for c in cars.values()], .5), cars_with_backward=sum(1 for c in cars.values() if c['backward_frames']))
    out['field'] = agg
    if focus:
        out['focus'] = cars.get(focus)
    # camera jitter: deviation from a 0.5 s centred moving average (pitch/yaw in degrees, eye height in cm), only frames
    # where the display clock moves; and the largest frame-to-frame step
    def hp(vals):
        res = []
        for i in range(15, len(vals) - 15):
            m = sum(vals[i - 15:i + 16]) / 31
            res.append(abs(vals[i] - m))
        return res
    play = [r for i, r in enumerate(rows) if i and r['D'] == r['D'] and rows[i - 1]['D'] == rows[i - 1]['D'] and r['D'] > rows[i - 1]['D']]
    pitch = [r['cam'][3] * 180 / math.pi for r in play]
    yaw, off = [], 0.0
    for i, r in enumerate(play):
        y = r['cam'][4] * 180 / math.pi
        if i:
            d = y + off - yaw[-1]
            off -= 360 * round(d / 360)
        yaw.append(y + off)
    hgt = [r['cam'][1] * 100 for r in play]
    jp, jy, jh = hp(pitch), hp(yaw), hp(hgt)
    steps = lambda a: [abs(a[i] - a[i - 1]) for i in range(1, len(a))]
    out['camera'] = dict(pitch_jitter_p95_deg=round(pct(jp, .95) or 0, 4), pitch_jitter_max_deg=round(max(jp) if jp else 0, 4),
                         yaw_jitter_p95_deg=round(pct(jy, .95) or 0, 4), yaw_jitter_max_deg=round(max(jy) if jy else 0, 4),
                         height_jitter_p95_cm=round(pct(jh, .95) or 0, 3), height_jitter_max_cm=round(max(jh) if jh else 0, 3),
                         pitch_step_max_deg=round(max(steps(pitch)) if len(pitch) > 1 else 0, 4))
    return out


def mp4(frames, out):
    subprocess.run(['ffmpeg', '-y', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', str(frames / 'frames.txt'), '-vf', 'scale=1920:-2,format=yuv420p',
                    '-r', '30', '-c:v', 'libx264', '-crf', '20', str(out)], check=False)


async def run(a):
    out = Path('outputs/motion') / a.tag
    out.mkdir(parents=True, exist_ok=True)
    name = a.name or f"{a.page}_{a.source}_{a.driver.lower()}_{int(a.t)}_{a.cam.replace(' ', '').lower()}"
    c = CDP(1920, 1080, port=a.cdp_port, headless=not a.windowed)
    await c.connect()
    rep = dict(page=a.page, source=a.source, driver=a.driver, t=a.t, secs=a.secs, speed=a.speed, cam=a.cam)
    try:
        ls = (f"localStorage.setItem('rhx-{'replay' if a.page == 'replay' else 'live'}-view','3d');localStorage.setItem('rhx-b3d-camera','pod');"
              f"localStorage.setItem('rhx-b3d-lines','{a.lines}');localStorage.setItem('rhx-b3d-source','{a.source}');localStorage.setItem('rhx-comm-radio-mode','safe');"
              f"localStorage.setItem('rhx-b3d-motion','{a.motion}');true")
        if a.page == 'follow':
            if not a.no_open:   # --no-open: watch whatever the engine is already following (read-only)
                api(a.base, '/api/live/open', {'folder': 'tmp', 'name': a.file, 'mode': 'follow', 'speed': 1})
            url = f'{a.base}/hype/live'
        elif a.page == 'live':
            api(a.base, '/api/live/open', {'folder': 'live', 'name': a.file, 'mode': 'replay', 'speed': 1})
            api(a.base, '/api/live/control', {'seek': a.t - 6, 'paused': True})
            url = f'{a.base}/hype/live'
        else:
            url = f"{a.base}/hype/replay?year={a.year}&event={a.event.replace(' ', '+')}&session={a.session}"
        await c.goto(url)
        await c.eval(ls)
        await c.goto(url)
        await c.eval(HELP + 'true')
        if a.page == 'replay':
            await c.eval("(async()=>{for(let i=0;i<60&&!__btn('load replay');i++)await new Promise(r=>setTimeout(r,250));__btn('load replay')?.click();return true})()")
        ok = await c.eval("(async()=>{for(let i=0;i<300&&!(window.__rhxBroadcast?.info?.ok&&window.__rhxBroadcast?.info?.recorded?.status!=='loading');i++)await new Promise(r=>setTimeout(r,1000));return window.__rhxBroadcast?.info?.source})()", timeout=330)
        rep['scene_source'] = ok
        await c.eval(f"__driver('{a.driver}');__cam('{a.cam}');true")
        if a.page == 'replay':
            await c.eval(f"__seek({a.t - 6});true")
        await asyncio.sleep(6)
        if a.fullscreen:
            await c.eval("document.querySelector('.rhx-b3d-fsbtn').click();true")
            await asyncio.sleep(2)
        await c.eval(PROBE)
        # play
        if a.page == 'follow':
            await c.eval("window.__rhxBroadcast.motionTrace?.(null,true)??null")
        elif a.page == 'live':
            api(a.base, '/api/live/control', {'seek': a.t - 3, 'paused': True, 'speed': a.speed})
            await asyncio.sleep(3)
            await c.eval("__btn('^Play$')?.click();true")      # the page's own button, like a viewer
        else:
            await c.eval(f"__seek({a.t - 3});true")
            await asyncio.sleep(3)
            if a.speed != 1:
                await c.eval(f"__btn('^{a.speed:g}×$')?.click();true")
            await c.eval("__btn('^Play$')?.click();true")
        await asyncio.sleep(2.5)       # settle after the clock starts
        await c.eval('__probe.start();true')
        if a.clip:
            n = await c.record(a.secs, out / f'{name}_frames')
            rep['clip_frames'] = n
        else:
            await asyncio.sleep(a.secs)
        n = await c.eval('__probe.stop()')
        rows = []
        for i in range(0, n, 2000):
            rows += await c.eval(f'__probe.take({i},{i + 2000})')
        if a.page == 'follow':
            trace = await c.eval("(()=>{const e=window.__rhxBroadcast;if(!e.motion)return null;const t=e.motion.trace;e.motionTrace(null,false);return t})()")
            (out / f'{name}.trace.json').write_text(json.dumps(trace), encoding='utf-8')
        elif a.page == 'live':
            api(a.base, '/api/live/control', {'paused': True, 'speed': 1})
        else:
            await c.eval("__btn('^Pause$')?.click();true")
        diag = await c.eval("window.__rhxBroadcast.motionStats?window.__rhxBroadcast.motionStats():null")
        rep['engine_motion_stats'] = diag
        rep['metrics'] = analyse(rows, focus=await c.eval(f"Object.entries(window.__rhxBroadcast.info.drivers).find(([n,d])=>d.code==='{a.driver}')?.[0]"))
        (out / f'{name}.json').write_text(json.dumps(dict(report=rep, rows=rows)), encoding='utf-8')
        if a.clip:
            mp4(out / f'{name}_frames', out / f'{name}.mp4')
    finally:
        c.close()
    (out / f'{name}.report.json').write_text(json.dumps(rep, indent=1), encoding='utf-8')
    m = rep['metrics']
    print(json.dumps(dict(run=name, source=rep.get('scene_source'), frame_ms=m['frame_ms'], clock=m['clock'], field=m['field'], focus=m.get('focus'), camera=m['camera'],
                          engine=rep.get('engine_motion_stats')), indent=1))


if __name__ == '__main__':
    ap = argparse.ArgumentParser()
    ap.add_argument('--base', default='http://localhost:8003')
    ap.add_argument('--tag', default='before')
    ap.add_argument('--name', default='')
    ap.add_argument('--page', choices=['live', 'replay', 'follow'], default='live')
    ap.add_argument('--file', default='live_2026-11-08_1804.txt')
    ap.add_argument('--year', default='2026')
    ap.add_argument('--event', default='Las Vegas Grand Prix')
    ap.add_argument('--session', default='R')
    ap.add_argument('--source', choices=['auto', 'estimated'], default='estimated')
    ap.add_argument('--lines', choices=['recon', 'raw'], default='recon')
    ap.add_argument('--motion', choices=['smooth', 'raw'], default='smooth')
    ap.add_argument('--driver', default='ANT')
    ap.add_argument('--cam', default='TV Pod')
    ap.add_argument('--t', type=float, default=4440)
    ap.add_argument('--secs', type=float, default=20)
    ap.add_argument('--speed', type=float, default=1)
    ap.add_argument('--clip', action='store_true')
    ap.add_argument('--fullscreen', action='store_true')
    ap.add_argument('--windowed', action='store_true')
    ap.add_argument('--cdp-port', type=int, default=9341)
    ap.add_argument('--no-open', action='store_true')
    a = ap.parse_args()
    asyncio.run(run(a))
