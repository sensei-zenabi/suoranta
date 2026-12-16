# BUDOSTACK · Powered by NOAA

An interactive world map of 2-meter air temperature anomalies and animated 10-meter winds, with an Ocean mode for sea surface temperature anomalies and surface currents.

## Preview

Open `index.html` directly to browse the saved NOAA snapshot. To preview automatic refresh, run `python3 -m http.server 8000` from the repository root and open <http://localhost:8000/>. The dashboard identifies old snapshots by their valid time and status.

## Ocean preview

After installing the Python requirements below, run `.venv/bin/python tools/ocean.py` from the repository root and select **Ocean** in the map toolbar. The command writes the local `data/ocean.js` snapshot. Run it again to fetch newer data. The dashboard checks for a newer snapshot while Ocean mode is selected.

- [NOAA NCEI OISST v2.1](https://www.ncei.noaa.gov/products/optimum-interpolation-sst) provides the latest daily sea surface temperature analysis, including preliminary data when available. The map subtracts the matching daily [NOAA PSL 1991–2020 SST normal](https://psl.noaa.gov/data/gridded/data.noaa.oisst.v2.highres.html) and saturates its color scale at ±5 °C. For February 29 it averages the February 28 and March 1 normals.
- [NOAA NOMADS RTOFS](https://www.nco.ncep.noaa.gov/pmb/products/rtofs/) provides the latest available 00 UTC zero-hour forecast of eastward and northward surface velocity. The generator averages native wet cells into quarter-degree cells and caches the result under `.weather-cache/` by valid date. The map displays the SST and current valid times independently and leaves cells without SST anomalies unshaded.

## Refresh and publish

```sh
python3 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt
.venv/bin/python tools/weather.py
.venv/bin/python tools/ocean.py
```

## Automatic publication

Set Pages to GitHub Actions and retain www.budostack.com as the custom domain. All schedules are UTC and can also be started manually on main.

- [Climatology](.github/workflows/climatology.yml) runs at 00:13, 06:13, 12:13 and 18:13. It prepares up to seven days ahead within a 42-minute work budget, sequentially. The Actions cache holds monthly inventories and partial yearly grids. Only complete averages become compressed float32 assets on monthly cfs-v1-MM prereleases. A full grid uses 4,152,960 bytes before compression. Check actual upload sizes and runner minutes during the first week.
- [Atmosphere](.github/workflows/atmosphere.yml) runs hourly at :47 and after climatology. It accepts a GFS valid time within three hours only with an exact matching normal. On initial setup start Climatology first. If a normal is missing, the old map remains visible.
- [Ocean](.github/workflows/ocean.yml) runs every three hours at :27. Daily normals are stored on the oisst-v1 prerelease. RTOFS grids are cached separately.
- [Deployment](.github/workflows/weather.yml) runs on pushes and after each successful generator. It compares validated snapshots with public copies, preserving the newest dates. Missing both copies of a layer stops deployment. No commit to main is needed to refresh data.
- [Monitoring](.github/workflows/monitor.yml) checks both public files hourly at :21, retries once, and fails at ages of 3 hours for GFS, 48 for SST or 36 for currents. Inspect run history for missed schedules as well as failures. Open tabs check every minute.

Keep the generated prereleases and their tags. Change the tag versions before changing the baseline or grid. The two normal producers need contents write access. Only publication needs Pages and OIDC permissions. Run `python tools/test_pipeline.py` for offline regression tests and `python tools/snapshots.py monitor` for live checks.

## Data and method

- [NOAA NOMADS](https://nomads.ncep.noaa.gov/) provides the GFS global 0.25° hourly product. Each snapshot uses the same run and valid time for the 2-meter temperature and the 10-meter eastward and northward winds. The publisher selects the available valid time closest to the UTC clock, preferring the earlier time on a tie and the latest initialization for that valid time.
- The [NOAA NCEI CFS archives](https://www.ncei.noaa.gov/products/weather-climate-models/climate-forecast-system) provide CFSR through March 2011 and CFSv2 operational analysis beginning April 2011. The [NCAR GDEX CFSR](https://gdex.ucar.edu/datasets/d093001/) and [CFSv2](https://gdex.ucar.edu/datasets/d094001/) archives supply historical fields when a source file or inventory is absent at NCEI.
- The baseline averages hourly 2-meter temperatures over 1991–2020 for the same calendar date and UTC hour. At six-hourly cycles, the NCEI archive supplies analyses. At intervening hours it supplies the associated short forecasts. February 29 uses the eight leap years in the baseline. Each field is bilinearly interpolated from its native Gaussian grid to the GFS grid with periodic longitude. At the poles it uses the nearest latitude row. GFS temperature minus this baseline gives the anomaly in °C.
- The snapshot script wraps a base64-encoded gzip payload containing a JSON header, a newline, and four grids of little-endian 16-bit integers. The anomaly and GFS temperature grids are in hundredths of a degree Celsius, followed by eastward and northward wind components in hundredths of a meter per second. Each row stores its first value followed by differences from the previous column. Rows run from 90°N to 90°S and columns from 180°W eastward at 0.25° intervals. The color scale saturates at ±10 °C and inspection shows the absolute GFS temperature and its anomaly.
- Wind speed and direction come from bilinearly interpolated vectors. Wind trails fade at the tail and move faster in stronger winds. Particles follow the interpolated field with fixed-step midpoint RK2 and maintain consistent screen density through zoom and pan. The WebGL renderer in `flow.js` accepts a projected velocity sampler, so it can also draw ocean currents from a suitable data source. Animation uses WebGL and starts off when the browser requests reduced motion.
- The world map uses the [Miller cylindrical projection](https://proj.org/en/stable/operations/projections/mill.html). Its latitude transform applies to both the geographic outlines and the anomaly grid.
- Atmosphere outlines use public-domain [Natural Earth 1:110m country boundaries](https://www.naturalearthdata.com/downloads/110m-cultural-vectors/110m-admin-0-countries/). Ocean mode loads the [Natural Earth 1:50m country polygons](https://www.naturalearthdata.com/downloads/50m-cultural-vectors/50m-admin-0-countries-2/) with boundary lakes removed (v5.1.1) for the land fill and borders. The fill covers both ocean layers along the coastline.

The publisher caches each completed climatology by month, day, and UTC hour under `.weather-cache/` by default. Supply `--cache` to choose another directory or `--output` to publish to another location.
