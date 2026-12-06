#!/usr/bin/env python3
"""Seed the "EPUD Feeder Load Switching Audit (50 Events)" Story in GridSight.

Creates a 51-chapter interactive slideshow (1 overview chapter + 1 chapter per
auto-detected EPUD switching event) so distribution engineers can step through
every switching event with Prev/Next or Left/Right arrow keys and inspect Raw
vs. Bandaged SCADA on the coupled feeder pair.

Usage:
    python3 scripts/seed_switching_audit_story.py
    python3 scripts/seed_switching_audit_story.py --export examples/stories/epud_switching_audit.gridsight-story.json
"""
from __future__ import annotations

import argparse
import json
import os
import sys
import urllib.error
import urllib.request
from pathlib import Path

import pandas as pd

STORY_NAME = "EPUD Feeder Load Switching Audit (50 Events)"
STORY_DESCRIPTION = (
    "Interactive 51-chapter slideshow auditing all 50 auto-detected EPUD feeder "
    "load-switching events across 2 years of 23-feeder SCADA. Each chapter opens "
    "an interactive Plotly chart comparing Raw vs. Bandaged SCADA for the coupled "
    "from/to feeder pair over the [start - 3d, end + 3d] window."
)
GUIDING_PROMPT = (
    "You are guiding a distribution planning engineer through the 50 auto-detected "
    "EPUD feeder load-switching events. For each chapter, highlight the coupled "
    "feeder pair, transfer magnitude (kW), duration, conservation score, and "
    "whether the bandaged series cleanly removes the step change without distorting "
    "total substation load."
)

EUGENE_VIEW = {
    "latitude": 44.08,
    "longitude": -123.15,
    "zoom": 9.8,
    "bearing": 0,
    "pitch": 0,
}

DEFAULT_EVENTS_PARQUET = Path(
    "/Users/mwebb/code/lane_county/lane_county_load_forecasting/data/epud_switching_audit_events.parquet"
)

AUDIT_CHART_SPEC = {
    "name": "epud_switching_event_audit",
    "display_name": "Feeder Load Switching Audit (Raw vs. Bandaged)",
    "chart_type": "line",
    "chart_options": {
        "time_axis": "timestamp",
        "value_label": "Feeder Load",
        "value_unit": "kW",
        "series_colors": {
            "From (Raw kW)": "#f97316",
            "From (Bandaged kW)": "#38bdf8",
            "To (Raw kW)": "#f43f5e",
            "To (Bandaged kW)": "#34d399",
            "Switched-Zone AMI (kW)": "#c084fc",
        },
    },
    "datasets": [],
    "format": "plotly",
    "scope": "entity",
    "width": 740,
    "height": 420,
}


def _api(
    base_url: str,
    api_key: str,
    method: str,
    path: str,
    payload: dict | None = None,
):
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
            sid = st["id"]
            _api(base_url, api_key, "DELETE", f"/api/stories/{sid}")


def main() -> int:
    parser = argparse.ArgumentParser(description="Seed EPUD Switching Audit Story.")
    parser.add_argument(
        "--url",
        default=os.environ.get("GRIDSIGHT_URL", "http://127.0.0.1:5001"),
    )
    parser.add_argument(
        "--api-key",
        default=os.environ.get("API_KEY", "dev-api-key"),
    )
    parser.add_argument(
        "--events-parquet",
        type=Path,
        default=DEFAULT_EVENTS_PARQUET,
    )
    parser.add_argument(
        "--export",
        type=Path,
        default=None,
        help="Optional path to export portable .gridsight-story.json bundle.",
    )
    args = parser.parse_args()

    if not args.events_parquet.is_file():
        print(f"Missing events parquet: {args.events_parquet}", file=sys.stderr)
        return 1

    ev_df = pd.read_parquet(args.events_parquet).sort_values("event_num").reset_index(drop=True)
    _delete_existing_story(args.url, args.api_key)

    created = _api(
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
    story_id = created.get("id") or created.get("data", {}).get("id")
    if not story_id:
        raise RuntimeError(f"Failed to create story: {created}")

    # Chapter 0: Overview
    p0 = _api(
        args.url,
        args.api_key,
        "POST",
        "/api/perspectives",
        {
            "name": "EPUD Switching Audit — Overview",
            "config": {
                "version": 1,
                "mapView": EUGENE_VIEW,
                "chartFrames": [],
            },
        },
    )
    p0_id = p0.get("id") or p0.get("data", {}).get("id")
    corridors = (
        ev_df.groupby(["from_feeder", "to_feeder"]).size().reset_index(name="n").sort_values("n", ascending=False)
    )
    top_corr = ", ".join(
        f"{r['from_feeder']} ↔ {r['to_feeder']} ({r['n']})"
        for _, r in corridors.head(5).iterrows()
    )
    _api(
        args.url,
        args.api_key,
        "POST",
        f"/api/stories/{story_id}/steps",
        {
            "perspective_id": p0_id,
            "title": f"Overview — {len(ev_df)} Detected Switching Events",
            "description": f"Top coupled feeder pairs: {top_corr}.",
            "narration": (
                f"This slideshow audits all {len(ev_df)} auto-detected EPUD feeder load-switching "
                "events (confidence >= 0.75, transfer >= 250 kW) across 2 years of 23-feeder SCADA. "
                "Use Next or the Right Arrow key to inspect each event's Raw vs. Bandaged SCADA chart."
            ),
            "suggested_prompts": [
                "Which feeder pairs have the most switching events?",
                "Summarize the largest load transfers in ext_nlr_flf.switching_audit_events.",
            ],
        },
    )

    # Chapters 1..N: One chapter per switching event with self-contained ChartFrame
    for _, row in ev_df.iterrows():
        eid = str(row["event_id"])
        num = int(row["event_num"])
        f_from = str(row["from_feeder"])
        f_to = str(row["to_feeder"])
        kw = float(row["est_transfer_kw"])
        dur = int(row["duration_hours"])
        cons = float(row["conservation"])
        corr = float(row["mirror_corr"])
        conf = float(row["confidence"])
        start_short = str(row["start_ts"])[:16].replace("T", " ")

        title = f"#{num:02d} {f_from} → {f_to} ({kw:,.0f} kW, {start_short} UTC)"
        p = _api(
            args.url,
            args.api_key,
            "POST",
            "/api/perspectives",
            {
                "name": f"Switch Audit #{num:02d}: {eid}",
                "config": {
                    "version": 1,
                    "mapView": EUGENE_VIEW,
                    "chartFrames": [
                        {
                            "kind": "scenario",
                            "anchorMode": "floating",
                            "charts": [
                                {
                                    "extName": "nlr-flf",
                                    "chartName": "epud_switching_event_audit",
                                    "chartSpec": AUDIT_CHART_SPEC,
                                    "entityId": eid,
                                    "entityName": f"#{num:02d} {f_from} → {f_to} ({kw:,.0f} kW)",
                                }
                            ],
                        }
                    ],
                },
            },
        )
        pid = p.get("id") or p.get("data", {}).get("id")
        _api(
            args.url,
            args.api_key,
            "POST",
            f"/api/stories/{story_id}/steps",
            {
                "perspective_id": pid,
                "title": title,
                "description": (
                    f"{f_from} → {f_to} | Transfer: {kw:,.0f} kW | Duration: {dur}h | "
                    f"Conservation: {cons:.2f} | Mirror r: {corr:.2f} | Confidence: {conf:.2f}"
                ),
                "narration": (
                    f"Event #{num:02d} ({start_short} UTC): {kw:,.0f} kW shifted from {f_from} to {f_to} "
                    f"for {dur} hours (conservation={cons:.2f}, mirror correlation={corr:.2f}, "
                    f"confidence={conf:.2f}). Compare Raw vs. Bandaged traces to confirm whether "
                    "the switching jump is cleanly removed."
                ),
                "suggested_prompts": [
                    f"Confirm if event {eid} is a true load transfer or an outage.",
                    f"List all other switching events between {f_from} and {f_to}.",
                ],
            },
        )

    print(f"Seeded Story '{STORY_NAME}' (id={story_id}) with {len(ev_df) + 1} chapters.")

    if args.export is not None:
        bundle = _api(args.url, args.api_key, "GET", f"/api/stories/{story_id}/export")
        args.export.parent.mkdir(parents=True, exist_ok=True)
        args.export.write_text(json.dumps(bundle, indent=2), encoding="utf-8")
        print(f"Exported portable story bundle -> {args.export}")

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
