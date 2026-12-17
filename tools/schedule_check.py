"""Decide whether a serialized GitHub Actions workflow needs source data."""
from datetime import UTC, date, datetime, timedelta
import json
import os
from pathlib import Path
import subprocess
import sys


def api(path):
  repo = os.environ["GITHUB_REPOSITORY"]
  return json.loads(subprocess.check_output(["gh", "api", f"repos/{repo}/{path}"]))


def cooling_down(workflow, now):
  cutoff = now - timedelta(hours=1)
  runs = api(f"actions/workflows/{workflow}/runs?branch=main&status=failure&per_page=100")
  for run in runs["workflow_runs"]:
    if datetime.fromisoformat(run["updated_at"]) <= cutoff:
      continue
    jobs = api(f"actions/runs/{run['id']}/jobs?per_page=100")
    for job in jobs["jobs"]:
      for step in job.get("steps", []):
        if (step["name"] == "Retrieve source data" and step["conclusion"] == "failure"
            and datetime.fromisoformat(step["completed_at"]) > cutoff):
          return True
  return False


def needed(workflow, now):
  yesterday = now.date() - timedelta(days=1)
  if workflow == "weather.yml":
    live = json.loads(subprocess.check_output([
      "curl", "-fsSL", "--max-time", "30", "--retry", "2",
      "https://www.budostack.com/data/day.json?t=" + os.environ["GITHUB_RUN_ID"]]))
    if date.fromisoformat(live["day"]) >= yesterday:
      return False
    if now < datetime.fromisoformat(live["updatedAt"]) + timedelta(hours=6):
      return False
  else:
    release = api("releases/tags/cfs-daily-v1")
    names = {asset["name"] for asset in release["assets"]}
    if all(f"daily-{yesterday + timedelta(days=i):%m%d}.npz" in names for i in range(3)):
      return False
  return not cooling_down(workflow, now)


if __name__ == "__main__":
  now = datetime.now(UTC)
  if os.environ["GITHUB_EVENT_NAME"] != "schedule" or needed(sys.argv[1], now):
    Path(os.environ["GITHUB_OUTPUT"]).write_text(f"day={now.date() - timedelta(days=1)}\n")
  else:
    print("Already current or cooling down. Skipping source downloads.")
