"""Average all 24 corresponding hourly CFS normals for a UTC date."""
from datetime import datetime, UTC, timedelta
from subprocess import CalledProcessError
import numpy as np
import weather
from pipeline import CACHE, asset, assets, download, upload

TAG = "cfs-daily-v1"


def filename(day):
  return f"daily-{day:%m%d}.npz"


def prepare(day):
  CACHE.mkdir(exist_ok=True)
  name = filename(day)
  if name in assets(TAG, True):
    print(f"Already available: {name}")
    return
  start = datetime.combine(day, datetime.min.time(), UTC)
  total = np.zeros((weather.HEIGHT, weather.WIDTH))
  try:
    ready = assets(asset(start)[0], False)
  except CalledProcessError:
    ready = set()
  for hour in range(24):
    valid = start + hour * weather.HOUR
    print(f"Baseline {valid}", flush=True)
    tag, key = asset(valid)
    if key in ready:
      total += download(tag, key)
    else:
      total += weather.climatology(valid, CACHE)
  upload(TAG, name, weather.checked_values(total / 24))
  for path in CACHE.glob(f"cfs-1991-2020-v1-{day:%m%d}??.npy"):
    path.unlink()


if __name__ == "__main__":
  today = datetime.now(UTC).date()
  from backfill import calendar
  ready = assets(TAG, True)
  for index, day in enumerate(calendar(today)):
    if filename(day) in ready:
      continue
    prepare(day)
    # Complete urgent dates first, then at most one future date per job.
    if index >= 2:
      break
