"""Real engine telemetry for the 3D Broadcast engine sound (recorded sessions only).

OpenF1 ``car_data`` (rpm, gear, throttle, brake, speed; ~3.7-4 Hz) for the cars that have an engine-sound profile
(Ferrari, Red Bull), for the same OpenF1 session the scene's recorded positions come from (services/scene3d.py
``load_recorded`` checks meeting, session and local start time). Never for a growing live file: OpenF1's free data is
historical only, and the live view must not get data from a different source than the picture.

Synchronisation is verified, not assumed: per driver the car_data speed is cross-correlated with the speed derived
from the same session's OpenF1 ``location`` samples (the positions the picture uses), over lags of -2..+2 s.
A driver is used only when the correlation is >= 0.9; the measured lag is removed. Otherwise the browser keeps its
speed-based model for that car (reported as ``ok: false`` with the reason).
"""
from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any

import numpy as np

SUPPORTED = ('ferrari', 'red bull')


def supported(team: str) -> bool:
    t = (team or '').lower()
    return any(s in t for s in SUPPORTED)


@dataclass
class Telemetry:
    session_key: int
    cars: dict[str, dict[str, np.ndarray]] = field(default_factory=dict)
    quality: dict[str, dict[str, Any]] = field(default_factory=dict)
    loaded_at: float = 0.0
    retrying: bool = False

    def window(self, t0: float, t1: float, base: float) -> dict[str, Any]:
        """Samples in [t0, t1] (one extra on each side), times relative to ``base`` (the samples answer's t0)."""
        out: dict[str, Any] = {}
        for num, c in self.cars.items():
            t = c['t']
            i = max(0, int(np.searchsorted(t, t0)) - 1)
            j = min(len(t), int(np.searchsorted(t, t1, 'right')) + 1)
            if j - i < 2:
                continue
            out[num] = dict(t=np.round(t[i:j] - base, 3).tolist(), rpm=c['rpm'][i:j].astype(int).tolist(),
                            gear=c['gear'][i:j].astype(int).tolist(), thr=c['thr'][i:j].astype(int).tolist(),
                            brk=c['brk'][i:j].astype(int).tolist(), v=np.round(c['v'][i:j], 1).tolist())
        return dict(provider='OpenF1 car_data', session_key=self.session_key, cars=out,
                    lag={k: q.get('lag') for k, q in self.quality.items() if q.get('ok')})


def _speed_from_positions(t: np.ndarray, x: np.ndarray, y: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """km/h from position samples (metres), centred differences over ~1 s."""
    if len(t) < 10:
        return t, np.zeros_like(t)
    k = 2
    dt = t[2 * k:] - t[:-2 * k]
    d = np.hypot(x[2 * k:] - x[:-2 * k], y[2 * k:] - y[:-2 * k])
    ok = dt > 0.1
    return t[k:-k][ok], (d[ok] / dt[ok]) * 3.6


def verify_sync(tel: dict[str, np.ndarray], pos: dict[str, np.ndarray]) -> dict[str, Any]:
    """Lag (s, to subtract from car_data times) and correlation between car_data speed and position-derived speed."""
    tp, vp = _speed_from_positions(pos['t'], pos['x'], pos['y'])
    if len(tp) < 200:
        return dict(ok=False, reason='too few position samples to check the timing')
    lo, hi = max(tp[0], tel['t'][0]) + 3, min(tp[-1], tel['t'][-1]) - 3
    if hi - lo < 120:
        return dict(ok=False, reason='telemetry and positions overlap less than 2 minutes')
    grid = np.arange(lo, hi, 0.25)
    a = np.interp(grid, tp, vp)
    moving = a > 40
    if moving.sum() < 400:
        return dict(ok=False, reason='the car hardly moves in the overlap')
    best = (-2.0, 0.0)
    for lag in np.arange(-2.0, 2.0001, 0.05):
        b = np.interp(grid + lag, tel['t'], tel['v'])
        c = float(np.corrcoef(a[moving], b[moving])[0, 1])
        if c > best[0]:
            best = (c, float(lag))
    corr, lag = best
    ok = corr >= 0.9 and abs(lag) <= 1.5
    res = dict(ok=ok, corr=round(corr, 4), lag=round(lag, 2))
    if not ok:
        res['reason'] = f'speed does not line up with the positions (r={corr:.2f}, lag {lag:+.2f} s)'
    return res


def load(rec, progress=None) -> Telemetry:
    """car_data for the supported cars of a Recorded session (scene3d.Recorded)."""
    import pandas as pd
    from services.openf1_comparison import historical
    key = int(rec.session['session_key'])
    out = Telemetry(key)
    nums = [n for n, m in rec.meta.items() if supported(m.get('team', ''))]
    for i, num in enumerate(nums):
        if progress:
            progress(i / max(1, len(nums)), rec.meta[num].get('code', num))
        try:
            cd = pd.DataFrame(historical('car_data', {'session_key': key, 'driver_number': int(num)}))
        except Exception as exc:
            out.quality[num] = dict(ok=False, reason=f'car_data unavailable: {str(exc)[:120]}')
            continue
        need = {'date', 'rpm', 'n_gear', 'throttle', 'speed'}
        if cd.empty or not need.issubset(cd):
            out.quality[num] = dict(ok=False, reason='no car_data rows')
            continue
        t = pd.to_datetime(cd.date, utc=True, format='ISO8601', errors='coerce')
        good = t.notna() & cd.rpm.notna() & cd.speed.notna()
        cd, t = cd[good], t[good]
        ts = (t.astype('int64') / 1e9).to_numpy(float)
        order = np.argsort(ts, kind='stable')
        c = dict(t=ts[order], rpm=cd.rpm.to_numpy(float)[order], gear=cd.n_gear.fillna(0).to_numpy(float)[order],
                 thr=np.clip(cd.throttle.fillna(0).to_numpy(float)[order], 0, 100),
                 brk=(cd.brake.fillna(0).to_numpy(float)[order] > 0).astype(float) * 100 if 'brake' in cd else np.zeros(len(order)),
                 v=cd.speed.to_numpy(float)[order])
        keep = np.r_[True, np.diff(c['t']) > 0]
        c = {k: v[keep] for k, v in c.items()}
        dts = np.diff(c['t'])
        rate = float(1 / np.median(dts)) if len(dts) else 0.0
        if rate < 2.5:
            out.quality[num] = dict(ok=False, reason=f'car_data too sparse ({rate:.1f} Hz)')
            continue
        pos = rec.cars.get(num)
        if pos is None:
            out.quality[num] = dict(ok=False, reason='no positions to check the timing against')
            continue
        q = verify_sync(c, dict(t=np.asarray(pos['t'], float), x=np.asarray(pos['x'], float), y=np.asarray(pos['y'], float)))
        q['rate'] = round(rate, 2)
        q['rpm_p99'] = int(np.percentile(c['rpm'], 99))
        out.quality[num] = q
        if q['ok']:
            c['t'] = c['t'] - q['lag']
            out.cars[num] = c
    return out
