"""Offline build with pyshp, rasterio, numpy.
Input https://naturalearth.s3.amazonaws.com/10m_physical/ne_10m_glaciated_areas.zip (4.1.0).
"""
import json
from pathlib import Path
import sys
import numpy as np
import shapefile
from rasterio.features import rasterize
from rasterio.transform import from_origin

if __name__ == '__main__':
  with shapefile.Reader(sys.argv[1]) as source:
    image = rasterize((s.__geo_interface__ for s in source.iterShapes()),
                      out_shape=(721, 1441), all_touched=True, dtype='uint8',
                      transform=from_origin(-180.125, 90.125, .25, .25))
  image[:, 0] |= image[:, -1]
  mask = image[:, :-1].ravel()
  assert 100000 < mask.sum() < 250000
  edges = np.flatnonzero(np.diff(mask, prepend=0, append=0)).tolist()
  Path('assets/glaciers.js').write_text('// Natural Earth 4.1.0 glaciated areas. See tools/build_ice_mask.py\n'
    'globalThis.budostackGlaciers = ' + json.dumps(edges, separators=(',', ':')) + ';\n')
