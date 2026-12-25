"""Publish only fixed status messages, never workflow output or credentials."""
import json
import os
from pathlib import Path
import re
import subprocess
from functools import lru_cache


DAY = r"([0-9]{4}-[0-9]{2}-[0-9]{2})"
SOURCES = {
  "tds.gdex.ucar.edu": "NCAR GDEX",
  "thredds.rda.ucar.edu": "NCAR RDA",
  "www.ncei.noaa.gov": "NOAA NCEI",
  "comet.nefsc.noaa.gov": "NOAA ERDDAP ocean baseline",
  "downloads.psl.noaa.gov": "NOAA PSL",
  "psl.noaa.gov": "NOAA PSL",
  "nomads.ncep.noaa.gov": "NOAA NOMADS",
  "www.budostack.com": "Published site",
  "api.github.com": "GitHub API",
  "noaa-gfs-bdp-pds.s3.amazonaws.com": "GFS on AWS",
  "noaa-gfs-bdp-pds.s3.us-east-1.amazonaws.com": "GFS on AWS",
}
UNAVAILABLE = "Job log unavailable"


@lru_cache(maxsize=32)
def job_log(job_id):
  repo = os.environ.get("GITHUB_REPOSITORY")
  if repo and os.environ.get("GH_TOKEN") and str(job_id).isdigit():
    try:
      # Follow GitHub's signed redirect without forwarding the token to storage.
      return subprocess.check_output(
        ["curl", "-fsSL", "--proto", "=https", "--max-time", "20",
         "--retry", "1", "-H", "@-",
         f"https://api.github.com/repos/{repo}/actions/jobs/{job_id}/logs"],
        input=("Authorization: Bearer " + os.environ["GH_TOKEN"] + "\n").encode(),
        stderr=subprocess.DEVNULL, timeout=45).decode(errors="replace")
    except (OSError, subprocess.SubprocessError):
      pass
  return ""


def failure_reason(job_id):
  log = job_log(job_id)
  return classify(log) if log else UNAVAILABLE


def event_errors(log):
  return [" · ".join(parts) for parts in re.findall(
    r"Event failure (NASA EONET|USGS) " + DAY +
    r" (HTTP [45][0-9]{2}|Timeout|Network error|Invalid response)\b", log)]


def classify(log):
  # Ignore successful retries and errors deliberately produced by unit tests.
  errors = list(re.finditer(r"##\[error\]Process completed with exit code", log))
  if errors:
    log = log[:errors[-1].end()+4]
  groups = re.split(r"##\[group\]Run ", log)
  tail = groups[-1]
  dates = re.findall(r"DAY: " + DAY, tail)
  if not dates and "daily.py publish" not in tail:
    dates = re.findall(r"(?:Baseline |air_hour |sea_hour )" + DAY, tail)
  if not dates:
    dates = re.findall(r"DAY: " + DAY, log)
  context = dates[-1] + " UTC · " if dates else ""
  events = event_errors(tail)
  if events:
    return " / ".join(events[-2:])
  surfaces = re.findall(r"(?:warning::|##\[warning\])(solar|ice|snow) " + DAY + r" ([^\n]*)", tail)
  snow = re.findall(r"Snow baseline unavailable for " + DAY, tail)
  if surfaces or snow:
    reasons = ["ERA5 snow baseline · " + day for day in snow]
    for layer, day, detail in surfaces:
      code = re.search(r"HTTPError ([45][0-9]{2})", detail)
      reasons.append(f"GFS {layer} · {day}" + (" · HTTP " + code[1] if code else " · Grid unavailable"))
    return " / ".join(dict.fromkeys(reasons))
  match = re.search(r"RuntimeError: Waiting for OISST for " + DAY + ", received " + DAY, tail)
  if match:
    return f"Waiting for NOAA OISST {match[1]} UTC (latest received {match[2]})"
  last = tail.rsplit("Traceback (most recent call last):", 1)[-1]
  for marker, reason in (
      ("No map generated", "Neither map generated · previous publication retained"),
      ("No current map", "Neither map covers the requested day"),
      ("Ocean historical baseline unavailable", "NOAA ocean baseline unavailable"),
      ("No recent NOAA OISST", "NOAA sea temperature unavailable"),
      ("No matching RTOFS", "NOAA RTOFS · Missing hourly ocean fields"),
      ("No GFS fields", "NOAA GFS · Missing hourly atmospheric fields"),
      ("No complete daily baseline", "Daily baseline incomplete"),
      ("Daily maps overdue", "Live maps overdue · oldest period at least 66 h old"),
      ("Mixed deployments", "Published map versions differ"),
      ("Manifest and grid disagree", "Map date or version differs from manifest"),
      ("Published data changed during download", "Publication changed during download"),
      ("Insufficient coverage", "Grid coverage below minimum"),
      ("outside supported centidegree range", "Temperature or anomaly out of range"),
      ("Inconsistent mean speed", "Flow vector and speed disagree"),
      ("Inconsistent missing fields", "Grid masks disagree"),
      ("Invalid daily", "Daily grid or metadata invalid"),
      ("Wrong checkpoint day", "Cached samples belong to another day"),
      ("No space left on device", "Runner storage full"),
      ("exit code 124", "Time limit exceeded"),
      ("API rate limit exceeded", "GitHub API request limit reached"),
      ("secondary rate limit", "GitHub secondary request limit reached"),
      ("Temporary failure in name resolution", "DNS lookup failed"),
      ("CERTIFICATE_VERIFY_FAILED", "TLS certificate validation failed"),
      ("TimeoutError", "Request timed out"),
      ("timed out", "Request timed out"),
      ("Connection reset", "Remote connection reset"),
      ("JSONDecodeError", "Invalid JSON response"),
      ("Both event sources failed", "NASA EONET and USGS unavailable")):
    if marker in last:
      return context + reason
  codes = re.findall(r"(?:HTTP Error |HTTP |returned error: |HTTPError: )([45][0-9]{2})\b", last)
  if codes:
    code = codes[-1]
    hosts = re.findall(r"\b" + code + r" https://([a-z0-9.-]+)/", tail)
    source = SOURCES.get(hosts[-1], "") if hosts else ""
    if not source:
      for marker, label in (("in air_hour", "NOAA NOMADS GFS"), ("in sea_hour", "NOAA NOMADS RTOFS"),
                            ("in daily_normal", "NOAA ocean baseline"), ("in mirror_field", "NCAR"),
                            ("in historical_field", "NOAA NCEI"), ("www.budostack.com/data/", "Published site"),
                            ("api.github.com", "GitHub API")):
        if marker in last:
          source = label
          break
    meaning = {"401": "Authentication required", "403": "Access denied", "404": "File not found",
               "410": "File removed", "429": "Request limit reached"}.get(code)
    return context + " · ".join(filter(None, (source, "HTTP " + code, meaning)))
  return context + "Unclassified failure · See job log"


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
  stages.update({"surface": "Surface overlays", "publish": "Natural events", "test": "Natural event tests"})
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
      # Only publish known step labels. Commands may contain credentials.
      steps = {"Retrieve source data": "Source download", "Check published grid values and area means": "Quality check",
               "Validate and stage both maps": "Map assembly", "Fetch and validate observations": "Observation retrieval",
               "Publish only validated data": "Git push", "Publish ERA5 snow baseline after the GFS grids": "Snow baseline",
               "Validate and publish each complete raster independently": "Surface grids"}
      step = next((s for s in job.get("steps", []) if s["conclusion"] == "failure"), None)
      if step:
        label = steps.get(step["name"], "")
        if not label and str(step.get("number", "")).isdigit():
          label = "Step " + str(step["number"])
        if label and label != "Source download":
          message += " · " + label
      message += " · " + reason
    elif status == "OK" and name == "publish":
      warnings = event_errors(job_log(job["id"]))
      if warnings:
        status = "WARN"
        message += " · " + " / ".join(warnings[-2:])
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
  # Repair at most three legacy rows per run while GitHub retains their logs.
  attempts = 0
  for row in reversed(rows):
    if row[2] != "FAIL" or not (row[3].endswith(" · Cause unavailable") or
        row[3] in ("Ocean data retrieval", "Atmosphere data retrieval")):
      continue
    reason = failure_reason(row[1].split(".")[-1])
    row[3] = row[3].removesuffix(" · Cause unavailable") + " · " + reason
    attempts += 1
    if attempts == 3:
      break
  history.write_text(json.dumps(rows, ensure_ascii=False))
