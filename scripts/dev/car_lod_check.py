"""Counts cars drawn with the simple model (LOD1, no livery decals) while they are big on screen.
Replay 2025 Qatar race, Broadcast camera following --driver, playing 1x for --secs.
  .venv\\Scripts\\python.exe scripts\\dev\\car_lod_check.py --base http://localhost:8003
"""
import argparse
import asyncio
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from cdp import CDP  # noqa: E402
from capture_fullscreen import HELP  # noqa: E402

PROBE = r"""(()=>{const e=__rhxBroadcast;const R=window.__lod={frames:0,big:0,bigSimple:0,oldWouldSimplify:0,maxPixels:0,fovs:[],samples:[]};
 const tick=()=>{if(!R.on)return;requestAnimationFrame(tick);R.frames++;const cam=e.camera,H=e.renderer.domElement.clientHeight;R.fovs.push(cam.fov);
  for(const [n,c] of e.cars){if(!c.group.visible||!c.lod||!c.lod[0])continue;const p=c.group.position.clone().project(cam);if(Math.abs(p.x)>1||Math.abs(p.y)>1||p.z>1)continue;
   // Project the car's approximate envelope, including yaw and camera perspective.
   let left=Infinity,right=-Infinity,top=Infinity,bottom=-Infinity;
   for(const x of [-2.7,2.8])for(const y of [0,1])for(const z of [-.95,.95]){
    const q=p.clone().set(x,y,z).applyMatrix4(c.group.matrixWorld).project(cam);
    left=Math.min(left,q.x);right=Math.max(right,q.x);top=Math.min(top,q.y);bottom=Math.max(bottom,q.y);
   }
   const px=Math.max((right-left)*H*cam.aspect,(bottom-top)*H)/2;
   R.maxPixels=Math.max(R.maxPixels,px);
   if(px>60){R.big++;if(!c.lod[0].visible){R.bigSimple++;if(R.samples.length<15)R.samples.push({n,px:Math.round(px),d:Math.round(c.group.position.distanceTo(cam.position)),fov:+cam.fov.toFixed(1),H,sel:e.selNum,mode:e.mode})}
    if(c.group.position.distanceTo(cam.position)>=70)R.oldWouldSimplify++;
   }}};R.on=true;requestAnimationFrame(tick);return true})()"""


async def run(a):
    c = CDP(1920, 1080, port=9344)
    await c.connect()
    try:
        url = f'{a.base}/hype/replay?year=2025&event=Qatar+Grand+Prix&session=R'
        await c.goto(url)
        await c.eval("localStorage.setItem('rhx-replay-view','3d');localStorage.setItem('rhx-b3d-camera','broadcast');localStorage.setItem('rhx-b3d-preview-models','1');true")
        await c.goto(url)
        await c.eval(HELP + 'true')
        await c.eval("(async()=>{for(let i=0;i<60&&!__btn('load replay');i++)await new Promise(r=>setTimeout(r,250));__btn('load replay')?.click();return 1})()")
        await c.eval("(async()=>{for(let i=0;i<300&&!(window.__rhxBroadcast?.venue&&window.__rhxBroadcast.cars.size);i++)await new Promise(r=>setTimeout(r,1000));return 1})()", timeout=330)
        await c.eval(f"__driver('{a.driver}');__cam('Broadcast');__seek({a.t});true")
        await asyncio.sleep(8)
        await c.eval(PROBE)
        await c.eval("__btn('^Play$')?.click();true")
        await asyncio.sleep(a.secs)
        r = await c.eval("(()=>{const R=window.__lod;R.on=false;const {fovs,...counts}=R;return counts})()")
        print(json.dumps(r))
        if not r['oldWouldSimplify'] or r['bigSimple']:
            raise SystemExit('LOD check failed or did not exercise a zoomed car beyond the old cutoff')
    finally:
        c.close()


if __name__ == '__main__':
    ap = argparse.ArgumentParser()
    ap.add_argument('--base', default='http://localhost:8003')
    ap.add_argument('--driver', default='GAS')
    ap.add_argument('--t', type=float, default=900)
    ap.add_argument('--secs', type=float, default=30)
    asyncio.run(run(ap.parse_args()))
