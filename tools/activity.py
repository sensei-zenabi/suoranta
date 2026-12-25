"""Publish only fixed status messages, never workflow output or credentials."""
import json
import os
from pathlib import Path
import re
import subprocess
from functools import lru_cache


@lru_cache(maxsize=32)
def failure_reason(job_id):
  repo = os.environ.get("GITHUB_REPOSITORY")
  if repo and os.environ.get("GH_TOKEN") and str(job_id).isdigit():
    try:
      log = subprocess.check_output(
        ["gh", "api", f"repos/{repo}/actions/jobs/{job_id}/logs"],
        stderr=subprocess.DEVNULL, timeout=15).decode(errors="replace")
      return classify(log)
    except (OSError, subprocess.SubprocessError):
      pass
  return "Cause unavailable"


def classify(log):
  day = r"([0-9]{4}-[0-9]{2}-[0-9]{2})"
  match = re.search(r"RuntimeError: Waiting for OISST for " + day + ", received " + day, log)
  if match:
    return f"Waiting for NOAA OISST {match[1]} UTC (latest received {match[2]})"
  if "in daily_normal" in log and "HTTP Error 404" in log:
    return "NOAA ocean baseline unavailable"
  for marker, reason in (
      ("Ocean historical baseline unavailable", "NOAA ocean baseline unavailable"),
      ("No map generated", "No new map generated · published maps retained"),
      ("No recent NOAA OISST", "NOAA sea temperature unavailable"),
      ("No matching RTOFS", "Missing ocean current fields"),
      ("No GFS fields", "Missing atmospheric fields"),
      ("No complete daily baseline", "Daily baseline incomplete"),
      ("Invalid daily grids", "Grid validation failed"),
      ("HTTP Error 429", "Request limit reached"),
      ("HTTP Error 404", "Requested file unavailable"),
      ("HTTP Error 5", "Remote server error"),
      ("timed out", "Request timed out"),
      ("exit code 124", "Time limit exceeded"),
      ("No space left on device", "Runner storage full")):
    if marker in log:
      return reason
  return "Cause unavailable"


def merge(history, run, jobs):
  weather = run["path"].endswith("/weather.yml")
  normals = run["path"].endswith("/climatology.yml")
  topic = "Maps" if weather else "Daily normals" if normals else "Live maps"
  prefix = f"{run['id']}.{run['run_attempt']}."
  rows = {row[1]: row for row in history if not row[1].startswith(prefix)}
  stages = {"build": "Map validation and staging", "deploy": "Map publication",
            "ocean": "Ocean baseline preparation",
            "check": "Live map freshness check", "generate": "Daily normals preparation",
            "generate (air)": "Atmosphere data preparation",
            "generate (sea)": "Ocean data preparation"}
  for job in jobs:
    name = job["name"]
    result = job["conclusion"]
    if result == "skipped":
      continue
    message = stages.get(name, topic + " update")
    if name == "target":
      message = topic + " eligibility check"
      for step in job.get("steps", []):
        if step["conclusion"] == "success" and step["name"] in (
            "Already current", "Success cooldown", "Download cooldown", "Update requested"):
          message = topic + " · " + step["name"]
    if any(s["name"] == "Retrieve source data" and s["conclusion"] == "failure"
           for s in job.get("steps", [])):
      message = message.replace("preparation", "retrieval")
    key = prefix + str(job["id"])
    status = "OK" if result == "success" else "STOP" if result == "cancelled" else "FAIL"
    if status == "FAIL":
      reason = "Time limit exceeded" if result == "timed_out" else failure_reason(job["id"])
      if name == "target":
        reason = "Eligibility check failed · " + reason
      message += " · " + reason
    elif status == "STOP":
      message += " · Cancelled"
    rows[key] = [job["completed_at"] or run["updated_at"], key, status, message]
  if not any(k.startswith(prefix) for k in rows):
    rows[prefix] = [run["updated_at"], prefix, "STOP" if run["conclusion"] == "cancelled"
                    else "OK" if run["conclusion"] == "success" else "FAIL", topic + " workflow"]
  return sorted(rows.values())[-1000:]


if __name__ == "__main__":
  root = Path(os.environ["RUNNER_TEMP"])
  run = json.loads(Path(os.environ["GITHUB_EVENT_PATH"]).read_text())["workflow_run"]
  history = root / "history.json"
  rows = merge(json.loads(history.read_text()), run, json.loads((root / "jobs.json").read_text())["jobs"])
  # Recover the most recent legacy retrieval failure while its logs are retained.
  for row in reversed(rows):
    if row[2] == "FAIL" and row[3] in ("Ocean data retrieval", "Atmosphere data retrieval"):
      reason = failure_reason(row[1].split(".")[-1])
      if reason != "Cause unavailable":
        row[3] += " · " + reason
      break
  history.write_text(json.dumps(rows, ensure_ascii=False))
