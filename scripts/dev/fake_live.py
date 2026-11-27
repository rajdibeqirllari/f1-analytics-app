"""Simulated live session for 3D Broadcast motion tests: re-plays a saved recording into a GROWING file in real time,
with bursty delivery and occasional late batches, so the engine's follow mode sees real arrival jitter and has to revise
extrapolated positions (the case the reconciler in frontend/src/hype/broadcast/motion.ts exists for).

  .venv\\Scripts\\python.exe scripts\\dev\\fake_live.py --start 4400 --secs 120 --late-every 9 --late 5

Writes tmp/motiontest_fake_live.txt (message timestamps unchanged; follow mode's clock comes from them). Everything before
--start is written at once, then lines are released in batches every 0.25-1.2 s; every ~--late-every seconds one batch is
held back --late seconds (a stalled connection). Delete the file afterwards (it shows in the Live page's file list).
"""
import argparse
import random
import re
import time
from datetime import datetime
from pathlib import Path

TS = re.compile(r"'(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?)Z?'\]\s*$")


def ts_of(line: str):
    m = TS.search(line)
    if not m:
        return None
    s = m.group(1)
    if '.' in s:
        a, b = s.split('.')
        s = a + '.' + (b + '000000')[:6]
    return datetime.fromisoformat(s).timestamp()


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--src', default='outputs/live/live_2026-11-08_1804.txt')
    ap.add_argument('--out', default='tmp/motiontest_fake_live.txt')
    ap.add_argument('--start', type=float, default=4400, help='seconds after the first timestamped message')
    ap.add_argument('--secs', type=float, default=120)
    ap.add_argument('--late-every', type=float, default=9)
    ap.add_argument('--late', type=float, default=5)
    ap.add_argument('--seed', type=int, default=1)
    a = ap.parse_args()
    rnd = random.Random(a.seed)
    lines = Path(a.src).read_text(encoding='utf-8', errors='replace').splitlines(keepends=True)
    first = next(t for t in (ts_of(x) for x in lines[:5000]) if t)
    t_start = first + a.start
    out = Path(a.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    i = 0
    with out.open('w', encoding='utf-8') as f:
        while i < len(lines):
            t = ts_of(lines[i])
            if t is not None and t >= t_start:
                break
            f.write(lines[i])
            i += 1
        f.flush()
    print(f'history written ({i} lines); streaming from {a.start:.0f} s', flush=True)
    wall0 = time.time()
    pending: list[str] = []
    next_flush = wall0 + 0.5
    next_late = wall0 + a.late_every * (0.5 + rnd.random())
    hold_until = 0.0
    lates = 0
    while i < len(lines) and time.time() - wall0 < a.secs:
        now = time.time()
        rec_now = t_start + (now - wall0)
        while i < len(lines):
            t = ts_of(lines[i])
            if t is not None and t > rec_now:
                break
            pending.append(lines[i])
            i += 1
        if now >= next_late and hold_until < now:
            hold_until = now + a.late * (0.8 + 0.4 * rnd.random())
            next_late = now + a.late_every * (0.6 + 0.8 * rnd.random())
            lates += 1
        if now >= next_flush and now >= hold_until and pending:
            with out.open('a', encoding='utf-8') as f:
                f.writelines(pending)
            pending = []
            next_flush = now + 0.25 + 0.95 * rnd.random()
        time.sleep(0.02)
    print(f'done: {time.time() - wall0:.0f} s streamed, {lates} late batches', flush=True)


if __name__ == '__main__':
    main()
