"""Asphalt widths for the Lusail venue and its bundled outline.

The OSM asphalt polygon (assets/3d/qatar/lusail_layout.json `edges`, measured) is 10.7-11.5 m wide through most of the
lap, below the 12 m an FIA Grade 1 circuit has as a minimum and narrower than the TV pictures read (owner, Qatar FP2
2026: "the road closes and gets small"). Where the polygon is narrower than MIN_WIDTH both edges are moved out by half
the shortfall, so the centreline (aligned to OpenF1 positions) does not move. Recorded in the manifest as reconstructed.
"""
import numpy as np

MIN_WIDTH = 12.0


def widened(left, right, min_width: float = MIN_WIDTH):
    left, right = np.asarray(left, float), np.asarray(right, float)
    short = np.maximum(0.0, min_width - (left + right))
    return left + short / 2, right + short / 2
