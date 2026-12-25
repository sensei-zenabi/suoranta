# BUDOSTACK · Daily NOAA anomaly maps

Atmosphere and Ocean publish together for one completed UTC day. The 0.25° grids compare daily temperatures with the corresponding calendar day in 1991–2020. The dates describe the fields, while the generation timestamp describes the website update.

## Data

- [GFS](https://www.nco.ncep.noaa.gov/pmb/products/gfs/) supplies 24 hourly 2 m temperatures and 10 m wind vectors. Use the most recent six-hour cycle for each hour, falling back through two earlier cycles. The daily air baseline averages 24 hourly CFSR/CFSv2 normals from [NOAA NCEI](https://www.ncei.noaa.gov/products/weather-climate-models/climate-forecast-system) and [NCAR GDEX CFSR](https://doi.org/10.5065/D6513W89) and [CFSv2](https://doi.org/10.5065/D6N877VB) under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). Fields are interpolated and averaged. February 29 uses eight leap days.
- [OISST v2.1](https://www.ncei.noaa.gov/products/optimum-interpolation-sst) supplies NOAA’s daily analysis, including preliminary values. Use the matching [PSL daily SST normal](https://psl.noaa.gov/data/gridded/data.noaa.oisst.v2.highres.html) and interpolate February 29 from its neighbors.
- [RTOFS](https://www.nco.ncep.noaa.gov/pmb/products/rtofs/) supplies hourly surface velocities. Average native vectors per display cell, then use 24 hours from the following cycle’s nowcast or valid-time-matched forecasts. Speed is the arithmetic mean of hourly magnitudes. Animation and direction use the resultant vector. Missing samples mask the corresponding field.
- Natural Earth supplies the public-domain coastlines and borders.

## Operations

Use GitHub Pages with GitHub Actions. Keep the cfs-daily-v1 and oisst-v1 prereleases. The climatology workflow checks at :17 and :47 UTC, prioritizing yesterday and today and then preparing one more missing air calendar date per run. It reuses monthly cfs-v1-MM assets and checkpoints. The ocean job runs on workflow changes, manual dispatch and the 05:17 UTC schedule. It splits the NOAA PSL 1991–2020 annual NetCDF into missing daily assets, including an interpolated February 29. Each successful upload survives interruptions. If a day is still missing at publication, use ERDDAP and then the [NOAA PSL annual file](https://psl.noaa.gov/thredds/catalog/Datasets/noaa.oisst.v2.highres/catalog.html) on failure. The first download is about 1.4 GB.

The weather workflow checks live data/day.json at :07, :22, :37 and :52 UTC. For layered manifests, scheduled runs retry missing layers and provisional SST after one hour. A failed manifest check stops the run before source downloads. Each workflow checks GitHub Actions history and waits one hour after its own failed source step before retrying. Keep the step name `Retrieve source data` in sync with tools/schedule_check.py. Main pushes and manual dispatch bypass these checks. Two jobs checkpoint hourly sums independently, then one job validates and deploys a single Pages artifact. A failed layer retains its previously validated map while the other can advance. Failed builds leave the published pair intact. The browser checks data/day.json once per minute. Monitoring fails when dates or generation times differ or the observation day started at least 66 hours ago.

Install requirements.txt with Python 3.12. Run python tools/test_pipeline.py and python tools/test_daily.py offline. Run python tools/daily_check.py monitor to check production. To reproduce a build locally, use an authenticated GitHub CLI in the repository and run tools/daily.py with air, sea and publish in that order, each followed by the same YYYY-MM-DD. Validate using tools/daily_check.py YYYY-MM-DD. Serve the assembled site over HTTP. The older hourly utilities produce incompatible snapshot formats and are for historical testing only.

## Natural Events

The independent natural-events workflow reads the published atmosphere day, retries NASA EONET v3 GeoJSON requests and publishes events.json on the natural-events branch hourly. Failed runs leave the previous version intact. A new day may wait until the next run. Manual recovery uses Run workflow on main. NOAA publication has no dependency on this job.

The enabled overlay checks the shared snapshot every ten minutes and caches one validated day locally. Only matching UTC observations are displayed. Marker details can request additional NASA metadata. Run node --test tools/test_events.js offline.
If no matching shared or saved snapshot exists, a direct NASA request bridges the publication delay.

Credit: U.S. Geological Survey, https://earthquake.usgs.gov/earthquakes/feed/v1.0/geojson.php. The workflow independently validates earthquakes.json for M4.5+ earthquakes during the published atmosphere day. A matching USGS dataset replaces NASA earthquake records to prevent duplicates. Only factual fields and links are retained. The source timestamp is the feed generation time.

## Solar radiation and sea ice

These optional rasters are BUDOSTACK derivatives of [NOAA GFS](https://registry.opendata.aws/noaa-gfs-bdp-pds/). Check reuse terms and credit before publishing new sources. Do not imply agency endorsement.

The surface workflow checks the published map days twice hourly. Each solar grid needs four validated 0–6 h forecast means. Ice uses four analysis times and a 15% extent threshold. Daily files on the surface-data branch contain a gzip-compressed JSON header, newline and north-to-south 1440 × 721 grid from −180°. Solar v2 (.v2.bin) stores unsigned 16-bit little-endian tenths of W/m², rounded after averaging. Ice is integer percent with 255 for missing cells. Only complete files matching the selected map day are displayed.

If a grid is missing, the browser retries and the temperature map stays available. A manual run of Daily solar and ice overlays retries missing days. Run node --test tools/test_surface.js for decoder checks.

Atmosphere and Ocean load sea ice and GFS land snow independently for their displayed dates. The publisher builds each distinct day once and retries missing grids on scheduled runs. Snow uses the mean SNOD at 00, 06, 12 and 18 UTC where LAND is at least 0.5 in all four analyses. Files use little-endian uint16 millimetres with 65535 for missing data. Shading starts at 10 mm and saturates at 500 mm. Inspection displays centimetres to one decimal.
