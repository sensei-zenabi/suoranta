"""Final gate on the actual staged, delta-coded payloads, including retained maps."""
import base64
import gzip
import json
from urllib.request import urlopen
from pathlib import Path
import numpy as np
import daily_check

MISSING = -32768


def check_fields(fields, sea, previous=None):
  rows = 720 if sea else 721
  if fields.shape != (5, rows, 1440):
    raise ValueError('Grid dimensions')
  anomaly, temp, east, north, speed = fields
  valid = temp != MISSING
  flow = speed != MISSING
  if (not np.array_equal(flow, east != MISSING) or not np.array_equal(flow, north != MISSING)
      or np.any((anomaly != MISSING) & ~valid)):
    raise ValueError('Inconsistent missing fields')
  use = anomaly != MISSING
  if min(valid.mean(), use.mean(), flow.mean()) < (.35 if sea else 1):
    raise ValueError('Insufficient coverage')
  lo, hi = (-500, 5000) if sea else (-11000, 7000)
  if (temp[valid].min() < lo or temp[valid].max() > hi or
      np.abs(anomaly[use]).max() > (5000 if sea else 9000)):
    raise ValueError('Temperature or anomaly outside supported centidegree range')
  # Three rounded components allow (sqrt(2)+1)/2 integer units.
  if (speed[flow].min() < 0 or speed[flow].max() > 15000 or
      np.any(np.hypot(east[flow].astype(float), north[flow]) > speed[flow] + 1.21)):
    raise ValueError('Inconsistent mean speed or vector')
  edges = np.clip(np.arange(rows + 1) * .25 - 90 - (0 if sea else .125), -90, 90)
  weight = np.diff(np.sin(np.deg2rad(edges)))[:, None]
  mean = (weight * np.where(use, anomaly, 0)).sum() / (weight * use).sum() / 100
  if not anomaly[use].min() - 1e-6 <= mean * 100 <= anomaly[use].max() + 1e-6:
    raise ValueError('Invalid area weighted mean')
  report = dict(coverage=round(float(valid.mean()) * 100, 2),
                anomalyCoverage=round(float(use.mean()) * 100, 2),
                flowCoverage=round(float(flow.mean()) * 100, 2), mean=round(float(mean), 6))
  warnings = []
  if sea and any(abs(report[k] - 67) > 5 for k in ('coverage', 'anomalyCoverage', 'flowCoverage')):
    warnings.append('Ocean coverage outside typical range')
  if isinstance(previous, dict) and any(
      isinstance(previous.get(k), (int, float)) and abs(report[k] - previous[k]) > 2
      for k in ('coverage', 'anomalyCoverage', 'flowCoverage')):
    warnings.append('Coverage changed by over two percentage points')
  if abs(mean) > 5:
    warnings.append('Unusual global anomaly')
  if warnings:
    report['warning'] = ' · '.join(warnings)
  return report


def validate(folder, previous=None):
  manifest = folder / 'day.json'
  info = json.loads(manifest.read_text())
  reports = {}
  for key in ('latest', 'ocean'):
    raw = (folder / (key + '.js')).read_bytes()
    start, updated = daily_check.inspect(key, raw)
    if start.date().isoformat() != info['layers'][key] or updated.isoformat() != info['updatedAt']:
      raise ValueError('Manifest and grid disagree')
    block = gzip.decompress(base64.b64decode(raw.split(b"'")[1])).split(b'\n', 1)[1]
    fields = np.frombuffer(block, '<i2').reshape(5, -1, 1440).cumsum(axis=2, dtype=np.int16)
    reports[key] = check_fields(fields, key == 'ocean', (previous or {}).get(key))
    print(key, reports[key])
  if info['day'] != min(info['layers'].values()):
    raise ValueError('Manifest period mismatch')
  info['quality'] = reports
  manifest.write_text(json.dumps(info))


if __name__ == '__main__':
  try:
    with urlopen('https://www.budostack.com/data/day.json', timeout=10) as response:
      prior = json.load(response).get('quality')
  except (OSError, ValueError, AttributeError):
    prior = None
  if not isinstance(prior, dict):
    print('Previous coverage unavailable, using absolute coverage checks')
    prior = None
  validate(Path('_site/data'), prior)
