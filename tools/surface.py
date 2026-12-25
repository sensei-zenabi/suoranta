"""Optional daily NOAA GFS rasters. Never import these into the NOAA map publisher."""
import gzip
import json
from datetime import UTC, date, datetime, timedelta
from pathlib import Path
import sys
import time

import numpy as np
import weather as w

HOSTS = ('https://noaa-gfs-bdp-pds.s3.amazonaws.com',
         'https://noaa-gfs-bdp-pds.s3.us-east-1.amazonaws.com')


FIELDS = {
  'solar': (':DSWRF:surface:0-6 hour ave fcst:', [(0, 4, 192), (0, 4, 7)]),
  'ice': (':ICEC:surface:anl:', [(10, 2, 0)]),
  'snow': (':SNOD:surface:anl:', [(0, 1, 11)]),
  'land': (':LAND:surface:anl:', [(2, 0, 0)]),
}


def read_field(host, run, layer):
  solar = layer == 'solar'
  lead = 6 if solar else 0
  url = f'{host}/gfs.{run:%Y%m%d}/{run:%H}/atmos/gfs.t{run:%H}z.pgrb2.0p25.f{lead:03}'
  lines = w.fetch(url + '.idx').decode().splitlines()
  token, parameters = FIELDS[layer]
  i, = [j for j, line in enumerate(lines) if token in line]
  lo, hi = [int(line.split(':')[1]) for line in lines[i:i+2]]
  if not 16 < hi - lo < 10000000:
    raise ValueError('Bad GFS range')
  with w.grib_record(w.fetch(url, (lo, hi - 1))) as m:
    def get(key):
      return w.grib.codes_get(m, key)
    print(run, layer, get('shortName'), get('units'), get('stepType'), get('stepRange'))
    if (w.grib_time(m, 'dataDate', 'dataTime') != run or
        w.grib_time(m, 'validityDate', 'validityTime') != run + timedelta(hours=lead) or
        get('typeOfLevel') != 'surface' or get('stepType') != ('avg' if solar else 'instant') or
        get('startStep') != 0 or get('endStep') != lead or
        (get('discipline'), get('parameterCategory'), get('parameterNumber')) not in parameters):
      raise ValueError('Wrong GFS parameter or interval')
    lat, lon = w.coordinates(m)
    if not (np.allclose(lat, w.LAT) and np.allclose(lon, np.arange(1440) / 4)):
      raise ValueError('Unexpected GFS grid')
    values = w.grib.codes_get_values(m).reshape(721, 1440)
    if get('bitmapPresent'):
      values[values == get('missingValue')] = np.nan
    if solar:
      if not np.all(np.isfinite(values)) or values.min() < -0.5 or values.max() > 1500:
        raise ValueError('Invalid solar flux')
    elif layer == 'snow':
      if get('units') != 'm':
        raise ValueError('Expected snow depth in metres')
    elif layer == 'land':
      if not np.all(np.isfinite(values) & (values >= 0) & (values <= 1)) or not 0.15 < values.mean() < 0.6:
        raise ValueError('Invalid land grid')
    elif np.isfinite(values).mean() < 0.45 or np.nanmin(values) < -0.001 or np.nanmax(values) > 1.001:
      raise ValueError('Invalid sea ice fraction')
    return np.roll(values, 720, axis=1)


def sample(host, run, layer):
  field = read_field(host, run, layer)
  if layer == 'snow':
    land = read_field(host, run, 'land') >= 0.5
    depth = field[land]
    if not np.all(np.isfinite(depth) & (depth >= 0) & (depth <= 60)):
      raise ValueError('Invalid land snow depth')
    return np.where(land, field, np.nan)
  return field


def daily(layer, day):
  fields = []
  for hour in (0, 6, 12, 18):
    run = datetime.combine(day, datetime.min.time(), UTC).replace(hour=hour)
    try:
      field = sample(HOSTS[0], run, layer)
    except Exception as exc:
      print('Retrying', run, repr(exc))
      time.sleep(3)
      field = sample(HOSTS[1], run, layer)
    fields.append(field)
  mean = np.mean(fields, axis=0)
  if layer == 'solar':
    if not (150 < mean.max() < 800 and 30 < mean.mean() < 400):
      raise ValueError('Implausible solar day')
    return np.rint(mean.clip(0) * 10).astype('<u2')
  if layer == 'snow':
    if np.isfinite(mean).mean() < 0.15 or np.count_nonzero(mean >= 0.01) < 100:
      raise ValueError('Missing land or snow')
    # One millimetre per unit, preserving missing cells separately from dry land.
    return np.where(np.isfinite(mean), np.rint(mean * 1000), 65535).astype('<u2')
  if not all(np.count_nonzero(part >= 0.15) > 100 for part in (mean[:160], mean[-160:])):
    raise ValueError('Missing polar ice')
  # Round down so values below 15 percent never cross the displayed threshold.
  return np.where(np.isfinite(mean), np.floor(mean.clip(0, 1) * 100 + 1e-6), 255).astype('u1')


def main(folder, dates_file=None):
  meta = json.loads(w.fetch('https://www.budostack.com/data/day.json?t=' + str(time.time_ns())))
  air, sea = [date.fromisoformat(meta['layers'][key]) for key in ('latest', 'ocean')]
  days = sorted({air, sea})
  if dates_file is not None:
    dates_file.write_text(''.join(f'{day}\n' for day in days))
  wanted = {(layer, day) for day in days for layer in ('solar', 'ice', 'snow')}
  failed = False
  for layer, day in sorted(wanted, key=lambda pair: (pair[0] == 'snow', pair)):
    suffix = '.v2.bin' if layer == 'solar' else '.bin'
    target = folder / f'{layer}-{day}{suffix}'
    if target.exists():
      continue
    try:
      if day >= datetime.now(UTC).date():
        raise ValueError('Incomplete UTC day')
      grid = daily(layer, day)
      header = dict(version=2 if layer == 'solar' else 1, layer=layer, day=str(day), cycles=[0, 6, 12, 18],
                    retrieved=datetime.now(UTC).isoformat(timespec='seconds'))
      blob = gzip.compress(json.dumps(header).encode() + b'\n' + grid.tobytes(), mtime=0)
      physical = grid / 10 if layer == 'solar' else grid[grid != (65535 if layer == 'snow' else 255)]
      print(target, len(blob), physical.min(), physical.max(), physical.mean())
      tmp = target.with_suffix('.tmp')
      tmp.write_bytes(blob)
      tmp.replace(target)
    except Exception as exc:
      import traceback
      traceback.print_exc()
      print('::warning::', layer, day, repr(exc))
      failed = True
  if failed:
    sys.exit(1)
  cutoff = str(days[0] - timedelta(days=3))
  for path in folder.glob('*.bin'):
    if path.name.startswith(('solar-', 'ice-', 'snow-')) and path.stem.removesuffix('.v2')[-10:] < cutoff:
      path.unlink()


if __name__ == '__main__':
  main(Path(sys.argv[1]), Path(sys.argv[2]) if len(sys.argv) > 2 else None)
