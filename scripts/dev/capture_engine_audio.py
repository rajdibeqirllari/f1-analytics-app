"""Engine-audio captures of the 3D Broadcast (dev tool): what the viewer actually hears, recorded from the page.

Opens a recording on an ISOLATED engine (seeks change the engine's playback, so never point this at 8000 while the
owner uses it), switches the 3D view on, enables Engine audio, taps the engine mix inside the page's own AudioContext
(ScriptProcessor on the engine master, so radio and other page audio are not in it), records the screencast at the
same time and muxes both. Per-frame probe rows (display clock, selected car speed, the sound model's rpm/gear/load)
are written next to the clip for analysis (scripts/dev/analyse_engine_audio.py).

  python scripts/dev/capture_engine_audio.py --base http://127.0.0.1:8005 --tag before \
      --clip ver_pod:VER:pod:577:16 --clip ham_bc:HAM:broadcast:621:18
"""
from __future__ import annotations

import argparse
import asyncio
import base64
import json
import subprocess
import sys
import urllib.request
import wave
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))
from cdp import CDP  # noqa: E402

HELP = r"""
window.__driver=(code)=>{const e=window.__rhxBroadcast;const n=Object.entries(e.info.drivers).find(([k,m])=>m.code===code);if(n){e.focus=n[0];return n[0]}return null};
window.__cam=(label)=>{const b=[...document.querySelectorAll('.rhx-b3d button')].find(b=>b.textContent.trim()===label);b&&b.click();return !!b};
window.__engineBtn=()=>[...document.querySelectorAll('.rhx-b3d button')].find(b=>/Engine audio|Loading engines/.test(b.textContent));
window.__tap=(()=>{const T={on:false,L:[],R:[],rows:[],n:0};
 T.install=()=>{const es=window.__rhxBroadcast.engineSound;const ctx=es.context;if(!ctx||!es.master)return 'no context';
  if(T.node)return 'ok';const sp=ctx.createScriptProcessor(4096,2,2);es.master.connect(sp);sp.connect(ctx.destination);
  sp.onaudioprocess=(ev)=>{if(!T.on)return;T.L.push(new Float32Array(ev.inputBuffer.getChannelData(0)));T.R.push(new Float32Array(ev.inputBuffer.getChannelData(1)));
   const o=ev.outputBuffer;for(let c=0;c<o.numberOfChannels;c++)o.getChannelData(c).fill(0)};
  T.node=sp;T.rate=ctx.sampleRate;return 'ok'};
 T.start=()=>{T.L=[];T.R=[];T.rows=[];T.on=true;T.t0=performance.now()};
 T.stop=()=>{T.on=false;const n=T.L.reduce((a,b)=>a+b.length,0);const pcm=new Int16Array(n*2);let k=0;
  for(let i=0;i<T.L.length;i++){const l=T.L[i],r=T.R[i];for(let j=0;j<l.length;j++){pcm[k++]=Math.max(-32768,Math.min(32767,Math.round(l[j]*32767)));pcm[k++]=Math.max(-32768,Math.min(32767,Math.round(r[j]*32767)))}}
  T.pcm=pcm;T.peak=Math.max(...T.L.map(a=>a.reduce((m,v)=>Math.max(m,Math.abs(v)),0)),0);return {samples:n,rate:T.rate,peak:T.peak}};
 T.chunk=(i,size)=>{const u=new Uint8Array(T.pcm.buffer,i,Math.min(size,T.pcm.byteLength-i));let s='';for(let j=0;j<u.length;j+=0x8000)s+=String.fromCharCode.apply(null,u.subarray(j,j+0x8000));return btoa(s)};
 return T})();
(function(){const T=window.__tap;const e=()=>window.__rhxBroadcast;const loop=()=>{requestAnimationFrame(loop);if(!T.on)return;const b=e();if(!b)return;
 const num=b.selNum;const p=num?b.lastAll?.get(num):null;const es=b.engineSound;const v=num&&es.voices?es.voices.get(num):null;const dbg=es.debug?es.debug(num):null;
 T.rows.push({w:performance.now()-T.t0,D:b.lastD,num,mode:b.mode,v:p?.speed??null,pit:p?.pit?.phase??null,flag:p?.flag??null,
  gear:dbg?.gear??v?.gear??null,load:dbg?.load??v?.load??null,rpm:dbg?.rpm??null,src:dbg?.src??null,voices:es.voices?es.voices.size:null,
  cam:[b.camera.position.x,b.camera.position.y,b.camera.position.z]})};requestAnimationFrame(loop)})();
"""


def api(base, path, body):
    req = urllib.request.Request(base + path, data=json.dumps(body).encode(),
                                 headers={'Content-Type': 'application/json', 'Origin': base}, method='POST')
    return urllib.request.urlopen(req).read()


async def settle(c, secs):
    await c.eval(f"new Promise(r=>setTimeout(()=>r(1),{int(secs * 1000)}))", timeout=secs + 10)


async def wait_scene(c):
    e = 'window.__rhxBroadcast'
    await c.eval(f"(async()=>{{for(let i=0;i<240&&!({e}?.info?.ok&&{e}?.buf);i++)await new Promise(r=>setTimeout(r,500));return 1}})()", timeout=150)
    await c.eval(f"(async()=>{{for(let i=0;i<90;i++){{const v={e}.venueState;if(v&&v.status!=='loading')return v;await new Promise(r=>setTimeout(r,500))}}return {e}.venueState}})()", timeout=60)


async def fetch_pcm(c):
    info = await c.eval("window.__tap.stop()", timeout=60)
    size = info['samples'] * 4
    parts, step = [], 4 * 1024 * 1024
    for i in range(0, size, step):
        parts.append(base64.b64decode(await c.eval(f"window.__tap.chunk({i},{step})", timeout=60)))
    return info, b''.join(parts)


async def run(a):
    out = Path(a.out) / a.tag
    out.mkdir(parents=True, exist_ok=True)
    c = CDP(1920, 1080, port=a.port)
    await c.connect()
    report = dict(tag=a.tag, base=a.base, file=a.file, clips=[])
    cams = {'pod': 'TV Pod', 'broadcast': 'Broadcast', 'cockpit': 'Cockpit'}
    try:
        api(a.base, '/api/live/open', {'folder': 'live', 'name': a.file, 'mode': 'replay', 'speed': 1})
        api(a.base, '/api/live/control', {'seek': float(a.clip[0].split(':')[3]), 'paused': True})
        url = f'{a.base}/hype/live'
        await c.goto(url)
        await c.eval(f"localStorage.setItem('rhx-live-view','3d');localStorage.setItem('rhx-b3d-source','{a.source}');"
                     "localStorage.setItem('rhx-b3d-camera','pod');localStorage.setItem('rhx-comm-radio-mode','safe');true")
        await c.goto(url)
        await c.eval(HELP + 'true')
        await wait_scene(c)
        await settle(c, 2)
        await c.eval("window.__engineBtn().click();true")
        ok = await c.eval("(async()=>{for(let i=0;i<80;i++){const es=window.__rhxBroadcast.engineSound;if(es.enabled)return true;await new Promise(r=>setTimeout(r,250))}return false})()", timeout=40)
        if not ok:
            raise RuntimeError('Engine audio did not enable')
        await c.eval(f"(()=>{{const s=document.querySelector('input[aria-label=\"Engine volume\"]');return !!s}})()")
        print('tap', await c.eval("window.__tap.install()"))
        for spec in a.clip:
            name, code, cam, t0, dur = spec.split(':')
            t0, dur = float(t0), float(dur)
            await c.eval(f"__driver('{code}');__cam('{cams[cam]}');true")
            api(a.base, '/api/live/control', {'seek': t0, 'paused': True})
            await settle(c, 2)
            # wait until the buffer covers the new instant and the selected car is drawn (first estimated load can take a while)
            await c.eval("(async()=>{const e=window.__rhxBroadcast;for(let i=0;i<240;i++){const D=e.lastD;if(e.buf&&Number.isFinite(D)&&Math.abs(D-e.feed?.clock)<8&&e.buf.covers(D)&&e.lastAll?.get(e.selNum))return true;await new Promise(r=>setTimeout(r,250))}return false})()", timeout=90)
            await settle(c, 2)
            await c.eval("window.__tap.start();true")
            api(a.base, '/api/live/control', {'paused': False, 'speed': 1})
            await c.record(dur, out / f'frames_{name}')
            api(a.base, '/api/live/control', {'paused': True})
            info, pcm = await fetch_pcm(c)
            rows = await c.eval("window.__tap.rows", timeout=60)
            (out / f'probe_{name}.json').write_text(json.dumps(rows))
            wav = out / f'{name}.wav'
            with wave.open(str(wav), 'wb') as w:
                w.setnchannels(2); w.setsampwidth(2); w.setframerate(int(info['rate'])); w.writeframes(pcm)
            x = np.frombuffer(pcm, dtype='<i2').astype(np.float32) / 32767
            rms = float(np.sqrt(np.mean(x * x))) if len(x) else 0.0
            clip = dict(name=name, driver=code, cam=cam, t0=t0, dur=dur, samples=info['samples'], rate=info['rate'],
                        peak=round(float(info['peak']), 4), rms_dbfs=round(20 * np.log10(max(rms, 1e-9)), 1),
                        clipped=int(np.sum(np.abs(x) >= 0.999)))
            report['clips'].append(clip)
            print(json.dumps(clip))
            subprocess.run(['ffmpeg', '-y', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', str(out / f'frames_{name}' / 'frames.txt'),
                            '-i', str(wav), '-vf', 'scale=1280:-2,format=yuv420p', '-r', '30', '-c:v', 'libx264', '-crf', '23',
                            '-c:a', 'aac', '-b:a', '192k', '-shortest', str(out / f'{name}.mp4')], check=False)
    finally:
        (out / 'report.json').write_text(json.dumps(report, indent=1))
        c.close()
    print('wrote', out)


if __name__ == '__main__':
    ap = argparse.ArgumentParser()
    ap.add_argument('--base', default='http://127.0.0.1:8005')
    ap.add_argument('--file', default='live_2026-11-28_154050.txt')
    ap.add_argument('--source', default='estimated')
    ap.add_argument('--tag', default='check')
    ap.add_argument('--out', default='outputs/engine_audio')
    ap.add_argument('--port', type=int, default=9351)
    ap.add_argument('--clip', action='append', required=True, help='name:DRIVER:pod|cockpit|broadcast:seek_s:duration_s')
    asyncio.run(run(ap.parse_args()))
