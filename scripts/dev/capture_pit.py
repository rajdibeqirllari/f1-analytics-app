"""Pit-visit check for the 3D Broadcast on a Live recording (replay mode), with a per-frame probe.

  .venv\\Scripts\\python.exe scripts\\dev\\capture_pit.py --base http://127.0.0.1:8004 --tag after --driver NOR ^
      --watch 3880:3955 --seek 3921:3955 --cams broadcast,pod --stills 3893,3912,3921,3930
  Live path (growing file, future events withheld), two shells:
  .venv\\Scripts\\python.exe scripts\\dev\\fake_live.py --src outputs/live/live_2026-11-27_180249.txt --out tmp/pittest_fake_live.txt --start 3870 --secs 110
  .venv\\Scripts\\python.exe scripts\\dev\\capture_pit.py --tag live --driver NOR --live pittest_fake_live.txt --live-secs 95 --cams broadcast

What it does (headless Chrome through scripts/dev/cdp.py):
  * opens the recording on the engine in replay mode (Estimated source, 3D view), rides with --driver;
  * --watch A:B   plays A..B at 1x and records a clip + a probe of every frame;
  * --seek  A:B   seeks straight to A (paused 2 s, then plays to B): the "jump into the stop" check;
  * --stills t,…  paused stills at those instants for every camera in --cams.
The probe (in the page, every rendered frame) logs the displayed instant, the selected car's pose (position, drawn
distance, off-track, pit phase), whether its mesh is visible, the camera position / Broadcast site, and the PIT flag of
the timing row at that instant. `analyse()` turns it into counts: frames without the car, jumps, backward steps, camera
cuts, and how far the PIT flag is from the picture (entry/exit loop). Output: outputs/pit/<tag>/.
"""
import argparse
import asyncio
import json
import math
import subprocess
import sys
import urllib.request
from pathlib import Path

sys.stdout.reconfigure(encoding='utf-8')
sys.path.insert(0, str(Path(__file__).resolve().parent))
from cdp import CDP  # noqa: E402
from capture_fullscreen import HELP  # noqa: E402

PROBE = r"""
window.__pitProbe={rows:[],on:false};
function occ(e,car){if(!car||!e.occluders)return null;const p=e.camera.position;const t=car.group.position.clone();t.y+=0.35;let solid=0,layers=0;
 const side=t.clone().sub(p).cross(new p.constructor(0,1,0)).setLength(1.2);
 for(const q of [t,t.clone().add(side),t.clone().sub(side)]){const d=q.clone().sub(p);const len=d.length();e.ray.set(p,d.normalize());e.ray.far=len-2;if(e.ray.intersectObjects(e.occluders.filter(o=>!/fence/.test(o.name)),false).length)solid++}
 const d=t.clone().sub(p);const len=d.length();e.ray.set(p,d.normalize());e.ray.far=len-2;let last=-9;if(!window.__fences){window.__fences=[];e.venue?.root.traverse(o=>{if(o.isMesh&&/fence/.test(o.name))window.__fences.push(o)})}for(const h of e.ray.intersectObjects(window.__fences,false)){if(h.distance-last>0.6){layers++;last=h.distance}}return [solid,layers]}
(function loop(){requestAnimationFrame(loop);const P=window.__pitProbe;if(!P.on)return;const e=window.__rhxBroadcast;if(!e||!e.info)return;
 const num=e.selNum;const p=num?e.lastAll.get(num):null;const car=num?e.cars.get(num):null;const D=e.lastD;
 const t=num&&Number.isFinite(D)?e.timingOf(num,D,e.lastBuf):null;const c=e.camera.position;
 P.rows.push({w:performance.now(),D,num,vis:!!(car&&car.group.visible),x:p?.x??null,y:p?.y??null,s:p?.s??null,d:p?.d??null,v:p?.speed??null,off:p?.offTrack??null,
  flag:p?.flag??null,pit:p?.pit?.phase??null,rec:p?.pit?.reconstructed??null,box:p?.pit?.box??null,inPit:t?t.inPit:null,
  cx:c.x,cy:c.y,cz:c.z,site:e.mode==='broadcast'?e.site:-1,cam:e.mode,pitCam:!!e.pitCamOn,
  mx:car?car.group.position.x:null,mz:car?car.group.position.z:null,my:car?car.group.position.y:null,occ:occ(e,car),site_name:e.mode==='broadcast'?(e.pitCamOn?'PIT':e.sites[e.site]?.name):null,
  sy:(()=>{if(!car)return null;const v=car.group.position.clone();v.y+=0.6;v.project(e.camera);return [v.x,v.y]})()});
 if(P.rows.length>200000)P.rows.splice(0,50000)})();
"""


def api(base, path, body):
    req = urllib.request.Request(base + path, data=json.dumps(body).encode(), headers={'Content-Type': 'application/json', 'Origin': base}, method='POST')
    return urllib.request.urlopen(req).read()


def analyse(rows, label=''):
    """Counts over a probe: the selected car must stay drawn, never jump or go backwards, the camera must not cut away."""
    out = dict(label=label, frames=len(rows))
    rows = [r for r in rows if r.get('D') is not None]
    if not rows:
        return out
    hidden = [r['D'] for r in rows if not r['vis'] or r['x'] is None]
    out['hidden_frames'] = len(hidden)
    out['hidden_span'] = [round(min(hidden), 2), round(max(hidden), 2)] if hidden else None
    jumps, backs, worst_back = [], 0, 0.0
    cuts, sites = 0, []
    for a, b in zip(rows, rows[1:]):
        dD = b['D'] - a['D']
        if a['x'] is None or b['x'] is None:
            continue
        step = math.hypot(b['x'] - a['x'], b['y'] - a['y'])
        allowed = max(a['v'] or 0, b['v'] or 0) * max(dD, 0) + 1.5
        if dD >= 0 and step > allowed and step > 2.5:
            jumps.append(dict(D=round(b['D'], 2), m=round(step, 1), allowed=round(allowed, 1), pit=b['pit']))
        if dD > 0 and a['s'] is not None and b['s'] is not None and b['s'] < a['s'] - 1e-3:
            backs += 1
            worst_back = min(worst_back, b['s'] - a['s'])
        if a['site'] != b['site'] or a['pitCam'] != b['pitCam']:
            cuts += 1
            sites.append(dict(D=round(b['D'], 2), site=b['site'], pitCam=b['pitCam']))
    out.update(jumps=len(jumps), jump_list=jumps[:12], backward_steps=backs, worst_backward_m=round(worst_back, 3), camera_cuts=cuts, cut_list=sites[:20])
    # PIT flag vs picture: when the tower's PIT flag flips, where is the car?
    flips = []
    for a, b in zip(rows, rows[1:]):
        if a['inPit'] != b['inPit'] and b['inPit'] is not None and a['inPit'] is not None:
            flips.append(dict(D=round(b['D'], 2), inPit=b['inPit'], pit_phase=b['pit'], off=b['off'], x=b['x'], y=b['y']))
    out['pit_flag_flips'] = flips
    phases = []
    for r in rows:
        if not phases or phases[-1]['phase'] != r['pit']:
            phases.append(dict(phase=r['pit'], D=round(r['D'], 2)))
    out['phases'] = phases[:30]
    # parked: no motion of the mesh while in the box
    park = [r for r in rows if r['pit'] == 'stopped']
    if park:
        xs = [r['mx'] for r in park if r['mx'] is not None]
        zs = [r['mz'] for r in park if r['mz'] is not None]
        out['parked_frames'] = len(park)
        out['parked_drift_m'] = round(math.hypot(max(xs) - min(xs), max(zs) - min(zs)), 3) if xs else None
    return out


async def wait_scene(c):
    e = 'window.__rhxBroadcast'
    await c.eval(f"(async()=>{{for(let i=0;i<240&&!({e}?.info?.ok&&{e}?.buf);i++)await new Promise(r=>setTimeout(r,500));return 1}})()", timeout=150)
    await c.eval(f"(async()=>{{for(let i=0;i<90;i++){{const v={e}.venueState;if(v&&v.status!=='loading')return v;await new Promise(r=>setTimeout(r,500))}}return {e}.venueState}})()", timeout=60)


async def settle(c, secs=2.5):
    await c.eval(f"new Promise(r=>setTimeout(()=>r(1),{int(secs * 1000)}))", timeout=secs + 10)


async def run(a):
    out = Path('outputs/pit') / a.tag
    out.mkdir(parents=True, exist_ok=True)
    c = CDP(1920, 1080, port=a.port)
    await c.connect()
    rep = dict(tag=a.tag, base=a.base, file=a.file, driver=a.driver, runs=[])
    e = 'window.__rhxBroadcast'
    try:
        if a.live:
            api(a.base, '/api/live/open', {'folder': 'tmp', 'name': a.live, 'mode': 'follow', 'speed': 1})
        else:
            api(a.base, '/api/live/open', {'folder': 'live', 'name': a.file, 'mode': 'replay', 'speed': 1})
            t_first = float(a.watch.split(':')[0]) if a.watch else float((a.stills or '0').split(',')[0])
            api(a.base, '/api/live/control', {'seek': t_first, 'paused': True})
        url = f'{a.base}/hype/live'
        await c.goto(url)
        await c.eval(f"localStorage.setItem('rhx-live-view','3d');localStorage.setItem('rhx-b3d-camera','{a.cams.split(',')[0]}');localStorage.setItem('rhx-b3d-source','estimated');true")
        await c.goto(url)
        await c.eval(HELP + PROBE + 'true')
        await wait_scene(c)
        await c.eval(f"__driver('{a.driver}');true")
        await settle(c, 3)
        rep['venue'] = await c.eval(f"{e}.venueState")
        if a.fs:      # fullscreen broadcast (headless: the fixed full-viewport fallback layout)
            await c.eval("(()=>{const b=[...document.querySelectorAll('button')].find(b=>/Fullscreen broadcast/.test(b.textContent));b&&b.click();return !!b})()")
            await settle(c, 2.5)
        cams = {'pod': 'TV Pod', 'broadcast': 'Broadcast', 'cockpit': 'Cockpit'}

        async def watch(t0, t1, cam, name, seek_first=False):
            await c.eval(f"__cam('{cams[cam]}');true")
            api(a.base, '/api/live/control', {'seek': t0, 'paused': True})
            await settle(c, 3)
            await c.eval("window.__pitProbe.rows=[];window.__pitProbe.on=true;true")
            if seek_first:
                await settle(c, 2)
            api(a.base, '/api/live/control', {'paused': False, 'speed': 1})
            n = await c.record(t1 - t0 + 1.5, out / f'frames_{name}')
            api(a.base, '/api/live/control', {'paused': True})
            rows = await c.eval("(()=>{window.__pitProbe.on=false;return window.__pitProbe.rows})()", timeout=60)
            (out / f'probe_{name}.json').write_text(json.dumps(rows))
            res = analyse(rows, name)
            res['clip_frames'] = n
            rep['runs'].append(res)
            mp4 = out / f'{name}.mp4'
            subprocess.run(['ffmpeg', '-y', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', str(out / f'frames_{name}' / 'frames.txt'),
                            '-vf', 'scale=1280:-2,format=yuv420p', '-r', '30', '-c:v', 'libx264', '-crf', '23', str(mp4)], check=False)
            print(json.dumps({k: v for k, v in res.items() if k not in ('jump_list', 'cut_list', 'phases')}))

        if a.live:      # growing file (scripts/dev/fake_live.py): no seeks, the engine's follow clock drives the picture
            cam = a.cams.split(',')[0]
            await c.eval(f"__cam('{cams[cam]}');true")
            await c.eval("window.__pitProbe.rows=[];window.__pitProbe.on=true;true")
            n = await c.record(a.live_secs, out / 'frames_live')
            rows = await c.eval("(()=>{window.__pitProbe.on=false;return window.__pitProbe.rows})()", timeout=60)
            (out / 'probe_live.json').write_text(json.dumps(rows))
            res = analyse(rows, 'live')
            res['clip_frames'] = n
            rep['runs'].append(res)
            subprocess.run(['ffmpeg', '-y', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', str(out / 'frames_live' / 'frames.txt'),
                            '-vf', 'scale=1280:-2,format=yuv420p', '-r', '30', '-c:v', 'libx264', '-crf', '23', str(out / 'live.mp4')], check=False)
            print(json.dumps({k: v for k, v in res.items() if k not in ('jump_list', 'cut_list', 'phases')}))
        for cam in ([] if a.live else a.cams.split(',')):
            if a.watch:
                t0, t1 = map(float, a.watch.split(':'))
                await watch(t0, t1, cam, f'watch_{cam}')
            if a.seek:
                t0, t1 = map(float, a.seek.split(':'))
                await watch(t0, t1, cam, f'seek_{cam}', seek_first=True)
            for t in [float(x) for x in (a.stills or '').split(',') if x]:
                await c.eval(f"__cam('{cams[cam]}');true")
                api(a.base, '/api/live/control', {'seek': t, 'paused': True})
                await settle(c, 3.5)
                await c.shot(str(out / f'still_{cam}_{t:.0f}.png'))
        rep['hud'] = await c.eval("document.querySelector('.rhx-b3d-card')?.innerText||null")
    finally:
        (out / 'report.json').write_text(json.dumps(rep, indent=1))
        c.close()
    print('wrote', out)


if __name__ == '__main__':
    ap = argparse.ArgumentParser()
    ap.add_argument('--base', default='http://127.0.0.1:8004')
    ap.add_argument('--file', default='live_2026-11-27_180249.txt')
    ap.add_argument('--driver', default='NOR')
    ap.add_argument('--tag', default='check')
    ap.add_argument('--watch', default='')
    ap.add_argument('--seek', default='')
    ap.add_argument('--stills', default='')
    ap.add_argument('--cams', default='pod')
    ap.add_argument('--port', type=int, default=9341)
    ap.add_argument('--fs', action='store_true', help='fullscreen broadcast layout')
    ap.add_argument('--live', default='', help='growing file in tmp/ (follow mode), e.g. pittest_fake_live.txt')
    ap.add_argument('--live-secs', type=float, default=90)
    asyncio.run(run(ap.parse_args()))
