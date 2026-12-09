#!/usr/bin/env python3
"""Seed the "EPUD 22.3k-Meter End-Use Disaggregation & 2035 Planning" Story in GridSight.

Showcases GridSight's Chart-Only Workspace (no GIS map) + Dual-Chart Magnifying Glass
for long time series:
1. Full 20-Month SCADA/AMI History (May 2024 - Dec 2025) with interactive Dual-Lens Magnifying Glass
2. 2-Column Widget Board: Winter Cold Snap (Jan 2025) vs. Summer Heatwave (Jul 2025)
3. Out-of-Sample Summer 2024 Heatwave (Jul 4-12, 2024) inside the 20-Month Magnifying Glass
4. 2035 Feeder N-1 Planning & Map Overview

Usage:
    python3 scripts/seed_disaggregation_story.py
    python3 scripts/seed_disaggregation_story.py --export examples/stories/epud_disaggregation.gridsight-story.json
"""
from __future__ import annotations

import argparse
import json
import os
import sys
import urllib.error
import urllib.request
from pathlib import Path

STORY_NAME = "EPUD 22.3k-Meter End-Use Disaggregation & 2035 Planning"
STORY_DESCRIPTION = (
    "Chart-only (no-GIS) time-series workspace featuring a Dual-Chart Magnifying Glass over "
    "20 months of occupancy-gated EPUD bottom-up projections (May 2024 – Dec 2025), pure raw "
    "hourly AMI sums (2,232 pulled hours), and seasonal Winter/Summer comparisons."
)
GUIDING_PROMPT = (
    "You are walking a distribution planning engineer through EPUD's bottom-up 22,366-socket "
    "end-use load disaggregation inside GridSight's Chart-Only Workspace. Highlight the interactive "
    "Magnifying Glass over the 20-month horizon, pure measured AMI vs SCADA reconciliation (2.73% "
    "line losses), Heat Pump <=35F Aux Strip winter peaks, and school-out summer cooling dynamics."
)

EUGENE_VIEW = {
    "latitude": 44.08,
    "longitude": -123.15,
    "zoom": 9.8,
    "bearing": 0,
    "pitch": 0,
}

DISAGG_CHART_SPEC = {
    "name": "epud_bottomup_enduse_disagg",
    "display_name": "EPUD Bottom-Up 22.3k-Meter End-Use Disaggregation",
    "chart_type": "line",
    "chart_options": {
        "time_axis": "timestamp",
        "value_label": "System Load",
        "value_unit": "MW",
        "stacked_series": [
            "Commercial Baseload (MW)",
            "Residential Baseload (MW)",
            "Commercial Heating (MW)",
            "Electric Baseboard (MW)",
            "Heat Pump Compressor (MW)",
            "Heat Pump Aux Strip <=35F (MW)",
            "Commercial Cooling (MW)",
            "Central AC Gas+AC Cooling (MW)",
            "Heat Pump Cooling (MW)",
        ],
    },
    "datasets": [],
    "format": "plotly",
    "scope": "entity",
    "width": 900,
    "height": 460,
}

FEEDER_DISAGG_CHART_SPEC = {
    "name": "epud_per_feeder_enduse_disagg",
    "display_name": "EPUD Per-Feeder / Per-Substation Bottom-Up End-Use Disaggregation",
    "chart_type": "line",
    "chart_options": {
        "time_axis": "timestamp",
        "value_label": "Load",
        "value_unit": "MW",
        "selectors": [
            {"param": "group_by", "label": "Group By", "default": "feeder"},
            {"param": "feeder_type", "label": "Feeder Type", "default": "All"},
            {"param": "entity_id", "label": "Feeder / Substation"},
            {"param": "horizon", "label": "Horizon", "default": "all"},
        ],
        "stacked_series": [
            "Commercial Baseload (MW)",
            "Residential Baseload (MW)",
            "Commercial Heating (MW)",
            "Electric Baseboard (MW)",
            "Heat Pump Compressor (MW)",
            "Heat Pump Aux Strip <=35F (MW)",
            "Commercial Cooling (MW)",
            "Central AC Gas+AC Cooling (MW)",
            "Heat Pump Cooling (MW)",
        ],
    },
    "datasets": [],
    "format": "plotly",
    "scope": "entity",
    "width": 900,
    "height": 460,
}

SWITCH_ZONE_DISAGG_CHART_SPEC = {
    "name": "epud_per_switch_zone_enduse_disagg",
    "display_name": "EPUD Per-Switch-Zone Bottom-Up Thermal Load Disaggregation (26 Zones)",
    "chart_type": "line",
    "chart_options": {
        "time_axis": "timestamp",
        "value_label": "Switch-Zone Load",
        "value_unit": "MW",
        "selectors": [
            {"param": "zone_kind", "label": "Zone Type", "default": "All"},
            {"param": "entity_id", "label": "Switch Zone"},
            {"param": "horizon", "label": "Horizon", "default": "all"},
        ],
        "stacked_series": [
            "Commercial Baseload (MW)",
            "Residential Baseload (MW)",
            "Commercial Heating (MW)",
            "Electric Baseboard (MW)",
            "Heat Pump Compressor (MW)",
            "Heat Pump Aux Strip <=35F (MW)",
            "Commercial Cooling (MW)",
            "Central AC Gas+AC Cooling (MW)",
            "Heat Pump Cooling (MW)",
        ],
        "series_styles": {
            "Measured Switch-Zone AMI (MW)": {"width": 2.3},
        },
        "series_colors": {
            "Measured Switch-Zone AMI (MW)": "#059669",
            "Commercial Baseload (MW)": "#475569",
            "Residential Baseload (MW)": "#94a3b8",
            "Electric Baseboard (MW)": "#f59e0b",
            "Heat Pump Compressor (MW)": "#f97316",
            "Heat Pump Aux Strip <=35F (MW)": "#dc2626",
            "Commercial Heating (MW)": "#7c3aed",
            "Heat Pump Cooling (MW)": "#38bdf8",
            "Central AC Gas+AC Cooling (MW)": "#0369a1",
            "Commercial Cooling (MW)": "#a855f7",
        },
    },
    "datasets": [],
    "format": "plotly",
    "scope": "entity",
    "width": 900,
    "height": 460,
}

SWITCH_EVENTS_REVIEW_CHART_SPEC = {
    "name": "epud_switching_events_review",
    "display_name": "EPUD Detected Switch Events & Permanent Cutover Reviewer",
    "chart_type": "line",
    "chart_options": {
        "time_axis": "timestamp",
        "value_label": "Feeder Load",
        "value_unit": "MW",
        "selectors": [
            {"param": "event_kind", "label": "Event Type", "default": "All"},
            {"param": "entity_id", "label": "Switch Event"},
        ],
        "series_styles": {
            "From Feeder Raw SCADA (MW)": {"width": 2.4},
            "From Feeder Bandaged (MW)": {"width": 2.0, "dash": "dash"},
            "To Feeder Raw SCADA (MW)": {"width": 2.4},
            "To Feeder Bandaged (MW)": {"width": 2.0, "dash": "dash"},
            "Pair Total Conservation (MW)": {"width": 2.6},
        },
        "series_colors": {
            "From Feeder Raw SCADA (MW)": "#dc2626",
            "From Feeder Bandaged (MW)": "#991b1b",
            "To Feeder Raw SCADA (MW)": "#2563eb",
            "To Feeder Bandaged (MW)": "#1e3a8a",
            "Pair Total Conservation (MW)": "#059669",
        },
    },
    "datasets": [],
    "format": "plotly",
    "scope": "entity",
    "width": 900,
    "height": 460,
}


CI_REACTIVE_DISAGG_CHART_SPEC = {
    "name": "epud_ci_reactive_thermal_disagg",
    "display_name": "EPUD C&I Reactive-Power Thermal Split (Heat Pump vs. Electric Resistance vs. Irrigation)",
    "chart_type": "line",
    "chart_options": {
        "time_axis": "timestamp",
        "value_label": "C&I Load / Reactive Power",
        "value_unit": "MW / MVAR",
        "selectors": [
            {
                "param": "horizon",
                "label": "Horizon",
                "default": "all",
                "options": [
                    {"value": "all", "label": "All 20 Months (May 2024 – Dec 2025)"},
                    {"value": "2025", "label": "2025 (Measured P + Measured Q)"},
                    {"value": "2024", "label": "2024 (OOS P + Measured Q)"},
                ],
            },
        ],
        "stacked_series": [
            "C&I Baseload & Non-Thermal (MW)",
            "Commercial Electric Resistance Heat (MW)",
            "Commercial Heat Pump Heating (MW)",
            "Commercial Other/School Heating (MW)",
            "Commercial Heat Pump Cooling (MW)",
            "Commercial Gas+AC / RTU Cooling (MW)",
            "Summer Irrigation & Ag Pumps (MW)",
        ],
        "series_styles": {
            "Measured C&I Active Power (MW)": {"width": 2.2},
            "Measured C&I Reactive Power (MVAR)": {"width": 2.0, "dash": "dash"},
        },
        "series_colors": {
            "Measured C&I Active Power (MW)": "#111827",
            "Measured C&I Reactive Power (MVAR)": "#9333ea",
            "C&I Baseload & Non-Thermal (MW)": "#64748b",
            "Commercial Electric Resistance Heat (MW)": "#dc2626",
            "Commercial Heat Pump Heating (MW)": "#f59e0b",
            "Commercial Other/School Heating (MW)": "#fb923c",
            "Commercial Heat Pump Cooling (MW)": "#0ea5e9",
            "Commercial Gas+AC / RTU Cooling (MW)": "#2563eb",
            "Summer Irrigation & Ag Pumps (MW)": "#10b981",
        },
    },
    "datasets": [],
    "format": "plotly",
    "scope": "entity",
    "width": 900,
    "height": 460,
}


def _api(base_url: str, api_key: str, method: str, path: str, payload: dict | None = None):
    url = f"{base_url.rstrip('/')}{path}"
    data = json.dumps(payload).encode("utf-8") if payload is not None else None
    req = urllib.request.Request(
        url,
        data=data,
        method=method,
        headers={
            "X-MyApp-ApiKey": api_key,
            "Content-Type": "application/json",
            "Accept": "application/json",
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=30) as resp:
            raw = resp.read().decode("utf-8")
            return json.loads(raw) if raw.strip() else {}
    except urllib.error.HTTPError as exc:
        body = exc.read().decode("utf-8", errors="replace")
        raise RuntimeError(f"{method} {path} -> HTTP {exc.code}: {body}") from exc


def _delete_existing_story(base_url: str, api_key: str) -> None:
    res = _api(base_url, api_key, "GET", "/api/stories")
    stories = res if isinstance(res, list) else res.get("stories", res.get("data", []))
    for st in stories:
        if isinstance(st, dict) and st.get("name") == STORY_NAME:
            _api(base_url, api_key, "DELETE", f"/api/stories/{st['id']}")


def main() -> int:
    parser = argparse.ArgumentParser(description="Seed EPUD Chart-Board End-Use Disaggregation Story.")
    parser.add_argument("--url", default=os.environ.get("GRIDSIGHT_URL", "http://127.0.0.1:5001"))
    parser.add_argument("--api-key", default=os.environ.get("API_KEY", "dev-api-key"))
    parser.add_argument("--export", default=None, help="Optional path to write portable .gridsight-story.json bundle.")
    args = parser.parse_args()

    _delete_existing_story(args.url, args.api_key)
    story = _api(
        args.url,
        args.api_key,
        "POST",
        "/api/stories",
        {
            "name": STORY_NAME,
            "description": STORY_DESCRIPTION,
            "guiding_prompt": GUIDING_PROMPT,
        },
    )
    story_id = story.get("id") or story.get("data", {}).get("id")

    chapters = [
        {
            "pname": "EPUD Board — 1. 20-Month Horizon Magnifying Glass",
            "title": "Full 20-Month SCADA/AMI History — Interactive Magnifying Glass",
            "description": "Pure chart-only workspace (no GIS): 100% zero-SCADA rc_envelope bottom-up physics hits 4.13% WAPE (4.04% 2024 OOS, R² = 0.9585, 2.83 MW RMSE) across 14,586 hours.",
            "narration": (
                "Welcome to GridSight's Chart-Only Workspace! This 100% SCADA-free bottom-up model—trained purely on "
                "all 12 months of stitched 2025 AMI (23,431 sockets, 256 stitched meter swaps, SCADA/AMI = 1.0030) with "
                "continuous asymmetric RC thermal-envelope storage (36h charge / 10h night-flush), winter solar balance "
                "shift, 5 day-types, groundwater DHW, and psychrometrics—achieves 4.13% WAPE (4.04% strictly OOS 2024, "
                "R² = 0.9585, 2.83 MW RMSE)! Drag the blue magnifying glass to inspect any window in full hourly detail."
            ),
            "chart_board": {
                "enabled": True,
                "layout": "stack",
                "title": "EPUD System Load Disaggregation — 20-Month Magnifying Glass",
                "widgets": [
                    {
                        "id": "epud-full-horizon-lens",
                        "title": "Full 20-Month Bottom-Up Projection (May 2024 – Dec 2025) — 4.13% WAPE (Zero SCADA)",
                        "subtitle": "Stacked end-uses + SCADA Net Load (dark solid) + Complete 12-Mo Measured AMI Sum (emerald solid, 8,759 hrs)",
                        "colSpan": 2,
                        "height": 560,
                        "extName": "nlr-flf",
                        "chartName": "epud_bottomup_enduse_disagg",
                        "entityId": "full_scada_history_2024_2025",
                        "entityName": "Full 20-Month SCADA/AMI History",
                        "chartSpec": DISAGG_CHART_SPEC,
                        "lens": {
                            "enabled": True,
                            "start": "2025-01-17T00:00:00Z",
                            "end": "2025-01-27T00:00:00Z",
                        },
                    }
                ],
            },
            "prompts": [
                "What hour had the highest Heat Pump Aux Strip <=35F load in ext_nlr_flf.bottomup_disagg_hourly?",
                "Compare SCADA Net Load vs Measured AMI Sum across all 12 months of 2025.",
            ],
        },
        {
            "pname": "EPUD Board — 2. Winter vs. Summer Side-by-Side",
            "title": "2-Column Widget Board — Winter Cold Snap vs. Summer Heatwave",
            "description": "Side-by-side comparison of Jan 2025 Cold Snap (107.9 MW, HP Aux Strip dominated) vs. Jul 2025 Heatwave (82.2 MW, HP + Gas+AC cooling).",
            "narration": (
                "A Story chapter can arrange multiple configured widgets in a clean 2-column grid without GIS clutter. "
                "Left: Jan 2025 Cold Snap where <=35F Heat Pump Aux Strips surge on top of compressor load. "
                "Right: Jul 2025 Heatwave where aux heat drops strictly to 0 MW and residential cooling dominates."
            ),
            "chart_board": {
                "enabled": True,
                "layout": "grid-2",
                "title": "EPUD Extreme Weather Comparison — Winter vs. Summer 2025",
                "widgets": [
                    {
                        "id": "epud-win-2025",
                        "title": "Winter Cold Snap (Jan 18–25, 2025) — 107.9 MW AMI Peak",
                        "subtitle": "Measured 22.3k AMI end-uses + SCADA Net Load (2.73% distribution losses)",
                        "colSpan": 1,
                        "height": 470,
                        "extName": "nlr-flf",
                        "chartName": "epud_bottomup_enduse_disagg",
                        "entityId": "winter_cold_snap_jan2025",
                        "entityName": "Winter Cold Snap (Jan 18–25, 2025)",
                        "chartSpec": DISAGG_CHART_SPEC,
                        "lens": {"enabled": False, "start": None, "end": None},
                    },
                    {
                        "id": "epud-sum-2025",
                        "title": "Summer Heatwave (Jul 11–18, 2025) — 82.2 MW AMI Peak",
                        "subtitle": "Heat Pump Cooling + Central AC (Gas+AC) — 0.0 MW Aux Strip Heat",
                        "colSpan": 1,
                        "height": 470,
                        "extName": "nlr-flf",
                        "chartName": "epud_bottomup_enduse_disagg",
                        "entityId": "summer_heatwave_jul2025",
                        "entityName": "Summer Heatwave (Jul 11–18, 2025)",
                        "chartSpec": DISAGG_CHART_SPEC,
                        "lens": {"enabled": False, "start": None, "end": None},
                    },
                ],
            },
            "prompts": [
                "Compare Heat Pump Cooling vs Central AC Gas+AC Cooling during the Jul 2025 heatwave.",
                "How much did Electric Baseboard contribute at the Jan 2025 peak?",
            ],
        },
        {
            "pname": "EPUD Board — 3. Out-of-Sample Summer 2024 Lens",
            "title": "Out-of-Sample Validation — July 2024 Heatwave (School-Out & Holidays)",
            "description": "Magnifying glass parked on Jul 4–12, 2024 (105F heatwave): -0.33 MW mean bias after school-out C&I & Jul 4–5 holiday occupancy + occupancy-date gating.",
            "narration": (
                "Here the Magnifying Glass is positioned on the July 4–12, 2024 heatwave—strictly out-of-sample "
                "(no 2024 AMI pulls, so the emerald AMI line is absent). Separating school-out summer C&I baseload, "
                "Jul 4–5 holiday occupancy, and occupancy-date fleet growth cuts mean bias to -0.33 MW."
            ),
            "chart_board": {
                "enabled": True,
                "layout": "stack",
                "title": "Out-of-Sample Backcast — July 2024 Heatwave",
                "widgets": [
                    {
                        "id": "epud-jul2024-lens",
                        "title": "Full 20-Month Horizon — Magnifying Glass Focused on Jul 4–12, 2024",
                        "subtitle": "2025-calibrated building profiles projected backward to 2024 vs. actual EPUD SCADA (-0.33 MW bias)",
                        "colSpan": 2,
                        "height": 560,
                        "extName": "nlr-flf",
                        "chartName": "epud_bottomup_enduse_disagg",
                        "entityId": "full_scada_history_2024_2025",
                        "entityName": "July 2024 Out-of-Sample Heatwave",
                        "chartSpec": DISAGG_CHART_SPEC,
                        "lens": {
                            "enabled": True,
                            "start": "2024-07-04T00:00:00Z",
                            "end": "2024-07-12T23:00:00Z",
                        },
                    }
                ],
            },
            "prompts": [
                "Compare peak cooling demand in Jul 2024 vs Jul 2025 in ext_nlr_flf.bottomup_disagg_hourly.",
            ],
        },
        {
            "pname": "EPUD Board — 4. Per-Feeder Explorer (Native Dropdown)",
            "title": "Per-Feeder Bottom-Up Explorer — Switch Any of 21 EPUD Feeders",
            "description": "Use the native Feeder dropdown (declared via chart_options.entity_selector, zero custom extension UI) to inspect all 21 MIQP-assigned EPUD feeders across 20 months.",
            "narration": (
                "GridSight now natively renders an entity dropdown whenever an extension chart declares "
                "chart_options.entity_selector—no custom frontend component required! Select any of the 21 "
                "MIQP-assigned EPUD feeders (including all 81 >=40 kW industrial singletons) to compare "
                "bandaged feeder SCADA, assigned 12-month AMI sums, and zero-SCADA rc_envelope end-use projections."
            ),
            "chart_board": {
                "enabled": True,
                "layout": "stack",
                "title": "EPUD Per-Feeder Bottom-Up Explorer — Native Feeder Dropdown",
                "widgets": [
                    {
                        "id": "epud-feeder-explorer",
                        "title": "Per-Feeder 20-Month Bottom-Up Disaggregation (12-Mo MIQP + rc_envelope)",
                        "subtitle": "Switch feeders via the native dropdown above; drag the magnifying glass to zoom into any week",
                        "colSpan": 2,
                        "height": 560,
                        "extName": "nlr-flf",
                        "chartName": "epud_per_feeder_enduse_disagg",
                        "entityId": "Dexter Fdr BKR-414",
                        "entityName": "Dexter Fdr BKR-414 — Residential (6.1% WAPE)",
                        "chartSpec": FEEDER_DISAGG_CHART_SPEC,
                        "lens": {
                            "enabled": True,
                            "start": "2025-07-10T00:00:00Z",
                            "end": "2025-07-20T00:00:00Z",
                        },
                    }
                ],
            },
            "prompts": [
                "Compare Residential vs Commercial/Industrial feeder WAPE in ext_nlr_flf.per_feeder_disagg_hourly.",
                "Which feeder has the tightest Assigned AMI vs SCADA fit?",
            ],
        },
        {
            "pname": "EPUD Board — 5. Residential vs. Commercial/Industrial Feeders",
            "title": "Residential vs. Commercial/Industrial Feeders — Dual Dropdown Comparison",
            "description": "Side-by-side 2-column comparison: Marcola BKR-404 (94% Residential, 6.3% WAPE, R²=0.946) vs. Van Duyn REC-969 (61% Commercial/Ind, 7.8% WAPE) — both with independent feeder dropdowns.",
            "narration": (
                "Compare residential weather-driven feeders (left: Marcola BKR-404, 3.0% Winter Peak WAPE, R² = 0.946) "
                "against commercial/industrial feeders (right: Van Duyn REC-969, 61% C&I, 7.8% WAPE). Both panels have "
                "independent native Feeder dropdowns—try switching the right panel to WeyCo REC-954 (100% sawmill, "
                "2.55% AMI-vs-SCADA balance) to see non-weather industrial shift schedules in action!"
            ),
            "chart_board": {
                "enabled": True,
                "layout": "grid-2",
                "title": "Residential vs. Commercial/Industrial Feeder Comparison",
                "controls": [
                    {
                        "param": "horizon",
                        "label": "Shared Horizon (Both Feeders)",
                        "default": "all",
                        "options": [
                            {"value": "all", "label": "All 20 Months (2024–2025)"},
                            {"value": "2025", "label": "2025 (Measured AMI)"},
                            {"value": "2024", "label": "2024 (Strictly Out-of-Sample)"},
                        ],
                    }
                ],
                "controlValues": {"horizon": "all"},
                "widgets": [
                    {
                        "id": "epud-feeder-res-cmp",
                        "title": "Residential Feeder — Marcola Fdr BKR-404 (6.3% WAPE)",
                        "subtitle": "94% Residential — responds to Shared Horizon + local Feeder dropdowns",
                        "colSpan": 1,
                        "height": 470,
                        "extName": "nlr-flf",
                        "chartName": "epud_per_feeder_enduse_disagg",
                        "entityId": "Marcola Fdr BKR-404",
                        "entityName": "Marcola Fdr BKR-404 — Residential (6.3% WAPE)",
                        "params": {"feeder_type": "Residential"},
                        "subscribeParams": ["horizon"],
                        "chartSpec": FEEDER_DISAGG_CHART_SPEC,
                        "lens": {
                            "enabled": True,
                            "start": "2025-01-17T00:00:00Z",
                            "end": "2025-01-27T00:00:00Z",
                        },
                    },
                    {
                        "id": "epud-feeder-ci-cmp",
                        "title": "Commercial / Industrial Feeder — Van Duyn Fdr REC-969 (7.8% WAPE)",
                        "subtitle": "61% C&I — switch to WeyCo REC-954 or Noti REC-944 via dropdown",
                        "colSpan": 1,
                        "height": 470,
                        "extName": "nlr-flf",
                        "chartName": "epud_per_feeder_enduse_disagg",
                        "entityId": "Van Duyn Fdr REC-969",
                        "entityName": "Van Duyn Fdr REC-969 — Commercial/Ind (7.8% WAPE)",
                        "params": {"feeder_type": "Commercial/Ind"},
                        "subscribeParams": ["horizon"],
                        "chartSpec": FEEDER_DISAGG_CHART_SPEC,
                        "lens": {
                            "enabled": True,
                            "start": "2025-01-17T00:00:00Z",
                            "end": "2025-01-27T00:00:00Z",
                        },
                    },
                ],
            },
            "prompts": [
                "Compare peak winter load composition on Marcola Fdr BKR-404 vs Van Duyn Fdr REC-969.",
            ],
        },
        {
            "pname": "EPUD Board — 6. Per-Switch-Zone Thermal Load Explorer",
            "title": "Per-Switch-Zone Bottom-Up Thermal Load Explorer (26 Switch Zones)",
            "description": "Inspect 3-Node RC bottom-up thermal end-uses across all 26 resolved EPUD switch zones (both base zones and transferable tie switch zones) with cascading Zone Type + Switch Zone + Horizon dropdowns.",
            "narration": (
                "Zooming one level below the feeder: every resolved switch zone (including transferable tie zones "
                "between neighboring feeders) gets its own 20-month 3-Node RC bottom-up thermal disaggregation "
                "reconciled against measured 12-month AMI. Use the Zone Type dropdown to filter to Tie Switch Zones "
                "and inspect the exact heating/cooling load that moves during an N-1 contingency transfer!"
            ),
            "chart_board": {
                "enabled": True,
                "layout": "stack",
                "title": "EPUD Per-Switch-Zone Bottom-Up Thermal Load Disaggregation",
                "widgets": [
                    {
                        "id": "epud-switch-zone-explorer",
                        "title": "Per-Switch-Zone 20-Month Thermal Disaggregation (3-Node RC + 12-Mo AMI)",
                        "subtitle": "Filter by Zone Type (Tie Switch Zone vs. Base Zone), pick any of 26 zones, and drag the Magnifying Glass",
                        "colSpan": 2,
                        "height": 560,
                        "extName": "nlr-flf",
                        "chartName": "epud_per_switch_zone_enduse_disagg",
                        "entityId": "Vogt Rd Fdr REC-935__TO__Junction City Fdr REC-934",
                        "entityName": "Vogt Rd -> Junction City (Tie Switch Zone)",
                        "params": {"zone_kind": "All", "horizon": "all"},
                        "chartSpec": SWITCH_ZONE_DISAGG_CHART_SPEC,
                        "lens": {
                            "enabled": True,
                            "start": "2025-01-17T00:00:00Z",
                            "end": "2025-01-27T00:00:00Z",
                        },
                    }
                ],
            },
            "prompts": [
                "List all Tie Switch Zones in ext_nlr_flf.per_switch_zone_disagg_hourly sorted by mean_mw descending.",
                "What is the peak winter heating load in the Vogt Rd -> Junction City tie switch zone?",
            ],
        },
        {
            "pname": "EPUD Board — 7. Detected Switch Events & Cutover Reviewer",
            "title": "Detected Switch Events & Permanent Cutover Reviewer — Magnifying Glass",
            "description": "Review all 41 detected feeder switching events and permanent substation cutovers (including Prairie Rd REC-932 -> Vogt Rd REC-935 on Aug 20, 2025) with raw vs. bandaged SCADA and exact pair conservation.",
            "narration": (
                "Every detected switching event and permanent feeder cutover can be audited directly with the "
                "Magnifying Glass! Starting on the Aug 20, 2025 permanent cutover (Prairie Rd REC-932 -> Vogt Rd "
                "REC-935, 2.10 MW, confidence 0.99), notice how the emerald Pair Total Conservation line remains "
                "completely continuous while red drops to 0 MW and blue steps up to 2.1 MW. Switch the dropdown "
                "above to inspect any of the 40 transient & 1-to-2 split transfers."
            ),
            "chart_board": {
                "enabled": True,
                "layout": "stack",
                "title": "EPUD Detected Switch Events & Permanent Cutover Reviewer",
                "widgets": [
                    {
                        "id": "epud-switch-events-reviewer",
                        "title": "Detected Switching Event — Raw vs. Bandaged SCADA & Energy Conservation",
                        "subtitle": "Solid = Raw SCADA (Red From, Blue To) | Dashed = Bandaged | Emerald = Pair Sum Conservation",
                        "colSpan": 2,
                        "height": 560,
                        "extName": "nlr-flf",
                        "chartName": "epud_switching_events_review",
                        "entityId": "CUTOVER_01_20250820",
                        "entityName": "2025-08-20 | Prairie Rd -> Vogt Rd (Permanent Cutover)",
                        "params": {"event_kind": "All"},
                        "chartSpec": SWITCH_EVENTS_REVIEW_CHART_SPEC,
                        "lens": {
                            "enabled": True,
                            "start": "2025-08-17T00:00:00Z",
                            "end": "2025-08-23T00:00:00Z",
                        },
                    }
                ],
            },
            "prompts": [
                "List the top 10 longest switching events in ext_nlr_flf.switching_events_review_hourly.",
            ],
        },
        {
            "pname": "EPUD Board — 8. C&I Reactive-Power Thermal Split",
            "title": "C&I Reactive-Power Thermal Split — Heat Pump vs. Electric Resistance vs. Irrigation",
            "description": "Using 20 months of 5-minute C&I KVARH_USAGE (May 2024 – Dec 2025), cleanly separate Commercial Electric Resistance Heating (dQ/dP ≈ 0, crimson) from Commercial Heat Pump Heating (dQ/dP > 0.25, amber), Gas+AC Cooling (blue), and Summer Irrigation Pumps (emerald).",
            "narration": (
                "Active power alone cannot tell a commercial electric resistance furnace apart from a commercial heat pump "
                "or an industrial motor. By pulling 20 months of 5-minute C&I reactive power (KVARH_USAGE, dashed purple "
                "MVAR line), every commercial meter reveals its physical signature: resistive heating adds MW at unity "
                "power factor (dQ/dP ≈ 0, crimson), heat pumps and RTU cooling add lagging reactive power (dQ/dP ≈ 0.40, "
                "amber/blue), and summer agricultural irrigation pumps surge with PF ≈ 0.83 (emerald). Drag the Magnifying "
                "Glass between the Jan 2025 Cold Snap and Jul 2025 Heatwave to see MVAR stay flat during resistive heating "
                "and surge during summer cooling & irrigation."
            ),
            "chart_board": {
                "enabled": True,
                "layout": "stack",
                "title": "EPUD C&I Reactive-Power Thermal Disaggregation (20-Month KVARH_USAGE)",
                "widgets": [
                    {
                        "id": "epud-ci-reactive-thermal-split",
                        "title": "C&I Thermal Split — Electric Resistance vs. Heat Pump vs. Gas+AC Cooling & Irrigation",
                        "subtitle": "Stacked bottom-up C&I end-uses (MW) + Measured 2025 C&I Active Power (solid black) + 20-Month Measured C&I Reactive Power (dashed purple MVAR)",
                        "colSpan": 2,
                        "height": 560,
                        "extName": "nlr-flf",
                        "chartName": "epud_ci_reactive_thermal_disagg",
                        "entityId": "all",
                        "entityName": "EPUD C&I Fleet (20 Months)",
                        "params": {"horizon": "all"},
                        "chartSpec": CI_REACTIVE_DISAGG_CHART_SPEC,
                        "lens": {
                            "enabled": True,
                            "start": "2025-01-17T00:00:00Z",
                            "end": "2025-01-27T00:00:00Z",
                        },
                    }
                ],
            },
            "prompts": [
                "Compare peak Commercial Electric Resistance Heat (MW) vs Commercial Heat Pump Heating (MW) in ext_nlr_flf.ci_reactive_disagg_hourly.",
                "What was the peak Summer Irrigation & Ag Pumps (MW) and Measured C&I Reactive Power (MVAR) in July 2024 vs July 2025?",
            ],
        },
        {
            "pname": "EPUD Board — 9. 2035 Feeder N-1 Planning",
            "title": "2035 Feeder N-1 Planning — Cheshire & Prairie Rd Exceed 7.5 MW",
            "description": "Exits Chart Board back to Map View: Cheshire REC-933 (8.7 MW) & Prairie Rd REC-932 (7.9 MW) cross the 7.5 MW N-1 limit by 2035.",
            "narration": (
                "Stepping into a map-based chapter automatically transitions out of the Chart-Only Workspace back "
                "to the geographic view. Mapping 20,886 classified meters across 20 EPUD feeders flags Cheshire "
                "REC-933 (+29%) and Prairie Rd REC-932 (+20%) for 2035 N-1 reinforcement."
            ),
            "chart_board": None,
            "prompts": [
                "List all feeders in ext_nlr_flf.feeder_hvac_saturation_2035 sorted by win_2035_mw descending.",
            ],
        },
    ]

    for ch in chapters:
        cfg = {
            "version": 1,
            "mapView": EUGENE_VIEW,
            "chartFrames": [],
        }
        if ch.get("chart_board"):
            cfg["chartBoard"] = ch["chart_board"]
        p = _api(
            args.url,
            args.api_key,
            "POST",
            "/api/perspectives",
            {"name": ch["pname"], "config": cfg},
        )
        pid = p.get("id") or p.get("data", {}).get("id")
        _api(
            args.url,
            args.api_key,
            "POST",
            f"/api/stories/{story_id}/steps",
            {
                "perspective_id": pid,
                "title": ch["title"],
                "description": ch["description"],
                "narration": ch["narration"],
                "suggested_prompts": ch["prompts"],
            },
        )

    print(f"Seeded Story id={story_id} '{STORY_NAME}' with {len(chapters)} chapters (Chart-Only Workspace + Magnifying Glass).")

    if args.export:
        exp = _api(args.url, args.api_key, "GET", f"/api/stories/{story_id}/export")
        out_path = Path(args.export)
        out_path.parent.mkdir(parents=True, exist_ok=True)
        out_path.write_text(json.dumps(exp, indent=2) + "\n", encoding="utf-8")
        print(f"Exported portable story bundle -> {out_path}")

    return 0


if __name__ == "__main__":
    sys.exit(main())
