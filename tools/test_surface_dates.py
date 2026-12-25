import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

import numpy as np
import surface


class SurfaceDates(unittest.TestCase):
  def setUp(self):
    temp = TemporaryDirectory()
    self.addCleanup(temp.cleanup)
    self.folder = Path(temp.name)
    self.dates = self.folder / 'dates'

  def publish(self, air, sea, fail=None):
    meta = json.dumps({'layers': {'latest': air, 'ocean': sea}})
    def daily(layer, day):
      if (layer, str(day)) == fail:
        raise ValueError('simulated outage')
      return np.array([10], dtype='u1')
    with patch.object(surface.w, 'fetch', return_value=meta), patch.object(surface, 'daily', side_effect=daily) as calls:
      surface.main(self.folder, self.dates)
      return calls.call_count

  def test_shared_day(self):
    day = '2025-01-01'
    self.assertEqual(self.publish(day, day), 3)
    self.assertEqual(self.dates.read_text().splitlines(), [day])
    self.assertEqual(self.publish(day, day), 0)

  def test_split_days_and_retry(self):
    air, sea = '2025-01-05', '2024-12-31'
    old = self.folder / 'snow-normal-2024-12-27.bin'
    keep = self.folder / 'snow-normal-2024-12-28.bin'
    old.touch()
    keep.touch()
    with self.assertRaises(SystemExit), patch('traceback.print_exc'):
      self.publish(air, sea, ('ice', air))
    self.assertEqual(self.dates.read_text().splitlines(), [sea, air])
    self.assertTrue(old.exists())
    self.assertTrue((self.folder / f'snow-{air}.bin').exists())
    self.assertEqual(self.publish(air, sea), 1)
    self.assertFalse(old.exists())
    self.assertTrue(keep.exists())
    for day in (air, sea):
      for layer in ('ice', 'snow', 'solar'):
        suffix = '.v2.bin' if layer == 'solar' else '.bin'
        self.assertTrue((self.folder / f'{layer}-{day}{suffix}').exists())
    self.assertEqual(self.publish(sea, air), 0)


if __name__ == '__main__':
  unittest.main()
