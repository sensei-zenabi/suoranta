import unittest
from unittest.mock import patch
import schedule_check as check
from datetime import datetime, UTC, timedelta
import json


class ScheduleTests(unittest.TestCase):
  now = datetime(2026, 12, 31, 12, tzinfo=UTC)

  @patch.dict("os.environ", GITHUB_RUN_ID="1")
  @patch("schedule_check.subprocess.check_output")
  @patch("schedule_check.api")
  def test_weather(self, api, fetch):
    api.return_value = {"workflow_runs": []}
    for day, hour, expected in [(30, 1, False), (29, 7, False), (29, 6, True)]:
      fetch.return_value = json.dumps(dict(day=f"2026-12-{day}", updatedAt=f"2026-12-31T0{hour}:00:00Z"))
      self.assertEqual(check.needed("weather.yml", self.now), expected)

  @patch("schedule_check.api")
  @patch.dict("os.environ", GITHUB_RUN_ID="1")
  @patch("schedule_check.subprocess.check_output")
  def test_independent_retry(self, fetch, api):
    api.return_value = {"workflow_runs": []}
    for a, b, provisional, expected in [(30, 29, False, ["sea"]), (29, 30, False, ["air"]),
                                        (30, 30, True, ["sea"]), (30, 30, False, [])]:
      fetch.return_value = json.dumps(dict(layers=dict(latest=f"2026-12-{a}", ocean=f"2026-12-{b}"),
                                           provisional=provisional, updatedAt="2026-12-31T10:00:00Z"))
      layers = []
      self.assertEqual(check.decision("weather.yml", self.now, layers), "ready" if expected else "current")
      self.assertEqual(layers, expected)

  @patch("schedule_check.api")
  def test_normals(self, api):
    from backfill import calendar
    days = list(calendar(self.now.date()))
    self.assertEqual(len(set(days)), 366)
    self.assertEqual([d.strftime("%m%d") for d in days[:3]], ["1230", "1231", "0101"])
    assets = [{"name": f"daily-{day:%m%d}.npz"} for day in days]
    api.return_value = {"assets": assets, "workflow_runs": []}
    self.assertFalse(check.needed("climatology.yml", self.now))
    assets.pop()
    self.assertTrue(check.needed("climatology.yml", self.now))

  @patch("schedule_check.api")
  def test_retry(self, api):
    for seconds, name, expected in [(3599, "Retrieve source data", True),
                                     (3600, "Retrieve source data", False),
                                     (30, "Install dependencies", False)]:
      step = dict(name=name, conclusion="failure",
                  completed_at=(self.now - timedelta(seconds=seconds)).isoformat())
      api.side_effect = [{"workflow_runs": [dict(id=1, updated_at=self.now.isoformat())]},
                         {"jobs": [{"steps": [step]}]}]
      self.assertEqual(check.cooling_down("weather.yml", self.now), expected)


if __name__ == "__main__":
  unittest.main()
