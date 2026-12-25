"""Calendar order, starting with the map due now. Include leap day."""
from datetime import date, timedelta


def calendar(today):
  first = today - timedelta(days=1)
  start = first.replace(year=2000)
  for offset in range(366):
    yield date(2000, 1, 1) + timedelta(days=(start.timetuple().tm_yday - 1 + offset) % 366)


if __name__ == "__main__":
  from datetime import UTC, datetime
  import ocean
  import pipeline
  import time

  pipeline.CACHE.mkdir(exist_ok=True)
  ready = pipeline.assets("oisst-v1", True)
  missing = [d for d in calendar(datetime.now(UTC).date())
             if pipeline.asset(d, True)[1] not in ready]
  if missing:
    with ocean.Dataset(ocean.annual_file()) as src:
      for day in missing:
        tag, name = pipeline.asset(day, True)
        pipeline.upload(tag, name, ocean.annual_normal(src, day))
        time.sleep(4)
