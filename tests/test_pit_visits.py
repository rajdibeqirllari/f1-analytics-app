"""Pit visits from the timing feed (services/scene3d.py Timeline.pit_visits / pit_payload): what the browser's pit-lane
reconstruction (frontend/src/hype/broadcast/pit.ts) is driven by. Run: .venv\\Scripts\\python.exe -m unittest tests.test_pit_visits"""
import unittest
from pathlib import Path

from services import live_timing as lt
from services import scene3d as sc

FP2 = Path(__file__).resolve().parents[1] / 'outputs' / 'live' / 'live_2026-11-27_180249.txt'


def seg(si, gi, status):
    return {'Sectors': {str(si): {'Segments': {str(gi): {'Status': status}}}}}


class Feed:
    """Builds TimingData events for one car ('7') on a 3x3-segment lap."""

    def __init__(self):
        self.ev = [(0.0, 'DriverList', {'7': {'Tla': 'TST', 'TeamName': 'Test', 'TeamColour': 'ff0000'}})]

    def line(self, ts, delta):
        self.ev.append((ts, 'TimingData', {'Lines': {'7': delta}}))

    def lap(self, t0, laps, dt=10.0, pit_in=False):
        """One lap's segment crossings from t0 (9 segments, dt apart), the line at the end (unless it ends in the pits)."""
        k = 0
        for si in range(3):
            for gi in range(3):
                if pit_in and si == 2 and gi >= 1:
                    self.line(t0 + k * dt, seg(si, gi, 2064))
                else:
                    self.line(t0 + k * dt, seg(si, gi, 2048))
                k += 1
        if not pit_in:
            self.line(t0 + 9 * dt, {'NumberOfLaps': laps})
        return t0 + 9 * dt

    def timeline(self):
        tl = sc.Timeline()
        tl.update(self.ev)
        return tl


class PitVisitTests(unittest.TestCase):
    def test_visit_with_pit_lane_line_and_exit(self):
        f = Feed()
        f.line(0.5, {'Sectors': [{'Segments': [{'Status': 0}] * 3}, {'Segments': [{'Status': 0}] * 3}, {'Segments': [{'Status': 0}] * 3}]})
        t = f.lap(1, 1)
        t = f.lap(t + 0.1, 2, pit_in=True)          # in-lap: last two mini-sectors flagged pit
        f.line(t, {'InPit': True, 'NumberOfPitStops': 1})
        f.line(t + 4.2, {'Sectors': {'2': {'Value': '33.1'}}, 'LastLapTime': {'Value': '1:40.0'}})
        f.line(t + 300, {'InPit': False, 'PitOut': True, 'NumberOfLaps': 3})   # in-lap counted at the exit
        f.line(t + 303, seg(0, 0, 2064))
        f.lap(t + 310, 4)
        tl = f.timeline()
        v = tl.pit_visits('7')
        self.assertEqual(len(v), 1)
        self.assertAlmostEqual(v[0]['t_in'], t)
        self.assertAlmostEqual(v[0]['t_line'], t + 4.2)
        self.assertAlmostEqual(v[0]['t_out'], t + 300)
        self.assertEqual(v[0]['out_src'], 'loop')
        # the lap counted at PitOut is not a track crossing at the line
        kinds = [c[2] for c in tl.crossings['7'] if abs(c[0] - (t + 300)) < 0.01]
        self.assertEqual(kinds, ['pitline'])
        tr = sc.Track(*zip(*[(100 * __import__('math').cos(a / 50), 100 * __import__('math').sin(a / 50)) for a in range(314)]), None, source='t')
        est = sc.Estimator(tl, tr)
        self.assertFalse(any(t < ts < t + 300.5 for ts, _ in est.anchors('7')), 'no track anchors inside the visit')
        pits, cal = sc.pit_payload(tl, est)
        self.assertEqual(len(pits['7']), 1)
        self.assertTrue(pits['7'][0]['pre'] and pits['7'][0]['post'])
        self.assertLess(pits['7'][0]['pre'][-1][0], t)
        self.assertGreater(pits['7'][0]['post'][0][0], t + 300)

    def test_already_in_the_pits_and_late_exit_flags(self):
        f = Feed()
        f.line(5.0, seg(0, 0, 2064))             # first evidence: the pit-exit mini-sector (PitOut was before the data)
        f.line(5.0, seg(0, 1, 2064))
        t = f.lap(9, 1)
        f.line(t + 1, {'InPit': True})
        f.line(t + 200, {'InPit': False, 'PitOut': True})
        f.line(t + 224, seg(0, 0, 2064))          # held at the exit (red light): flagged 24 s after PitOut, same exit
        f.lap(t + 230, 3)
        v = f.timeline().pit_visits('7')
        self.assertEqual(len(v), 2, v)
        self.assertIsNone(v[0]['t_in'])
        self.assertAlmostEqual(v[0]['t_out'], 2.0)       # ~3 s before the exit mini-sector
        self.assertEqual(v[0]['out_src'], 'inferred')
        self.assertIsNone(v[0]['t_free'])                # no track running before it: in the pits since the data began
        self.assertAlmostEqual(v[1]['t_out'], t + 200)

    def test_unflagged_entry_and_flicker(self):
        f = Feed()
        t = f.lap(1, 1)
        t2 = f.lap(t + 0.1, 2)
        f.line(t2 + 3, {'InPit': True})
        f.line(t2 + 3.2, {'InPit': False})                   # noise: set and cleared right after track running
        # never flagged in (red flag); the exit shows as InPit set and cleared within 0.2 s (BOR, Qatar FP2 2026)
        f.line(t2 + 400, {'InPit': True})
        f.line(t2 + 400.2, {'InPit': False, 'PitOut': True})
        f.lap(t2 + 410, 4)
        v = f.timeline().pit_visits('7')
        self.assertEqual(len(v), 1, v)
        self.assertIsNone(v[0]['t_in'])
        self.assertAlmostEqual(v[0]['t_free'], t2)        # on track until its last crossing (the line)
        self.assertAlmostEqual(v[0]['t_out'], t2 + 400.2)

    def test_open_visit_at_the_newest_data(self):
        f = Feed()
        t = f.lap(1, 1)
        f.line(t + 2, {'InPit': True})
        v = f.timeline().pit_visits('7')
        self.assertEqual(len(v), 1)
        self.assertIsNone(v[0]['t_out'])

    @unittest.skipUnless(FP2.is_file(), 'Qatar FP2 2026 recording not present')
    def test_qatar_fp2_norris_visit(self):
        feed = lt.Feed(FP2, mode='replay')
        feed._read_new()
        tl = sc.Timeline()
        tl.update(feed.events)
        t0 = tl.first_ts
        v = [x for x in tl.pit_visits('1') if x['t_in'] and abs(x['t_in'] - t0 - 3897.7) < 1][0]
        self.assertAlmostEqual(v['t_line'] - v['t_in'], 4.3, delta=0.2)
        self.assertAlmostEqual(v['t_out'] - t0, 3932.1, delta=0.2)
        law = tl.pit_visits('30')[0]                       # LAW: in the pits when the recording starts
        self.assertIsNone(law['t_in'])
        self.assertAlmostEqual(law['t_out'] - t0, 19.1, delta=0.2)
        tr = sc.track_from_outline(sc._bundled_outline('Qatar Grand Prix'))
        pits, cal = sc.pit_payload(tl, sc.Estimator(tl, tr))
        self.assertAlmostEqual(cal['transit_min'], 24.5, delta=0.3)
        self.assertAlmostEqual(cal['line_dt'], 4.2, delta=0.2)


if __name__ == '__main__':
    unittest.main()
