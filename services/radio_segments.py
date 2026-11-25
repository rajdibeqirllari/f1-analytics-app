"""Team radio analysis for the broadcast radio card: timed transcript segments, who is speaking, and a waveform.

* Segments: faster-whisper (same model as the AI commentator), with start/end times inside the clip.
* Speaker: F1 radio has two voices, the driver (helmet microphone: engine, wind and tyre noise behind the voice) and
  the race engineer (pit wall: clean signal). Each segment's audio gets a noise score (spectral flatness and
  high-frequency noise energy); the segments are split into two groups and the noisier group is labelled the driver.
  With one voice only, or no clear difference, segments are labelled by that single voice's score. This is an
  estimate: `speaker_confidence` (0..1) says how well the two groups separate.
* Waveform: 64 RMS bins of the clip, 0..1, for the card's strip (progress is drawn by the page while it plays).

Results are cached in the clip's `<name>.json` next to the mp3 (the commentator's cache: `text`, `driver`, `utc` are
kept, `segments`, `speakers`, `waveform`, `duration` are added). Work runs on one background thread, never in a request.
"""
from __future__ import annotations

import json
import queue
import subprocess
import threading
import urllib.parse
from pathlib import Path

import numpy as np
import requests

SR = 16000
_q: 'queue.Queue[tuple[Path, str | None]]' = queue.Queue()
_pending: set[str] = set()
_lock = threading.Lock()
_model = None
_model_err = ''


def _whisper():
    global _model, _model_err
    if _model is None and not _model_err:
        try:
            from faster_whisper import WhisperModel
            from services.commentary import WHISPER_MODEL
            _model = WhisperModel(WHISPER_MODEL, device='cpu', compute_type='int8')
        except Exception as exc:
            _model_err = f'{type(exc).__name__}: {exc}'
    return _model


def decode(mp3: Path) -> np.ndarray:
    raw = subprocess.run(['ffmpeg', '-v', 'error', '-i', str(mp3), '-ac', '1', '-ar', str(SR), '-f', 's16le', '-'],
                         capture_output=True, check=True).stdout
    return np.frombuffer(raw, np.int16).astype(np.float32) / 32768.0


def waveform(x: np.ndarray, bins: int = 64) -> list[float]:
    if not len(x):
        return [0.0] * bins
    parts = np.array_split(x, bins)
    rms = np.array([float(np.sqrt(np.mean(p * p))) if len(p) else 0.0 for p in parts])
    top = np.percentile(rms, 97) or 1.0
    return [round(float(min(1.0, v / top)), 3) for v in rms]


def noise_score(seg: np.ndarray) -> float:
    """Higher = noisier channel (driver's helmet mic): spectral flatness + share of energy above 4 kHz."""
    if len(seg) < 1024:
        return 0.0
    n = 1024
    frames = np.lib.stride_tricks.sliding_window_view(seg, n)[::512] * np.hanning(n)
    spec = np.abs(np.fft.rfft(frames, axis=1)) + 1e-9
    flat = np.exp(np.mean(np.log(spec), axis=1)) / np.mean(spec, axis=1)
    f = np.fft.rfftfreq(n, 1 / SR)
    hi = spec[:, f > 4000].sum(1) / spec.sum(1)
    return float(np.median(flat) * 0.6 + np.median(hi) * 0.4)


import re as _re
_ENG = _re.compile(r"\b(you|you're|your|yours|box|boxing|copy|keep|push|plan [a-z]|lap \d+|laps?|rain|risk|target|gap|mode|strat\w*|"
                   r"tyres?|tires?|let's go|we('ll| will| are going|'re going| have to|'ve got)|mate|good job|well done|"
                   r"kimi|kibb\w*|lando|max|george|lewis|charles|oscar|carlos|fernando|lance|pierre|alex|nico|ollie|liam|isack|franco|gabriel|valtteri|checo|sergio|arvid)\b", _re.I)
_DRV = _re.compile(r"\b(i|i'm|i've|i'll|i'd|my|me|the car|this car|feels?|feeling|grip|weird|can't|cannot|struggling|"
                   r"what are we|what do you|why|what the)\b", _re.I)


def _text_side(text: str) -> float:
    """> 0 sounds like the engineer (instructions, information, addressing the driver), < 0 like the driver."""
    return len(_ENG.findall(text)) * 1.0 - len(_DRV.findall(text)) * 1.2


def speakers(x: np.ndarray, segs: list[dict]) -> tuple[list[str], float]:
    """Who speaks each segment. Acoustics (noise score) group segments into two voices when they clearly differ;
    what is said (instructions vs first person) decides which group is the driver; one voice = by its words."""
    if not segs:
        return [], 0.0
    scores = np.array([noise_score(x[int(s['start'] * SR):int(s['end'] * SR)]) for s in segs])
    side = np.array([_text_side(s['text']) for s in segs])
    if len(scores) >= 2:
        order = np.sort(scores)
        gaps = np.diff(order)
        k = int(np.argmax(gaps))
        if gaps[k] >= 0.02:
            thr = (order[k] + order[k + 1]) / 2
            noisy = scores > thr
            # the noisier group is the helmet mic unless the words clearly say otherwise
            vote = side[noisy].sum() - side[~noisy].sum()
            noisy_is_driver = vote <= 1.5
            labs = ['driver' if (n == noisy_is_driver) else 'engineer' for n in noisy]
            return labs, round(float(min(1.0, gaps[k] / 0.05)) * (0.9 if abs(vote) > 1 else 0.7), 2)
    total = side.sum()
    if abs(total) < 0.5:
        return ['driver'] * len(segs), 0.2            # no cue either way
    lab = 'engineer' if total > 0 else 'driver'
    return [lab] * len(segs), round(float(min(0.8, 0.35 + abs(total) * 0.1)), 2)


def analyse(mp3: Path, meta_path: Path) -> dict:
    meta = {}
    if meta_path.is_file():
        try:
            meta = json.loads(meta_path.read_text(encoding='utf-8'))
        except (OSError, ValueError):
            meta = {}
    if meta.get('segments') is not None and meta.get('waveform'):
        return meta
    x = decode(mp3)
    meta['duration'] = round(len(x) / SR, 2)
    meta['waveform'] = waveform(x)
    model = _whisper()
    segs = []
    if model is not None:
        out, _ = model.transcribe(str(mp3), language='en', beam_size=3, vad_filter=True,
                                  initial_prompt='Formula 1 team radio between a driver and race engineer.')
        for s in out:
            t = s.text.strip()
            if t and 'team radio between a driver' not in t.lower():
                segs.append(dict(start=round(s.start, 2), end=round(s.end, 2), text=t))
    labs, conf = speakers(x, segs)
    for s, lab in zip(segs, labs):
        s['speaker'] = lab
    meta['segments'] = segs
    meta['speaker_confidence'] = conf
    if not meta.get('text'):
        meta['text'] = ' '.join(s['text'] for s in segs)
    meta_path.write_text(json.dumps(meta, ensure_ascii=False), encoding='utf-8')
    return meta


def _worker():
    while True:
        mp3, url = _q.get()
        try:
            if not mp3.is_file() and url:
                mp3.parent.mkdir(parents=True, exist_ok=True)
                r = requests.get(url, timeout=20, headers={'User-Agent': 'RaceHype/1.0'})
                if r.ok and r.content:
                    mp3.write_bytes(r.content)
            if mp3.is_file():
                analyse(mp3, mp3.with_name(mp3.name + '.json'))
        except Exception:
            pass
        finally:
            with _lock:
                _pending.discard(str(mp3))


threading.Thread(target=_worker, daemon=True, name='radio-analysis').start()


def cached(mp3: Path) -> dict | None:
    p = mp3.with_name(mp3.name + '.json')
    if not p.is_file():
        return None
    try:
        m = json.loads(p.read_text(encoding='utf-8'))
    except (OSError, ValueError):
        return None
    return m if m.get('segments') is not None else None


def request(mp3: Path, url: str | None = None) -> None:
    """Queue a clip for analysis (download first when only a URL is known). Safe to call on every poll."""
    with _lock:
        if str(mp3) in _pending:
            return
        _pending.add(str(mp3))
    _q.put((mp3, url))


def enrich(event: dict, mp3: Path, url: str | None) -> dict:
    """Add segments/speakers/waveform/duration to a radio event when analysed; queue the clip otherwise."""
    m = cached(mp3)
    if m is None:
        request(mp3, url)
        return dict(event, analysed=False)
    return dict(event, analysed=True, transcript=event.get('transcript') or m.get('text', ''), segments=m.get('segments') or [],
                waveform=m.get('waveform') or [], duration=m.get('duration'), speaker_confidence=m.get('speaker_confidence', 0))


def quote_url(base: str, path: str) -> str:
    return base + urllib.parse.quote(path)
