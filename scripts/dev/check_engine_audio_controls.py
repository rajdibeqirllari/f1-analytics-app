"""Viewer-control checks for the 3D Broadcast engine sound (dev tool). Run against an ISOLATED engine only.

enable, volume / mute, pause / resume, seek, driver change, camera changes, fullscreen, disable, switching recordings,
and live follow (a growing copy of the recording written by scripts/dev/fake_live.py). Reads the page's own audio graph
(gains, voices, the sound model's state) through window.__rhxBroadcast.engineSound; prints one JSON line per check.

  python scripts/dev/check_engine_audio_controls.py --base http://127.0.0.1:8005
"""
from __future__ import annotations

import argparse
import asyncio
import json
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from cdp import CDP  # noqa: E402
from capture_engine_audio import HELP, api, settle, wait_scene  # noqa: E402

ROOT = Path(__file__).resolve().parents[2]
STATE = r"""(()=>{const e=window.__rhxBroadcast,s=e.engineSound;const v=[...s.voices.values()];
 return {enabled:s.enabled,master:s.master?+s.master.gain.value.toFixed(3):null,bus:s.bus?+s.bus.gain.value.toFixed(3):null,ctx:s.context?.state,
  voices:v.map(x=>({num:x.num,team:x.team,view:x.view,cut:Math.round(x.chain.filter.frequency.value),out:+x.chain.out.gain.value.toFixed(3)})),
  sel:e.selNum,mode:e.mode,D:e.lastD,feed:e.feed?.clock,dbg:s.debug(e.selNum),label:document.querySelector('.rhx-engine-src')?.textContent||null,
  tele:e.lastBuf?.engineRaw?.status||null,teleReason:e.lastBuf?.engineRaw?.reason||null,
  pose:e.selNum?(e.lastAll.get(e.selNum)?.speed??null):null}})()"""


async def state(c):
    return await c.eval(STATE)


async def run(a):
    c = CDP(1600, 900, port=a.port)
    await c.connect()
    results = []

    def report(name, ok, **info):
        results.append(dict(check=name, ok=bool(ok), **info))
        print(json.dumps(results[-1]))

    fake = None
    try:
        api(a.base, '/api/live/open', {'folder': 'live', 'name': a.file, 'mode': 'replay', 'speed': 1})
        api(a.base, '/api/live/control', {'seek': 625, 'paused': True})
        url = f'{a.base}/hype/live'
        await c.goto(url)
        await c.eval("localStorage.setItem('rhx-live-view','3d');localStorage.setItem('rhx-b3d-source','estimated');localStorage.setItem('rhx-b3d-camera','pod');localStorage.setItem('rhx-engine-volume','65');true")
        await c.goto(url)
        await c.eval(HELP + 'true')
        await wait_scene(c)
        await c.eval("__driver('HAM');true")
        await settle(c, 2)
        # --- enable
        await c.eval("window.__engineBtn().click();true")
        await c.eval("(async()=>{for(let i=0;i<80;i++){if(window.__rhxBroadcast.engineSound.enabled)return 1;await new Promise(r=>setTimeout(r,250))}return 0})()", timeout=40)
        api(a.base, '/api/live/control', {'paused': False, 'speed': 1})
        await settle(c, 2.5)
        s = await state(c)
        report('enable + play', s['enabled'] and s['bus'] > 0.5 and s['master'] > 0.4 and len(s['voices']) == 1 and s['voices'][0]['view'] == 'pod',
               master=s['master'], bus=s['bus'], voices=s['voices'], label=s['label'], dbg=s['dbg'], tele=s['tele'])
        # telemetry loads in the background after the recorded session; then seek again (fresh buffer with it)
        await c.eval("(async()=>{for(let i=0;i<120;i++){const r=window.__rhxBroadcast.lastBuf?.engineRaw;if(r&&r.status==='ready')return 1;await new Promise(r=>setTimeout(r,500))}return 0})()", timeout=70)
        api(a.base, '/api/live/control', {'seek': 630})
        await c.eval("(async()=>{const e=window.__rhxBroadcast;for(let i=0;i<120;i++){if(Math.abs(e.lastD-e.feed.clock)<8&&e.buf&&e.buf.covers(e.lastD)&&e.buf.engineRaw?.status==='ready')return 1;await new Promise(r=>setTimeout(r,250))}return 0})()", timeout=40)
        await settle(c, 2.5)
        s = await state(c)
        report('real telemetry for HAM', s['dbg'] and s['dbg']['src'] == 'telemetry' and s['label'] == 'Telemetry', dbg=s['dbg'], label=s['label'],
               tele=s['tele'], pose_kmh=round((s['pose'] or 0) * 3.6))
        # --- volume / mute
        await c.eval("(()=>{const r=document.querySelector('input[aria-label=\"Engine volume\"]');const set=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set;set.call(r,'0');r.dispatchEvent(new Event('input',{bubbles:true}));return 1})()")
        await settle(c, 1.2)
        s = await state(c)
        report('volume 0 = silent', s['master'] < 0.02, master=s['master'], stored=await c.eval("localStorage.getItem('rhx-b3d-engine-volume')||localStorage.getItem('rhx-engine-volume')"))
        await c.eval("(()=>{const r=document.querySelector('input[aria-label=\"Engine volume\"]');const set=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set;set.call(r,'65');r.dispatchEvent(new Event('input',{bubbles:true}));return 1})()")
        await settle(c, 1.2)
        s = await state(c)
        report('volume back', 0.55 < s['master'] < 0.7, master=s['master'])
        # --- pause / resume
        api(a.base, '/api/live/control', {'paused': True})
        await settle(c, 1.5)
        s = await state(c)
        report('pause = quiet', s['bus'] < 0.05 and len(s['voices']) == 1, bus=s['bus'], voices=len(s['voices']))
        api(a.base, '/api/live/control', {'paused': False})
        await settle(c, 1.5)
        s = await state(c)
        report('resume', s['bus'] > 0.5, bus=s['bus'], dbg=s['dbg'])
        # --- seek: the sound jumps with the picture (rpm = telemetry at the new instant), the voice is kept
        api(a.base, '/api/live/control', {'seek': 1222})        # HAM in the pit lane (limiter) per car_data
        await c.eval("(async()=>{const e=window.__rhxBroadcast;for(let i=0;i<120;i++){if(Math.abs(e.lastD-e.feed.clock)<8&&e.buf&&e.buf.covers(e.lastD))return 1;await new Promise(r=>setTimeout(r,250))}return 0})()", timeout=40)
        await settle(c, 1.5)
        s = await state(c)
        report('seek follows picture', s['dbg'] is not None and abs((s['D'] or 0) - (s['feed'] or 0)) < 8, D=s['D'], feed=s['feed'], dbg=s['dbg'], pose_kmh=round((s['pose'] or 0) * 3.6))
        # --- driver change (Ferrari -> Red Bull)
        await c.eval("__driver('VER');true")
        api(a.base, '/api/live/control', {'seek': 600})
        await settle(c, 3)
        s = await state(c)
        report('driver change', len(s['voices']) == 1 and s['voices'][0]['team'] == 'redbull', voices=s['voices'], dbg=s['dbg'])
        # --- camera changes
        await c.eval("__cam('Cockpit');true")
        await settle(c, 1.2)
        s = await state(c)
        report('cockpit = muffled', s['voices'] and s['voices'][0]['view'] == 'cockpit' and s['voices'][0]['cut'] < 5000, voices=s['voices'])
        await c.eval("__cam('Broadcast');true")
        await settle(c, 2.5)
        s = await state(c)
        report('broadcast = trackside voices', all(v['view'] == 'trackside' for v in s['voices']) and len(s['voices']) <= 3,
               voices=s['voices'])
        await c.eval("__cam('TV Pod');true")
        await settle(c, 1.2)
        s = await state(c)
        report('back to pod', len(s['voices']) == 1 and s['voices'][0]['view'] == 'pod' and s['voices'][0]['cut'] > 10000, voices=s['voices'])
        # --- fullscreen (headless: fixed full-viewport fallback) keeps the same engine and sound
        await c.eval("(()=>{const b=[...document.querySelectorAll('button')].find(b=>/Fullscreen broadcast/.test(b.textContent));b&&b.click();return !!b})()")
        await settle(c, 2)
        s = await state(c)
        fs = await c.eval("!!document.querySelector('.rhx-b3d.is-fs, .rhx-b3d[data-fs], .rhx-b3d-fs')||!!document.fullscreenElement")
        report('fullscreen keeps sound', s['bus'] > 0.5 and len(s['voices']) == 1, fullscreen_layout=fs, bus=s['bus'])
        await c.key('Escape')
        await settle(c, 1)
        # --- disable
        await c.eval("window.__engineBtn().click();true")
        await settle(c, 1)
        s = await state(c)
        # (with no voices left Chrome stops processing the bus, so its gain value can freeze mid-fade: nothing plays)
        report('disable', not s['enabled'] and len(s['voices']) == 0, bus=s['bus'], voices=len(s['voices']))
        await c.eval("window.__engineBtn().click();true")
        await settle(c, 2)
        # --- switching recordings (FP2, then back)
        api(a.base, '/api/live/open', {'folder': 'live', 'name': a.other, 'mode': 'replay', 'speed': 1})
        api(a.base, '/api/live/control', {'seek': 2000, 'paused': False})
        await settle(c, 3)
        await wait_scene(c)
        await c.eval("__driver('LEC');true")
        await settle(c, 4)
        s = await state(c)
        report('other recording', s['enabled'] and s['tele'] is not None, file=a.other, voices=s['voices'], dbg=s['dbg'], tele=s['tele'], reason=s['teleReason'])
        api(a.base, '/api/live/control', {'paused': True})
        # --- live follow: a growing copy; sound follows the delayed picture, modelled (no live telemetry)
        if a.live:
            out = ROOT / 'tmp' / 'audiotest_fake_live.txt'
            fake = subprocess.Popen([sys.executable, str(ROOT / 'scripts/dev/fake_live.py'), '--src', f'outputs/live/{a.file}', '--out', str(out),
                                     '--start', '700', '--secs', '70'], cwd=ROOT)
            await settle(c, 4)
            api(a.base, '/api/live/open', {'folder': 'tmp', 'name': out.name, 'mode': 'follow', 'speed': 1})
            await settle(c, 3)
            await wait_scene(c)
            await c.eval("__driver('HAM');__cam('TV Pod');true")
            await settle(c, 8)
            rows = []
            for _ in range(10):
                rows.append(await state(c))
                await settle(c, 1)
            lag = [r['feed'] - r['D'] for r in rows if r['feed'] and r['D']]
            ok = all(r['voices'] for r in rows) and all(r['dbg'] and r['dbg']['src'] == 'model' for r in rows)
            report('live follow', ok and lag and min(lag) > 2, delay_s=[round(x, 2) for x in lag], tele=rows[-1]['tele'], reason=rows[-1]['teleReason'],
                   dbg=rows[-1]['dbg'], pose_kmh=round((rows[-1]['pose'] or 0) * 3.6))
    finally:
        if fake:
            fake.terminate()
            fake.wait(10)
            (ROOT / 'tmp' / 'audiotest_fake_live.txt').unlink(missing_ok=True)
        c.close()
        Path(a.out).parent.mkdir(parents=True, exist_ok=True)
        Path(a.out).write_text(json.dumps(results, indent=1))
    print('passed', sum(r['ok'] for r in results), 'of', len(results))


if __name__ == '__main__':
    ap = argparse.ArgumentParser()
    ap.add_argument('--base', default='http://127.0.0.1:8005')
    ap.add_argument('--file', default='live_2026-11-28_154050.txt')
    ap.add_argument('--other', default='live_2026-11-27_180249.txt')
    ap.add_argument('--live', action='store_true')
    ap.add_argument('--port', type=int, default=9352)
    ap.add_argument('--out', default='outputs/engine_audio/controls.json')
    asyncio.run(run(ap.parse_args()))
