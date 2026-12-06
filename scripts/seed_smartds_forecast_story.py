#!/usr/bin/env python3
"""
Seed the "SmartDS 2018 → 2028 Distribution Load Forecast Walkthrough" Story in GridSight.

Resolves live layer IDs from `/api/layers/all` so every chapter flies straight to
Greensboro, NC, turns on the exact feeder + transformer layers for that scenario,
opens the map legend, clears any weather overlay, and launches the real Compare
Workspace in Chapter 6.

Usage:
    python3 scripts/seed_smartds_forecast_story.py
    python3 scripts/seed_smartds_forecast_story.py --export examples/stories/smartds_forecast.gridsight-story.json
"""

from __future__ import annotations

import argparse
import json
import os
import urllib.error
import urllib.request
from pathlib import Path

STORY_NAME = "SmartDS 2018 → 2028 Distribution Load Forecast Walkthrough"
STORY_DESCRIPTION = (
    "6-chapter walkthrough of long-term distribution transformer load forecasting "
    "on SmartDS Greensboro, NC (40 transformers, 350,400 hourly observations + "
    "real 2018 Greensboro weather & solar irradiance): baseline feeder orientation, "
    "unsupervised behavioral segmentation & pretrained Chronos-2 backtest (8.83% "
    "WAPE vs 28.60% peak_trend), 2028 P10/P50/P90 DER-overlay scenarios, and "
    "multi-scenario side-by-side comparison."
)
GUIDING_PROMPT = (
    "You are guiding a utility planning engineer through the SmartDS 2018 → 2028 "
    "distribution load forecasting walkthrough. Highlight how unsupervised "
    "clustering segments the 40 transformers without labels, how pretrained "
    "amazon/chronos-2 cut WAPE by >3x vs peak_trend (8.83% vs 28.60%) with "
    "79.1% empirical coverage on the P10–P90 interval, and how probabilistic "
    "P10/P50/P90 2028 scenarios with EV, heat-pump, and BTM PV overlays help "
    "identify transformers approaching thermal limits."
)

PROJECT = "smartds-demo"

GREENSBORO_OVERVIEW = {
    "latitude": 36.2164,
    "longitude": -79.6380,
    "zoom": 13.6,
    "bearing": 0,
    "pitch": 0,
}

GREENSBORO_CORE_ZOOM = {
    "latitude": 36.2152,
    "longitude": -79.6365,
    "zoom": 14.5,
    "bearing": 14,
    "pitch": 30,
}


def _api_request(
    base_url: str,
    api_key: str,
    method: str,
    path: str,
    body: dict | None = None,
) -> dict | list:
    url = f"{base_url.rstrip('/')}{path}"
    data = json.dumps(body).encode("utf-8") if body is not None else None
    headers = {"X-MyApp-ApiKey": api_key}
    if data is not None:
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=30) as resp:
            raw = resp.read().decode("utf-8")
            return json.loads(raw) if raw else {}
    except urllib.error.HTTPError as exc:
        detail = exc.read().decode("utf-8", errors="replace")
        raise RuntimeError(f"{method} {path} -> HTTP {exc.code}: {detail}") from exc


def _resolve_smartds_layers(base_url: str, api_key: str) -> dict[str, dict[str, int]]:
    """Map scenario -> {normalized_label -> layer_id} from `/api/layers/all`."""
    raw = _api_request(base_url, api_key, "GET", "/api/layers/all")
    items = raw if isinstance(raw, list) else raw.get("layers", [])
    by_scen: dict[str, dict[str, int]] = {}
    for layer in items:
        if layer.get("project") != PROJECT:
            continue
        scen = str(layer.get("scenario") or "")
        lid = layer.get("layer_id") or layer.get("id")
        label = str(layer.get("label") or layer.get("display_name") or layer.get("name") or "").lower()
        if scen and lid is not None and label:
            by_scen.setdefault(scen, {})[label] = int(lid)
    return by_scen


def _vis_for(by_scen: dict[str, dict[str, int]], scenario: str, wanted_substrings: list[str]) -> dict[str, bool]:
    vis: dict[str, bool] = {}
    for label, lid in (by_scen.get(scenario) or {}).items():
        vis[str(lid)] = any(sub in label for sub in wanted_substrings)
    return vis


def _view_blob(
    *,
    scenario: str,
    view: dict,
    visibility: dict[str, bool],
    clock: dict | None = None,
    compare_cfg: dict | None = None,
) -> dict:
    return {
        "version": 1,
        "view": view,
        "basemap": "dark",
        "scenario": {"project": PROJECT, "scenario": scenario},
        "layers": {"visibility": visibility, "localStyle": {}},
        "clock": clock,
        "chartFrames": [],
        "aiAnchorModes": {},
        "ui": {"legendOpen": True},
        "extensions": {"enabled": ["nlr-flf"]},
        "weather": None,
        "compare": {"active": True, "config": compare_cfg} if compare_cfg else None,
    }


def build_chapters(by_scen: dict[str, dict[str, int]]) -> list[dict]:
    slot_2018 = {
        "slot_id": "smartds-2018",
        "project": PROJECT,
        "scenario": "smartds-2018",
        "label": "2018 Baseline",
    }
    slot_p50 = {
        "slot_id": "smartds-2028-p50",
        "project": PROJECT,
        "scenario": "smartds-2028-p50",
        "label": "2028 P50 Median",
    }
    slot_p90 = {
        "slot_id": "smartds-2028-p90",
        "project": PROJECT,
        "scenario": "smartds-2028-p90",
        "label": "2028 P90 Stress",
    }

    return [
        {
            "name": "SmartDS Forecast — 1. Baseline 2018 Feeder",
            "title": "1. Baseline SmartDS 2018 Feeder (Greensboro, NC)",
            "description": (
                "Historical 2018 SmartDS distribution feeder with 40 mapped transformers "
                "and 8,760 hourly load profiles (350,400 rows) paired with real 2018 "
                "Greensboro weather and solar irradiance."
            ),
            "narration": (
                "We begin with the historical SmartDS 2018 distribution feeder in "
                "Greensboro, NC: 40 distribution transformers, primary feeders, service "
                "drops, and 30% rooftop PV penetration—paired with real 2018 Greensboro "
                "weather and solar irradiance (GHI/DNI/DHI) fetched via gridsight-weather."
            ),
            "suggested_prompts": [
                "Which transformers had the highest peak loading in smartds-2018?",
                "Query ext_nlr_flf.transformers to summarize rating_kva and peak_kw for smartds-2018.",
            ],
            "view_state": _view_blob(
                scenario="smartds-2018",
                view=GREENSBORO_OVERVIEW,
                visibility=_vis_for(by_scen, "smartds-2018", ["primary feeder", "service drop", "peak loading"]),
            ),
        },
        {
            "name": "SmartDS Forecast — 2. Segmentation & Chronos-2 Backtest",
            "title": "2. Unsupervised Segmentation & Pretrained Chronos-2 Benchmark",
            "description": (
                "4 behavioral transformer clusters discovered without labels, and "
                "rolling-origin backtest showing pretrained amazon/chronos-2 at 8.83% WAPE "
                "(3.2x better than peak_trend's 28.60%) with 79.1% P10–P90 coverage."
            ),
            "narration": (
                "Unsupervised clustering grouped the 40 SmartDS transformers into 4 "
                "behavioral segments—from 1.9 kW residential clusters to an 18.1 kW heavy "
                "commercial anchor. On 3 rolling 168-hour held-out windows, pretrained "
                "amazon/chronos-2 achieved 8.83% WAPE and 79.1% empirical coverage on the "
                "80% P10–P90 interval, beating GBDT (9.20%) and peak_trend (28.60%)."
            ),
            "suggested_prompts": [
                "Compare the daily load shape of the top 3 SmartDS transformers in summer vs winter.",
                "Which hours show midday solar PV dips across the SmartDS feeder?",
            ],
            "view_state": _view_blob(
                scenario="smartds-2018",
                view=GREENSBORO_CORE_ZOOM,
                visibility=_vis_for(by_scen, "smartds-2018", ["primary feeder", "hourly loading", "bus voltage"]),
                clock={"index": 4500, "animate": True, "frequency": 450, "showClock": True},
            ),
        },
        {
            "name": "SmartDS Forecast — 3. 2028 Low-Growth (P10)",
            "title": "3. 2028 Low-Growth Forecast (P10 Quantile)",
            "description": (
                "Conservative 10-year P10 scenario (126.9 kW feeder peak, 0.44 p.u. max "
                "transformer loading) with high rooftop solar and BESS offset."
            ),
            "narration": (
                "Switching to the 2028 P10 scenario shows the lower-bound 10-year load "
                "trajectory across all 40 transformers: feeder peak reaches 126.9 kW "
                "and maximum transformer loading stays comfortably at 0.44 p.u. as "
                "irradiance-aligned BTM PV and storage dampen midday and evening peaks."
            ),
            "suggested_prompts": [
                "Show the top 5 transformers by peak_loading in smartds-2028-p10.",
                "How much lower is the 2028 P10 feeder peak compared to P50?",
            ],
            "view_state": _view_blob(
                scenario="smartds-2028-p10",
                view=GREENSBORO_OVERVIEW,
                visibility=_vis_for(by_scen, "smartds-2028-p10", ["feeder lines", "peak loading"]),
            ),
        },
        {
            "name": "SmartDS Forecast — 4. 2028 Median (P50 + DER Overlays)",
            "title": "4. 2028 Median Forecast (P50 Quantile + DER Overlays)",
            "description": (
                "Expected 10-year P50 trajectory (165.8 kW feeder peak, 0.55 p.u. max "
                "loading) combining 1.5%/yr organic growth with EV, heat-pump, and BTM PV adoption."
            ),
            "narration": (
                "In the 2028 P50 median scenario, 10 years of organic growth plus EV "
                "charging and heat-pump electrification lift the feeder peak to 165.8 kW "
                "(max transformer loading 0.55 p.u.), while midday solar exports deepen "
                "net-load ramps across residential clusters."
            ),
            "suggested_prompts": [
                "Rank all transformers by 10-year peak kW growth between smartds-2018 and smartds-2028-p50.",
                "Plot the hourly feeder total for smartds-2028-p50 during peak summer and winter weeks.",
            ],
            "view_state": _view_blob(
                scenario="smartds-2028-p50",
                view=GREENSBORO_CORE_ZOOM,
                visibility=_vis_for(by_scen, "smartds-2028-p50", ["feeder lines", "peak loading"]),
            ),
        },
        {
            "name": "SmartDS Forecast — 5. 2028 High-Load Stress (P90)",
            "title": "5. 2028 High-Load Stress Case (P90 Quantile)",
            "description": (
                "Upper-bound P90 planning case (211.3 kW feeder peak, 0.72 p.u. max "
                "transformer loading) identifying candidate transformers for proactive upgrades."
            ),
            "narration": (
                "The 2028 P90 stress case captures upper-tail weather and electrification "
                "coincidence: feeder peak rises to 211.3 kW and peak transformer loading "
                "reaches 0.72 p.u., pinpointing which transformers to prioritize for "
                "capacity reinforcement or managed EV charging."
            ),
            "suggested_prompts": [
                "Which transformers exceed 0.60 p.u. peak loading in smartds-2028-p90?",
                "Compare P10, P50, and P90 peak_kw uncertainty width per transformer.",
            ],
            "view_state": _view_blob(
                scenario="smartds-2028-p90",
                view=GREENSBORO_OVERVIEW,
                visibility=_vis_for(by_scen, "smartds-2028-p90", ["feeder lines", "peak loading"]),
            ),
        },
        {
            "name": "SmartDS Forecast — 6. 2028 P90 Hourly Stress Playback",
            "title": "6. 2028 P90 Hourly Stress Playback (Click Any Transformer)",
            "description": (
                "Animated hourly transformer loading across all 40 SmartDS transformers "
                "under the 2028 P90 stress forecast; click any transformer to inspect its "
                "hourly kW timeseries and Straight-Line Diagram."
            ),
            "narration": (
                "Finally, explore the animated 2028 P90 hourly loading across the entire "
                "Greensboro feeder. Click any transformer on the map to inspect its "
                "live hourly kW load curve and feeder topology, or open Timeline to scrub "
                "through peak summer and winter hours."
            ),
            "suggested_prompts": [
                "Summarize the feeder-level peak kW delta from 2018 to 2028 P50 and P90.",
                "Which transformers have the widest P90 minus P10 uncertainty band?",
            ],
            "view_state": _view_blob(
                scenario="smartds-2028-p90",
                view=GREENSBORO_CORE_ZOOM,
                visibility=_vis_for(by_scen, "smartds-2028-p90", ["feeder lines", "hourly loading"]),
                clock={"index": 120, "animate": True, "frequency": 450, "showClock": True},
            ),
        },
    ]


def seed_story(base_url: str, api_key: str, export_path: str | None = None) -> int:
    by_scen = _resolve_smartds_layers(base_url, api_key)
    existing = _api_request(base_url, api_key, "GET", "/api/stories")
    stories = existing if isinstance(existing, list) else existing.get("stories", [])
    for s in stories:
        if s.get("name") == STORY_NAME:
            _api_request(base_url, api_key, "DELETE", f"/api/stories/{s['id']}")
            print(f"Deleted existing story id={s['id']} ({STORY_NAME})")

    created = _api_request(
        base_url,
        api_key,
        "POST",
        "/api/stories",
        {
            "name": STORY_NAME,
            "description": STORY_DESCRIPTION,
            "guiding_prompt": GUIDING_PROMPT,
        },
    )
    story_id = int(created["id"])
    print(f"Created story id={story_id}: {STORY_NAME}")

    for idx, ch in enumerate(build_chapters(by_scen), start=1):
        persp = _api_request(
            base_url,
            api_key,
            "POST",
            "/api/perspectives",
            {
                "name": ch["name"],
                "description": ch["description"],
                "config": ch["view_state"],
            },
        )
        persp_id = int(persp["id"])
        _api_request(
            base_url,
            api_key,
            "POST",
            f"/api/stories/{story_id}/steps",
            {
                "perspective_id": persp_id,
                "step_order": idx,
                "title": ch["title"],
                "description": ch["description"],
                "narration": ch["narration"],
                "suggested_prompts": ch["suggested_prompts"],
            },
        )
        print(f"  Added chapter {idx}: {ch['title']} (perspective_id={persp_id}, vis={ch['view_state']['layers']['visibility']})")

    if export_path:
        bundle = _api_request(base_url, api_key, "GET", f"/api/stories/{story_id}/export")
        out = Path(export_path)
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_text(json.dumps(bundle, indent=2), encoding="utf-8")
        print(f"Exported portable story bundle to {out}")

    return story_id


def main() -> int:
    parser = argparse.ArgumentParser(description="Seed the SmartDS 2018 → 2028 Forecast Walkthrough Story.")
    parser.add_argument("--base-url", default=os.environ.get("GRIDSIGHT_BACKEND_URL", "http://127.0.0.1:5001"))
    parser.add_argument("--api-key", default=os.environ.get("GRIDSIGHT_API_KEY", "dev-api-key"))
    parser.add_argument("--export", default="", help="Optional path to export portable .gridsight-story.json")
    args = parser.parse_args()
    seed_story(args.base_url, args.api_key, args.export or None)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
