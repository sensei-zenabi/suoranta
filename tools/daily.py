"""Generate independent daily maps. No partial day is publishable."""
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
import daily_check
from urllib.error import URLError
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
        if stamp.hour == 0:
          print("RTOFS fields:", [(k, getattr(v, "units", "")) for k, v in src.variables.items()])
        return ocean.current_grid(src, include_sst=True)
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
    if not np.isfinite(sample[1:] if reader is sea_hour else sample).any(axis=(1, 2)).all():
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
  updated = lambda: datetime.now(UTC).isoformat(timespec="seconds")
  if layer == "air":
    temp, u, v, speed = average(day, air_hour, path)
    with np.load(path, allow_pickle=False) as data:
      retrieved = str(data["retrievedAt"])
    normal = pipeline.download(daily_normal.TAG, daily_normal.filename(day))
    blob = encode(False, day, updated(), (temp - normal, temp - 273.15, u, v, speed),
                  retrieved=retrieved)
    key = "latest"
  else:
    modeled, *currents = average(day, sea_hour, path)
    with np.load(path, allow_pickle=False) as data:
      retrieved = str(data["retrievedAt"])
    sst, preliminary, fallback = select_sst(day, modeled)
    if not fallback:
      retrieved = updated()
    tag, key = pipeline.asset(day, True)
    if key in pipeline.assets(tag, True):
      normal = pipeline.download(tag, key, True)
    else:
      normal = ocean.daily_normal(day)
      pipeline.upload(tag, key, normal)
    blob = encode(True, day, updated(), (sst - normal, sst, *currents), preliminary,
                  retrieved=retrieved, fallback=fallback)
    key = "ocean"
  daily_check.inspect(key, blob)
  ocean.write_atomic(folder / f"{key}.js", blob)


def select_sst(day, modeled):
  try:
    received, sst, preliminary = ocean.latest_sst(midnight(day))
    if received == day:
      return sst, preliminary, False
    print(f"Waiting for OISST for {day}, received {received}")
  except (OSError, URLError, RuntimeError, ValueError) as error:
    print("OISST unavailable:", type(error).__name__)
  # A cell is usable only if its temperature survived all 24 hourly masks.
  if np.isfinite(modeled).sum() < modeled.size * 0.35:
    raise RuntimeError("Insufficient RTOFS temperature coverage for fallback")
  print("Provisional RTOFS daily temperature")
  return modeled, True, True


def encode(sea, day, updated, grids, preliminary=False, *, retrieved, fallback=False):
  if not midnight(day) + 24 * HOUR <= datetime.fromisoformat(retrieved) <= datetime.fromisoformat(updated):
    raise ValueError("Invalid source retrieval time")
  rows = 720 if sea else 721
  meta = dict(version=6 if sea else 5, valid=f"{day}T00:00:00Z",
              end=f"{day+timedelta(days=1)}T00:00:00Z", hours=24,
              updatedAt=updated, retrievedAt=retrieved, width=1440, height=rows, preliminary=bool(preliminary))
  if sea:
    meta["sstSource"] = "RTOFS" if fallback else "OISST"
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
  dest = Path("_site/data")
  dest.mkdir(parents=True, exist_ok=True)
  dates = {}
  updated = datetime.now(UTC).isoformat(timespec="seconds")
  for key in ("latest", "ocean"):
    candidate = folder / f"{key}.js"
    if candidate.exists():
      blob = candidate.read_bytes()
      start, _ = daily_check.inspect(key, blob)
      if start.date() != day:
        raise ValueError("Unexpected candidate day")
    else:
      blob = daily_check.read(key)
      start, _ = daily_check.inspect(key, blob)
      print("Retaining", key, start.date())
    dates[key] = str(start.date())
    # Shared deployment time keeps existing clients compatible. The observation
    # period and the original source retrieval time stay with each grid.
    prefix, payload = blob.split(b" = '", 1)
    header, body = gzip.decompress(base64.b64decode(payload.split(b"'")[0])).split(b"\n", 1)
    info = json.loads(header)
    if key == "ocean":
      provisional = info.get("sstSource") == "RTOFS"
    info["updatedAt"] = updated
    block = json.dumps(info).encode() + b"\n" + body
    ocean.write_atomic(dest / candidate.name,
                       prefix + b" = '" + base64.b64encode(gzip.compress(block, mtime=0)) + b"';\n")
  if not any(folder.glob("*.js")):
    raise RuntimeError("No map generated")
  if max(dates.values()) != str(day):
    raise RuntimeError("No current map")
  (dest / "day.json").write_text(json.dumps(dict(day=min(dates.values()), updatedAt=updated,
                                                  layers=dates, provisional=provisional)))


if __name__ == "__main__":
  mode, iso = sys.argv[1:]
  day = date.fromisoformat(iso)
  if day >= datetime.now(UTC).date():
    raise ValueError("Incomplete day")
  if mode == "publish":
    publish(day)
  else:
    build(mode, day)

