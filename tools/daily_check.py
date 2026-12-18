"""Validate the daily pair locally or at the public endpoint."""
from datetime import datetime, UTC, timedelta
from pathlib import Path
import base64
import gzip
import json
import re
import sys
import time
from urllib.request import urlopen


def inspect(key, raw):
  sea = key == "ocean"
  symbol = b"budostackOceanSnapshot" if sea else b"budostackSnapshot"
  match = re.fullmatch(rb"globalThis\." + symbol + rb" = '([A-Za-z0-9+/=]+)';\s*", raw)
  if not match:
    raise ValueError(f"Bad {key} wrapper")
  header, body = gzip.decompress(base64.b64decode(match[1], validate=True)).split(b"\n", 1)
  info = json.loads(header)
  rows = 720 if sea else 721
  start, end, updated = (datetime.fromisoformat(info[k]) for k in ("valid", "end", "updatedAt"))
  retrieved = datetime.fromisoformat(info["retrievedAt"])
  if ((info["version"], info["width"], info["height"], info["hours"]) != (6 if sea else 5, 1440, rows, 24)
      or len(body) != 1440 * rows * 10 or start.time() != datetime.min.time()
      or any(t.utcoffset() != timedelta(0) for t in (start, end, updated))
      or retrieved.utcoffset() != timedelta(0) or not end <= retrieved <= updated
      or end - start != timedelta(days=1) or not end <= updated <= datetime.now(UTC) + timedelta(minutes=5)):
    raise ValueError(f"Invalid daily {key} grids")
  return start, updated


def read(key):
  with urlopen(f"https://www.budostack.com/data/{key}.js?t={time.time_ns()}", timeout=90) as r:
    return r.read()


def validate(get):
  air, sea = [inspect(key, get(key)) for key in ("latest", "ocean")]
  if air[1] != sea[1]:
    raise ValueError("Mixed deployments")
  print("Atmosphere:", *air, "Ocean:", *sea)
  return min(air[0], sea[0])


if __name__ == "__main__":
  if sys.argv[1] == "monitor":
    if datetime.now(UTC) >= validate(read) + timedelta(hours=66):
      raise RuntimeError("Daily maps overdue")
  else:
    day = validate(lambda key: Path(f"_site/data/{key}.js").read_bytes())
    if max(inspect(k, Path(f"_site/data/{k}.js").read_bytes())[0] for k in ("latest", "ocean")).date().isoformat() != sys.argv[1]:
      raise ValueError("Unexpected UTC day")

