"""Publish a global NOAA GFS temperature anomaly and surface wind snapshot."""
import argparse
import base64
from email.utils import parsedate_to_datetime
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
import gzip
from http.client import IncompleteRead
import json
from pathlib import Path
import re
import tempfile
from threading import Lock
import time
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode
from urllib.request import Request, urlopen

import eccodes as grib
import numpy as np
from netCDF4 import Dataset, num2date

UTC = timezone.utc
NCEI = "https://www.ncei.noaa.gov/oa"
NOMADS = "https://nomads.ncep.noaa.gov/cgi-bin/filter_gfs_0p25.pl"
NOMADS_FETCH_DELAY = 10
HOUR = timedelta(hours=1)
WIDTH, HEIGHT = 1440, 721
LON = np.linspace(-180, 180, WIDTH, endpoint=False)
LAT = np.linspace(90, -90, HEIGHT)
LAYERS = Path("data/latest.js")
NETCDF_LOCK = Lock()


def fetch(url, byte_range=None, *, retry_delay=0):
    headers = {"User-Agent": "BUDOSTACK-weather/1.0"}
    if byte_range:
        headers["Range"] = f"bytes={byte_range[0]}-{byte_range[1]}"
    for attempt in range(3):
        delay = 0
        try:
            with urlopen(Request(url, headers=headers), timeout=30) as response:
                if byte_range and (
                    response.status != 206
                    or not response.headers.get("Content-Range", "").startswith(
                        f"bytes {byte_range[0]}-{byte_range[1]}/"
                    )
                ):
                    raise ValueError(f"Unexpected response to range request for {url}")
                data = response.read()
                if byte_range and len(data) != byte_range[1] - byte_range[0] + 1:
                    raise ValueError(f"Incomplete range response for {url}")
                return data
        except HTTPError as error:
            if error.code in {404, 410, 429}:
                print(f"{error.code} {url}", flush=True)
            if error.code not in {429, 500, 502, 503, 504} or attempt == 2:
                raise
            retry = (error.headers or {}).get("Retry-After")
            if retry:
                try:
                    delay = int(retry) if retry.isdigit() else (
                        parsedate_to_datetime(retry) - datetime.now(UTC)
                    ).total_seconds()
                except (TypeError, ValueError, OverflowError):
                    pass
            if error.code == 429:
                delay = max(delay, 15 * 2 ** attempt)
        except (URLError, TimeoutError, IncompleteRead):
            if attempt == 2:
                raise
        time.sleep(max(delay, retry_delay, 2 ** attempt))


def grib_time(message, date_key, time_key):
    stamp = f"{grib.codes_get(message, date_key):08d}{grib.codes_get(message, time_key):04d}"
    return datetime.strptime(stamp, "%Y%m%d%H%M").replace(tzinfo=UTC)


@contextmanager
def grib_record(data):
    if data[:4] != b"GRIB" or int.from_bytes(data[8:16], "big") != len(data):
        raise ValueError("Expected one complete GRIB2 record")
    message = grib.codes_new_from_message(data)
    try:
        yield message
    finally:
        grib.codes_release(message)


def check_record(message, valid, level, parameter, unit, run=None):
    if (
        grib.codes_get(message, "typeOfLevel") != "heightAboveGround"
        or grib.codes_get(message, "level") != level
        or grib.codes_get(message, "paramId") != parameter
        or grib.codes_get(message, "units") != unit
        or grib_time(message, "validityDate", "validityTime") != valid
        or (run is not None and grib_time(message, "dataDate", "dataTime") != run)
    ):
        raise ValueError(f"Unexpected field or model timestamp for {valid}")


def coordinates(message):
    width, height = (grib.codes_get(message, key) for key in ("Ni", "Nj"))
    lon = grib.codes_get_array(message, "longitudes").reshape(height, width)
    lat = grib.codes_get_array(message, "latitudes").reshape(height, width)
    if not (np.allclose(lon, lon[:1, :]) and np.allclose(lat, lat[:, :1])):
        raise ValueError("Expected a rectilinear global grid")
    return lat[:, 0], lon[0]


def checked_values(temperatures):
    if not np.all(np.isfinite(temperatures) & (temperatures > 100) & (temperatures < 400)):
        raise ValueError("Temperature grid contains missing or invalid values")
    return temperatures


def interpolate(lat, lon, temperatures):
    """Bilinear interpolation with periodic longitude and nearest poleward row."""
    lat_order = np.argsort(lat)
    lon = lon % 360
    lon_order = np.argsort(lon)
    lat, lon = lat[lat_order], lon[lon_order]
    temperatures = temperatures[np.ix_(lat_order, lon_order)]
    gaps = np.diff(np.r_[lon, lon[0] + 360])
    if lat[0] > -89 or lat[-1] < 89 or gaps.min() <= 0 or gaps.max() > 2:
        raise ValueError("Historical temperature grid does not cover the globe")
    dst_lon = (LON - lon[0]) % 360 + lon[0]
    east = np.searchsorted(lon, dst_lon, side="right")
    west = east - 1
    fraction = (dst_lon - lon[west]) / (np.r_[lon, lon[0] + 360][east] - lon[west])
    rows = temperatures[:, west] * (1 - fraction) + temperatures[:, east % lon.size] * fraction
    dst_lat = np.clip(LAT, lat[0], lat[-1])
    north = np.searchsorted(lat, dst_lat, side="right").clip(1, lat.size - 1)
    south = north - 1
    fraction = ((dst_lat - lat[south]) / (lat[north] - lat[south]))[:, None]
    return rows[south] * (1 - fraction) + rows[north] * fraction


def forecast_candidates(now):
    current = now.replace(minute=0, second=0, microsecond=0)
    hours = sorted(
        (current + step * HOUR for step in range(-6, 8)),
        key=lambda valid: (abs(valid - now), valid),
    )
    for valid in hours:
        run = valid.replace(hour=valid.hour // 6 * 6)
        for _ in range(5):
            if run <= now:
                yield valid, run
            run -= 6 * HOUR


def forecast_url(valid, run):
    lead = (valid - run) // HOUR
    return NOMADS + "?" + urlencode({
        "file": f"gfs.t{run:%H}z.pgrb2.0p25.f{lead:03}",
        "dir": f"/gfs.{run:%Y%m%d}/{run:%H}/atmos",
        "var_TMP": "on",
        "var_UGRD": "on",
        "var_VGRD": "on",
        "lev_2_m_above_ground": "on",
        "lev_10_m_above_ground": "on",
    })


def forecast_fields(data, valid, run):
    fields = {}
    offset = 0
    while offset < len(data):
        length = int.from_bytes(data[offset + 8:offset + 16], "big")
        with grib_record(data[offset:offset + length]) as message:
            parameter = grib.codes_get(message, "paramId")
            if parameter in (165, 166, 167):
                is_temperature = parameter == 167
                level, unit = (2, "K") if is_temperature else (10, "m s**-1")
                check_record(message, valid, level, parameter, unit, run)
                if parameter in fields:
                    raise ValueError(f"Duplicate GFS field {parameter}")
                if not is_temperature and grib.codes_get(message, "uvRelativeToGrid") != 0:
                    raise ValueError("GFS wind components must be earth relative")
                lat, lon = coordinates(message)
                lon = (lon + 180) % 360 - 180
                order = np.argsort(lon)
                if not (np.array_equal(lat, LAT) and np.array_equal(lon[order], LON)):
                    raise ValueError("GFS response did not contain the global 0.25 degree grid")
                field = grib.codes_get_values(message).reshape(HEIGHT, WIDTH)[:, order]
                if is_temperature:
                    checked_values(field)
                elif not np.all(np.isfinite(field) & (np.abs(field) < 200)):
                    raise ValueError("GFS wind grid contains missing or invalid values")
                fields[parameter] = field
        offset += length

    if fields.keys() != {165, 166, 167}:
        raise ValueError("GFS response must contain temperature and both wind components")
    return fields[167], fields[165], fields[166]


def current_forecast(now):
    for attempt, (valid, run) in enumerate(forecast_candidates(now)):
        if attempt:
            time.sleep(NOMADS_FETCH_DELAY)
        try:
            data = fetch(forecast_url(valid, run), retry_delay=NOMADS_FETCH_DELAY)
        except HTTPError as error:
            if error.code not in {400, 404, 410}:
                raise
            continue
        return valid, run, forecast_fields(data, valid, run)
    raise RuntimeError("No matching hourly GFS temperature and wind fields are available")


def archive_urls(stamp):
    month = stamp.strftime("%Y%m")
    if month <= "201103":
        base = f"{NCEI}/prod-cfs-reanalysis/time-series/{month}/tmp2m.gdas.{month}.grb2"
        return base, base + ".inv"
    base = f"{NCEI}/prod-cfs-operational-analysis/time-series/{stamp.year}/{month}/tmp2m.gdas.{month}"
    return base + ".grib2", base + ".inv"


def select_range(inventory, target):
    lines = [line.split(":") for line in inventory.decode().splitlines() if line.strip()]
    offsets = []
    for record, following in zip(lines, lines[1:]):
        if record[3:5] != ["TMP", "2 m above ground"]:
            continue
        match = re.fullmatch(r"([1-6]) hour fcst", record[5])
        if record[5] != "anl" and not match:
            continue
        lead = int(match[1]) if match else 0
        # Analysis is preferred over a repeat of the same valid hour at lead 6.
        if lead == 6:
            continue
        run = datetime.strptime(record[2].removeprefix("d="), "%Y%m%d%H").replace(tzinfo=UTC)
        if run + lead * HOUR == target:
            offsets.append((int(record[1]), int(following[1]) - 1))
    if len(offsets) != 1:
        raise ValueError(f"Expected one historical analysis or short forecast at {target}")
    return offsets[0]


def mirror_field(target):
    month = target.strftime("%Y%m")
    if month <= "201103":
        dataset, prefix = "d093001", "tmp2m.gdas"
    else:
        dataset, prefix = "d094001", "tmp2m.cdas1"
    var = "Temperature_height_above_ground"
    path = f"/thredds/ncss/grid/files/g/{dataset}/{target.year}/{prefix}.{month}.grb2"
    query = "?" + urlencode({
        "var": var,
        "time": target.strftime("%Y-%m-%dT%H:%M:%SZ"),
        "accept": "netcdf3",
    })
    try:
        data = fetch("https://tds.gdex.ucar.edu" + path + query)
    except (URLError, TimeoutError, IncompleteRead) as error:
        if isinstance(error, HTTPError) and error.code == 429:
            raise
        data = fetch("https://thredds.rda.ucar.edu" + path + query)
    # The NetCDF C library is not thread-safe.
    with NETCDF_LOCK, Dataset("temperature.nc", memory=data) as file:
        field = file[var]
        time_axis = file["time"]
        stamp, = num2date(time_axis[:], time_axis.units)
        if (
            str(stamp) != target.strftime("%Y-%m-%d %H:%M:%S")
            or file["height_above_ground"][:].tolist() != [2.0]
            or field.units != "K"
        ):
            raise ValueError(f"Unexpected historical archive subset for {target}")
        lat, lon = (file[name][:].filled(np.nan) for name in ("latitude", "longitude"))
        temperatures = checked_values(field[0, 0].filled(np.nan))
    return interpolate(lat, lon, temperatures)


def historical_field(target, cache=None):
    url, inventory_url = archive_urls(target)
    try:
        inventory = cache / f"{target:%Y%m}.inv" if cache else None
        if inventory and inventory.exists():
            index = inventory.read_bytes()
        else:
            index = fetch(inventory_url)
            if inventory and index.startswith(b"1:0:"):
                tmp = inventory.with_suffix(".tmp")
                tmp.write_bytes(index)
                tmp.replace(inventory)
        byte_range = select_range(index, target)
        data = fetch(url, byte_range)
    except HTTPError as error:
        if error.code not in {404, 410}:
            raise
        return mirror_field(target)
    with grib_record(data) as message:
        check_record(message, target, 2, 167, "K")
        lat, lon = coordinates(message)
        field = checked_values(grib.codes_get_values(message).reshape(lat.size, lon.size))
        return interpolate(lat, lon, field)


def save_grid(path, grid):
  path.parent.mkdir(parents=True, exist_ok=True)
  tmp = path.with_suffix(".tmp")
  with tmp.open("wb") as stream:
    np.save(stream, grid, allow_pickle=False)
  tmp.replace(path)


def load_grid(path):
  data = np.load(path, allow_pickle=False)
  if data.shape != (HEIGHT, WIDTH):
    raise ValueError(f"Bad grid size in {path}")
  return checked_values(data)


def climatology(valid, cache_dir):
  key = valid.strftime("%m%d%H")
  path = cache_dir / f"cfs-1991-2020-v1-{key}.npy"
  if path.exists():
    return load_grid(path)
  partial = cache_dir / key
  partial.mkdir(parents=True, exist_ok=True)
  total = np.zeros((HEIGHT, WIDTH))
  count = 0
  for year in range(1991, 2021):
    try:
      target = valid.replace(year=year)
    except ValueError:
      continue  # February 29
    field = partial / f"{year}.npy"
    if not field.exists():
      time.sleep(1)
      save_grid(field, checked_values(historical_field(target, cache_dir)))
    total += load_grid(field)
    count += 1
  normal = total / count
  save_grid(path, normal)
  for field in partial.glob("*.npy"):
    field.unlink()
  for leftover in partial.glob("*.tmp"):
    leftover.unlink()
  partial.rmdir()
  return normal


def publish(path, valid, run, surface, normal, east, north):
    path.parent.mkdir(parents=True, exist_ok=True)
    header = {
        "version": 3,
        "valid": valid.isoformat(),
        "run": run.isoformat(),
        "width": WIDTH,
        "height": HEIGHT,
    }
    # Differences are numerically identical in kelvins and degrees Celsius.
    encoded = np.rint(np.stack((surface - normal, surface - 273.15, east, north)) * 100)
    if encoded.shape != (4, HEIGHT, WIDTH) or not np.all(np.isfinite(encoded) & (np.abs(encoded) <= 32767)):
        raise ValueError("Weather grids do not match the snapshot format")
    encoded = encoded.astype("<i2")
    # Row-wise differences compress smoothly varying weather fields losslessly.
    encoded[:, :, 1:] = np.diff(encoded, axis=2)
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as temporary:
        temp_path = Path(temporary.name)
        try:
            payload = json.dumps(header).encode() + b"\n" + encoded.tobytes()
            compressed = gzip.compress(payload, mtime=0)
            temporary.write(b"globalThis.budostackSnapshot = '" + base64.b64encode(compressed) + b"';\n")
            temporary.close()
            temp_path.chmod(0o644)
            temp_path.replace(path)
        finally:
            temp_path.unlink(missing_ok=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, default=LAYERS)
    parser.add_argument("--cache", type=Path, default=Path(".weather-cache"))
    args = parser.parse_args()
    valid, run, (surface, east, north) = current_forecast(datetime.now(UTC))
    print(f"GFS {run:%Y-%m-%d %H:%M} UTC, valid {valid:%Y-%m-%d %H:%M} UTC", flush=True)
    normal = climatology(valid, args.cache)
    publish(args.output, valid, run, surface, normal, east, north)
    print(f"Published {args.output}", flush=True)


if __name__ == "__main__":
    main()
