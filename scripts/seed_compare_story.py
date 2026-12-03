#!/usr/bin/env python3
"""
Seed the "Cross-Scenario Comparison Walkthrough" Story in GridSight.

Walks a human operator or AI agent step-by-step through every capability of
GridSight's Cross-Scenario Comparison workspace using the live CATS California
3-stage dataset (CATS-TEST: cats-base-system, weather-2012-prep,
weather-2019-opflow):

  1. Single-Scenario Map Baseline (California overview)
  2. Single Delta (B - A) with Alpha-Emphasis Dimming
  3. Diverging & Signed Delta Views (Generators + Transmission)
  4. Curtain Swipe (A | B) with Draggable Divider
  5. Sun-Sat Stress-Week Hourly Alignment & Relative Clock
  6. 3-Way Synchronized Multi-Pane Grid + Monitor Pop-Out
  7. N-Way Bulk PCM KPI Scorecard Drawer & CSV Export
  8. Asset Drilldown Chart (Plotly N-Scenario Overlay + B - A Residual)

Usage:
    # With local backend running on :5001 (default API_KEY=dev-api-key):
    python3 scripts/seed_compare_story.py

    # Also export a portable .gridsight-story.json bundle:
    python3 scripts/seed_compare_story.py --export examples/stories/cross-scenario-comparison.gridsight-story.json
"""
from __future__ import annotations

import argparse
import json
import os
import sys
import urllib.error
import urllib.request
from pathlib import Path

STORY_NAME = "Cross-Scenario Comparison Walkthrough"
STORY_DESCRIPTION = (
    "Interactive 9-chapter tour of GridSight's N-way Cross-Scenario Comparison "
    "and Multi-Tile Tiling workspace across CATS-TEST: Alpha-Emphasis Dimming, "
    "Diverging ramps, Curtain Swipe, Sun–Sat stress weeks, Native BSP Tiling Grid "
    "+ Pop-Out, Bulk PCM KPI Scorecard, Plotly asset residual drilldown, and "
    "Single-Scenario Multi-Scale City Insets."
)
GUIDING_PROMPT = (
    "You are guiding an operator or automated verifier through GridSight's "
    "Cross-Scenario Comparison feature using the CATS-TEST California dataset "
    "(2,149 generators, 10,816 transmission branches across 3 pipeline stages: "
    "cats-base-system, weather-2012-prep, and weather-2019-opflow). "
    "Each chapter demonstrates a distinct comparison layout, delta visual flavor, "
    "time-alignment mode, or analytical drawer. Highlight lossless load-sign and "
    "negative-generation storage accounting, union-topology lifecycle markers "
    "(common/added/retired), and how multi-monitor pop-out tabs sync viewport "
    "and relative clock via StateBus."
)

CALIFORNIA_VIEW = {
    "latitude": 37.2,
    "longitude": -119.5,
    "zoom": 5.4,
    "bearing": 0,
    "pitch": 0,
}

SLOT_PREP_FULL = {
    "slot_id": "slot-prep",
    "project": "CATS-TEST",
    "scenario": "weather-2012-prep",
    "label": "Weather 2012 (Prep)",
    "window_preset": "full",
    "start_ts": None,
    "end_ts": None,
}

SLOT_SOLVED_FULL = {
    "slot_id": "slot-solved",
    "project": "CATS-TEST",
    "scenario": "weather-2019-opflow",
    "label": "Weather 2019 (OpFlow Solved)",
    "window_preset": "full",
    "start_ts": None,
    "end_ts": None,
}

SLOT_BASE_STATIC = {
    "slot_id": "slot-system",
    "project": "CATS-TEST",
    "scenario": "cats-base-system",
    "label": "CATS Base System (Static)",
    "window_preset": "full",
    "start_ts": None,
    "end_ts": None,
}

SLOT_PEAK_LOAD_WEEK = {
    "slot_id": "slot-peak-week",
    "project": "CATS-TEST",
    "scenario": "weather-2019-opflow",
    "label": "2019 OpFlow (Peak Load Week)",
    "window_preset": "peak_load_week",
    "start_ts": None,
    "end_ts": None,
}

SLOT_MIN_NET_LOAD_WEEK = {
    "slot_id": "slot-min-net-week",
    "project": "CATS-TEST",
    "scenario": "weather-2019-opflow",
    "label": "2019 OpFlow (Min Net Load Week)",
    "window_preset": "min_net_load_week",
    "start_ts": None,
    "end_ts": None,
}


def _view_blob(compare_cfg: dict | None = None) -> dict:
    return {
        "version": 1,
        "view": CALIFORNIA_VIEW,
        "basemap": "dark-matter",
        "scenario": {"project": "CATS-TEST", "scenario": "weather-2019-opflow"},
        "compare": {"active": True, "config": compare_cfg} if compare_cfg else None,
    }


CHAPTERS = [
    {
        "title": "1. Baseline Map Overview",
        "description": "Single-scenario California map before entering Cross-Scenario Comparison mode.",
        "narration": (
            "Start on the standard GridSight map centered on California. From the "
            "sidebar header, click 'Compare Scenarios' — or advance to the next "
            "chapter to launch the Cross-Scenario Comparison workspace automatically."
        ),
        "prompts": [
            "What scenarios are registered in CATS-TEST?",
            "Detect the Sun–Sat stress windows for CATS-TEST/weather-2019-opflow.",
        ],
        "config": _view_blob(None),
    },
    {
        "title": "2. Single Delta (B − A) · Alpha Dimming",
        "description": "Alpha-Emphasis Dimming preserves native technology/voltage colors while dimming unchanged assets.",
        "narration": (
            "Single Delta (B − A) comparing Weather 2012 Prep (Baseline A) against "
            "Weather 2019 OpFlow Solved (Target B). Alpha-Emphasis Dimming keeps "
            "native GAT technology colors while fading unchanged units to the "
            "alpha floor (28) and outlining increases in red / decreases in blue."
        ),
        "prompts": [
            "Which generators show the largest mean generation delta between weather-2012-prep and weather-2019-opflow?",
            "Explain how Alpha-Emphasis Dimming highlights differences without losing fuel-type colors.",
        ],
        "config": _view_blob(
            {
                "version": 1,
                "layoutMode": "delta",
                "alignment": "summary",
                "aggMode": "mean",
                "stepIndex": 0,
                "deltaFlavor": "alpha_emphasis",
                "alphaFloor": 28,
                "genMetric": "generation",
                "txMetric": "loading_pct",
                "showGenerators": True,
                "showTransmission": True,
                "baselineSlotId": SLOT_PREP_FULL["slot_id"],
                "targetSlotId": SLOT_SOLVED_FULL["slot_id"],
                "paneModes": {},
                "dividerPct": 50,
                "swipeRightMode": "raw_b",
                "scorecardOpen": False,
                "selectedEntity": None,
                "slots": [SLOT_PREP_FULL, SLOT_SOLVED_FULL],
            }
        ),
    },
    {
        "title": "3. Diverging Ramp & Transmission Congestion",
        "description": "Classic blue-to-red diverging ramp across both generators and transmission corridors.",
        "narration": (
            "Switch to the Diverging (Blue/Red) flavor to inspect signed differences "
            "at a glance: cool blue indicates decreases, neutral gray is unchanged, "
            "and vivid red-orange highlights increases. Try switching between "
            "Diverging, Normalized %, and Signed Δ MW in the top bar."
        ),
        "prompts": [
            "Compare mean transmission loading vs. peak transmission loading across California corridors.",
            "How does Normalized % differ from Signed Δ MW for comparing small and large plants?",
        ],
        "config": _view_blob(
            {
                "version": 1,
                "layoutMode": "delta",
                "alignment": "summary",
                "aggMode": "mean",
                "stepIndex": 0,
                "deltaFlavor": "diverging",
                "alphaFloor": 28,
                "genMetric": "generation",
                "txMetric": "abs_flow_mw",
                "showGenerators": True,
                "showTransmission": True,
                "baselineSlotId": SLOT_PREP_FULL["slot_id"],
                "targetSlotId": SLOT_SOLVED_FULL["slot_id"],
                "paneModes": {},
                "dividerPct": 50,
                "swipeRightMode": "raw_b",
                "scorecardOpen": False,
                "selectedEntity": None,
                "slots": [SLOT_PREP_FULL, SLOT_SOLVED_FULL],
            }
        ),
    },
    {
        "title": "4. Curtain Swipe (A | B)",
        "description": "Draggable vertical curtain comparing Raw Baseline A on the left against Target B on the right.",
        "narration": (
            "Curtain Swipe stacks two camera-linked MapLibre + deck.gl views with a "
            "draggable divider. Drag the handle left and right to sweep between "
            "Baseline A (Weather 2012 Prep) and Target B (Weather 2019 OpFlow Solved), "
            "or toggle the right curtain between Raw and Δ."
        ),
        "prompts": [
            "Summarize the regional generation differences visible across Northern vs. Southern California.",
        ],
        "config": _view_blob(
            {
                "version": 1,
                "layoutMode": "swipe",
                "alignment": "summary",
                "aggMode": "mean",
                "stepIndex": 0,
                "deltaFlavor": "alpha_emphasis",
                "alphaFloor": 28,
                "genMetric": "generation",
                "txMetric": "loading_pct",
                "showGenerators": True,
                "showTransmission": True,
                "baselineSlotId": SLOT_PREP_FULL["slot_id"],
                "targetSlotId": SLOT_SOLVED_FULL["slot_id"],
                "paneModes": {},
                "dividerPct": 50,
                "swipeRightMode": "raw_b",
                "scorecardOpen": False,
                "selectedEntity": None,
                "slots": [SLOT_PREP_FULL, SLOT_SOLVED_FULL],
            }
        ),
    },
    {
        "title": "5. Sun–Sat Stress-Week Hourly Alignment",
        "description": "Sun–Sat aligned stress windows scrubbed hour-by-hour with the relative clock.",
        "narration": (
            "Auto-detected Sunday–Saturday stress windows align Peak Load Week against "
            "Min Net Load Week by relative hour offset (Sun 14:00, +14h). Scrub the "
            "relative-hour slider or press Play to animate hour-by-hour spatial deltas "
            "even when scenarios span different calendar dates or weather years."
        ),
        "prompts": [
            "What are the detected Peak Load, Min Net Load, Peak Curtailment, and Peak Congestion weeks for weather-2019-opflow?",
            "Show the generator curtailment deltas during midday solar hours.",
        ],
        "config": _view_blob(
            {
                "version": 1,
                "layoutMode": "delta",
                "alignment": "sun_sat_window",
                "aggMode": "timestamp",
                "stepIndex": 14,
                "deltaFlavor": "alpha_emphasis",
                "alphaFloor": 28,
                "genMetric": "curtailment",
                "txMetric": "loading_pct",
                "showGenerators": True,
                "showTransmission": True,
                "baselineSlotId": SLOT_PEAK_LOAD_WEEK["slot_id"],
                "targetSlotId": SLOT_MIN_NET_LOAD_WEEK["slot_id"],
                "paneModes": {},
                "dividerPct": 50,
                "swipeRightMode": "raw_b",
                "scorecardOpen": False,
                "selectedEntity": None,
                "slots": [SLOT_PEAK_LOAD_WEEK, SLOT_MIN_NET_LOAD_WEEK],
            }
        ),
    },
    {
        "title": "6. 3-Way Synchronized Grid & Pop-Out Tabs",
        "description": "Multi-pane linked grid across all 3 CATS stages with Raw vs. Δ toggles and monitor pop-outs.",
        "narration": (
            "N-Way Synchronized Grid displays up to 6 slices simultaneously (here all "
            "3 CATS stages: Static Base System, 2012 Prep, and 2019 OpFlow Solved) "
            "with lockstep cameras. Toggle any pane between Raw and Δ, or click the "
            "Pop-Out (↗) icon to place individual scenarios on separate monitors synced "
            "over StateBus (viewport + clock)."
        ),
        "prompts": [
            "Compare the 3 pipeline stages registered in CATS-TEST.",
            "How do popped-out ?compareSlot tabs synchronize viewport and time across monitors?",
        ],
        "config": _view_blob(
            {
                "version": 1,
                "layoutMode": "grid",
                "alignment": "summary",
                "aggMode": "mean",
                "stepIndex": 0,
                "deltaFlavor": "alpha_emphasis",
                "alphaFloor": 28,
                "genMetric": "generation",
                "txMetric": "loading_pct",
                "showGenerators": True,
                "showTransmission": True,
                "baselineSlotId": SLOT_PREP_FULL["slot_id"],
                "targetSlotId": SLOT_SOLVED_FULL["slot_id"],
                "paneModes": {
                    SLOT_SOLVED_FULL["slot_id"]: "delta",
                    SLOT_BASE_STATIC["slot_id"]: "raw_b",
                },
                "gridPreset": "hero_left",
                "dividerPct": 50,
                "swipeRightMode": "raw_b",
                "scorecardOpen": False,
                "selectedEntity": None,
                "slots": [SLOT_PREP_FULL, SLOT_SOLVED_FULL, SLOT_BASE_STATIC],
            }
        ),
    },
    {
        "title": "7. N-Way Bulk PCM KPI Scorecard & CSV",
        "description": "DuckDB KPI scorecard with lossless load-sign and storage charging math + CSV export.",
        "narration": (
            "The N-Way Bulk PCM KPI Scorecard computes Peak Demand, Total Demand, "
            "VRE Share, Storage/Flex Charging (via negative generation without sign "
            "mutation), Curtailment, and Transmission Loading directly in DuckDB, "
            "with Δ vs. Baseline chips and one-click CSV export."
        ),
        "prompts": [
            "Compute the comparison scorecard for weather-2012-prep vs. weather-2019-opflow and summarize the key KPIs.",
            "What is the VRE share and curtailment rate in weather-2019-opflow?",
        ],
        "config": _view_blob(
            {
                "version": 1,
                "layoutMode": "delta",
                "alignment": "summary",
                "aggMode": "mean",
                "stepIndex": 0,
                "deltaFlavor": "alpha_emphasis",
                "alphaFloor": 28,
                "genMetric": "generation",
                "txMetric": "loading_pct",
                "showGenerators": True,
                "showTransmission": True,
                "baselineSlotId": SLOT_PREP_FULL["slot_id"],
                "targetSlotId": SLOT_SOLVED_FULL["slot_id"],
                "paneModes": {},
                "dividerPct": 50,
                "swipeRightMode": "raw_b",
                "scorecardOpen": True,
                "selectedEntity": None,
                "slots": [SLOT_PREP_FULL, SLOT_SOLVED_FULL, SLOT_BASE_STATIC],
            }
        ),
    },
    {
        "title": "8. Asset Drilldown Chart (Plotly + B − A Residual)",
        "description": "Click any generator or line to inspect N-slot aligned traces and B − A residuals.",
        "narration": (
            "Clicking any generator or transmission line opens the multi-scenario "
            "Plotly chart (shown here for solar plant cats-solar-57378-AVSR). "
            "Baseline renders solid, target slots render dashed, and the toggleable "
            "B − A residual subplot immediately exposes midday solar curtailment. "
            "When P10/P50/P90 or Historical/Forecast metadata exist, uncertainty "
            "fans and forecast seams render automatically."
        ),
        "prompts": [
            "Inspect the multi-scenario generation timeseries and B − A residual for cats-solar-57378-AVSR.",
            "Which hours show the steepest curtailment for cats-solar-57378-AVSR?",
        ],
        "config": _view_blob(
            {
                "version": 1,
                "layoutMode": "delta",
                "alignment": "sun_sat_window",
                "aggMode": "mean",
                "stepIndex": 0,
                "deltaFlavor": "alpha_emphasis",
                "alphaFloor": 28,
                "genMetric": "generation",
                "txMetric": "loading_pct",
                "showGenerators": True,
                "showTransmission": True,
                "baselineSlotId": SLOT_PREP_FULL["slot_id"],
                "targetSlotId": SLOT_SOLVED_FULL["slot_id"],
                "paneModes": {},
                "dividerPct": 50,
                "swipeRightMode": "raw_b",
                "scorecardOpen": False,
                "selectedEntity": {
                    "entity_id": "cats-solar-57378-AVSR",
                    "layerKind": "generators",
                    "properties": {
                        "entity_id": "cats-solar-57378-AVSR",
                        "name": "cats-solar-57378-AVSR",
                        "display_group": "PV",
                        "lifecycle": "common",
                        "val_a": 110.53,
                        "val_b": 101.58,
                        "delta": -8.94,
                        "unit": "MW",
                    },
                },
                "slots": [SLOT_PREP_FULL, SLOT_SOLVED_FULL],
            }
        ),
    },
    {
        "title": "9. Multi-Scale City Insets (Per-Tile Config)",
        "description": "Single scenario rendered across 3 independently configured BSP tiles: California Overview + SF Bay (Satellite) + Los Angeles (Tx Loading).",
        "narration": (
            "Multiple tiles can inspect the SAME scenario at different zoom levels, "
            "basemaps, and layers. Here California Overview (left) draws live blue "
            "extent rectangles for two independent city insets on the right: SF Bay "
            "Area (Satellite basemap + Generation) and Los Angeles Basin (Transmission "
            "Loading only). Click the sliders icon on any tile to customize or split "
            "it, or drive layouts directly via the configure_compare_tiles MCP tool."
        ),
        "prompts": [
            "Add a fourth tile zoomed into San Diego showing generator curtailment.",
            "Swap the Los Angeles Basin tile into the Hero Left slot.",
        ],
        "config": _view_blob(
            {
                "version": 1,
                "layoutMode": "grid",
                "gridPreset": "hero_left",
                "alignment": "summary",
                "aggMode": "mean",
                "stepIndex": 0,
                "deltaFlavor": "alpha_emphasis",
                "alphaFloor": 28,
                "genMetric": "generation",
                "txMetric": "loading_pct",
                "showGenerators": True,
                "showTransmission": True,
                "baselineSlotId": SLOT_SOLVED_FULL["slot_id"],
                "targetSlotId": SLOT_SOLVED_FULL["slot_id"],
                "paneModes": {},
                "dividerPct": 50,
                "swipeRightMode": "raw_b",
                "scorecardOpen": False,
                "selectedEntity": None,
                "slots": [SLOT_SOLVED_FULL],
                "tiles": [
                    {
                        "tile_id": "tile-ca-overview",
                        "title": "California Overview (2019 OpFlow)",
                        "slot_id": SLOT_SOLVED_FULL["slot_id"],
                        "renderMode": "raw",
                        "cameraLink": "independent",
                        "camera": {
                            "longitude": -119.5,
                            "latitude": 37.0,
                            "zoom": 5.3,
                            "bearing": 0,
                            "pitch": 0,
                        },
                        "baseLayer": "dark-matter",
                        "showGenerators": True,
                        "showTransmission": True,
                    },
                    {
                        "tile_id": "tile-sf-bay",
                        "title": "SF Bay Area (Satellite · Gen)",
                        "slot_id": SLOT_SOLVED_FULL["slot_id"],
                        "renderMode": "raw",
                        "cameraLink": "independent",
                        "camera": {
                            "longitude": -122.15,
                            "latitude": 37.75,
                            "zoom": 8.6,
                            "bearing": 0,
                            "pitch": 0,
                        },
                        "baseLayer": "satellite",
                        "showGenerators": True,
                        "showTransmission": True,
                    },
                    {
                        "tile_id": "tile-la-basin",
                        "title": "Los Angeles Basin (Tx Loading)",
                        "slot_id": SLOT_SOLVED_FULL["slot_id"],
                        "renderMode": "raw",
                        "cameraLink": "independent",
                        "camera": {
                            "longitude": -118.15,
                            "latitude": 34.0,
                            "zoom": 8.7,
                            "bearing": 0,
                            "pitch": 0,
                        },
                        "baseLayer": "dark-matter",
                        "showGenerators": False,
                        "showTransmission": True,
                        "txMetric": "loading_pct",
                    },
                ],
            }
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


def main() -> int:
    parser = argparse.ArgumentParser(description="Seed Cross-Scenario Comparison walkthrough Story.")
    parser.add_argument(
        "--export",
        type=str,
        default="",
        help="Optional path to write the exported .gridsight-story.json bundle.",
    )
    args = parser.parse_args()

    # Delete any existing story of the same name so re-runs are idempotent.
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
