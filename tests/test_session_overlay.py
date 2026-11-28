"""Session graphics data for the 3D Broadcast (scene3d.overlay_payload) and feed timestamp parsing.

Run: .venv\\Scripts\\python.exe -m unittest tests.test_session_overlay
"""
from __future__ import annotations

import unittest
from datetime import datetime, timezone
from pathlib import Path

from services import live_timing as lt
from services import scene3d as sc

FP3 = Path(__file__).resolve().parents[1] / 'outputs' / 'live' / 'live_2026-11-28_154050.txt'


def utc(h, m, s):
    return datetime(2026, 11, 28, h, m, 0, tzinfo=timezone.utc).timestamp() + s


def remaining_at(clock, t):
    """The browser's countdown rule (overlay.ts clockAt): newest clock message, minus time since its Utc while running."""
    ev = [c for c in clock if c[0] is None or c[0] <= t]       # None = state before the first message
    if not ev:
        return None
    _, at, rem, running = ev[-1]
    return max(0.0, rem - (t - at)) if running else rem


class ParseTs(unittest.TestCase):
    def test_fraction_lengths(self):
        base = utc(14, 43, 36)
        for s, want in [('2026-11-28T14:43:36Z', base), ('2026-11-28T14:43:36.5Z', base + 0.5),
                        ('2026-11-28T14:43:36.59Z', base + 0.59), ('2026-11-28T14:43:36.123Z', base + 0.123),
                        ('2026-11-28T14:43:36.8878281Z', base + 0.887828),
                        ('2026-11-28T14:43:36.59', base + 0.59),            # naive = UTC (race control Utc)
                        ('2026-11-28T15:43:36.59+01:00', base + 0.59)]:
            self.assertAlmostEqual(lt.parse_ts(s), want, places=5, msg=s)
        self.assertIsNone(lt.parse_ts('not a time'))


class SyntheticSession(unittest.TestCase):
    """Qualifying with parts, a red flag, yellows, a deleted lap and a one-message line crossing."""

    def setUp(self):
        t = 1000.0
        self.t = t
        line = lambda **kw: {'Lines': {'1': kw}}
        ev = [
            (t, 'DriverList', {'1': {'Tla': 'AAA'}, '2': {'Tla': 'BBB'}}),
            (t, 'SessionInfo', {'Type': 'Qualifying', 'Name': 'Qualifying'}),
            (t, 'TimingData', {'SessionPart': 1, 'Lines': {'1': {'Position': '1', 'NumberOfLaps': 0}}}),
            (t, 'ExtrapolatedClock', {'Utc': '1970-01-01T00:16:40Z', 'Remaining': '00:18:00', 'Extrapolating': True}),
            (t + 100, 'TimingData', line(Sectors={'0': {'Value': '30.100', 'PersonalFastest': True, 'OverallFastest': True}})),
            (t + 130, 'TimingData', line(Sectors={'1': {'Value': '29.000', 'PersonalFastest': True}})),
            # S3, lap time and lap count in ONE message (as the feed sends it)
            (t + 160, 'TimingData', line(NumberOfLaps=1, Sectors={'2': {'Value': '25.758', 'PersonalFastest': True}},
                                         LastLapTime={'Value': '1:24.858', 'PersonalFastest': True, 'OverallFastest': True},
                                         BestLapTime={'Value': '1:24.858'})),
            (t + 200, 'RaceControlMessages', {'Messages': {'0': {'Category': 'Flag', 'Flag': 'YELLOW', 'Scope': 'Sector', 'Sector': 9}}}),
            (t + 200.5, 'TrackStatus', {'Status': '2'}),
            (t + 201, 'RaceControlMessages', {'Messages': {'1': {'Category': 'Flag', 'Flag': 'DOUBLE YELLOW', 'Scope': 'Sector', 'Sector': 10}}}),
            (t + 204, 'TrackStatus', {'Status': '1'}),
            (t + 300, 'TrackStatus', {'Status': '5'}),
            (t + 300, 'ExtrapolatedClock', {'Utc': '1970-01-01T00:21:40Z', 'Remaining': '00:13:00', 'Extrapolating': False}),
            (t + 600, 'TrackStatus', {'Status': '1'}),
            (t + 600, 'ExtrapolatedClock', {'Utc': '1970-01-01T00:26:40Z', 'Remaining': '00:13:00', 'Extrapolating': True}),
            (t + 700, 'RaceControlMessages', {'Messages': {'2': {'Category': 'Other', 'Message': 'CAR 1 (AAA) TIME 1:24.858 DELETED - TRACK LIMITS AT TURN 10 LAP 1 14:47:01'}}}),
            (t + 1500, 'TimingData', {'SessionPart': 2}),
            (t + 1500, 'ExtrapolatedClock', {'Utc': '1970-01-01T00:41:40Z', 'Remaining': '00:15:00', 'Extrapolating': True}),
            (t + 2500, 'TimingData', {'SessionPart': 3}),
        ]
        self.tl = sc.Timeline()
        self.tl.update(ev)
        self.ov = sc.overlay_payload(self.tl, t + 150, t + 2600)

    def test_parts(self):
        self.assertEqual([p for _, p in self.ov['parts']], [1, 2, 3])
        self.assertEqual([t - self.t for t, _ in self.ov['parts']], [0, 1500, 2500])

    def test_clock_counts_down_and_holds_under_red(self):
        c = self.ov['clock']
        self.assertAlmostEqual(remaining_at(c, self.t + 60), 17 * 60)
        self.assertAlmostEqual(remaining_at(c, self.t + 450), 13 * 60)        # red flag: clock stopped
        self.assertAlmostEqual(remaining_at(c, self.t + 660), 12 * 60)        # running again
        self.assertAlmostEqual(remaining_at(c, self.t + 1560), 14 * 60)       # Q2 restarts at 15:00

    def test_flags(self):
        f = [(t - self.t, st, y) for t, st, y in self.ov['flags']]
        at = lambda x: [r for r in f if r[0] <= x][-1]
        self.assertEqual(at(200.2)[2], [])                # race control first, sector shown with the track status
        self.assertEqual(at(200.6)[2], [[9, False]])
        self.assertEqual(at(202)[1], 'yellow')
        self.assertEqual(at(202)[2], [[9, False], [10, True]])
        self.assertEqual(at(205), (204, 'green', []))                       # cleared with the track status
        self.assertEqual(at(400)[1], 'red')
        self.assertEqual(at(601)[1], 'green')

    def test_sectors_lap_and_deleted(self):
        s = self.ov['sectors']['1']
        self.assertEqual([(t - self.t, si, v, pb, ob) for t, si, v, pb, ob in s],
                         [(100, 0, '30.100', True, True), (130, 1, '29.000', True, False), (160, 2, '25.758', True, False)])
        self.assertEqual(self.ov['laps']['1'], [[self.t + 160, '1:24.858', True, True]])
        self.assertEqual(self.ov['lapstart']['1'], [self.t + 160])
        self.assertEqual(self.ov['deleted'], [[self.t + 700, '1', '1:24.858']])


@unittest.skipUnless(FP3.is_file(), 'Qatar FP3 2026 recording not present')
class QatarFP3(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        feed = lt.Feed(FP3, mode='replay')
        feed._read_new()
        cls.tl = sc.Timeline()
        cls.tl.update(feed.events)
        cls.ov = sc.overlay_payload(cls.tl, utc(14, 40, 0), utc(16, 0, 0))

    def test_clock_counts_down(self):
        # anchor 14:40:51.888 UTC = 49:08 (Extrapolating); the header used to stay at 49:08
        self.assertAlmostEqual(remaining_at(self.ov['clock'], utc(14, 45, 14.118)), 44 * 60 + 45.77, delta=0.2)

    def test_yellow_sectors_then_clear(self):
        f = self.ov['flags']
        at = lambda x: [r for r in f if r[0] is None or r[0] <= x][-1]
        self.assertEqual(at(utc(14, 45, 13.5))[1], 'green')
        y = at(utc(14, 45, 15.5))
        self.assertEqual(y[1], 'yellow')
        self.assertEqual(sorted(s for s, _ in y[2]), [9, 10])
        g = at(utc(14, 45, 18))
        self.assertEqual((g[1], g[2]), ('green', []))
        self.assertAlmostEqual(g[0], utc(14, 45, 16.891), delta=0.2)

    def test_two_digit_stamp_crossing_kept(self):
        # '2026-11-28T14:43:36.59Z': S3 + LastLapTime + NumberOfLaps in one message; dropped before the parse_ts fix
        laps = [(round(t - utc(14, 43, 36.59), 2), v) for t, v, _, _ in self.tl.lap_ev['43']]
        self.assertIn((0.0, '1:25.478'), laps)
        self.assertTrue(any(abs(t - utc(14, 43, 36.59)) < 0.01 for t in self.tl.lapstart['43']))

    def test_best_laps(self):
        # RUS: 1:22.983 first (P1 in the owner's example), 1:22.649 by the end of the session
        laps = [v for _, v, _, _ in self.tl.lap_ev['63']]
        self.assertEqual(laps[0], '1:22.983')
        self.assertEqual((self.tl.lines['63'].get('BestLapTime') or {}).get('Value'), '1:22.649')


if __name__ == '__main__':
    unittest.main()
