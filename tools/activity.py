"""Publish only fixed status messages, never workflow output or credentials."""
import json
import os
from pathlib import Path


def merge(history, run, jobs):
  weather = run["path"].endswith("/weather.yml")
  normals = run["path"].endswith("/climatology.yml")
  topic = "Maps" if weather else "Daily normals" if normals else "Live maps"
  prefix = f"{run['id']}.{run['run_attempt']}."
  rows = {row[1]: row for row in history if not row[1].startswith(prefix)}
  stages = {"build": "Map validation and staging", "deploy": "Map publication",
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
  history.write_text(json.dumps(rows, ensure_ascii=False))
