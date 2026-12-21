"""1991–2020 grid-average physical snow depth from Copernicus ERA5."""
from calendar import isleap
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, UTC, date
import gzip
import json
from pathlib import Path
import sys
import time
import numpy as np

STORE = 'gs://gcp-public-data-arco-era5/ar/full_37-1h-0p25deg-chunk-1.zarr-v3'
HOURS = [0, 6, 12, 18]


def samples(day):
  return [datetime(year, day.month, day.day, h)
          for year in range(1991, 2021)
          if (day.month, day.day) != (2, 29) or isleap(year)
          for h in HOURS]


def physical(sd, density):
  # ERA5 sd is metres of water equivalent. Convert before averaging.
  depth = np.full(sd.shape, np.nan, dtype='f8')
  depth[sd == 0] = 0
  ok = (sd > 0) & np.isfinite(density) & (density > 0)
  np.divide(sd.astype('f8') * 1e6, density, out=depth, where=ok)
  depth[depth > 60000] = np.nan
  return depth


def permanent_ice(sd, density):
  # IFS permanent snow uses 10 m water equivalent and 300 kg/m³.
  return np.isclose(sd, 10, atol=.003, rtol=0) & np.isclose(density, 300, atol=.1, rtol=0)


def normal(day):
  import xarray as xr
  ds = xr.open_zarr(STORE, chunks=None, storage_options={'token': 'anon'})
  lat = ds.latitude.values
  lon = ds.longitude.values
  if not (np.array_equal(np.sort(lat), np.arange(-90, 90.25, .25)) and
          np.array_equal(np.sort(lon % 360), np.arange(0, 360, .25))):
    raise ValueError('Unexpected ERA5 coordinates')
  rows = np.argsort(-lat)
  cols = np.argsort((lon + 180) % 360)
  mask = ds.land_sea_mask
  if 'time' in mask.dims:
    mask = mask.sel(time=samples(day)[0])
  land = mask.transpose('latitude', 'longitude').values >= .5

  def read(stamp):
    for attempt in range(3):
      try:
        fields = ds[['snow_depth', 'snow_density']].sel(time=stamp).transpose('latitude', 'longitude')
        sd, density = fields.snow_depth.values, fields.snow_density.values
        value = physical(sd, density)
        if np.isfinite(value[land]).mean() < .9 or not np.any(value[land] > 0):
          raise ValueError(f'Incomplete snow sample {stamp}')
        return value, permanent_ice(sd, density)
      except Exception:
        if attempt == 2:
          raise
        time.sleep(2 ** attempt)

  dates = samples(day)
  total = np.zeros(land.shape)
  excluded = np.zeros(land.shape, dtype=bool)
  with ThreadPoolExecutor(max_workers=4) as pool:
    for field, fixed in pool.map(read, dates):
      excluded |= fixed
      total += field
  valid = land & np.isfinite(total)
  if valid.sum() < .9 * land.sum() or land.sum() < 100000:
    raise ValueError('Incomplete normal')
  grid = np.where(valid, np.rint(total / len(dates)), 65535)
  # Missing observations retain priority over the distinct ice exclusion code.
  grid[valid & excluded] = 65534
  print('ERA5 permanent-ice exclusions', int((valid & excluded).sum()))
  return grid[np.ix_(rows, cols)].astype('<u2')


def main(folder, day):
  target = folder / f'snow-normal-{day}.bin'
  if target.exists():
    return
  grid = normal(day)
  header = dict(version=1, layer='snow-normal', day=str(day), cycles=HOURS,
                iceScreen=1, baseline='1991-2020', source='ERA5', samples=len(samples(day)),
                retrieved=datetime.now(UTC).isoformat(timespec='seconds'))
  tmp = target.with_suffix('.tmp')
  tmp.write_bytes(gzip.compress(json.dumps(header).encode() + b'\n' + grid.tobytes(), mtime=0))
  tmp.replace(target)
  print('Created', target)


if __name__ == '__main__':
  main(Path(sys.argv[1]), date.fromisoformat(sys.argv[2]))
