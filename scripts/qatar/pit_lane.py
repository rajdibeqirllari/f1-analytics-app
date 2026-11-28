"""Lusail pit lane for the 3D Broadcast: timing loops, team boxes and parking slots (manifest key `pit_lane`).

Run (patches frontend/public/venues/lusail/manifest.json in place, no Blender needed):
  .venv\\Scripts\\python.exe scripts\\qatar\\pit_lane.py
build_lusail_blend.py calls layout() too, so a full rebuild writes the same block.

Everything is in the venue's asset frame (the manifest's centreline / `pit` frame: metres, x east, y north).

Measured / calibrated
  * pit-lane path: the manifest's `pit` polyline (OSM pit ways, in driving order).
  * timing loops, from the 2026 Qatar FP2 recording (outputs/live/live_2026-11-27_180249.txt, 116 visits):
      - every InPit is followed by the lap's sector-3 time 4.1-4.4 s later (median 4.2 s): that is the car crossing the
        control line inside the pit lane, so the pit-entry loop is 4.2 s of pit-lane driving before the line;
      - the shortest line -> PitOut times (no stop) are 20.1-20.3 s (BEA, LEC): the pit-exit loop is ~20.1 s after the line.
    At 80 km/h (22.2 m/s) that puts the loops 93 m before and 446 m after the control line along the pit path,
    i.e. at the start of the pit building and where the exit road starts to rejoin; the speed-limited zone is ~540 m.
Reconstructed / approximate (no reliable public source in the project)
  * pit-lane speed 80 km/h (usual Lusail limit; consistent with the loop spacing above, not measured independently).
  * garage bays: the OSM pit-building footprint (s = -64 .. 342 m) split into 50 equal bays (as the venue model's doors).
  * team order: 2025 constructors' championship from the pit exit end, three bays per team (one per car + a middle
    bay), Cadillac last. Teams' real garage allocation at Lusail 2026 may differ.
  * one parking slot per car in the working lane in front of its own garage, nose in the direction of travel (cars
    in practice are pushed back into the garage; the garage interiors are not modelled, so they stay at their box).
"""
from __future__ import annotations

import json
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parents[2]
MANIFEST = ROOT / 'frontend/public/venues/lusail/manifest.json'

SPEED_KMH = 80.0
ENTRY_LOOP_S = 4.2           # pit-lane seconds from the entry loop to the control line (FP2 median)
EXIT_LOOP_S = 20.1           # pit-lane seconds from the control line to the exit loop (FP2 minimum, no stop)
BUILDING = (5355.5, 342.0)   # garage footprint in lap metres (same as build_lusail_blend.build_pit_building)
BAYS = 50
FAST_HALF = 3.4              # fast lane half width (build_pit)
WORK_OFFSET = 5.2            # working lane centre, right of the fast lane centre (build_pit)
SLOT_LEN, SLOT_W = 6.2, 2.4  # painted box per car (metres)
# 2025 constructors' order (pit exit end first). Aliases match the feed's TeamName.
TEAMS = [('McLaren', ['mclaren']), ('Mercedes', ['mercedes']), ('Red Bull Racing', ['red bull racing', 'red bull']),
         ('Ferrari', ['ferrari']), ('Williams', ['williams']), ('Racing Bulls', ['racing bulls', 'rb', 'visa cash app rb']),
         ('Aston Martin', ['aston martin']), ('Haas F1 Team', ['haas f1 team', 'haas']), ('Audi', ['audi', 'kick sauber', 'sauber']),
         ('Alpine', ['alpine']), ('Cadillac', ['cadillac'])]


def _resample(x, y, z, step=1.0):
    seg = np.hypot(np.diff(x), np.diff(y))
    a = np.r_[0, np.cumsum(seg)]
    grid = np.arange(0, a[-1], step)
    return np.interp(grid, a, x), np.interp(grid, a, y), np.interp(grid, a, z), grid


def layout(cx, cy, step: float, length: float, px, py, pz, pit_tips=None) -> dict:
    """pit_tips: [[x, y], [x, y]] the pit wall's entry and exit tips (build_lusail_blend / walls.py): the browser's pit
    route finishes turning in before the entry tip and only starts merging after the exit tip."""
    cx, cy = np.asarray(cx, float), np.asarray(cy, float)
    x, y, z, arc = _resample(np.asarray(px, float), np.asarray(py, float), np.asarray(pz, float))
    tx, ty = np.gradient(x), np.gradient(y)
    tl = np.hypot(tx, ty)
    tx, ty = tx / tl, ty / tl
    # projection of each pit-path point on the centreline (lap metres, unwrapped along the path)
    idx = np.array([int(np.argmin((cx - a) ** 2 + (cy - b) ** 2)) for a, b in zip(x, y)])
    ctx, cty = np.roll(cx, -1) - np.roll(cx, 1), np.roll(cy, -1) - np.roll(cy, 1)
    ctl = np.hypot(ctx, cty)
    ctx, cty = ctx / ctl, cty / ctl
    s = idx * step + (x - cx[idx]) * ctx[idx] + (y - cy[idx]) * cty[idx]     # continuous along the station's tangent
    s_un = s.copy()
    for k in range(1, len(s_un)):
        d = s_un[k] - s_un[k - 1]
        d = (d + length / 2) % length - length / 2
        s_un[k] = s_un[k - 1] + d
    # control line: where the unwrapped projection passes a multiple of the lap length
    lap = np.ceil(s_un[0] / length) * length
    k = int(np.searchsorted(s_un, lap))
    a_line = float(arc[k])
    v = SPEED_KMH / 3.6
    a_in, a_out = a_line - ENTRY_LOOP_S * v, a_line + EXIT_LOOP_S * v

    def arc_at(lap_m):          # pit-path arc beside lap metres lap_m (on the building stretch)
        t = lap + ((lap_m + length / 2) % length - length / 2)
        return float(np.interp(t, s_un, arc))

    def pose(a, lateral):       # point on the pit path + lateral (left +), heading along the path
        a = float(np.clip(a, 0, arc[-1]))
        i = int(np.searchsorted(arc, a))
        nx, ny = -ty[min(i, len(x) - 1)], tx[min(i, len(x) - 1)]
        px, py, pz = np.interp(a, arc, x), np.interp(a, arc, y), np.interp(a, arc, z)
        return dict(arc=round(a, 2), x=round(float(px + nx * lateral), 2), y=round(float(py + ny * lateral), 2),
                    z=round(float(pz), 3), h=round(float(np.arctan2(ty[min(i, len(x) - 1)], tx[min(i, len(x) - 1)])), 4))

    s0, s1 = BUILDING[0] - length, BUILDING[1]
    bay = (s1 - s0) / BAYS
    wall = None
    if pit_tips:
        near = lambda q: float(arc[int(np.argmin((x - q[0]) ** 2 + (y - q[1]) ** 2))])
        wall = dict(entry=round(near(pit_tips[0]), 1), exit=round(near(pit_tips[1]), 1))
    boxes = []
    for k_team, (team, aliases) in enumerate(TEAMS):
        top = BAYS - 1 - 3 * k_team              # downstream bay of this team
        slots = []
        for slot, g in enumerate((top, top - 2)):
            c = s0 + (g + 0.5) * bay
            slots.append(dict(pose(arc_at(c), -WORK_OFFSET), bay=g))
        boxes.append(dict(team=team, match=aliases, slots=slots))
    return dict(
        version=1, path='pit', speed_kmh=SPEED_KMH,
        loops=dict(entry=round(a_in, 1), line=round(a_line, 1), exit=round(a_out, 1)),
        wall=wall,   # pit wall tips as arcs along `pit` (None when unknown)
        lanes=dict(fast_half=FAST_HALF, work_offset=-WORK_OFFSET, slot_len=SLOT_LEN, slot_w=SLOT_W),
        bay=round(bay, 3), boxes=boxes,
        sources=dict(
            loops='2026 Qatar FP2 timing (InPit -> pit-lane sector-3 time median 4.2 s; shortest line -> PitOut 20.1 s) at 80 km/h',
            path='OSM pit ways (manifest `pit`)',
            boxes='approximate: 50 equal bays over the OSM pit-building footprint; team order = 2025 constructors from the pit exit; '
                  'one slot per car in the working lane in front of its own garage; not an official allocation'))


def main():
    m = json.loads(MANIFEST.read_text(encoding='utf-8'))
    pl = layout(m['centre']['x'], m['centre']['y'], m['step'], m['length'], m['pit']['x'], m['pit']['y'], m['pit']['z'])
    m['pit_lane'] = pl
    prov = m.setdefault('provenance', {})
    rec = prov.setdefault('reconstructed', [])
    note = 'pit boxes / team garage order (approximate), pit-lane speed 80 km/h'
    if note not in rec:
        rec.append(note)
    MANIFEST.write_text(json.dumps(m), encoding='utf-8')
    print('loops', pl['loops'], 'bay', pl['bay'], 'first box', pl['boxes'][0]['team'], pl['boxes'][0]['slots'][0])


if __name__ == '__main__':
    main()
