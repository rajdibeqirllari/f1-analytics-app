"""Writes the scene track the engine serves for the 2026 Qatar GP (bundled outline -> services/scene3d Track payload) to
frontend/src/hype/broadcast/fixtures/lusail_scene_track.json, the fixture of the pit-wall regression test
(frontend/src/hype/broadcast/pit.lusail.test.ts). Run after changing the bundled outline or the racing line."""
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))
from services import scene3d as sc  # noqa: E402

tr = sc.track_from_outline(sc._bundled_outline('Qatar Grand Prix'))
out = dict(note='Scene track the engine serves for the 2026 Qatar GP (services/scene3d.track_from_outline on the bundled outline); '
                'regenerate with scripts/qatar/export_test_track.py after changing the outline.', track=tr.payload())
p = ROOT / 'frontend/src/hype/broadcast/fixtures/lusail_scene_track.json'
p.write_text(json.dumps(out), encoding='utf-8')
print(p, len(out['track']['x']), 'points')
