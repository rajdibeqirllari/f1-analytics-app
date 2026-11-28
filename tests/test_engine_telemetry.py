"""Engine telemetry for the 3D Broadcast engine sound (services/engine_telemetry.py) and the v2 loop builder.

Synthetic data only, except the bank-layout test, which runs when the local sound pack is installed."""
import unittest
from pathlib import Path

import numpy as np

from services import engine_telemetry as et


def lap(t):
    """A car going round a 1 km circle with a speed profile (km/h) that varies, like braking zones."""
    v = 200 + 80 * np.sin(t / 7.0) + 30 * np.sin(t / 2.3)
    s = np.cumsum(np.r_[0, np.diff(t)] * v / 3.6)
    a = s / (1000 / (2 * np.pi))
    r = 1000 / (2 * np.pi)
    return v, r * np.cos(a), r * np.sin(a)


class SyncTests(unittest.TestCase):
    def setUp(self):
        self.tp = np.arange(0, 900, 0.24)
        _, x, y = lap(self.tp)
        self.pos = dict(t=self.tp, x=x, y=y)

    def tel(self, shift):
        t = np.arange(0, 900, 0.24) + 0.07
        v, _, _ = lap(t)
        return dict(t=t + shift, v=v, rpm=np.full(len(t), 11000.0))

    def test_finds_lag(self):
        q = et.verify_sync(self.tel(0.6), self.pos)
        self.assertTrue(q['ok'], q)
        self.assertAlmostEqual(q['lag'], 0.6, delta=0.1)

    def test_rejects_unrelated(self):
        bad = self.tel(0.0)
        bad['v'] = bad['v'][::-1].copy()
        q = et.verify_sync(bad, self.pos)
        self.assertFalse(q['ok'])
        self.assertIn('reason', q)

    def test_window_payload(self):
        tel = et.Telemetry(1)
        t = np.arange(100, 110, 0.25)
        tel.cars['44'] = dict(t=t, rpm=np.full(len(t), 10500.0), gear=np.full(len(t), 6.0), thr=np.full(len(t), 100.0),
                              brk=np.zeros(len(t)), v=np.full(len(t), 250.0))
        tel.quality['44'] = dict(ok=True, lag=0.1)
        w = tel.window(103, 105, 103)
        c = w['cars']['44']
        self.assertLessEqual(c['t'][0], 0)
        self.assertGreaterEqual(c['t'][-1], 2)
        self.assertEqual(c['gear'][0], 6)
        self.assertEqual(w['lag'], {'44': 0.1})

    def test_supported_teams_only(self):
        self.assertTrue(et.supported('Ferrari'))
        self.assertTrue(et.supported('Red Bull Racing'))
        self.assertFalse(et.supported('Racing Bulls'))
        self.assertFalse(et.supported('McLaren'))


class LoopTests(unittest.TestCase):
    def test_loop_is_seamless(self):
        from services.broadcast_loops import make_loop
        sr = 44100
        t = np.arange(sr * 6) / sr
        x = (np.sin(2 * np.pi * 500 * t) + 0.3 * np.sin(2 * np.pi * 1500 * t + 0.4)).astype(np.float32)
        loop = make_loop(x, sr, 1.0, 2.0)
        # wrap step no larger than a normal sample-to-sample step
        step = np.abs(np.diff(loop)).max()
        self.assertLessEqual(abs(float(loop[0]) - float(loop[-1])), step * 1.05)

    def test_cycle_and_comb_agree(self):
        from services.broadcast_loops import cycle_rpm, rpm_track
        sr = 44100
        rpm = 10500.0
        t = np.arange(int(sr * 2.5)) / sr
        f0 = rpm / 120          # half-order of the crank
        x = sum((2.0 if k % 6 == 0 else 0.4) * np.sin(2 * np.pi * f0 * k * t + k) for k in range(1, 25)).astype(np.float32)
        x /= np.abs(x).max()
        comb = float(np.median(rpm_track(x, sr, 9000, 12000)[:, 1]))
        cyc, _ = cycle_rpm(x, sr, 9000, 12000)
        self.assertAlmostEqual(comb, rpm, delta=rpm * 0.01)
        self.assertAlmostEqual(cyc, rpm, delta=rpm * 0.01)

    @unittest.skipUnless((Path(__file__).resolve().parents[1] / 'assets/sounds/F1 2026 Sound Pack/formula ultra/rbv2/formula_ultra_26.bank').is_file(),
                         'local sound pack not installed')
    def test_bank_layout(self):
        from services.broadcast_loops import SETS, bank_regions, subsound_names
        bank = Path(__file__).resolve().parents[1] / 'assets/sounds/F1 2026 Sound Pack/formula ultra/rbv2/formula_ultra_26.bank'
        regions = bank_regions(bank, subsound_names(bank))
        self.assertEqual(regions['int']['high2'], (11400.0, 12400.0))
        for s in SETS['redbull']['int_on'] + SETS['redbull']['int_off']:
            self.assertIn(s, regions['int'])
        for s in SETS['redbull']['ext_on'] + SETS['redbull']['ext_off'] + SETS['redbull']['far_on']:
            self.assertIn(s, regions['ext'])


class RouteTests(unittest.TestCase):
    def test_v2_names(self):
        import re
        pat = r'profile\.json|(?:int_on|int_off|ext_on|ext_off|far_on)-\d{1,2}|idle|wind'
        for ok in ('profile.json', 'int_on-0', 'far_on-12', 'idle', 'wind'):
            self.assertTrue(re.fullmatch(pat, ok), ok)
        for bad in ('../x', 'int_on-0.wav', 'formula_ultra_26.bank', 'on-0', 'idle2'):
            self.assertFalse(re.fullmatch(pat, bad), bad)


if __name__ == '__main__':
    unittest.main()
