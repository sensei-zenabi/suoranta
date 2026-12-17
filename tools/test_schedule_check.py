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
  def test_normals(self, api):
    assets = [{"name": f"daily-{day}.npz"} for day in ("1230", "1231", "0101")]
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
