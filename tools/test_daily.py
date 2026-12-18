from datetime import date, datetime, UTC, timedelta
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch
import numpy as np
import daily
import daily_check

DAY = date(2024, 2, 29)


class DailyTests(unittest.TestCase):
  def test_resume_and_opposing_flows(self):
    seen = []
    def hourly(stamp):
      if stamp.hour == 5 and len(seen) == 5:
        seen.append(None)
        raise TimeoutError()
      seen.append(stamp.hour)
      unit = np.ones((1, 2))
      return unit * stamp.hour, unit * (-3 if stamp.hour < 12 else 3), unit * 0
    with TemporaryDirectory() as tmp:
      path = Path(tmp) / "sum.npz"
      with self.assertRaises(TimeoutError):
        daily.average(DAY, hourly, path)
      result = daily.average(DAY, hourly, path)
      self.assertEqual([x for x in seen if x is not None], list(range(24)))
      np.testing.assert_array_equal(result[:, 0, 0], [11.5, 0, 0, 3])
      with np.load(path) as checkpoint:
        retrieved = str(checkpoint["retrievedAt"])
      np.testing.assert_array_equal(daily.average(DAY, hourly, path), result)
      with np.load(path) as checkpoint:
        self.assertEqual(str(checkpoint["retrievedAt"]), retrieved)
      with self.assertRaises(ValueError):
        daily.average(DAY + timedelta(days=1), hourly, path)

  def test_mask(self):
    def hourly(stamp):
      return np.array([[1., np.nan if stamp.hour == 4 else 2.]]), np.zeros((1, 2))
    with TemporaryDirectory() as tmp:
      data = daily.average(DAY, hourly, Path(tmp) / "check.npz")
      self.assertTrue(np.isnan(data[2, 0, 1]))
      self.assertEqual(data[2, 0, 0], 1)

  def test_source_priority(self):
    model = np.ones((2, 2))
    with patch.object(daily.ocean, "latest_sst") as fetch:
      fetch.return_value = (DAY, model * 2, True)
      self.assertFalse(daily.select_sst(DAY, model)[2])
      fetch.return_value = (DAY - timedelta(days=1), model * 3, False)
      self.assertIs(daily.select_sst(DAY, model)[0], model)
      fetch.side_effect = TimeoutError()
      self.assertTrue(daily.select_sst(DAY, model)[2])
      with self.assertRaises(RuntimeError):
        daily.select_sst(DAY, model * np.nan)

  def test_independent_publication(self):
    import json
    import gzip
    import base64
    from contextlib import chdir
    now = datetime.now(UTC).replace(microsecond=0) - timedelta(minutes=10)
    with TemporaryDirectory() as tmp, chdir(tmp):
      folder = daily.ROOT / str(DAY)
      folder.mkdir(parents=True)
      for sea in (True, False):
        key, other = ("ocean", "latest") if sea else ("latest", "ocean")
        def make(ocean, day):
          return daily.encode(ocean, day, now.isoformat(),
                              [np.ones((720 if ocean else 721, 1440))] * 5,
                              fallback=ocean and day == DAY, retrieved=now.isoformat())
        candidate = folder / (key + ".js")
        candidate.write_bytes(make(sea, DAY))
        with patch.object(daily_check, "read", return_value=make(not sea, DAY - timedelta(days=1))):
          daily.publish(DAY)
        candidate.unlink()
        dest = Path("_site/data")
        manifest = json.loads((dest / "day.json").read_text())
        self.assertEqual(manifest["provisional"], sea)
        self.assertEqual(manifest["layers"][key], str(DAY))
        retained = (dest / (other + ".js")).read_bytes()
        header = json.loads(gzip.decompress(base64.b64decode(retained.split(b"'")[1])).split(b"\n", 1)[0])
        self.assertEqual(header["retrievedAt"], now.isoformat())
        self.assertEqual(daily_check.inspect(other, retained)[0].date(), DAY - timedelta(days=1))

  def test_surface_temperature(self):
    with daily.Dataset("test.nc", "w", diskless=True) as f:
      for axis in ("y", "x"):
        f.createDimension(axis, 2)
      for name, units, value in (("sst", "degC", 4), ("Latitude", "degrees", 0),
                                 ("Longitude", "degrees", 0), ("u_velocity", "m/s", 1),
                                 ("v_velocity", "m/s", 2)):
        field = f.createVariable(name, "f4", ("y", "x"))
        field.units = units
        field[:] = value
      t, u, v = daily.ocean.current_grid(f, include_sst=True)
      self.assertEqual([x[360, 720] for x in (t, u, v)], [4, 1, 2])

  def test_pair(self):
    now = datetime.now(UTC).isoformat()
    air = daily.encode(False, DAY, now, [np.ones((721,1440))] * 5, retrieved=now)
    sea = daily.encode(True, DAY, now, [np.ones((720,1440))] * 5, retrieved=now)
    pair = dict(latest=air, ocean=sea)
    self.assertEqual(daily_check.validate(pair.get).date(), DAY)
    pair["ocean"] = daily.encode(True, DAY + timedelta(days=1), now, [np.ones((720,1440))] * 5, retrieved=now)
    self.assertEqual(daily_check.validate(pair.get).date(), DAY)
    with self.assertRaises(ValueError):
      daily_check.inspect("latest", air[:-30])

  def test_24_hour_reference(self):
    import daily_normal as normal
    with TemporaryDirectory() as tmp, patch.object(normal, "CACHE", Path(tmp)), \
        patch.object(normal, "assets", return_value=set()), patch.object(normal, "upload") as upload, \
        patch.object(normal.weather, "HEIGHT", 1), patch.object(normal.weather, "WIDTH", 1), \
        patch.object(normal.weather, "climatology", side_effect=lambda t, _: 270 + t.hour):
      normal.prepare(DAY)
      self.assertEqual(upload.call_args.args[2].item(), 281.5)


if __name__ == "__main__":
  unittest.main()

