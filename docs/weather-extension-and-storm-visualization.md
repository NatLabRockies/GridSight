# GridSight Generic Weather Extension & Extreme-Event Storm Visualization Specification

**Status:** Draft Specification (Implementation Deferred)  
**Target Repositories:**
- Primary Extension: `GridSight` (standalone domain-agnostic extension package, e.g. `extensions/gridsight-weather` or external entry point `gridsight.extensions`)
- Downstream Thin Wrapper: `lane_county_load_forecasting` (`nlr_flexible_load_forecast/builtins/weather.py`)

---

## 1. Goals & Architectural Boundary

Manual weather CSV exports (e.g., airport METAR/ASOS downloads) are tedious and brittle for both bulk-grid analysis and distribution load forecasting. This specification defines a **domain-agnostic GridSight Weather extension (`gridsight-weather`)** that:

1. **Automates historical, forecast, ensemble, and climate weather retrieval** with **zero API keys required** by default (Open-Meteo + Iowa Environmental Mesonet ASOS + IEM Historical NEXRAD Radar), with optional OS Keychain support for a commercial `OPEN_METEO_API_KEY`.
2. **Supports configurable spatial meshes** (H3 hexagons, regular km grids, US county centroids/polygons, airport stations, and arbitrary map points) cached locally as Hive-partitioned Parquet and exposed via DuckDB (`ext_weather.*`).
3. **Delivers weather-map-grade visualizations** in GridSight's Deck.gl + MapLibre canvas—including **animated historical storm radar**, **cumulative snowfall/ice and freezing-front choropleths**, **animated wind streamlines/vectors**, and **distribution load-density mesh choropleths**—synchronized to GridSight's timeline clock alongside grid outages, line loading, and feeder forecasts.
4. **Exposes a lightweight Python/Parquet client contract** so downstream domain packages like `lane_county_load_forecasting` can integrate via a **thin wrapper** (`DataPlugin`) without duplicating HTTP clients, caching, or irradiance alignment logic—and without introducing any domain dependencies into `GridSight/server/`.

```mermaid
flowchart LR
    subgraph Sources["Free Zero-Key Weather & Radar Sources"]
        OM["Open-Meteo\n(Archive 1940+, 16d Forecast,\n35d Ensembles, CMIP6 Climate)"]
        IEM["IEM ASOS / METAR\n(Official Airport Stations\ne.g. KEUG / EUG)"]
        NEX["IEM Historical NEXRAD\n(5-min US Radar Tiles\n1995–Present)"]
        CSV["Local CSV / Parquet\n(Offline Fallback)"]
    end

    subgraph Ext["gridsight-weather (Generic GridSight Extension)"]
        FETCH["Batch Fetcher & Cache\n(Hive Parquet + GeoParquet)"]
        DUCK["DuckDB Views\next_weather.hourly\next_weather.mesh_cells\next_weather.cumulative_event"]
        VIZ["Map Layers & Controls\n(NEXRAD Radar, Mesh Choropleth,\nWind Streamlines, Storm Presets)"]
    end

    subgraph Downstream["Downstream Consumers"]
        BULK["GridSight Bulk Grid\n(County/BA Weather, Hub-Height Wind,\nWinter Storm Uri Playback)"]
        FLF["lane_county_load_forecasting\n(Thin builtins/weather.py Wrapper\nfor AMI Segmentation & Chronos-2)"]
    end

    OM --> FETCH
    IEM --> FETCH
    CSV --> FETCH
    FETCH --> DUCK
    DUCK --> VIZ
    NEX --> VIZ
    DUCK --> BULK
    VIZ --> BULK
    FETCH --> FLF
    DUCK --> FLF
```

### Core Constraints
- **`GridSight/server/` remains 100% domain-agnostic:** All weather fetching, spatial meshing, and DuckDB table registration live inside the `gridsight-weather` extension using standard `GridSightExtensionBase` capabilities (`DATA_PROVIDER`, `DUCKDB_TABLES`, `AI_QUERYABLE`, `TOOLS`, `UI_PANELS`).
- **Lossless storage:** Raw observations and reanalysis values are stored in UTC without mutating or clipping physical values.
- **Zero-copy sharing:** Cached Hive-partitioned Parquet files under `$DATA_DIR/weather_cache/` are mounted directly in DuckDB and readable directly by `lane_county_load_forecasting` or local agents.

---

## 2. Supported Weather & Radar Data Sources

| Source | Endpoint / Protocol | Coverage & Resolution | Key Variables | Auth / Limits |
|---|---|---|---|---|
| **Open-Meteo Archive** | `https://archive-api.open-meteo.com/v1/archive` | Global, 1940–present, hourly (ERA5 / ERA5-Land ~9 km) | `temperature_2m`, `relative_humidity_2m`, `dew_point_2m`, `apparent_temperature`, `precipitation`, `rain`, `snowfall`, `snow_depth`, `wind_speed_10m`, `wind_direction_10m`, `wind_gusts_10m`, `wind_speed_100m`, `shortwave_radiation` (GHI), `direct_radiation` (DNI), `diffuse_radiation` (DHI), `cloud_cover` | Free (no key, ~10k calls/day non-commercial); optional `OPEN_METEO_API_KEY` via OS Keychain |
| **Open-Meteo Forecast** | `https://api.open-meteo.com/v1/forecast` | Global, 0–16 days hourly (blends **NOAA HRRR 3 km**, **NBM 2.5 km**, GFS, IFS in US) | Same hourly variables + `wind_speed_80m`, `wind_speed_120m`, `global_tilted_irradiance` (GTI) | Free (no key) / optional Keychain key |
| **Open-Meteo Ensemble** | `https://ensemble-api.open-meteo.com/v1/ensemble` | Global, 16–35 days (31–51 members: GFS / ECMWF / ICON) | Probabilistic temperature, wind, precipitation, solar percentiles (P10/P50/P90) | Free (no key) / optional Keychain key |
| **Open-Meteo Climate** | `https://climate-api.open-meteo.com/v1/climate` | Global, daily CMIP6 projections through 2050 | Daily min/max/mean temp, precip, wind, shortwave radiation for long-term 5–20 yr trend overlays | Free (no key) |
| **IEM ASOS / METAR** | `https://mesonet.agron.iastate.edu/cgi-bin/request/asos.py` | Official US/global airport stations by ICAO/FAA code (e.g. `EUG` / `KEUG`), hourly/sub-hourly | Official airport `tmpf`/`tmpc`, `dwpf`, `relh`, `sknt`/`drct`, `gust`, `p01i`, `vsby`, `wxcodes` (e.g. `FZRA`, `SN`, `PL`) | Free, no API key |
| **IEM Historical NEXRAD** | `https://mesonet.agron.iastate.edu/cache/tile.py/1.0.0/nexrad-n0q-900913-m{offset}m/{z}/{x}/{y}.png` & timestamped WMS `https://mesonet.agron.iastate.edu/cgi-bin/wms/nexrad/n0q-t.cgi?TIME=...` | CONUS composite reflectivity, **1995–present**, 5-minute UTC steps | Base reflectivity (dBZ) radar mosaic for moving rain/snow/ice storm bands | Free, no API key |
| **Local CSV / Parquet** | Local file path / glob | User-supplied airport CSV (e.g. Eugene Airport) or pre-staged Parquet | Auto-mapped via DuckDB schema inspection | Offline / air-gapped |

### Combined Station + Irradiance Mode (`source="combined"`)
Airport ASOS stations (like `KEUG`) provide ground-truth station temperature, wind, and weather codes (`FZRA`, `SN`), but **do not report solar irradiance**—which is critical for both **BTM PV** and **building thermal solar gain** (heating/cooling load).
In `combined` mode, `gridsight-weather`:
1. Fetches official hourly observations from **IEM ASOS** for the specified station (e.g., `EUG`).
2. Fetches matching hourly **Open-Meteo** `ghi_w_m2`, `dni_w_m2`, `dhi_w_m2`, `cloud_cover_pct`, `snowfall_cm`, and `snow_depth_m` at the station's coordinates.
3. Joins on UTC hour (`timestamp_utc`), using Open-Meteo to enrich irradiance and optionally gap-fill missing ASOS hours (flagged with `is_gap_filled = true`).

---

## 3. Spatial Mesh & Location Modes

`gridsight-weather` supports four location geometries through one unified `location_id` contract:

| `location_kind` | Geometry Source | Use Case | Batching Strategy |
|---|---|---|---|
| `station` | ICAO/ASOS station table (e.g., `KEUG`, `KPDX`, `KAUS`, `KDFW`) | Single-utility / airport-anchored load forecasting | 1 call per station |
| `county` | Built-in lightweight US County FIPS centroid + simplified boundary GeoParquet | Bulk-grid state/interconnect weather choropleths (e.g. ERCOT, WECC, Oregon) | Open-Meteo multi-coordinate batch (50–100 counties/request) |
| `h3_mesh` | Configurable **H3 hexagonal grid** (`resolution` 4–9) generated over a bbox, GeoJSON polygon, or active GridSight scenario extent | Distribution utility service-territory choropleths (weather **and** privacy-preserving load/forecast density) | Open-Meteo batch at H3 cell centroids |
| `rect_grid` | Regular lat/lon grid (`cell_km`, e.g., 2 km, 5 km, 15 km, 25 km) over a bbox | Smooth storm-front rasters, wind streamline grids, cumulative snow/ice maps | Open-Meteo batch at grid centroids |

### Distribution Load-Density Mesh Choropleth (Privacy-Preserving)
For distribution utilities, the same `ext_weather.mesh_cells` H3/regular mesh can spatially join any point-level load table (e.g. `ext_nlr_flf.transformers`, `ext_nlr_flf.customers`, or `ext_nlr_flf.forecast_results`) via DuckDB spatial/centroid containment:
- Produces cell-level **historical load (`kW` / `kW/km²`)**, **forecasted load growth (`ΔkW`, `%`)**, **net solar export pockets**, and **thermal headroom** without ever displaying individual customer street locations on the map.
- Reuses the exact same mesh cells as the weather overlay so users can compare **local temperature / irradiance / ice risk** directly against **local load density** cell-for-cell.

---

## 4. Canonical Schema & DuckDB Storage (`ext_weather.*`)

### On-Disk Cache Layout
```text
$DATA_DIR/weather_cache/
  manifest.json
  mesh_cells/
    region=<region_slug>/cells.geoparquet
  hourly/
    region=<region_slug>/
      year_month=<YYYY-MM>/
        part.parquet
```

### DuckDB Views Registered by `gridsight-weather`

1. **`ext_weather.hourly`** (zero-copy Hive-partitioned Parquet view):
   - `region` (`VARCHAR`, Hive partition)
   - `year_month` (`VARCHAR`, Hive partition `YYYY-MM`)
   - `location_id` (`VARCHAR` — station code, county FIPS, H3 index, or grid cell ID)
   - `location_kind` (`VARCHAR` — `station` | `county` | `h3_mesh` | `rect_grid` | `point`)
   - `lat` (`DOUBLE`), `lon` (`DOUBLE`)
   - `timestamp_utc` (`TIMESTAMP`)
   - `temp_c` (`DOUBLE`), `apparent_temp_c` (`DOUBLE`), `dewpoint_c` (`DOUBLE`)
   - `rel_humidity_pct` (`DOUBLE`)
   - `wind_speed_10m_ms` (`DOUBLE`), `wind_dir_10m_deg` (`DOUBLE`), `wind_gusts_10m_ms` (`DOUBLE`)
   - `wind_speed_100m_ms` (`DOUBLE`, nullable — bulk wind hub height)
   - `u10_ms` (`DOUBLE`), `v10_ms` (`DOUBLE`) *(precomputed zonal/meridional wind vectors for animated streamlines)*
   - `precip_mm` (`DOUBLE`), `rain_mm` (`DOUBLE`), `snowfall_cm` (`DOUBLE`), `snow_depth_m` (`DOUBLE`)
   - `freezing_rain_mm` (`DOUBLE`) *(derived: `rain_mm` when `temp_c <= 0.0` or ASOS `FZRA` flag)*
   - `ghi_w_m2` (`DOUBLE`), `dni_w_m2` (`DOUBLE`), `dhi_w_m2` (`DOUBLE`), `cloud_cover_pct` (`DOUBLE`)
   - `hdd_18c` (`DOUBLE`), `cdd_18c` (`DOUBLE`) *(heating/cooling degree hours base 18 °C / 65 °F)*
   - `source` (`VARCHAR` — `open_meteo_archive` | `open_meteo_forecast` | `iem_asos` | `combined` | `local_csv`)

2. **`ext_weather.mesh_cells`** (GeoParquet view):
   - `region`, `location_id`, `location_kind`, `label` (e.g. county name), `area_km2`, `centroid_lon`, `centroid_lat`, `geometry` (WKB polygon).

3. **`ext_weather.event_cumulative`** (SQL view / materialized helper over any user-selected event window `[event_start_utc, event_end_utc]`):
   - Computes running (time-indexed) cumulative totals per `location_id` at every `timestamp_utc` using DuckDB window functions (`SUM(...) OVER (PARTITION BY location_id ORDER BY timestamp_utc)`):
     - `cum_snowfall_cm`
     - `cum_freezing_rain_mm` (ice accumulation proxy)
     - `cum_precip_mm`
     - `cum_freezing_hours` (consecutive/total hours with `temp_c <= 0.0`)
     - `running_min_temp_c`
     - `running_max_gust_ms`

---

## 5. Extreme-Event & Weather-Map Visualization Layers

All visualization layers render in GridSight's existing Deck.gl + MapLibre stack and subscribe to GridSight's synchronized `currentTime` clock so weather moves in lockstep with power-system telemetry (outages, line flows, transformer loading, bus voltages).

### Layer 1: Historical / Live NEXRAD Storm Radar (`weather_radar`)
- **Rendering:** MapLibre raster source or Deck.gl `TileLayer` + `BitmapLayer` positioned **below** transmission/distribution vector layers (above basemap).
- **Time Sync:** Quantizes GridSight's `currentTime` to the nearest 5-minute UTC timestamp (`YYYY-MM-DDTHH:MM:00Z`) and requests the corresponding **IEM Historical NEXRAD WMS/TMS** tile (`1995–present`).
- **Pre-fetching:** Preloads `t + 1` and `t + 2` tile frames during playback for smooth animation without flicker.
- **Visual effect:** Real moving storm bands (snow, mixed precip, squall lines) sweep across Texas (Feb 2021 Winter Storm Uri) or Oregon (ice storms) directly behind the grid.

### Layer 2: Mesh / County Choropleth (`weather_choropleth`)
- **Rendering:** Deck.gl `H3HexagonLayer` / `GeoJsonLayer` (or smooth `BitmapLayer` rasterized from the regular grid for contour-like aesthetics) with configurable opacity (default `0.55`), optional 3D extrusion toggle, and meteorological color ramps:
  - **Cumulative Snowfall (`cum_snowfall_cm`):** Transparent → powder blue → deep violet → magenta-white.
  - **Cumulative Ice / Freezing Rain (`cum_freezing_rain_mm`):** Transparent → cyan → electric blue → hot pink warning ramp.
  - **Temperature (`temp_c` / `temp_f`):** Diverging cold-blue / warm-amber ramp with a crisp highlighted **`0 °C / 32 °F` freezing-front contour**.
  - **Wind Gusts (`wind_gusts_10m_ms` / `wind_speed_100m_ms`):** Teal → gold → crimson gale ramp.
  - **Solar Irradiance (`ghi_w_m2`):** Slate → amber → bright solar yellow.
  - **Distribution Load Density (`load_kw_per_km2` / `forecast_delta_pct`):** Viridis / plasma choropleth over the same H3 mesh.

### Layer 3: Animated Wind Streamlines (`weather_wind`)
- **Rendering:** GPU-animated particle trails (custom Deck.gl `ParticleLayer` / WebGL wind advection over the hourly `u10_ms`/`v10_ms` or `u100_ms`/`v100_ms` texture) with a lightweight fallback to Deck.gl `IconLayer` / `PathLayer` wind barbs for low-GPU environments.
- **Time Sync:** Smoothly interpolates `u`/`v` velocity textures between consecutive hourly frames as the timeline plays.

### Built-In Historical Event Presets
To make demos and stakeholder walkthroughs one-click:
- **2021 Texas Winter Storm Uri** (`2021-02-12` to `2021-02-20`, ERCOT bbox, NEXRAD radar + cumulative snow/ice + `32 °F` front + wind gusts)
- **2024 Pacific NW / Lane County Ice Storm** (`2024-01-12` to `2024-01-19`, Oregon/Lane County bbox, `KEUG` ASOS + H3 mesh + freezing rain accumulation)
- **2021 Pacific NW Heat Dome** (`2021-06-25` to `2021-07-02`, Oregon/WECC bbox, peak temperature + solar GHI + load surge)

### View-State & Story Compatibility
- All weather layer controls (`weatherRegion`, `weatherVariable`, `radarEnabled`, `radarOpacity`, `windStreamlinesEnabled`, `cumulativeWindowStart`, `meshResolution`) will be captured/restored in `web/src/lib/viewState.js` (`captureViewState` / `applyViewState`) with Vitest coverage.
- Ships with a mandatory Feature Walkthrough Story (`scripts/seed_weather_storm_story.py` + `examples/stories/weather_storm.gridsight-story.json`) stepping through: (1) baseline grid view, (2) county/mesh weather choropleth, (3) historical NEXRAD storm radar playback, (4) cumulative snow/ice + wind streamlines during Winter Storm Uri, and (5) distribution H3 load-density + weather comparison.

---

## 6. Extension Tools (`Capability.TOOLS`) & Credentials

### Credentials (Optional — Zero Required for Default Use)
- `OPEN_METEO_API_KEY` (`secret=True`, `required=False`): Stored in GridSight OS Keychain; only needed if using Open-Meteo's commercial API tier for very large national sweeps.

### Tools Exposed to UI & AI Agents
| Tool | Inputs | Behavior |
|---|---|---|
| `fetch_station_weather` | `station_id` (e.g. `"KEUG"`), `start_date`, `end_date`, `source` (`"combined"` \| `"open_meteo"` \| `"iem_asos"`), `region` | Fetches hourly weather + irradiance, writes Hive Parquet cache, refreshes `ext_weather.hourly` |
| `fetch_mesh_weather` | `bbox` (or `scenario`), `start_date`, `end_date`, `mesh_kind` (`"h3_mesh"` \| `"rect_grid"` \| `"county"`), `resolution` / `cell_km`, `include_forecast`, `region` | Generates mesh polygons, batch-fetches Open-Meteo hourly data for all cell centroids, caches Parquet + GeoParquet |
| `build_event_accumulation` | `region`, `event_start_utc`, `event_end_utc` | Materializes/updates `ext_weather.event_cumulative` (cumulative snowfall, freezing rain, freezing hours, min temp, peak wind gusts) |
| `aggregate_load_to_mesh` | `region`, `source_table` (e.g. `ext_nlr_flf.transformers` / `forecast_results`), `value_col` | Spatially aggregates point load/forecast data into `ext_weather.mesh_cells` for privacy-preserving choropleth rendering |
| `list_weather_caches` | *(none)* | Lists cached regions, date ranges, location counts, and available variables |

---

## 7. Thin Wrapper Contract for `lane_county_load_forecasting`

`lane_county_load_forecasting` must remain usable **standalone** (CLI, HPC, notebooks) without requiring a running GridSight server, while sharing the exact same weather fetching and Parquet schema.

### Package Split
1. **Shared lightweight library (`gridsight_weather.client`):** Pure Python (`httpx` + `pyarrow` + `duckdb` — zero FastAPI/React/GridSight server imports). Exposes:
   ```python
   def fetch_hourly_weather(
       *,
       station_id: str | None = None,        # e.g. "KEUG" / "EUG"
       lat: float | None = None,
       lon: float | None = None,
       start_date: str,                      # "YYYY-MM-DD"
       end_date: str,                        # "YYYY-MM-DD"
       source: Literal["combined", "open_meteo", "iem_asos", "local_csv"] = "combined",
       csv_path: str | Path | None = None,
       cache_dir: str | Path | None = None,  # defaults to $GRIDSIGHT_DATA_DIR/weather_cache
       include_forecast: bool = False,
   ) -> Path:
       """Fetch (or read cached) UTC hourly weather Parquet with temp, humidity,
       wind, precip/snow, and solar irradiance (GHI/DNI/DHI)."""
   ```
2. **Thin `nlr_flexible_load_forecast` wrapper (`nlr_flexible_load_forecast/builtins/weather.py`):**
   - Implements the standard `DataPlugin` interface (`name = "weather"`).
   - Accepts config parameters (`station_id="KEUG"`, `source="combined"`, `start_date`, `end_date`, optional `csv_path`, optional `cache_dir`).
   - Calls `gridsight_weather.client.fetch_hourly_weather(...)` if installed (or falls back to reading a pre-cached Parquet directory / local Eugene Airport CSV).
   - Emits the exact UTC hourly weather Parquet table expected by `nlr_flexible_load_forecast`'s AMI segmentation (`ami_meter_features`) and forecasting plugins (Chronos-2, LightGBM) — including `temp_c`, `apparent_temp_c`, `rel_humidity_pct`, `wind_speed_10m_ms`, `ghi_w_m2`, `dni_w_m2`, `dhi_w_m2`, `hdd_18c`, `cdd_18c`.

---

## 8. Phased Implementation Plan & Acceptance Criteria

### Phase 1 — Core Weather Client & DuckDB Cache (`gridsight-weather` + `nlr_flf` Wrapper)
- Implement `gridsight_weather.client` supporting Open-Meteo Archive/Forecast (multi-location batching), IEM ASOS (`KEUG` / any ICAO), `combined` irradiance-enriched mode, and local CSV fallback.
- Cache as UTC Hive-partitioned Parquet under `$DATA_DIR/weather_cache/` and expose `ext_weather.hourly` and `ext_weather.mesh_cells`.
- Add thin `nlr_flexible_load_forecast/builtins/weather.py` wrapper so `lane_county_load_forecasting` pulls weather automatically via config.
- **Verification:** Unit tests (with mocked HTTP + live optional smoke test) verifying `KEUG` ASOS + Open-Meteo irradiance join, UTC alignment, idempotent cache reuse, and `nlr_flf` weather schema compatibility.

### Phase 2 — Configurable Mesh & Cumulative Event Analytics
- Implement H3 hex mesh, regular km grid, and US County centroid/polygon generators.
- Implement `ext_weather.event_cumulative` (running cumulative snowfall, freezing-rain/ice accumulation, freezing hours, min temp, peak wind gusts) and `aggregate_load_to_mesh` for distribution load-density choropleths.
- **Verification:** Tests verifying H3 cell generation over Lane County & ERCOT bboxes, running cumulative sums over multi-day storm windows, and privacy-preserving load aggregation.

### Phase 3 — Weather-Map Visualizations & Walkthrough Story
- Add Deck.gl + MapLibre layers for timestamped **IEM Historical NEXRAD radar**, **mesh/county choropleths**, and **animated wind streamlines**, synchronized to GridSight's `currentTime` clock.
- Persist weather layer state in `web/src/lib/viewState.js` (with Vitest tests).
- Create and seed `scripts/seed_weather_storm_story.py` + `examples/stories/weather_storm.gridsight-story.json` featuring a multi-chapter walkthrough of both distribution load/weather mesh choropleths and the 2021 Texas Winter Storm Uri playback.
