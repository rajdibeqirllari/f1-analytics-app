"""Re-runs motion_probe.analyse on saved probe runs: outputs/motion/<tag>/<run>.json -> one summary table (JSON)."""
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from motion_probe import analyse  # noqa: E402

rows = {}
for f in sorted(Path('outputs/motion').glob('*/*.json')):
    if f.name.endswith(('.report.json', '.trace.json')) or f.parent.name == 'summary':
        continue
    d = json.loads(f.read_text(encoding='utf-8'))
    rep = d['report']
    sel = next((r['sel'] for r in d['rows'] if r.get('sel')), None)
    m = analyse(d['rows'], focus=sel)
    rows[f'{f.parent.name}/{f.stem}'] = dict(source=rep.get('scene_source'), frame_ms=m['frame_ms'], clock=m['clock'], field=m['field'], focus=m.get('focus'), camera=m['camera'],
                                             engine=rep.get('engine_motion_stats'))
out = Path('outputs/motion/summary.json')
out.write_text(json.dumps(rows, indent=1), encoding='utf-8')
for k, v in rows.items():
    f, c, cam = v['field'], v['clock'], v['camera']
    print(f"{k:55s} back={f['backward_frames']:4d} worst={f['worst_backward_m']:8.3f} freeze={f['freeze_frames']:4d} fts={f['freeze_then_surge']:3d} acc99={f['accel_p99_median_car']:7.1f} "
          f"clock[{c['rate_p01']:.3f},{c['rate_p99']:.3f}] yaw95={cam['yaw_jitter_p95_deg']:.3f} h95={cam['height_jitter_p95_cm']:.2f}cm frame50={v['frame_ms']['median']:.1f} p99={v['frame_ms']['p99']:.1f}")
