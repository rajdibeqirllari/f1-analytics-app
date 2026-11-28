"""Browser loops for the 3D Broadcast engine sound, built from the local sound pack (v2).

The pack's FMOD Studio bank places every engine sample on an ``rpms`` parameter sheet: the onboard event
(``engine_int``, axis 0-15000) and the exterior event (``engine_ext``, axis 0-20000, near/far/front/rear/side
microphones). The shared mixer bank is missing, so the events cannot be played, but their layout can be read:
``bank_regions`` parses the bank's metadata (waveform -> subsound, wave instrument -> waveform, parameter layout ->
instrument start/length on the rpm axis). Only samples whose region was found there are used (verified mapping).

Each chosen sample is a steady recording at one rpm (measured here: harmonic comb of the V6's half-orders inside the
sample's own region, so octave/order confusions are excluded). ``make_loop`` takes its steadiest stretch and closes
it on a waveform-matched point with a short raised-cosine crossfade, so the loop has no click and no audible period.
Loudness is normalised per layer; the browser applies load/throttle levels itself.

Samples stay local (assets/sounds/broadcast/<team>/v2, ignored by git); nothing here reproduces the mod's own mix.
"""
from __future__ import annotations

import struct
from pathlib import Path

import numpy as np

# Per team: which bank samples form each set. Names are the bank's own subsound names; every one must have a region
# on the matching rpm sheet (checked in build_profile). Chosen by measured native rpm (spread across the range) and
# steadiness; near-duplicates dropped. ``idle`` is the onboard idle loop.
SETS = {
    'redbull': dict(
        folder='rbv2',
        idle='ide',
        int_on=['onmegalow', 'on', 'low', 'mid', 'upsh', 'high2'],
        int_off=['tomegalow', 'dwshlow3', 'dwsh'],
        ext_on=['onlowrear', 'midlowrear', 'midrear1', 'uprear', 'accrearfar'],
        ext_off=['offrearlooow', 'offrear', 'decerear'],
        far_on=['onrearfar', 'upshrearfar', 'midrearfar', 'accrearfar'],
        wind='wind',
    ),
    'ferrari': dict(
        folder='ferrari v3',
        idle='idel',
        int_on=['lowest', 'low', 'transition', 'mid', 'high'],
        # "rumble"/"rumble2" are quiet, steady lift-off recordings on the onboard sheet (name + level: assumed off-throttle)
        int_off=['rumble2', 'rumble', 'dwshlow', 'dwsh3'],
        ext_on=['upshiftrear', 'accelerationrear'],
        ext_off=['decelfrontlow', 'frontde', 'maybedwshrear'],
        far_on=['onrearfar', 'upshrearfar', 'accrearfar'],
        wind='wind',
    ),
}


# ----------------------------------------------------------------------------------------------- bank metadata
def _chunks(b: bytes, start: int, end: int):
    i = start
    while i + 8 <= end:
        cid = b[i:i + 4]
        ln = struct.unpack('<I', b[i + 4:i + 8])[0]
        if cid in (b'RIFF', b'LIST'):
            yield cid, b[i + 8:i + 12], i + 12, i + 8 + ln
        else:
            yield cid, None, i + 8, i + 8 + ln
        i += 8 + ln + (ln & 1)


def _find(b: bytes, path: list[bytes]):
    res = [(None, None, 0, len(b))]
    for p in path:
        res = [c for _, _, s, e in res for c in _chunks(b, s, e) if c[1] == p or (c[1] is None and c[0] == p)]
    return res


def bank_regions(bank: Path, subsound_names: list[str]) -> dict[str, dict[str, tuple[float, float]]]:
    """{'int'|'ext': {sample name: (start rpm, end rpm)}} from the bank's rpm parameter sheets.

    'int' = the sheet whose rpms axis ends at 15000 (onboard event), 'ext' = 20000 (exterior event)."""
    with open(bank, 'rb') as fh:
        head = fh.read(4 << 20)
    off = head.find(b'FSB5')
    b = head[:off if off > 0 else len(head)]
    G = bytes.hex
    wav = {}
    for c in _find(b, [b'FEV ', b'PROJ', b'WAVS']):
        for s in _chunks(b, c[2], c[3]):
            if s[0] == b'WAV ':
                d = b[s[2]:s[3]]
                wav[G(d[:16])] = d[22]
    inst = {}
    for c in _find(b, [b'FEV ', b'PROJ', b'WAIS', b'WAIT']):
        for s in _chunks(b, c[2], c[3]):
            if s[0] == b'WAIB':
                d = b[s[2]:s[3]]
                idx = wav.get(G(d[16:32]))
                if idx is not None and idx < len(subsound_names):
                    inst[G(d[:16])] = subsound_names[idx]
    params = {}
    for c in _find(b, [b'FEV ', b'PROJ', b'PRMS', b'PARM']):
        for s in _chunks(b, c[2], c[3]):
            if s[0] == b'PRMB':
                d = b[s[2]:s[3]]
                n = struct.unpack('<H', d[21:23])[0]
                name = d[23:23 + n].split(b'\0')[0].decode(errors='replace')
                if len(d) >= 31 + n:
                    lo, hi = struct.unpack('<ff', d[23 + n:31 + n])
                    params[G(d[:16])] = (name, lo, hi)
    out: dict[str, dict[str, tuple[float, float]]] = {'int': {}, 'ext': {}}
    for c in _find(b, [b'FEV ', b'PROJ', b'PMLS', b'PMLO']):
        for s in _chunks(b, c[2], c[3]):
            if s[0] != b'PMLB':
                continue
            d = b[s[2]:s[3]]
            name, _, hi = params.get(G(d[16:32]), ('', 0, 0))
            if name != 'rpms':
                continue
            sheet = 'int' if hi <= 15000 else 'ext'
            for i in range(48, len(d) - 23):
                who = inst.get(G(d[i:i + 16]))
                if who:
                    start, length = struct.unpack('<ff', d[i + 16:i + 24])
                    if 0 <= start < 25000 and 0 < length < 25000:
                        out[sheet].setdefault(who, (float(start), float(start + length)))
    return out


def subsound_names(bank: Path) -> list[str]:
    """Subsound names in bank order (FMOD Core, like decode_samples)."""
    import ctypes as C
    import os
    import tempfile
    from services.fmod_audio import SDK
    lib = C.WinDLL(str(SDK / 'lowlevel/lib/fmod64.dll'))

    def call(name, *args):
        r = getattr(lib, 'FMOD_' + name)(*args)
        if r:
            raise RuntimeError(f'FMOD {name}: {r}')
    system = C.c_void_p()
    call('System_Create', C.byref(system))
    try:
        call('System_SetOutput', system, 4)
        call('System_Init', system, 32, 0, None)
        with tempfile.TemporaryDirectory(dir=bank.parent) as folder:
            data = bank.read_bytes()
            fsb = Path(folder) / 'samples.fsb'
            fsb.write_bytes(data[data.find(b'FSB5'):])
            del data
            sound = C.c_void_p()
            call('System_CreateSound', system, os.fsencode(fsb), 0x2081, None, C.byref(sound))
            n = C.c_int()
            call('Sound_GetNumSubSounds', sound, C.byref(n))
            names = []
            for i in range(n.value):
                sub = C.c_void_p()
                call('Sound_GetSubSound', sound, i, C.byref(sub))
                buf = C.create_string_buffer(512)
                call('Sound_GetName', sub, buf, 512)
                names.append(buf.value.decode(errors='replace'))
            call('Sound_Release', sound)
            return names
    finally:
        call('System_Release', system)


# ----------------------------------------------------------------------------------------------- analysis
def rpm_track(x: np.ndarray, sr: int, lo: float, hi: float, win=0.25, hop=0.125) -> np.ndarray:
    """(time, rpm, rms) rows. rpm = best comb of crank half-orders (V6 firing = 6th) inside [lo, hi]."""
    W, H = int(sr * win), int(sr * hop)
    N = 1 << 15
    f = np.fft.rfftfreq(N, 1 / sr)
    rpms = np.arange(lo, hi, 5.0)
    w = np.hanning(W)
    out = []
    for st in range(0, max(1, len(x) - W), H):
        seg = x[st:st + W] * w
        sp = np.log(np.abs(np.fft.rfft(seg, N)) + 1e-7)
        sp -= np.convolve(sp, np.ones(301) / 301, 'same')
        sc = np.zeros_like(rpms)
        for k in range(1, 25):
            sc += (2.0 if k % 6 == 0 else 1.0) * np.interp(rpms / 120 * k, f, sp)
        out.append((st / sr, rpms[np.argmax(sc)], float(np.sqrt(np.mean(x[st:st + W] ** 2)))))
    return np.array(out)


def steady_window(track: np.ndarray, length: float, hop=0.125):
    """Start time and median rpm of the steadiest, loud enough stretch of ``length`` seconds."""
    n = max(2, int(round(length / hop)))
    if len(track) <= n:
        return 0.0, float(np.median(track[:, 1])), 0.0
    loud = float(np.median(track[:, 2]))
    best = None
    for i in range(0, len(track) - n):
        r, lv = track[i:i + n, 1], track[i:i + n, 2]
        if np.percentile(lv, 10) < 0.5 * loud:      # skip quiet / faded parts (sample starts, ends, gaps)
            continue
        med = float(np.median(r))
        score = float(np.std(r) / med) + 0.06 * float(np.std(lv) / (lv.mean() + 1e-9))
        if best is None or score < best[0]:
            best = (score, track[i, 0], med)
    if best is None:
        i = int(np.argmax(track[:, 2]))
        return float(track[max(0, i - n // 2), 0]), float(track[i, 1]), 1.0
    return best[1], best[2], best[0]


def make_loop(x: np.ndarray, sr: int, start: float, length: float, fade=0.15) -> np.ndarray:
    """Seamless loop of ~length s starting at ``start``: the end point is chosen where the waveform best matches the
    start (normalised cross-correlation over 30 ms, within +-30 ms), then closed with a raised-cosine crossfade."""
    a = int(start * sr)
    L = int(length * sr)
    F = int(fade * sr)
    if a + L + F + int(0.05 * sr) > len(x):
        a = max(0, len(x) - L - F - int(0.05 * sr))
    ref = x[a:a + int(0.03 * sr)]
    best, best_e = -2.0, a + L
    for e in range(a + L - int(0.03 * sr), a + L + int(0.03 * sr)):
        cand = x[e:e + len(ref)]
        if len(cand) < len(ref):
            break
        c = float(np.dot(ref, cand) / (np.linalg.norm(ref) * np.linalg.norm(cand) + 1e-9))
        if c > best:
            best, best_e = c, e
    body = x[a:best_e].astype(np.float64).copy()
    tail = x[best_e:best_e + F].astype(np.float64)
    ramp = 0.5 - 0.5 * np.cos(np.linspace(0, np.pi, F))
    # The material after the loop end crossfades into the loop's start: playback wraps from body[-1] to body[0].
    body[:F] = body[:F] * ramp + tail * (1 - ramp)
    return body.astype(np.float32)


def cycle_rpm(x: np.ndarray, sr: int, lo: float, hi: float) -> tuple[float, float]:
    """Independent check: autocorrelation peak at one 4-stroke cycle (two revolutions = 120/rpm s) inside [lo, hi].
    Returns (rpm, correlation)."""
    n = 1 << int(np.ceil(np.log2(len(x) * 2)))
    X = np.fft.rfft(x, n)
    ac = np.fft.irfft(np.abs(X) ** 2)[:len(x)]
    ac /= ac[0]
    lags = np.arange(int(sr * 120 / hi), int(sr * 120 / lo) + 1)
    i = int(lags[np.argmax(ac[lags])])
    y = ac[i - 1:i + 2]
    di = 0.5 * (y[0] - y[2]) / (y[0] - 2 * y[1] + y[2] + 1e-12)
    return float(120 * sr / (i + di)), float(ac[i])


def loudness(x: np.ndarray, sr: int) -> float:
    """RMS above ~80 Hz (a simple high-pass), so rumble does not dominate the normalisation."""
    from scipy.signal import butter, sosfilt
    sos = butter(2, 80, 'highpass', fs=sr, output='sos')
    y = sosfilt(sos, x)
    return float(np.sqrt(np.mean(y * y)) + 1e-9)


def decode_named(bank: Path, names: set[str]) -> dict[str, tuple[np.ndarray, int]]:
    from services.engine_samples import decode_samples
    return decode_samples(bank, names)


def build_profile(team: str, pack: Path, out: Path, loop_s=5.0, target_rms=0.12, log=print) -> dict:
    """Writes <out>/<set>-<i>.wav (+ idle.wav, wind.wav) and profile.json; returns the profile."""
    from scipy.io import wavfile
    spec = SETS[team]
    bank = pack / spec['folder'] / 'formula_ultra_26.bank'
    names = subsound_names(bank)
    regions = bank_regions(bank, names)
    sets = {k: v for k, v in spec.items() if k in ('int_on', 'int_off', 'ext_on', 'ext_off', 'far_on')}
    wanted = {n for v in sets.values() for n in v} | {spec['idle'], spec['wind']}
    audio = decode_named(bank, wanted)
    missing = sorted(wanted - set(audio))
    if missing:
        raise ValueError(f'{team}: samples missing from the bank: {missing}')
    out.mkdir(parents=True, exist_ok=True)
    profile: dict = dict(version=2, team=team, source=f'{spec["folder"]}/formula_ultra_26.bank', rate=None, sets={})

    def write(name, loop, sr):
        pcm = np.round(np.clip(loop, -1, 1) * 32767).astype(np.int16)
        tmp = out / f'{name}.wav.tmp'
        wavfile.write(tmp, sr, pcm)
        tmp.replace(out / f'{name}.wav')

    for set_name, samples in sets.items():
        sheet = 'int' if set_name.startswith('int') else 'ext'
        layers = []
        for sample in samples:
            region = regions[sheet].get(sample)
            if region is None:
                raise ValueError(f'{team}: "{sample}" has no region on the {sheet} rpm sheet; mapping not verified.')
            x, sr = audio[sample]
            lo, hi = region
            span = hi - lo
            track = rpm_track(x, sr, max(1500.0, lo - 0.15 * span), hi + 0.15 * span)
            length = min(loop_s, len(x) / sr * 0.45)
            t, rpm, score = steady_window(track, length)
            loop = make_loop(x, sr, t, length)
            # the loop's own rpm, measured again on the final loop (what the browser will pitch from), same range
            sub = rpm_track(loop, sr, max(1500.0, lo - 0.15 * span), hi + 0.15 * span)
            native = float(np.median(sub[:, 1])) if len(sub) else rpm
            if abs(native / rpm - 1) > 0.03:
                log(f'  ! {team} {sample}: loop measures {native:.0f} rpm, window {rpm:.0f} rpm')
            check, corr = cycle_rpm(loop, sr, max(1500.0, lo - 0.15 * span), hi + 0.15 * span)
            if abs(check / native - 1) > 0.02:
                log(f'  x {team} {set_name} {sample}: comb {native:.0f} vs cycle {check:.0f} rpm (ac {corr:.2f}) -> left out')
                continue
            loop *= target_rms / loudness(loop, sr)
            peak = float(np.max(np.abs(loop)))
            if peak > 0.98:
                loop *= 0.98 / peak
            layers.append(dict(sample=sample, rpm=round(native, 1), region=[round(lo), round(hi)],
                               cycle_check=round(check, 1), steadiness=round(score, 4), seconds=round(len(loop) / sr, 3),
                               rate=sr, src_start=round(t, 2)))
            write(f'{set_name}-{len(layers) - 1}', loop, sr)
            log(f'  {team} {set_name:8s} {sample:18s} region {lo:6.0f}-{hi:6.0f}  native {native:7.1f} rpm  steady {score:.4f}')
        if len(layers) < 2:
            raise ValueError(f'{team}: fewer than two verified layers for {set_name}.')
        # browser expects ascending rpm; files keep their index, so sort the entries only
        layers = [dict(l, file=f'{set_name}-{i}') for i, l in enumerate(layers)]
        profile['sets'][set_name] = sorted(layers, key=lambda l: l['rpm'])
    # idle (onboard) and wind
    x, sr = audio[spec['idle']]
    region = regions['int'].get(spec['idle']) or regions['ext'].get(spec['idle']) or (2500.0, 4500.0)
    track = rpm_track(x, sr, 2500.0, 5000.0)
    t, rpm, score = steady_window(track, min(loop_s, len(x) / sr * 0.45))
    loop = make_loop(x, sr, t, min(loop_s, len(x) / sr * 0.45))
    loop *= target_rms / loudness(loop, sr)
    write('idle', loop, sr)
    profile['idle'] = dict(file='idle', sample=spec['idle'], rpm=round(rpm, 1), region=[round(region[0]), round(region[1])])
    x, sr = audio[spec['wind']]
    loop = make_loop(x, sr, 1.0, min(6.0, len(x) / sr * 0.6), fade=0.4)
    loop *= target_rms / loudness(loop, sr)
    write('wind', loop, sr)
    profile['wind'] = dict(file='wind', sample=spec['wind'])
    profile['rate'] = sr
    return profile
