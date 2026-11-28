"""Objective listening aid for engine-audio captures (scripts/dev/capture_engine_audio.py).

For each clip: spectrogram PNG with the pitch the listener hears (harmonic tracker, as engine rpm = firing Hz x 20),
the sound model's rpm (probe) and the real OpenF1 car_data rpm for the same instant when the session has it; plus
numbers: rpm error vs telemetry, gear changes per 10 s, shift hunting (A->B->A within 1.2 s), level jumps (>6 dB
within 30 ms outside shifts), loop-seam periodicity, peak / clipping.

  python scripts/dev/analyse_engine_audio.py outputs/engine_audio/before [--session 11423 --start 1795876855.825]
"""
from __future__ import annotations

import argparse
import json
import sys
import wave
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))

CODES = {'HAM': 44, 'LEC': 16, 'VER': 3, 'HAD': 6}


def load_wav(p):
    with wave.open(str(p)) as w:
        x = np.frombuffer(w.readframes(w.getnframes()), dtype='<i2').astype(np.float32) / 32767
        return x.reshape(-1, w.getnchannels()), w.getframerate()


def rpm_track(mono, sr, hop=0.05, win=0.12, lo=2500, hi=14500):
    W, H = int(sr * win), int(sr * hop)
    N = 1 << 15
    f = np.fft.rfftfreq(N, 1 / sr)
    rpms = np.arange(lo, hi, 20.0)
    w = np.hanning(W)
    out = []
    for st in range(0, len(mono) - W, H):
        seg = mono[st:st + W] * w
        if np.sqrt(np.mean(seg * seg)) < 1e-4:
            out.append((st / sr, np.nan)); continue
        sp = np.log(np.abs(np.fft.rfft(seg, N)) + 1e-7)
        sp -= np.convolve(sp, np.ones(301) / 301, 'same')
        sc = np.zeros_like(rpms)
        for k in range(1, 13):           # half orders of the crank: V6 firing = 3rd order = 6th half order
            sc += (2.0 if k % 6 == 0 else 1.0) * np.interp(rpms / 120 * k, f, sp)
        out.append((st / sr, rpms[np.argmax(sc)]))
    return np.array(out)


def envelope_db(mono, sr, ms=10):
    n = int(sr * ms / 1000)
    m = len(mono) // n
    e = np.sqrt(np.mean(mono[:m * n].reshape(m, n) ** 2, axis=1))
    return np.arange(m) * ms / 1000, 20 * np.log10(np.maximum(e, 1e-6))


def seam_score(mono, sr):
    """Strength of a fixed repetition period 0.4-3.5 s in the level envelope (looped material repeats)."""
    t, e = envelope_db(mono, sr, 10)
    e = e - np.convolve(e, np.ones(51) / 51, 'same')
    if len(e) < 800:
        return None
    e = (e - e.mean()) / (e.std() + 1e-9)
    ac = np.correlate(e, e, 'full')[len(e) - 1:] / len(e)
    lags = np.arange(len(ac)) * 0.01
    m = (lags > 0.4) & (lags < 3.5)
    i = np.argmax(ac[m])
    return dict(period_s=round(float(lags[m][i]), 2), corr=round(float(ac[m][i]), 3))


def telemetry(session, num, start):
    try:
        import pandas as pd
        from services.openf1_comparison import historical
        cd = pd.DataFrame(historical('car_data', {'session_key': session, 'driver_number': num}))
        t = pd.to_datetime(cd.date, utc=True, format='ISO8601').astype('int64') / 1e9 - start
        return np.c_[t, cd.rpm.to_numpy(float), cd.n_gear.to_numpy(float), cd.throttle.to_numpy(float), cd.speed.to_numpy(float)]
    except Exception as exc:
        print('no telemetry:', exc)
        return None


def analyse_clip(folder, clip, tel_cache, a):
    x, sr = load_wav(folder / f"{clip['name']}.wav")
    mono = x.mean(axis=1)
    rows = json.loads((folder / f"probe_{clip['name']}.json").read_text())
    rows = [r for r in rows if r.get('D') is not None]
    tr = rpm_track(mono, sr)
    res = dict(name=clip['name'], cam=clip['cam'], driver=clip['driver'])
    peak = float(np.max(np.abs(x))) if len(x) else 0
    res['peak_dbfs'] = round(20 * np.log10(max(peak, 1e-9)), 1)
    res['rms_dbfs'] = clip.get('rms_dbfs')
    res['clipped'] = int(np.sum(np.abs(x) >= 0.999))
    res['seam'] = seam_score(mono, sr)
    # probe time base: w (ms since the tap started) <-> D (session seconds)
    if rows:
        w = np.array([r['w'] for r in rows]) / 1000
        D = np.array([r['D'] for r in rows], float)
        if np.nanmedian(D) > 1e8:      # absolute session clock (epoch s) -> seconds since the recording's start
            D = D - a.start
        gears = [r['gear'] for r in rows]
        changes = [(w[i], gears[i - 1], gears[i]) for i in range(1, len(gears)) if gears[i] != gears[i - 1] and gears[i] is not None and gears[i - 1] is not None]
        res['gear_changes'] = len(changes)
        res['hunting'] = sum(1 for i in range(2, len(changes)) if changes[i][2] == changes[i - 2][2] and changes[i][0] - changes[i - 2][0] < 1.2)
        # level jumps outside +-80 ms of a gear change
        te, e = envelope_db(mono, sr, 10)
        de = np.abs(np.diff(e, 3)) if len(e) > 3 else np.array([])
        jumps = [te[i] for i in np.flatnonzero(de > 6) if not any(abs(te[i] - c[0]) < 0.08 for c in changes) and e[i] > -60]
        res['level_jumps'] = len(jumps)
        code = clip['driver']
        if a.session and code in CODES:
            if code not in tel_cache:
                tel_cache[code] = telemetry(a.session, CODES[code], a.start)
            tel = tel_cache[code]
        else:
            tel = None
        Dt = np.interp(tr[:, 0], w, D)
        if tel is not None:
            real = np.interp(Dt, tel[:, 0], tel[:, 1])
            ok = ~np.isnan(tr[:, 1])
            if ok.any():
                err = np.abs(tr[ok, 1] - real[ok])
                res['heard_vs_real_rpm'] = dict(median=round(float(np.median(err))), p90=round(float(np.percentile(err, 90))))
            model = np.array([r.get('rpm') if r.get('rpm') is not None else np.nan for r in rows], float)
            if np.isfinite(model).any():
                mreal = np.interp(D, tel[:, 0], tel[:, 1])
                mm = np.isfinite(model)
                res['model_vs_real_rpm'] = dict(median=round(float(np.median(np.abs(model[mm] - mreal[mm])))),
                                                p90=round(float(np.percentile(np.abs(model[mm] - mreal[mm]), 90))))
        try:
            import matplotlib
            matplotlib.use('Agg')
            import matplotlib.pyplot as plt
            fig, ax = plt.subplots(3, 1, figsize=(14, 9), sharex=True, gridspec_kw=dict(height_ratios=[3, 2, 1]))
            ax[0].specgram(mono, NFFT=2048, Fs=sr, noverlap=1536, cmap='magma', vmin=-120)
            ax[0].set_ylim(0, 4000); ax[0].set_ylabel('Hz')
            ax[0].set_title(f"{folder.name} / {clip['name']}  ({clip['driver']} {clip['cam']}, seek {clip['t0']} s)")
            ax[1].plot(tr[:, 0], tr[:, 1], '.', ms=2, label='heard (pitch tracker)')
            if tel is not None:
                ax[1].plot(tr[:, 0], np.interp(Dt, tel[:, 0], tel[:, 1]), 'g-', lw=1, label='OpenF1 rpm')
            model = np.array([r.get('rpm') if r.get('rpm') is not None else np.nan for r in rows], float)
            if np.isfinite(model).any():
                ax[1].plot(w, model, 'r-', lw=0.8, label='model rpm')
            ax[1].set_ylabel('rpm'); ax[1].set_ylim(2000, 15000); ax[1].legend(loc='lower right', fontsize=8)
            ax[2].plot(w, [r['v'] * 3.6 if r['v'] is not None else np.nan for r in rows], label='km/h (drawn car)')
            g = [r['gear'] if r['gear'] is not None else np.nan for r in rows]
            ax2 = ax[2].twinx(); ax2.step(w, g, 'k-', lw=0.8, where='post'); ax2.set_ylabel('gear')
            if tel is not None:
                ax[2].plot(tr[:, 0], np.interp(Dt, tel[:, 0], tel[:, 4]), 'g-', lw=0.8, label='OpenF1 km/h')
            ax[2].plot(te, (e + 60) * 4, color='#999', lw=0.5, label='level (dB+60)x4')
            ax[2].legend(loc='upper left', fontsize=8); ax[2].set_xlabel('s')
            fig.tight_layout(); fig.savefig(folder / f"spec_{clip['name']}.png", dpi=90); plt.close(fig)
        except Exception as exc:
            print('plot failed', exc)
    return res


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('folder')
    ap.add_argument('--session', type=int, default=11423)
    ap.add_argument('--start', type=float, default=1795876855.825)
    a = ap.parse_args()
    folder = Path(a.folder)
    rep = json.loads((folder / 'report.json').read_text())
    tel = {}
    out = [analyse_clip(folder, c, tel, a) for c in rep['clips']]
    (folder / 'analysis.json').write_text(json.dumps(out, indent=1))
    for r in out:
        print(json.dumps(r))


if __name__ == '__main__':
    main()
