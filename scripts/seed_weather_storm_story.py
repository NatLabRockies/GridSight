#!/usr/bin/env python3
"""
Seed the "Weather & Extreme-Event Storm Walkthrough" Story in GridSight.

Walks a human operator or AI agent step-by-step through every capability of
GridSight's generic ``gridsight-weather`` extension and storm visualization
layers:

  1. Baseline Grid View (Weather Layers Off by Default)
  2. County / Mesh Weather Choropleth (0 °C / 32 °F Freezing Front)
  3. Historical NEXRAD Storm Radar Playback (2021 Texas Winter Storm Uri)
  4. Cumulative Snowfall & Animated Wind Streamlines (Uri)
  5. Translucent Cloud Cover & Solar Irradiance (GHI) Overlay
  6. 2024 PNW / Lane County Ice Storm (KEUG Freezing Rain Accumulation)
  7. Distribution H3 / Mesh Load-Density & Weather Comparison

Usage:
    # With local backend running on :5001 (default API_KEY=dev-api-key):
    python3 scripts/seed_weather_storm_story.py

    # Also export a portable .gridsight-story.json bundle:
    python3 scripts/seed_weather_storm_story.py --export examples/stories/weather_storm.gridsight-story.json
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import urllib.error
import urllib.request
from pathlib import Path

STORY_NAME = "Weather & Extreme-Event Storm Walkthrough"
STORY_DESCRIPTION = (
    "Interactive 7-chapter walkthrough of GridSight's generic gridsight-weather "
    "extension: opt-in default baseline, 0 °C / 32 °F freezing-front choropleth, "
    "5-minute IEM Historical NEXRAD storm radar, cumulative snowfall + animated "
    "wind streamlines (2021 Texas Winter Storm Uri), translucent cloud-cover "
    "shadow & solar GHI overlays, 2024 PNW/Lane County freezing-rain ice storm, "
    "and privacy-preserving distribution load-density mesh comparison."
)
GUIDING_PROMPT = (
    "You are guiding an operator or automated verifier through GridSight's "
    "generic Weather & Storm extension (gridsight-weather). Emphasize that "
    "weather layers are strictly opt-in (OFF by default) so standard bulk-grid "
    "scenarios stay uncluttered, that raw weather observations are cached "
    "losslessly in UTC Hive-partitioned Parquet under ext_weather.*, and that "
    "the same spatial mesh supports both meteorological variables (snowfall, "
    "freezing rain, temperature with 0 °C / 32 °F front, wind gusts, cloud "
    "cover shadow, solar GHI) and privacy-preserving distribution load density."
)

TEXAS_VIEW = {
    "latitude": 31.4,
    "longitude": -98.8,
    "zoom": 5.5,
    "bearing": 0,
    "pitch": 0,
}

LANE_COUNTY_VIEW = {
    "latitude": 44.12,
    "longitude": -123.08,
    "zoom": 8.4,
    "bearing": 0,
    "pitch": 0,
}

PNW_HEAT_VIEW = {
    "latitude": 45.2,
    "longitude": -121.8,
    "zoom": 6.2,
    "bearing": 0,
    "pitch": 0,
}


def _view_blob(view: dict, weather_cfg: dict | None) -> dict:
    return {
        "version": 1,
        "view": view,
        "basemap": "dark-matter",
        "scenario": {"project": "", "scenario": ""},
        "weather": weather_cfg,
    }


CHAPTERS = [
    {
        "title": "1. Baseline Grid View (Weather Off)",
        "description": "Default GridSight map with all weather and storm overlays disabled.",
        "narration": (
            "Weather and storm overlays are strictly opt-in and OFF by default so "
            "standard bulk-system scenarios stay uncluttered. Open 'Weather & Storm' "
            "from the Tools sidebar — or advance to the next chapter — to activate "
            "the weather layers."
        ),
        "prompts": [
            "List cached weather regions and built-in historical storm presets.",
            "What DuckDB tables does the gridsight-weather extension register?",
        ],
        "config": _view_blob(TEXAS_VIEW, None),
    },
    {
        "title": "2. Temperature & 0 °C / 32 °F Freezing Front",
        "description": "Winter Storm Uri mesh choropleth highlighting the 0 °C / 32 °F freezing front.",
        "narration": (
            "Activate the 2021 Texas Winter Storm Uri mesh choropleth showing 2m air "
            "temperature (°C). Cells straddling the 0 °C / 32 °F freezing front are "
            "highlighted with a crisp cyan contour as the arctic air mass sweeps "
            "south across ERCOT."
        ),
        "prompts": [
            "Query ext_weather.event_cumulative for the lowest temperatures recorded in tx_uri_2021.",
            "How many consecutive freezing hours occurred across central Texas during Uri?",
        ],
        "config": _view_blob(
            TEXAS_VIEW,
            {
                "panelOpen": True,
                "activePreset": "tx_uri_2021",
                "weatherRegion": "tx_uri_2021",
                "weatherVariable": "temp_c",
                "radarEnabled": False,
                "radarOpacity": 0.65,
                "choroplethEnabled": True,
                "choroplethOpacity": 0.55,
                "choroplethExtruded": False,
                "windStreamlinesEnabled": False,
                "cumulativeWindowStart": "2021-02-12",
                "meshResolution": 5,
                "overrideTimestampUtc": "2021-02-15T12:00:00Z",
            },
        ),
    },
    {
        "title": "3. Historical NEXRAD Storm Radar Playback",
        "description": "5-minute UTC IEM Historical NEXRAD composite reflectivity beneath grid layers.",
        "narration": (
            "Enable the Historical NEXRAD Storm Radar layer, quantized to 5-minute "
            "UTC steps (1995–present) from Iowa Environmental Mesonet WMS tiles and "
            "rendered beneath GridSight's transmission and distribution vector layers."
        ),
        "prompts": [
            "How does the NEXRAD radar layer stay synchronized with GridSight's timeline clock?",
            "Adjust radar opacity to inspect the storm band over Houston and Austin.",
        ],
        "config": _view_blob(
            TEXAS_VIEW,
            {
                "panelOpen": True,
                "activePreset": "tx_uri_2021",
                "weatherRegion": "tx_uri_2021",
                "weatherVariable": "temp_c",
                "radarEnabled": True,
                "radarOpacity": 0.72,
                "choroplethEnabled": False,
                "choroplethOpacity": 0.55,
                "choroplethExtruded": False,
                "windStreamlinesEnabled": False,
                "cumulativeWindowStart": "2021-02-12",
                "meshResolution": 5,
                "overrideTimestampUtc": "2021-02-15T12:00:00Z",
            },
        ),
    },
    {
        "title": "4. Cumulative Snowfall & Wind Streamlines",
        "description": "Running cumulative snowfall (cm) with animated u10/v10 wind streamlines during Uri.",
        "narration": (
            "Combine all three storm layers for full Winter Storm Uri situational "
            "awareness: IEM NEXRAD radar, running cumulative snowfall computed via "
            "DuckDB window functions in ext_weather.event_cumulative, and animated "
            "wind streamlines driven by u10_ms and v10_ms."
        ),
        "prompts": [
            "Which cells accumulated the highest cumulative snowfall and peak wind gusts in tx_uri_2021?",
            "Compare wind gusts against 100m hub-height wind speeds in ext_weather.hourly.",
        ],
        "config": _view_blob(
            TEXAS_VIEW,
            {
                "panelOpen": True,
                "activePreset": "tx_uri_2021",
                "weatherRegion": "tx_uri_2021",
                "weatherVariable": "cum_snowfall_cm",
                "radarEnabled": True,
                "radarOpacity": 0.6,
                "choroplethEnabled": True,
                "choroplethOpacity": 0.55,
                "choroplethExtruded": False,
                "windStreamlinesEnabled": True,
                "cumulativeWindowStart": "2021-02-12",
                "meshResolution": 5,
                "overrideTimestampUtc": "2021-02-15T18:00:00Z",
            },
        ),
    },
    {
        "title": "5. Cloud Cover Shadow & Solar GHI Overlay",
        "description": "Translucent cloud-cover shadow overlay for solar PV & irradiance analysis.",
        "narration": (
            "Switch the choropleth variable to Cloud Cover (Shadow Overlay) or Solar "
            "Irradiance (GHI) to visualize partly-cloudy sky conditions over solar "
            "plants or high-rooftop-PV distribution feeders — ideal for comparing "
            "modeled solar output against actual weather."
        ),
        "prompts": [
            "Switch from cloud_cover_pct to ghi_w_m2 to compare peak afternoon irradiance.",
            "Show hourly cloud cover and GHI from ext_weather.hourly for pnw_heat_2021.",
        ],
        "config": _view_blob(
            PNW_HEAT_VIEW,
            {
                "panelOpen": True,
                "activePreset": "pnw_heat_2021",
                "weatherRegion": "pnw_heat_2021",
                "weatherVariable": "cloud_cover_pct",
                "radarEnabled": False,
                "radarOpacity": 0.65,
                "choroplethEnabled": True,
                "choroplethOpacity": 0.65,
                "choroplethExtruded": False,
                "windStreamlinesEnabled": False,
                "cumulativeWindowStart": "2021-06-25",
                "meshResolution": 5,
                "overrideTimestampUtc": "2021-06-28T22:00:00Z",
            },
        ),
    },
    {
        "title": "6. 2024 PNW / Lane County Ice Storm",
        "description": "Freezing rain accumulation and wind streamlines over Lane County, OR (KEUG).",
        "narration": (
            "Fly to Eugene / Lane County, Oregon for the January 2024 ice storm. "
            "The choropleth tracks cumulative freezing rain (mm) alongside IEM "
            "NEXRAD radar and cold northeasterly wind streamlines anchored on KEUG "
            "ASOS + Open-Meteo irradiance."
        ),
        "prompts": [
            "Fetch combined KEUG ASOS + Open-Meteo hourly data for January 2024.",
            "Which Lane County mesh cells saw the heaviest freezing rain accumulation?",
        ],
        "config": _view_blob(
            LANE_COUNTY_VIEW,
            {
                "panelOpen": True,
                "activePreset": "pnw_ice_2024",
                "weatherRegion": "pnw_ice_2024",
                "weatherVariable": "cum_freezing_rain_mm",
                "radarEnabled": True,
                "radarOpacity": 0.6,
                "choroplethEnabled": True,
                "choroplethOpacity": 0.58,
                "choroplethExtruded": False,
                "windStreamlinesEnabled": True,
                "cumulativeWindowStart": "2024-01-12",
                "meshResolution": 6,
                "overrideTimestampUtc": "2024-01-14T15:00:00Z",
            },
        ),
    },
    {
        "title": "7. Distribution Load-Density Mesh Comparison",
        "description": "Privacy-preserving load density (kW/km²) over the exact same Lane County weather mesh.",
        "narration": (
            "Finally, switch the choropleth to Distribution Load Density (kW/km²) "
            "using the exact same spatial mesh cells produced by aggregate_load_to_mesh. "
            "Operators can compare local ice/temperature stress directly against "
            "aggregated load density without ever exposing individual customer addresses."
        ),
        "prompts": [
            "How does aggregate_load_to_mesh protect customer privacy?",
            "Join ext_weather.event_cumulative with ext_weather.load_mesh to rank high-load cells under heavy ice risk.",
        ],
        "config": _view_blob(
            LANE_COUNTY_VIEW,
            {
                "panelOpen": True,
                "activePreset": "pnw_ice_2024",
                "weatherRegion": "pnw_ice_2024",
                "weatherVariable": "load_kw_per_km2",
                "radarEnabled": False,
                "radarOpacity": 0.65,
                "choroplethEnabled": True,
                "choroplethOpacity": 0.65,
                "choroplethExtruded": True,
                "windStreamlinesEnabled": False,
                "cumulativeWindowStart": "2024-01-12",
                "meshResolution": 6,
                "overrideTimestampUtc": "2024-01-14T15:00:00Z",
            },
        ),
    },
]

BASE_URL = os.environ.get("GRIDSIGHT_URL", "http://127.0.0.1:5001").rstrip("/")
API_KEY = os.environ.get("API_KEY", "dev-api-key")


def _request(method: str, path: str, body: dict | None = None):
    url = f"{BASE_URL}{path}"
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(url, data=data, method=method)
    req.add_header("X-MyApp-ApiKey", API_KEY)
    if data is not None:
        req.add_header("Content-Type", "application/json")
    try:
        with urllib.request.urlopen(req, timeout=20) as resp:
            raw = resp.read().decode()
            return json.loads(raw) if raw else None
    except urllib.error.HTTPError as e:
        detail = e.read().decode(errors="replace")
        raise SystemExit(f"HTTP {e.code} on {method} {path}: {detail}") from e
    except urllib.error.URLError as e:
        raise SystemExit(
            f"Could not reach GridSight backend at {BASE_URL} ({e.reason}). "
            "Start the backend on :5001 first."
        ) from e


def build_portable_bundle() -> dict:
    """Build a portable .gridsight-story.json bundle matching GET /api/stories/{id}/export."""
    return {
        "schema_version": 1,
        "story": {
            "name": STORY_NAME,
            "description": STORY_DESCRIPTION,
            "guiding_prompt": GUIDING_PROMPT,
        },
        "steps": [
            {
                "sort_order": idx,
                "narration": ch["narration"],
                "suggested_prompts": ch["prompts"],
                "perspective": {
                    "name": ch["title"],
                    "description": ch["description"],
                    "config": ch["config"],
                },
            }
            for idx, ch in enumerate(CHAPTERS, start=1)
        ],
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="Seed Weather & Extreme-Event Storm walkthrough Story.")
    parser.add_argument(
        "--export",
        type=str,
        default="",
        help="Optional path to write the exported .gridsight-story.json bundle.",
    )
    parser.add_argument(
        "--offline-export",
        action="store_true",
        help="Write the portable .gridsight-story.json bundle directly without contacting :5001.",
    )
    args = parser.parse_args()

    if args.offline_export:
        if not args.export:
            raise SystemExit("--offline-export requires --export <path>")
        out_path = Path(args.export)
        out_path.parent.mkdir(parents=True, exist_ok=True)
        out_path.write_text(json.dumps(build_portable_bundle(), indent=2) + "\n", encoding="utf-8")
        print(f"Exported offline portable story bundle → {out_path}")
        return 0

    existing = _request("GET", "/api/stories") or []
    for s in existing:
        if s.get("name") == STORY_NAME:
            _request("DELETE", f"/api/stories/{s['id']}")
            print(f"Removed existing '{STORY_NAME}' (id={s['id']}).")

    story = _request(
        "POST",
        "/api/stories",
        {
            "name": STORY_NAME,
            "description": STORY_DESCRIPTION,
            "guiding_prompt": GUIDING_PROMPT,
        },
    )
    story_id = story["id"]
    print(f"Created story '{STORY_NAME}' (id={story_id}).")

    for idx, ch in enumerate(CHAPTERS, start=1):
        persp = _request(
            "POST",
            "/api/perspectives",
            {
                "name": ch["title"],
                "description": ch["description"],
                "config": ch["config"],
            },
        )
        _request(
            "POST",
            f"/api/stories/{story_id}/steps",
            {
                "perspective_id": persp["id"],
                "sort_order": idx,
                "narration": ch["narration"],
                "suggested_prompts": ch["prompts"],
            },
        )
        print(f"  Chapter {idx}: {ch['title']} (perspective_id={persp['id']})")

    if args.export:
        bundle = _request("GET", f"/api/stories/{story_id}/export")
        out_path = Path(args.export)
        out_path.parent.mkdir(parents=True, exist_ok=True)
        out_path.write_text(json.dumps(bundle, indent=2) + "\n", encoding="utf-8")
        print(f"Exported portable story bundle → {out_path}")

    print(
        f"\nDone! Open '{STORY_NAME}' from the Story Picker in GridSight and step "
        "through chapters with the playback Prev/Next buttons or ← / → arrow keys."
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
