from datetime import datetime, UTC, timedelta
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch, Mock
from urllib.error import HTTPError

import numpy as np
import weather
import pipeline
import snapshots

NOW = datetime(2026, 12, 16, 20, tzinfo=UTC)


class PipelineTests(unittest.TestCase):
  @patch("weather.time.sleep")
  def test_retry_after(self, sleep):
    response = Mock()
    response.read.return_value = b"ok"
    context = Mock()
    context.__enter__ = Mock(return_value=response)
    context.__exit__ = Mock(return_value=False)
    error = HTTPError("url", 429, "", {"Retry-After": "65"}, None)
    with patch("weather.urlopen", side_effect=[error, context]):
      self.assertEqual(weather.fetch("https://example.org"), b"ok")
    sleep.assert_called_once_with(65)

  @patch("weather.time.sleep")
  @patch("weather.WIDTH", 2)
  @patch("weather.HEIGHT", 2)
  def test_resume_and_reuse(self, sleep):
    with TemporaryDirectory() as tmp:
      cache = Path(tmp)
      grid = np.full((2, 2), 270.)
      with patch("weather.historical_field", side_effect=[grid, TimeoutError()]):
        with self.assertRaises(TimeoutError):
          weather.climatology(NOW, cache)
      with patch("weather.historical_field", return_value=grid) as field:
        for _ in range(2):
          np.testing.assert_array_equal(weather.climatology(NOW, cache), grid)
        self.assertEqual(field.call_count, 29)
        field.reset_mock()
        weather.climatology(datetime(2024, 2, 29, tzinfo=UTC), cache)
        self.assertEqual(field.call_count, 8)

  def test_missing_inventory(self):
    error = HTTPError("url", 404, "", {}, None)
    with patch("weather.fetch", side_effect=error), patch("weather.mirror_field") as mirror:
      weather.historical_field(NOW)
      mirror.assert_called_once_with(NOW)

  def test_unindexed_month(self):
    from contextlib import nullcontext
    import calendar
    count = calendar.monthrange(NOW.year, NOW.month)[1] * 28
    def record(i):
      return b"GRIB" + i.to_bytes(4, "big") + (20).to_bytes(8, "big") + b"7777"
    data = b"".join(record(i) for i in range(count))
    def stamp(raw, date_key, time_key):
      slot = int.from_bytes(raw[4:8], "big")
      base = NOW.replace(day=1, hour=0) + timedelta(hours=6 * (slot // 7))
      return base if date_key == "dataDate" else base + timedelta(hours=slot % 7)
    def ranged(url, span, with_size=False):
      raw = data[span[0]:span[1]+1]
      return (raw, len(data)) if with_size else raw
    with TemporaryDirectory() as temp, patch("weather.fetch", side_effect=ranged) as fetch, \
        patch("weather.grib_record", side_effect=nullcontext), patch("weather.check_record"), \
        patch("weather.grib_time", side_effect=stamp):
      for attempt in range(2):
        result = weather.unindexed_record("url", NOW, Path(temp))
        self.assertEqual(stamp(result, "validityDate", ""), NOW)
      self.assertEqual(fetch.call_count, 3)

  def test_missing_baseline_does_not_download_history(self):
    with patch("pipeline.assets", return_value=set()), patch("weather.fetch") as fetch:
      with self.assertRaises(RuntimeError):
        pipeline.atmosphere(NOW)
      fetch.assert_not_called()

  def test_forecast_matches_normal(self):
    tag, name = pipeline.asset(NOW)
    with patch("pipeline.assets", return_value={name}), patch("weather.fetch"), \
        patch("weather.forecast_fields", return_value=(1, 2, 3)), \
        patch("pipeline.download", return_value=4) as get, patch("weather.publish") as publish:
      pipeline.atmosphere(NOW)
      get.assert_called_once_with(tag, name)
      self.assertEqual(publish.call_args.args[1], NOW)

  def test_publication_format(self):
    with TemporaryDirectory() as tmp:
      path = Path(tmp) / "latest.js"
      grid = np.zeros((721, 1440))
      stamp = datetime.now(UTC).replace(microsecond=0)
      weather.publish(path, stamp, stamp, grid + 270, grid + 269, grid, grid)
      self.assertEqual(snapshots.decode("latest", path.read_bytes())["valid"], stamp)
      with self.assertRaises(ValueError):
        snapshots.decode("latest", path.read_bytes()[:-10])

  def test_age(self):
    for layer, fields in snapshots.LAYERS.items():
      for key, limit in fields[3].items():
        dates = dict.fromkeys(fields[3], NOW)
        dates[key] -= timedelta(hours=limit)
        self.assertFalse(snapshots.check(layer, dates, NOW))
        self.assertTrue(snapshots.check(layer, dates, NOW - timedelta(seconds=1)))


if __name__ == "__main__":
  unittest.main()
