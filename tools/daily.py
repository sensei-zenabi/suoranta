"""Generate a matched pair of daily maps. No partial day is publishable."""
import base64
from datetime import datetime, UTC, timedelta, date
import gzip
import json
from pathlib import Path
import sys
import time

import numpy as np
from netCDF4 import Dataset
import ocean
import weather
import pipeline
import daily_normal
from weather import HOUR, HTTPError

ROOT = Path(".daily")


def midnight(day):
  return datetime.combine(day, datetime.min.time(), UTC)


def air_hour(stamp):
  cycle = stamp.replace(hour=stamp.hour // 6 * 6)
  for step in range(3):
    run = cycle - step * 6 * HOUR
    time.sleep(weather.NOMADS_FETCH_DELAY)
    try:
      raw = weather.fetch(weather.forecast_url(stamp, run), retry_delay=10)
      return weather.forecast_fields(raw, stamp, run)
    except HTTPError as exc:
      if exc.code not in ocean.UNAVAILABLE:
        raise
  raise RuntimeError(f"No GFS fields for {stamp}")


def sea_hour(stamp):
  tomorrow = stamp.date() + timedelta(days=1)
  # The following cycle's 24-hour nowcast covers 00 through 23 UTC.
  for cycle, lead in [(tomorrow, f"n{24-stamp.hour:03}"), (stamp.date(), f"f{stamp.hour:03}")]:
    url = f"{ocean.RTOFS}/rtofs.{cycle:%Y%m%d}/rtofs_glo_2ds_{lead}_prog.nc"
    time.sleep(10)
    try:
      raw = weather.fetch(url, retry_delay=10)
    except HTTPError as exc:
      if exc.code in ocean.UNAVAILABLE:
        continue
      raise
    with Dataset("rtofs.nc", memory=raw) as src:
      if ocean.valid_time(src["MT"]) == stamp:
        return ocean.current_grid(src)
  raise RuntimeError(f"No matching RTOFS fields for {stamp}")


def average(day, reader, path):
  # Persist running sums after each complete, time-validated input.
  start = 0
  if path.exists():
    with np.load(path, allow_pickle=False) as checkpoint:
      if str(checkpoint["day"]) != str(day):
        raise ValueError("Wrong checkpoint day")
      start = int(checkpoint["count"])
      if not 1 <= start <= 24:
        raise ValueError("Invalid sample count")
      total = checkpoint["total"]
  for hour in range(start, 24):
    stamp = midnight(day) + hour * HOUR
    print(f"{reader.__name__} {stamp}", flush=True)
    *temperature, east, north = reader(stamp)
    retrieved = datetime.now(UTC).isoformat(timespec="seconds")
    sample = np.stack([*temperature, east, north, np.hypot(east, north)])
    if not np.isfinite(sample).any(axis=(1, 2)).all():
      raise ValueError(f"Missing field at {stamp}")
    if hour == 0:
      total = np.zeros_like(sample, dtype=np.float64)
    total += sample
    tmp = path.with_suffix(".tmp")
    with tmp.open("wb") as stream:
      np.savez(stream, day=str(day), count=hour + 1, total=total, retrievedAt=retrieved)
    tmp.replace(path)
  # A masked sample keeps that cell masked for the entire day.
  return total / 24


def build(layer, day):
  folder = ROOT / str(day)
  folder.mkdir(parents=True, exist_ok=True)
  pipeline.CACHE.mkdir(exist_ok=True)
  path = folder / f"{layer}.npz"
  if layer == "air":
    average(day, air_hour, path)
  else:
    average(day, sea_hour, path)
    sst_day, sst, preliminary = ocean.latest_sst(midnight(day))
    if sst_day != day:
      raise RuntimeError(f"Waiting for OISST for {day}, received {sst_day}")
    retrieved = datetime.now(UTC).isoformat(timespec="seconds")
    tag, key = pipeline.asset(day, True)
    if key in pipeline.assets(tag, True):
      normal = pipeline.download(tag, key, True)
    else:
      normal = ocean.daily_normal(day)
      pipeline.upload(tag, key, normal)
    np.savez(folder / "sst.npz", day=str(day), retrievedAt=retrieved, preliminary=preliminary, sst=sst, normal=normal)


def encode(sea, day, updated, grids, preliminary=False, *, retrieved):
  if not midnight(day) + 24 * HOUR <= datetime.fromisoformat(retrieved) <= datetime.fromisoformat(updated):
    raise ValueError("Invalid source retrieval time")
  rows = 720 if sea else 721
  meta = dict(version=6 if sea else 5, valid=f"{day}T00:00:00Z",
              end=f"{day+timedelta(days=1)}T00:00:00Z", hours=24,
              updatedAt=updated, retrievedAt=retrieved, width=1440, height=rows, preliminary=bool(preliminary))
  scale = 1000 if sea else 100
  values = np.rint(np.stack(grids) * np.array([100, 100, scale, scale, scale])[:, None, None])
  good = np.isfinite(values)
  if (values.shape != (5, rows, 1440) or not good.any(axis=(1, 2)).all()
      or (not sea and not good.all()) or np.any(np.abs(values[good]) > 32767)):
    raise ValueError("Invalid daily grids")
  encoded = np.where(good, values, ocean.MISSING).astype("<i2")
  encoded[:, :, 1:] = np.diff(encoded, axis=2)
  block = json.dumps(meta).encode() + b"\n" + encoded.tobytes()
  symbol = b"budostackOceanSnapshot" if sea else b"budostackSnapshot"
  return b"globalThis." + symbol + b" = '" + base64.b64encode(gzip.compress(block, mtime=0)) + b"';\n"


def publish(day):
  folder = ROOT / str(day)
  pipeline.CACHE.mkdir(exist_ok=True)
  name = daily_normal.filename(day)
  for attempt in range(100):
    pipeline.assets.cache_clear()
    if name in pipeline.assets(daily_normal.TAG, False):
      break
    print(f"Waiting for {name}", flush=True)
    time.sleep(60)
  else:
    raise RuntimeError("No complete daily baseline")
  normal = pipeline.download(daily_normal.TAG, name)
  def complete(path):
    raise RuntimeError(f"Missing sample {path}")
  temp, u, v, speed = average(day, complete, folder / "air.npz")
  currents = average(day, complete, folder / "sea.npz")
  updated = datetime.now(UTC).isoformat(timespec="seconds")
  with np.load(folder / "air.npz", allow_pickle=False) as data:
    air = encode(False, day, updated, (temp - normal, temp - 273.15, u, v, speed),
                 retrieved=str(data["retrievedAt"]))
  with np.load(folder / "sst.npz", allow_pickle=False) as data:
    if str(data["day"]) != str(day):
      raise ValueError("Mismatched SST")
    sea = encode(True, day, updated,
                 (data["sst"] - data["normal"], data["sst"], *currents), data["preliminary"],
                 retrieved=str(data["retrievedAt"]))
  Path("_site/data").mkdir(parents=True, exist_ok=True)
  Path("_site/data/day.json").write_text(json.dumps({"day": str(day), "updatedAt": updated}))
  for key, blob in (("latest", air), ("ocean", sea)):
    ocean.write_atomic(Path("_site/data") / f"{key}.js", blob)


if __name__ == "__main__":
  mode, iso = sys.argv[1:]
  day = date.fromisoformat(iso)
  if day >= datetime.now(UTC).date():
    raise ValueError("Incomplete day")
  if mode == "publish":
    publish(day)
  else:
    build(mode, day)
