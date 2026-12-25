import unittest
from unittest.mock import patch
from activity import classify, merge


class Diagnostics(unittest.TestCase):
  def test_terminal_failure_only(self):
    log = """##[group]Run daily_normal.py
Baseline 2026-12-25 18:00
404 https://www.ncei.noaa.gov/SECRET
429 https://tds.gdex.ucar.edu/PRIVATE?token=SECRET
Traceback (most recent call last):
HTTP Error 404
Traceback (most recent call last):
HTTP Error 429: SECRET
##[error]Process completed with exit code 1.
##[group]Run actions/cache/save@v4"""
    self.assertEqual(classify(log), "2026-12-25 UTC · NCAR GDEX · HTTP 429 · Request limit reached")

  def test_ocean(self):
    self.assertEqual(classify("DAY: 2026-12-24\n404 https://comet.nefsc.noaa.gov/secret\nHTTP Error 404"),
                     "2026-12-24 UTC · NOAA ERDDAP ocean baseline · HTTP 404 · File not found")

  def test_test_output_does_not_override_job(self):
    reason = classify("DAY: 2026-12-24\nBaseline 2024-02-29\nHTTP Error 404\n"
                      "Traceback (most recent call last):\nRuntimeError: No map generated")
    self.assertIn("2026-12-24", reason)
    self.assertNotIn("404", reason)

  def test_overlay(self):
    self.assertEqual(classify("##[warning]snow 2026-12-24 <HTTPError 503: SECRET>"),
                     "GFS snow · 2026-12-24 · HTTP 503")

  @patch("activity.job_log", return_value="Event failure USGS 2026-12-24 HTTP 503")
  def test_partial_event_failure(self, log):
    run = dict(path="workflows/natural-events.yml", id=2, run_attempt=1)
    job = dict(id=9, name="publish", completed_at="2026-12-25", conclusion="success")
    rows = merge([], run, [job])
    self.assertEqual(rows[0][2:], ["WARN", "Natural events · USGS · 2026-12-24 · HTTP 503"])
    self.assertEqual(rows, merge(rows, run, [job]))

  @patch("activity.job_log", return_value="")
  def test_missing_log_and_unknown_step(self, log):
    run = dict(path="workflows/weather.yml", id=1, run_attempt=2)
    job = dict(id=9, name="build", completed_at="2026-12-25", conclusion="failure",
               steps=[dict(name="SECRET", number=4, conclusion="failure")])
    row = merge([], run, [job])[0]
    self.assertEqual(row[1:], ["1.2.9", "FAIL", "Map validation and staging · Step 4 · Job log unavailable"])


if __name__ == "__main__":
  unittest.main()
