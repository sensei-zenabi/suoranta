"""Validate published maps without executing downloaded JavaScript."""
import base64
from datetime import datetime, UTC, timedelta
import gzip
import json
from pathlib import Path
import re
import sys
import time
from urllib.request import urlopen

LAYERS = {
  "latest": ("budostackSnapshot", 3, 721, {"valid": 3}),
  "ocean": ("budostackOceanSnapshot", 4, 720, {"valid": 48, "currentValid": 36}),
}


def decode(layer, raw):
  symbol, version, rows, limits = LAYERS[layer]
  match = re.fullmatch(rb"globalThis\." + symbol.encode() + rb" = '([A-Za-z0-9+/=]+)';\s*", raw)
  if not match:
    raise ValueError("Invalid snapshot wrapper")
  payload = gzip.decompress(base64.b64decode(match[1], validate=True))
  meta, grids = payload.split(b"\n", 1)
  info = json.loads(meta)
  if (info["version"], info["width"], info["height"], len(grids)) != (
      version, 1440, rows, rows * 1440 * 8):
    raise ValueError("Invalid snapshot format or length")
  dates = {key: datetime.fromisoformat(info[key]) for key in limits}
  for key, stamp in dates.items():
    if stamp.utcoffset() != timedelta(0) or stamp > datetime.now(UTC) + timedelta(hours=3):
      raise ValueError(f"Invalid {key} timestamp")
  return dates


def public(layer):
  url = f"https://www.budostack.com/data/{layer}.js?check={int(time.time())}"
  with urlopen(url, timeout=60) as response:
    raw = response.read()
  return decode(layer, raw), raw


def check(layer, dates, now):
  ok = True
  for key, stamp in dates.items():
    age = (now - stamp).total_seconds() / 3600
    fresh = age < LAYERS[layer][3][key]
    print(f"{'' if fresh else '::error::'}{layer} {key} {stamp} age {age:.2f} h")
    ok &= fresh
  return ok


def assemble(layer):
  path = Path(f"data/{layer}.js")
  try:
    previous, raw = public(layer)
  except Exception as exc:
    print(f"::warning::Cannot retrieve live {layer}: {exc}")
    previous = None
  if path.exists():
    candidate = path.read_bytes()
    dates = decode(layer, candidate)
    if previous is None or all(dates[k] >= previous[k] for k in dates):
      raw = candidate
    else:
      print(f"::warning::Ignoring older {layer} snapshot")
  elif previous is None:
    raise RuntimeError(f"No valid copy of {layer}")
  (Path("_site") / path).write_bytes(raw)


if __name__ == "__main__":
  mode = sys.argv[1]
  ok = True
  for layer in sys.argv[2:] or LAYERS:
    try:
      if mode == "assemble":
        assemble(layer)
      else:
        dates = public(layer)[0] if mode == "monitor" else decode(
          layer, Path(f"data/{layer}.js").read_bytes())
        ok &= check(layer, dates, datetime.now(UTC))
    except Exception as exc:
      print(f"::error::{layer}: {exc}")
      ok = False
  sys.exit(0 if ok else 1)
