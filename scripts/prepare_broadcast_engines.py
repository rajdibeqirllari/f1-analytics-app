"""Prepare local, browser-playable engine loops from the installed sound pack.

Run from the repo root: python -m scripts.prepare_broadcast_engines
v2 (services/broadcast_loops.py): onboard + exterior loop ladders on the mod's own rpm map, written to
assets/sounds/broadcast/<team>/v2 (ignored by git, served only to localhost by api/live.py). The v1 files one
level up are left in place (older builds still ask for them).
"""
import json

from services.broadcast_loops import SETS, build_profile
from services.engine_audio import ROOT, PACK


def main():
    base = ROOT / 'assets' / 'sounds' / 'broadcast'
    for team in SETS:
        out = base / team / 'v2'
        profile = build_profile(team, PACK, out)
        tmp = out / 'profile.json.tmp'
        tmp.write_text(json.dumps(profile, indent=1), encoding='utf-8')
        tmp.replace(out / 'profile.json')
        print(team, {name: [l['rpm'] for l in layers] for name, layers in profile['sets'].items()})


if __name__ == '__main__':
    main()
