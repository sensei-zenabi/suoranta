# BUDOSTACK · Powered by NOAA

An interactive world map of 2-meter air temperature anomalies and animated 10-meter winds over land and oceans.

## Preview

Open `index.html` directly to browse the saved NOAA snapshot. To preview automatic refresh, run `python3 -m http.server 8000` from the repository root and open <http://localhost:8000/>. The dashboard identifies old snapshots by their valid time and status.

## Refresh and publish

```sh
python3 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt
.venv/bin/python tools/weather.py
```

The [Pages workflow](.github/workflows/weather.yml) generates a fresh snapshot on pushes to `main`, on manual runs, and twice an hour. Set the repository's Pages source to **GitHub Actions** and configure the custom domain in the Pages settings. A failed data build leaves the last successful deployment available. Open dashboards check for a new snapshot every minute.

## Data and method

- [NOAA NOMADS](https://nomads.ncep.noaa.gov/) provides the GFS global 0.25° hourly product. Each snapshot uses the same run and valid time for the 2-meter temperature and the 10-meter eastward and northward winds. The publisher selects the available valid time closest to the UTC clock, preferring the earlier time on a tie and the latest initialization for that valid time.
- The [NOAA NCEI CFS archives](https://www.ncei.noaa.gov/products/weather-climate-models/climate-forecast-system) provide CFSR through March 2011 and CFSv2 operational analysis beginning April 2011. The [NCAR GDEX CFSR](https://gdex.ucar.edu/datasets/d093001/) and [CFSv2](https://gdex.ucar.edu/datasets/d094001/) archives supply historical fields when a source file or inventory is absent at NCEI.
- The baseline averages hourly 2-meter temperatures over 1991–2020 for the same calendar date and UTC hour. At six-hourly cycles, the NCEI archive supplies analyses. At intervening hours it supplies the associated short forecasts. February 29 uses the eight leap years in the baseline. Each field is bilinearly interpolated from its native Gaussian grid to the GFS grid with periodic longitude. At the poles it uses the nearest latitude row. GFS temperature minus this baseline gives the anomaly in °C.
- The snapshot script wraps a base64-encoded gzip payload containing a JSON header, a newline, and four grids of little-endian 16-bit integers. The anomaly and GFS temperature grids are in hundredths of a degree Celsius, followed by eastward and northward wind components in hundredths of a meter per second. Each row stores its first value followed by differences from the previous column. Rows run from 90°N to 90°S and columns from 180°W eastward at 0.25° intervals. The color scale saturates at ±10 °C and inspection shows the absolute GFS temperature and its anomaly.
- Wind speed and direction come from bilinearly interpolated vectors. Wind trails fade at the tail and move faster in stronger winds. Particles follow the interpolated field with fixed-step midpoint RK2 and maintain consistent screen density through zoom and pan. The WebGL renderer in `flow.js` accepts a projected velocity sampler, so it can also draw ocean currents from a suitable data source. Animation uses WebGL and starts off when the browser requests reduced motion.
- The world map uses the [Miller cylindrical projection](https://proj.org/en/stable/operations/projections/mill.html). Its latitude transform applies to both the geographic outlines and the anomaly grid.
- The geographic outlines use public-domain [Natural Earth 1:110m data](https://www.naturalearthdata.com/downloads/110m-cultural-vectors/110m-admin-0-countries/).

The publisher caches each completed climatology by month, day, and UTC hour under `.weather-cache/` by default. Supply `--cache` to choose another directory or `--output` to publish to another location.
