"""Right-hand barriers along Lusail's pit straight: the pit wall (separator between the circuit and the pit lane) and
the outer wall, with openings where the pit lane leaves and rejoins the circuit.

Why (Qatar FP2 2026, onboard): the builder used to put the right-hand wall at `pit centre + 5.6 m` wherever the OSM pit
path was near. The pit path starts and ends on the circuit's centreline, so at the entry and exit that rule bent the
concrete, fence and posts across the road, and pitting cars drove through it. Now:
  * pit wall: only where the pit lane is really beside the circuit (MIN_ROOM), WALL_OFFSET from the lane where the gap is
    wide, else in the middle of the gap, always outside the asphalt and clear of a car on the lane; tips at both mouths,
    the entry tip set back ENTRY_SETBACK;
  * outer wall: the normal run-off wall, moved out round the outside of the pit roads (beyond the working lane), left
    out along the pit building (the building is the barrier there).
Pure numpy (no bpy): used by build_lusail_blend.py; the manifest gets the resulting polylines (`walls`) and the pit-wall
tips, which the browser's pit route and the regression test use.
"""
import numpy as np

FAST_HALF = 3.4          # pit fast lane half width (build_pit)
WORK_OUT = 5.2 + 1.9     # working lane's outer edge from the fast lane centre (build_pit)
WALL_OFFSET = 5.6        # pit wall from the fast lane centre (towards the circuit), where there is room
MIN_ROOM = 1.75          # pit wall only where the fast lane centre is this far beyond the asphalt edge (car half
                         # width 1.0 + 0.6 m + 0.15 m): the straight is 16-17 m wide and the OSM asphalt even takes in the
                         # exit blend lane, so near the exit the gap to the 3.4 m lane edge is < 1 m or negative
CAR_CLEAR = 1.6          # pit wall at least this far from the fast lane centre ...
EDGE_OUT = 0.1           # ... and at least this far outside the asphalt edge
HOLE_MAX = 30            # stations (~120 m): longest separator hole that is closed
ENTRY_SETBACK = 60.0     # m: the separator's entry tip stands this far past the first point where it would fit, so cars
                         # turn in on open ground (the OSM pit way leaves the centreline almost at a right angle)
OUTER_CLEAR = 1.0        # outer wall beyond the working lane's outer edge
MIN_RUN = 6              # stations: shorter wall pieces are dropped


def _runs(mask):
    idx = np.flatnonzero(mask)
    if not len(idx):
        return []
    cuts = np.flatnonzero(np.diff(idx) > 1) + 1
    return [(int(r[0]), int(r[-1]) + 1) for r in np.split(idx, cuts)]


def _clean(mask, n_min=MIN_RUN):
    """Drop runs shorter than n_min and fill holes shorter than n_min (wrap-aware for the closed lap)."""
    m = mask.copy()
    for a, b in _runs(~m):
        if b - a < n_min and a > 0 and b < len(m):
            m[a:b] = True
    for a, b in _runs(m):
        if b - a < n_min:
            m[a:b] = False
    return m


def right_side(base_lat, pitlat, er, in_building, step=4.0):
    """base_lat: the normal right wall lateral per station (negative = right of the centreline), already smoothed;
    pitlat: pit fast-lane centre lateral (NaN away from the pit lane); er: right asphalt half width; in_building: bool
    per station (pit building alongside). Returns (outer_lat, outer_mask, pit_lat, pit_mask)."""
    has = ~np.isnan(pitlat)
    pl = np.where(has, pitlat, 0.0)
    # pit wall between the asphalt edge (-er) and the fast lane's left edge (pl + FAST_HALF)
    lane_edge = pl + FAST_HALF
    pit_lat = np.clip(np.minimum(pl + WALL_OFFSET, (-er + lane_edge) / 2), pl + CAR_CLEAR, -er - EDGE_OUT)
    pit_mask = _clean(has & ((-er) - pl >= MIN_ROOM))
    # the OSM pit way kinks ~3 m towards the circuit near 5,100 m (data noise): a real separator has no hole there, so a
    # short hole between two separator pieces is closed with the wall just outside the asphalt edge
    for a, b in _runs(~pit_mask):
        if 0 < a and b < len(pit_mask) and b - a <= HOLE_MAX and has[a:b].all():
            pit_mask[a:b] = True
            pit_lat[a:b] = -er[a:b] - EDGE_OUT
    rr = runs(pit_mask)
    if rr:                                             # main separator: set its entry tip back
        a, b = max(rr, key=lambda r: r[1] - r[0])
        k = int(round(ENTRY_SETBACK / step))
        for i in range(a, min(b, a + k)):
            pit_mask[i % len(pit_mask)] = False
    # outer wall: round the outside of the pit roads, none along the building
    outer_lat = np.where(has, np.minimum(base_lat, pl - WORK_OUT - OUTER_CLEAR), base_lat)
    k = 9
    outer_lat = np.convolve(np.r_[outer_lat[-k:], outer_lat, outer_lat[:k]], np.ones(k) / k, 'same')[k:-k]
    outer_lat = np.where(has, np.minimum(outer_lat, pl - WORK_OUT - OUTER_CLEAR), outer_lat)   # never over the lanes
    outer_mask = _clean(~(has & in_building))
    return outer_lat, outer_mask, pit_lat, pit_mask


def runs(mask, closed=True):
    """Index runs [a, b) of a mask; a run that wraps over the lap's end is merged when `closed`."""
    r = _runs(mask)
    if closed and len(r) > 1 and r[0][0] == 0 and r[-1][1] == len(mask):
        a0, b0 = r.pop(0)
        a1, _ = r.pop()
        r.append((a1, len(mask) + b0))
    elif closed and len(r) == 1 and r[0] == (0, len(mask)):
        return [(0, len(mask) + 1)]       # whole lap: close the loop
    return r
