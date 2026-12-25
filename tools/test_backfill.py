from datetime import date
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch
from urllib.error import HTTPError

import numpy as np
import ocean
import activity


class Baselines(unittest.TestCase):
  def test_december_recovery(self):
    with TemporaryDirectory() as tmp:
      path = Path(tmp) / "annual.nc"
      with ocean.Dataset(path, "w") as src:
        for name, axis in (("time", np.arange(-657073, -656708)),
                           ("lat", np.arange(720) / 4 - 89.875),
                           ("lon", np.arange(1440) / 4 + .125)):
          src.createDimension(name, len(axis))
          src.createVariable(name, "f8", (name,))[:] = axis
        src["time"].units = "days since 1800-01-01 00:00:00"
        src["time"].climo_period = "1991/01/01 - 2020/12/31"
        sst = src.createVariable("sst", "f4", ("time", "lat", "lon"),
                                 chunksizes=(1, 180, 360), zlib=True)
        sst.units = "degC"
        for index, value in [(357, 12), (58, 2), (59, 4)]:
          sst[index] = value
        sst[357, 719, 720] = 15
        self.assertEqual(ocean.annual_normal(src, date(2024, 2, 29))[0, 0], 3)
        with self.assertRaises(ValueError):
          ocean.annual_normal(src, date(2026, 12, 25))
      with patch.object(ocean, "fetch", side_effect=HTTPError("", 404, "", {}, None)), \
           patch.object(ocean, "annual_file", return_value=path):
        result = ocean.daily_normal(date(2026, 12, 24))
        self.assertEqual(result[0, 0], 15)
        self.assertEqual(result[-1, -1], 12)
      with ocean.Dataset(path, "a") as src:
        src["time"].climo_period = "1981-2010"
        with self.assertRaises(ValueError):
          ocean.annual_normal(src, date(2026, 12, 24))

  def test_log(self):
    self.assertEqual(activity.classify("in daily_normal HTTP Error 404"),
                     "NOAA ocean baseline · HTTP 404 · File not found")


if __name__ == "__main__":
  unittest.main()
