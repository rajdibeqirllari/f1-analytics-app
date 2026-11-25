"""Team radio card analysis: who speaks (driver vs race engineer) and the waveform."""
import unittest

import numpy as np

from services import radio_segments as rs


class TextSideTests(unittest.TestCase):
    def test_engineer_and_driver_cues(self):
        self.assertGreater(rs._text_side('Box this lap, box box. Keep pushing mate.'), 0)
        self.assertLess(rs._text_side("I can't feel the rear, the car is weird."), 0)


class SpeakerTests(unittest.TestCase):
    def test_single_voice_is_labelled_by_its_words(self):
        x = np.zeros(rs.SR * 3, np.float32)
        labs, conf = rs.speakers(x, [dict(start=0, end=2, text='Box box, plan B, copy?')])
        self.assertEqual(labs, ['engineer'])
        labs, _ = rs.speakers(x, [dict(start=0, end=2, text='Something weird with the car.')])
        self.assertEqual(labs, ['driver'])

    def test_noisy_segment_is_the_driver_when_voices_differ(self):
        rng = np.random.default_rng(1)
        t = np.arange(rs.SR * 2) / rs.SR
        clean = (0.3 * np.sin(2 * np.pi * 220 * t)).astype(np.float32)
        noisy = (0.1 * np.sin(2 * np.pi * 220 * t) + 0.3 * rng.standard_normal(len(t))).astype(np.float32)
        x = np.concatenate([clean, noisy])
        segs = [dict(start=0, end=2, text='OK understood.'), dict(start=2, end=4, text='OK.')]
        labs, conf = rs.speakers(x, segs)
        self.assertEqual(labs, ['engineer', 'driver'])
        self.assertGreater(conf, 0.5)

    def test_waveform_is_normalised(self):
        w = rs.waveform(np.linspace(0, 1, 6400, dtype=np.float32), bins=64)
        self.assertEqual(len(w), 64)
        self.assertTrue(all(0 <= v <= 1 for v in w))


if __name__ == '__main__':
    unittest.main()
