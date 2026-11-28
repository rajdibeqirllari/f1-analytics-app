"""Top-down debug of the Lusail pit entry / exit in the running 3D Broadcast (temporary diagnostic).

  .venv\\Scripts\\python.exe scripts\\dev\\pit_wall_debug.py --base http://127.0.0.1:8004 --tag before --driver NOR --t0 3878 --t1 3950

Opens the FP2 recording (replay, Estimated), rides with --driver, plays t0..t1 at 1x and records the drawn car pose
every frame. Dumps from the page, all in the scene's track plane (x east, y north, metres):
  * rendered wall / boards / fence meshes (venue GLB objects wall*, boards*, fence*): their bottom edge polylines,
  * fence posts (instanced), track edges (manifest centre + edges), pit-lane path and its 3.4 m fast-lane edges,
  * the car's drawn poses (x, y, heading) and its 5.6 x 2.0 m footprint.
Writes outputs/pit_debug/<tag>/{scene.json, entry.png, exit.png, report.json}; report = footprint corners/edges that
cross a wall or fence segment (including the swept quad between consecutive frames).
"""
import argparse
import asyncio
import json
import math
import sys
import urllib.request
from pathlib import Path

sys.stdout.reconfigure(encoding='utf-8')
sys.path.insert(0, str(Path(__file__).resolve().parent))
from cdp import CDP  # noqa: E402
from capture_fullscreen import HELP  # noqa: E402

DUMP = r"""
(()=>{const e=window.__rhxBroadcast,v=e.venue;const segs={};
 v.root.updateMatrixWorld(true);
 v.root.traverse(o=>{const m=o;if(!m.isMesh||m.isInstancedMesh)return;const k=(o.name.match(/^(wall|boards|fence)/)||[''])[0];if(!k)return;
  const p=m.geometry.attributes.position;const pts=[];const w=new (e.camera.position.constructor)();
  for(let i=0;i<p.count;i++){w.fromBufferAttribute(p,i).applyMatrix4(m.matrixWorld);pts.push([+w.x.toFixed(3),+(-w.z).toFixed(3),+w.y.toFixed(3)])}
  (segs[k]=segs[k]||[]).push({name:o.name,pts})});
 const posts=[];v.root.traverse(o=>{if(o.isInstancedMesh&&/fence_posts/.test(o.name)){const M=new (e.camera.matrix.constructor)();const w=new (e.camera.position.constructor)();
  for(let i=0;i<o.count;i++){o.getMatrixAt(i,M);w.setFromMatrixPosition(M).applyMatrix4(o.matrixWorld);posts.push([+w.x.toFixed(2),+(-w.z).toFixed(2)])}}});
 const m=v.manifest;const st=[];for(let i=0;i<v.n;i++){const j=(i+1)%v.n,k=(i-1+v.n)%v.n;const tx=v.cx[j]-v.cx[k],ty=v.cy[j]-v.cy[k],l=Math.hypot(tx,ty);const nx=-ty/l,ny=tx/l;
  const c=v.toScene(v.cx[i],v.cy[i]);const L=v.toScene(v.cx[i]+nx*m.edges.left[i],v.cy[i]+ny*m.edges.left[i]);const R=v.toScene(v.cx[i]-nx*m.edges.right[i],v.cy[i]-ny*m.edges.right[i]);st.push([c.x,c.y,L.x,L.y,R.x,R.y])}
 const lane=e.pitLane;const pit=[];if(lane)for(let a=0;a<lane.n;a+=1){const q=lane.at(a);pit.push([q.x,q.y,q.tx,q.ty])}
 return {segs,posts,stations:st,pit,loops:lane?{aIn:lane.aIn,aOut:lane.aOut,aDiv:lane.aDiv,aMerge:lane.aMerge,work:lane.work}:null}})()
"""
PROBE = r"""
window.__poseRows=[];window.__poseOn=false;
(function loop(){requestAnimationFrame(loop);if(!window.__poseOn)return;const e=window.__rhxBroadcast;if(!e)return;const n=e.selNum;const p=n?e.lastAll.get(n):null;const car=n?e.cars.get(n):null;
 if(p&&car)window.__poseRows.push({D:e.lastD,x:p.x,y:p.y,h:p.h,s:p.s,phase:p.pit?.phase||null,off:p.offTrack,mx:car.group.position.x,my:-car.group.position.z,mh:car.group.rotation.y})})();
"""


def api(base, path, body):
    req = urllib.request.Request(base + path, data=json.dumps(body).encode(), headers={'Content-Type': 'application/json', 'Origin': base}, method='POST')
    return urllib.request.urlopen(req).read()


CAR_L, CAR_W = 5.6, 2.0          # 2026 car footprint (wing tips to rear wheels / over the wheels), metres


def footprint(x, y, h, front=3.3, rear=2.3, half=1.0):
    """Corners of the car's footprint around its pose (origin a little ahead of mid-car, as the model's)."""
    c, s = math.cos(h), math.sin(h)
    pts = [(front, half), (front, -half), (-rear, -half), (-rear, half)]
    return [(x + c * a - s * b, y + s * a + c * b) for a, b in pts]


def seg_x(p, q, a, b):
    def o(u, v, w):
        return (v[0] - u[0]) * (w[1] - u[1]) - (v[1] - u[1]) * (w[0] - u[0])
    d1, d2, d3, d4 = o(a, b, p), o(a, b, q), o(p, q, a), o(p, q, b)
    return (d1 * d2 < 0) and (d3 * d4 < 0)


def wall_lines(scene):
    """Bottom-edge polylines of every wall / fence mesh (vertex pairs: bottom, top along the strip)."""
    out = []
    for kind in ('wall', 'fence'):
        for m in scene['segs'].get(kind, []):
            pts = m['pts']
            bottom = pts[0::2]
            out += [(kind, m['name'], (bottom[i][0], bottom[i][1]), (bottom[i + 1][0], bottom[i + 1][1])) for i in range(len(bottom) - 1)]
    return out


def crossings(rows, lines, region=None):
    hits = []
    prev = None
    for r in rows:
        fp = footprint(r['mx'], r['my'], r['mh'])
        edges = [(fp[i], fp[(i + 1) % 4]) for i in range(4)]
        if prev is not None:                                  # swept between frames: corner trails
            edges += [(prev[i], fp[i]) for i in range(4)]
        cx, cy = r['mx'], r['my']
        for kind, name, a, b in lines:
            if (a[0] - cx) ** 2 + (a[1] - cy) ** 2 > 400 and (b[0] - cx) ** 2 + (b[1] - cy) ** 2 > 400:
                continue
            if any(seg_x(p, q, a, b) for p, q in edges):
                hits.append(dict(D=r['D'], phase=r['phase'], kind=kind, mesh=name, x=round(cx, 1), y=round(cy, 1)))
                break
        prev = fp
    return hits


def plot(scene, rows, center, radius, path, title):
    import matplotlib
    matplotlib.use('Agg')
    import matplotlib.pyplot as plt
    fig, ax = plt.subplots(figsize=(11, 11))
    cx, cy = center
    near = lambda x, y: abs(x - cx) < radius and abs(y - cy) < radius
    st = scene['stations']
    for k, col in ((2, '#444'), (4, '#444')):
        xs = [s[k] for s in st if near(s[k], s[k + 1])]
        ys = [s[k + 1] for s in st if near(s[k], s[k + 1])]
        ax.plot(xs, ys, '.', ms=1.5, color=col)
    pit = scene['pit']
    w = scene['loops']['work'] if scene['loops'] else -5.2
    for off, col in ((3.4, '#2a7'), (-3.4, '#2a7'), (w - 1.9, '#8ac'), (w + 1.9, '#8ac')):
        xs, ys = [], []
        for x, y, tx, ty in pit:
            px, py = x - ty * off, y + tx * off
            if near(px, py):
                xs.append(px); ys.append(py)
        ax.plot(xs, ys, '-', lw=0.8, color=col)
    for kind, col, lw in (('wall', '#c00', 2.2), ('fence', '#f80', 0.8), ('boards', '#909', 0.6)):
        for m in scene['segs'].get(kind, []):
            b = m['pts'][0::2]
            xs = [p[0] for p in b]; ys = [p[1] for p in b]
            seg_x_, seg_y_ = [], []
            for x, y in zip(xs, ys):
                if near(x, y):
                    seg_x_.append(x); seg_y_.append(y)
                elif seg_x_:
                    ax.plot(seg_x_, seg_y_, '-', lw=lw, color=col); seg_x_, seg_y_ = [], []
            if seg_x_:
                ax.plot(seg_x_, seg_y_, '-', lw=lw, color=col)
    px = [p[0] for p in scene['posts'] if near(*p)]; py = [p[1] for p in scene['posts'] if near(*p)]
    ax.plot(px, py, 's', ms=2, color='#555')
    rr = [r for r in rows if near(r['mx'], r['my'])]
    ax.plot([r['mx'] for r in rr], [r['my'] for r in rr], '-', lw=1.0, color='#06f')
    for r in rr[::6]:
        fp = footprint(r['mx'], r['my'], r['mh'])
        ax.fill([p[0] for p in fp], [p[1] for p in fp], color='#06f', alpha=0.12, lw=0)
    ax.set_xlim(cx - radius, cx + radius); ax.set_ylim(cy - radius, cy + radius); ax.set_aspect('equal')
    ax.set_title(title + '  (red: wall, orange: fence, grey: track edges, green: pit fast lane, blue: car footprint)')
    fig.savefig(path, dpi=110, bbox_inches='tight'); plt.close(fig)


async def run(a):
    out = Path('outputs/pit_debug') / a.tag
    out.mkdir(parents=True, exist_ok=True)
    c = CDP(1600, 900, port=a.port)
    await c.connect()
    try:
        api(a.base, '/api/live/open', {'folder': 'live', 'name': a.file, 'mode': 'replay', 'speed': 1})
        api(a.base, '/api/live/control', {'seek': a.t0, 'paused': True})
        url = f'{a.base}/hype/live'
        await c.goto(url)
        await c.eval("localStorage.setItem('rhx-live-view','3d');localStorage.setItem('rhx-b3d-camera','cockpit');localStorage.setItem('rhx-b3d-source','estimated');true")
        await c.goto(url)
        await c.eval(HELP + PROBE + 'true')
        e = 'window.__rhxBroadcast'
        await c.eval(f"(async()=>{{for(let i=0;i<240&&!({e}?.info?.ok&&{e}?.buf&&{e}?.venue&&{e}?.pitLane);i++)await new Promise(r=>setTimeout(r,500));return 1}})()", timeout=150)
        await c.eval(f"__driver('{a.driver}');true")
        await c.eval("new Promise(r=>setTimeout(()=>r(1),3000))")
        scene = await c.eval(DUMP, timeout=120)
        await c.eval("window.__poseRows=[];window.__poseOn=true;true")
        api(a.base, '/api/live/control', {'paused': False, 'speed': 1})
        await c.eval(f"new Promise(r=>setTimeout(()=>r(1),{int((a.t1 - a.t0 + 1) * 1000)}))", timeout=a.t1 - a.t0 + 30)
        api(a.base, '/api/live/control', {'paused': True})
        rows = await c.eval("(()=>{window.__poseOn=false;return window.__poseRows})()", timeout=60)
    finally:
        c.close()
    (out / 'scene.json').write_text(json.dumps(dict(scene=scene, rows=rows)))
    lines = wall_lines(scene)
    hits = crossings(rows, lines)
    pit = scene['pit']
    lp = scene['loops']
    entry = pit[max(0, int(lp['aDiv']) + 30)][:2]
    exitp = pit[min(len(pit) - 1, int(lp['aMerge']) - 30)][:2]
    plot(scene, rows, entry, 90, out / 'entry.png', f'{a.tag}: pit entry')
    plot(scene, rows, exitp, 90, out / 'exit.png', f'{a.tag}: pit exit')
    rep = dict(frames=len(rows), wall_hits=len(hits), first_hits=hits[:15], by_mesh=sorted({h['mesh'] for h in hits}))
    (out / 'report.json').write_text(json.dumps(rep, indent=1))
    print(json.dumps({k: v for k, v in rep.items() if k != 'first_hits'}), 'first:', hits[:3])


if __name__ == '__main__':
    ap = argparse.ArgumentParser()
    ap.add_argument('--base', default='http://127.0.0.1:8004')
    ap.add_argument('--file', default='live_2026-11-27_180249.txt')
    ap.add_argument('--driver', default='NOR')
    ap.add_argument('--tag', default='before')
    ap.add_argument('--t0', type=float, default=3878)
    ap.add_argument('--t1', type=float, default=3950)
    ap.add_argument('--port', type=int, default=9343)
    asyncio.run(run(ap.parse_args()))
