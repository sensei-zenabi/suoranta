"""Separate long-running baseline builds from time-sensitive map publication."""
from datetime import datetime, UTC, timedelta
from functools import lru_cache
from pathlib import Path
import subprocess
import sys
import time

import numpy as np
import weather
import ocean

CACHE = Path(".weather-cache")
HOUR = timedelta(hours=1)


def gh(*args):
  return subprocess.check_output(["gh", "release", *args], text=True)


@lru_cache(None)
def assets(tag, create):
  try:
    return set(gh("view", tag, "--json", "assets", "--jq", ".assets[].name").splitlines())
  except subprocess.CalledProcessError:
    if not create:
      raise
    gh("create", tag, "--latest=false", "--prerelease", "--title", tag,
       "--notes", "1991–2020 climatology. NOAA CFSR/CFSv2 and NOAA PSL. "
       "NCAR GDEX https://doi.org/10.5065/D6513W89 (CC BY 4.0), interpolated and averaged.")
    return set()


def asset(stamp, sea=False):
  if sea:
    return "oisst-v1", f"sst-{stamp:%m%d}.npz"
  return f"cfs-v1-{stamp:%m}", f"air-{stamp:%m%d%H}.npz"


def upload(tag, name, grid):
  path = CACHE / name
  np.savez_compressed(path, normal=grid.astype("<f4"))
  print(f"Uploading {name} ({path.stat().st_size} bytes)", flush=True)
  try:
    gh("upload", tag, str(path))
  except subprocess.CalledProcessError:
    # A parallel map job may have published this date first. Never overwrite.
    assets.cache_clear()
    if name not in assets(tag, True):
      raise
    stored = download(tag, name, tag == "oisst-v1")
    if not np.allclose(stored, grid, atol=0.001, equal_nan=True):
      raise ValueError(f"Conflicting release baseline {name}")
  assets(tag, True).add(name)
  path.unlink()


def download(tag, name, sea=False):
  path = CACHE / name
  gh("download", tag, "--pattern", name, "--dir", str(CACHE), "--clobber")
  with np.load(path, allow_pickle=False) as file:
    grid = file["normal"]
  if grid.shape != (ocean.ROWS if sea else weather.HEIGHT, weather.WIDTH):
    raise ValueError(f"Incorrect grid shape for {name}")
  if sea:
    if not np.isfinite(grid).any():
      raise ValueError("Empty SST normal")
    return grid
  return weather.checked_values(grid)


def prepare(now):
  start = (now + HOUR / 2).replace(minute=0, second=0, microsecond=0)
  deadline = time.monotonic() + 42 * 60
  # Finish a recent checkpoint first, provided its forecast is still useful.
  pending = [i for i in (-1, -2) if (CACHE / f"{start + i * HOUR:%m%d%H}").is_dir()]
  for offset in [*pending, *range(168)]:
    if time.monotonic() >= deadline:
      break
    stamp = start + offset * HOUR
    tag, name = asset(stamp)
    if name in assets(tag, True):
      continue
    print(f"Preparing {stamp}", flush=True)
    grid = weather.climatology(stamp, CACHE)
    upload(tag, name, grid)
    (CACHE / f"cfs-1991-2020-v1-{stamp:%m%d%H}.npy").unlink()
  # Bound checkpoint storage when a failed hour falls outside the window.
  for path in CACHE.glob("*/*.npy"):
    if time.time() - path.stat().st_mtime > 86400:
      path.unlink()


def atmosphere(now):
  # Only select forecasts with a matching calendar date and UTC hour baseline.
  for valid, run in weather.forecast_candidates(now):
    if abs(valid - now) >= 3 * HOUR:
      continue
    tag, name = asset(valid)
    try:
      ready = assets(tag, False)
    except subprocess.CalledProcessError:
      if valid.month != now.month:
        continue
      raise
    if name not in ready:
      continue
    try:
      data = weather.fetch(weather.forecast_url(valid, run), retry_delay=10)
    except weather.HTTPError as error:
      if error.code not in {400, 404, 410}:
        raise
      time.sleep(10)
      continue
    surface, east, north = weather.forecast_fields(data, valid, run)
    normal = download(tag, name)
    weather.publish(Path("data/latest.js"), valid, run, surface, normal, east, north)
    print(f"GFS {run} valid {valid}")
    return
  raise RuntimeError("No matching GFS and completed baseline within three hours")


def sea_surface(now):
  day, sst, preliminary = ocean.latest_sst(now)
  tag, name = asset(day, True)
  if name in assets(tag, True):
    normal = download(tag, name, True)
  else:
    normal = ocean.daily_normal(day)
    upload(tag, name, normal)
  current, (east, north) = ocean.latest_currents(now, CACHE)
  ocean.publish(Path("data/ocean.js"), day, current, preliminary, sst, normal, east, north)
  print(f"SST {day}, currents {current}")


if __name__ == "__main__":
  CACHE.mkdir(exist_ok=True)
  Path("data").mkdir(exist_ok=True)
  {"prepare": prepare, "air": atmosphere, "sea": sea_surface}[sys.argv[1]](datetime.now(UTC))
