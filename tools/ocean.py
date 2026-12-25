"""Generate a local NOAA ocean temperature anomaly and surface current snapshot."""
import argparse
import base64
from datetime import UTC, datetime, timedelta
import gzip
import io
import json
from pathlib import Path
import tempfile
from urllib.error import HTTPError

import numpy as np
from netCDF4 import Dataset, num2date

from weather import WIDTH, fetch

ROWS = 720
MISSING = -32768
OISST = "https://www.ncei.noaa.gov/data/sea-surface-temperature-optimum-interpolation/v2.1/access/avhrr"
NORMALS = "https://comet.nefsc.noaa.gov/erddap/griddap/noaa_psl_4e02_3713_6583.nc"
RTOFS = "https://nomads.ncep.noaa.gov/pub/data/nccf/com/rtofs/prod"
UNAVAILABLE = {404, 410}


def valid_time(axis):
    stamp, = num2date(axis[:], axis.units, getattr(axis, "calendar", "standard"))
    return datetime.fromisoformat(str(stamp)).replace(tzinfo=UTC)


def values(variable):
    return np.ma.asarray(variable[:], dtype=np.float32).filled(np.nan).squeeze()


def sst_grid(file, latitude, longitude, index=None):
    field = values(file["sst"] if index is None else file["sst"][index])
    lat, lon = values(file[latitude]), values(file[longitude])
    target_lat = 89.875 - np.arange(ROWS) / 4
    target_lon = -179.875 + np.arange(WIDTH) / 4
    lon = (lon + 180) % 360 - 180
    rows, columns = np.argsort(-lat), np.argsort(lon)
    if (field.shape != (ROWS, WIDTH) or not np.array_equal(lat[rows], target_lat)
            or not np.array_equal(lon[columns], target_lon)
            or file["sst"].units not in {"Celsius", "degrees Celsius", "degree_C", "degC", "degrees_C"}):
        raise ValueError("Unexpected NOAA SST grid")
    return field[np.ix_(rows, columns)]


def latest_sst(now):
    for delay in range(7):
        day = now.date() - timedelta(days=delay)
        path = f"{OISST}/{day:%Y%m}/oisst-avhrr-v02r01.{day:%Y%m%d}"
        for suffix in (".nc", "_preliminary.nc"):
            try:
                data = fetch(path + suffix)
            except HTTPError as error:
                if error.code not in UNAVAILABLE:
                    raise
                continue
            with Dataset("oisst.nc", memory=data) as file:
                if valid_time(file["time"]).date() != day:
                    raise ValueError(f"OISST date does not match {day}")
                return day, sst_grid(file, "lat", "lon"), suffix == "_preliminary.nc"
    raise RuntimeError("No recent NOAA OISST analysis is available")


def erddap_normal(day):
    # PSL uses a 365-day climatology. Interpolate February 29 between its adjacent days.
    if (day.month, day.day) == (2, 29):
        return (erddap_normal(day - timedelta(days=1)) + erddap_normal(day + timedelta(days=1))) / 2
    index = day.replace(year=2001).timetuple().tm_yday - 1
    data = fetch(f"{NORMALS}?sst%5B{index}%5D%5B0:719%5D%5B0:1439%5D")
    with Dataset("normal.nc", memory=data) as file:
        time = file["time"]
        if time.climo_period != "1991/01/01 - 2020/12/31":
            raise ValueError("Unexpected NOAA SST climatology period")
        return sst_grid(file, "latitude", "longitude")


def current_grid(file, include_sst=False):
    """Average available surface vectors within each quarter-degree display cell."""
    lat, lon = (values(file[name]) for name in ("Latitude", "Longitude"))
    u, v = (values(file[name]) for name in ("u_velocity", "v_velocity"))
    if (lat.ndim != 2 or not (lat.shape == lon.shape == u.shape == v.shape)
            or any(file[name].units not in {"m/s", "m s-1"} for name in ("u_velocity", "v_velocity"))):
        raise ValueError("Unexpected NOAA RTOFS surface grid")
    wet = (np.isfinite(lon) & (np.abs(lat) < 90) & (np.abs(u) < 20) & (np.abs(v) < 20))
    row = ((90 - lat[wet]) * 4).astype(np.int32)
    column = (((lon[wet] + 180) % 360) * 4).astype(np.int32)
    cell = row * WIDTH + column
    count = np.bincount(cell, minlength=ROWS * WIDTH)
    fields = []
    for vector in (u, v):
        sums = np.bincount(cell, weights=vector[wet], minlength=count.size)
        field = np.divide(sums, count, out=np.full_like(sums, np.nan, dtype=np.float32), where=count > 0)
        fields.append(field.reshape(ROWS, WIDTH))
    if include_sst:
        # Keep currents usable with OISST even if this file lacks a usable temperature.
        temp = np.full((ROWS, WIDTH), np.nan, dtype=np.float32)
        for name in ("sst", "temperature", "sea_surface_temperature", "water_temp"):
            if name not in file.variables:
                continue
            var = file[name]
            units = getattr(var, "units", "").lower().replace(" ", "").replace("_", "")
            if units not in {"c", "degc", "degreec", "degreesc", "celsius", "degreecelsius",
                             "degreescelsius", "degcelsius", "k", "kelvin"}:
                continue
            grid = values(var)
            if grid.shape != lat.shape:
                continue
            t = grid[wet]
            if units in {"k", "kelvin"}:
                t = t - 273.15
            good = (t >= -4) & (t <= 45)
            n = np.bincount(cell[good], minlength=count.size)
            sums = np.bincount(cell[good], weights=t[good], minlength=count.size)
            np.divide(sums, n, out=temp.ravel(), where=n > 0)
            break
        fields.insert(0, temp)
    return fields


def latest_currents(now, cache):
    for delay in range(4):
        day = now.date() - timedelta(days=delay)
        path = cache / f"rtofs-quarter-degree-v1-{day}.npy"
        if path.exists():
            return day, np.load(path, allow_pickle=False)
        try:
            data = fetch(f"{RTOFS}/rtofs.{day:%Y%m%d}/rtofs_glo_2ds_f000_prog.nc")
        except HTTPError as error:
            if error.code not in UNAVAILABLE:
                raise
            continue
        with Dataset("rtofs.nc", memory=data) as file:
            if valid_time(file["MT"]) != datetime.combine(day, datetime.min.time(), UTC):
                raise ValueError(f"RTOFS valid time does not match {day} 00 UTC")
            fields = current_grid(file)
        encoded = io.BytesIO()
        np.save(encoded, fields, allow_pickle=False)
        write_atomic(path, encoded.getvalue())
        return day, fields
    raise RuntimeError("No recent NOAA RTOFS surface current analysis is available")


def write_atomic(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as temporary:
        temp_path = Path(temporary.name)
        try:
            temporary.write(data)
            temporary.close()
            temp_path.chmod(0o644)
            temp_path.replace(path)
        finally:
            temp_path.unlink(missing_ok=True)


def publish(path, day, current_day, preliminary, sst, normal, east, north):
    header = {
        "updatedAt": datetime.now(UTC).isoformat(timespec="seconds"),
        "version": 4,
        "valid": f"{day}T00:00:00Z",
        "currentValid": f"{current_day}T00:00:00Z",
        "preliminary": preliminary,
        "width": WIDTH,
        "height": ROWS,
    }
    grids = np.rint(np.stack(((sst - normal) * 100, sst * 100, east * 1000, north * 1000)))
    if grids.shape != (4, ROWS, WIDTH) or not np.all(np.isfinite(grids).any(axis=(1, 2))):
        raise ValueError("Ocean grids are incomplete")
    grids = np.where(np.isfinite(grids) & (np.abs(grids) <= 32767), grids, MISSING).astype("<i2")
    grids[:, :, 1:] = np.diff(grids, axis=2)
    payload = json.dumps(header).encode() + b"\n" + grids.tobytes()
    write_atomic(path, b"globalThis.budostackOceanSnapshot = '" + base64.b64encode(gzip.compress(payload, mtime=0)) + b"';\n")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, default=Path("data/ocean.js"))
    parser.add_argument("--cache", type=Path, default=Path(".weather-cache"))
    args = parser.parse_args()
    now = datetime.now(UTC)
    day, sst, preliminary = latest_sst(now)
    normal = daily_normal(day)
    current_day, (east, north) = latest_currents(now, args.cache)
    publish(args.output, day, current_day, preliminary, sst, normal, east, north)
    print(f"Wrote {args.output} (SST {day}, surface currents {current_day} 00 UTC)")


PSL_FILE = "Datasets/noaa.oisst.v2.highres/sst.day.mean.ltm.1991-2020.nc"


def annual_normal(src, day):
  axis = src["time"]
  if (axis.climo_period != "1991/01/01 - 2020/12/31"
      or axis.units.split(" 00:")[0] != "days since 1800-01-01"
      or not np.array_equal(axis[:], np.arange(-657073, -656708))
      or src["sst"].dimensions != ("time", "lat", "lon")):
    raise ValueError("Unexpected PSL climatology axis")
  if (day.month, day.day) == (2, 29):
    return (annual_normal(src, day - timedelta(days=1))
            + annual_normal(src, day + timedelta(days=1))) / 2
  index = day.replace(year=2001).timetuple().tm_yday - 1
  grid = sst_grid(src, "lat", "lon", index)
  if (np.isfinite(grid).mean() < .5 or np.nanmin(grid) < -5 or np.nanmax(grid) > 45):
    raise ValueError("Invalid PSL SST normal")
  return grid


def annual_file():
  import subprocess
  path = Path(".psl-sst.nc")
  if path.exists():
    return path
  tmp = path.with_suffix(".part")
  for host in ("https://downloads.psl.noaa.gov/", "https://psl.noaa.gov/thredds/fileServer/"):
    try:
      subprocess.run(["curl", "-fsSL", "--retry", "1", "--connect-timeout", "20",
                      "--max-time", "480", "-o", str(tmp), host + PSL_FILE], check=True)
      with Dataset(tmp) as src:
        annual_normal(src, datetime(2001, 1, 1))
      tmp.replace(path)
      return path
    except (subprocess.CalledProcessError, OSError, ValueError, AttributeError, KeyError, RuntimeError) as exc:
      print("PSL download or validation failed", host, exc, flush=True)
    finally:
      tmp.unlink(missing_ok=True)
  raise RuntimeError("Ocean historical baseline unavailable")


def daily_normal(day):
  try:
    return erddap_normal(day)
  except (OSError, ValueError, AttributeError, KeyError, RuntimeError) as exc:
    print("ERDDAP unavailable, using NOAA PSL annual file", exc, flush=True)
  with Dataset(annual_file()) as src:
    return annual_normal(src, day)


if __name__ == "__main__":
    main()
