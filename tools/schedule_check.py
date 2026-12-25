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


def decision(workflow, now, layers=None):
  yesterday = now.date() - timedelta(days=1)
  if workflow == "weather.yml":
    live = json.loads(subprocess.check_output([
      "curl", "-fsSL", "--max-time", "30", "--retry", "2",
      "https://www.budostack.com/data/day.json?t=" + os.environ["GITHUB_RUN_ID"]]))
    if "layers" in live:
      pending = [layer for layer, key in (("air", "latest"), ("sea", "ocean"))
                 if date.fromisoformat(live["layers"][key]) < yesterday
                 or (layer == "sea" and live.get("provisional"))]
      if layers is not None:
        layers.extend(pending)
      if not pending:
        return "current"
      if now < datetime.fromisoformat(live["updatedAt"]) + timedelta(hours=1):
        return "retry"
      return "retry" if cooling_down(workflow, now) else "ready"
    if date.fromisoformat(live["day"]) >= yesterday:
      return 'current'
    if now < datetime.fromisoformat(live["updatedAt"]) + timedelta(hours=6):
      return 'success'
  else:
    release = api("releases/tags/cfs-daily-v1")
    names = {asset["name"] for asset in release["assets"]}
    from backfill import calendar
    if all(f"daily-{day:%m%d}.npz" in names for day in calendar(now.date())):
      return 'current'
  return 'retry' if cooling_down(workflow, now) else 'ready'


def needed(workflow, now):
  return decision(workflow, now) == 'ready'


if __name__ == "__main__":
  now = datetime.now(UTC)
  layers = []
  reason = decision(sys.argv[1], now, layers) if os.environ["GITHUB_EVENT_NAME"] == "schedule" else "ready"
  with Path(os.environ["GITHUB_OUTPUT"]).open("a") as out:
    print("layers=" + json.dumps(layers or ["air", "sea"]), file=out)
    print(f"reason={reason}", file=out)
    if reason == "ready":
      print(f"day={now.date() - timedelta(days=1)}", file=out)
